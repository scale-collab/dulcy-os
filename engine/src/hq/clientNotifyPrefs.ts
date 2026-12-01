// Client notification settings (Alex, 2026-11-30): "inside the portal, same way as in our HQ, they go to settings and
// select what notifications they want. Some clients only want booked meetings, some only interested leads and booked
// meetings, some want everything. Leave them all on by default."
//
// - Per CLIENT, not per login: a client's notifications go to its one Slack channel (n8n) and to the portal's
//   Client Notifications list, so every login of that client shares one setting.
// - Postgres (client_notify_prefs) is the source. Each save is copied as JSON to the long-text field
//   CLIENT_NOTIFY_PREFS_FIELD ("Client Notification Prefs") on every Workspace IDs record of the client, so n8n can read
//   it there; if that field does not exist yet the save still works and says so.
// - n8n can instead ask the engine: GET /hooks/client-prefs/<Workspace IDs record>[?type=<key or Airtable Type>], with
//   the n8n hook secret in X-Hook-Secret (one HTTP node). Unknown client or never saved = every type on.
// - The portal's own notification list (and its "N new" badges) hides the types the client switched off.
import http from 'node:http';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { WORKSPACES } from './inbox.js';
import { verifyShared } from '../instant/hooks.js';
import { hookSecretNow } from '../instant/secrets.js';
import { slackWanted } from './portalNotify.js';

export const NOTIFY_TYPES = [
  { key: 'interested', label: 'Interested lead', sub: 'A prospect replied and is interested.' },
  { key: 'meetings', label: 'Meeting booked', sub: 'A meeting is booked with a lead, and the reminder to give feedback after the call.' },
  { key: 'campaignReview', label: 'Campaign needs your review / created', sub: 'A new campaign is ready for you to look at and approve.' },
  { key: 'campaignStatus', label: 'Campaign status updates', sub: 'A campaign launched, paused or finished.' },
  { key: 'summary', label: 'Daily summary', sub: '"You have N new updates" in your Slack channel (morning and afternoon).' },
  // Round 2 (Alex 2026-11-30: "take all the automations we have"): every client-facing automation has its own switch.
  { key: 'tasks', label: 'New task for you', sub: 'Something we need from you, like a video to record or a form to fill in.' },
  { key: 'documents', label: 'New document', sub: 'A script, deck or file we shared with you.' },
  { key: 'weeklyReport', label: 'Weekly report', sub: 'Your weekly results email.' },
] as const;
export type NotifyKey = (typeof NOTIFY_TYPES)[number]['key'];
export type NotifyPrefs = Record<NotifyKey, boolean>;
export const NOTIFY_KEYS = NOTIFY_TYPES.map((t) => t.key) as NotifyKey[];
/** Alex: "Leave them all on by default." */
export const DEFAULT_PREFS: NotifyPrefs = Object.fromEntries(NOTIFY_KEYS.map((k) => [k, true])) as NotifyPrefs;
const REC = /^rec[A-Za-z0-9]{14}$/;

/** Saved prefs over the defaults: a missing or non-boolean value is ON. Pure. */
export function normalizePrefs(raw: unknown): NotifyPrefs {
  const o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return Object.fromEntries(NOTIFY_KEYS.map((k) => [k, o[k] === false ? false : true])) as NotifyPrefs;
}

/** A change from the portal or HQ: { prefs: { <key>: true|false, ... } }, known keys and booleans only. Pure. */
export function parsePrefsChange(b: unknown): { change?: Partial<NotifyPrefs>; error?: string } {
  const p = (b as any)?.prefs;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { error: 'Send the settings to change.' };
  const change: Partial<NotifyPrefs> = {};
  for (const [k, v] of Object.entries(p)) {
    if (!(NOTIFY_KEYS as string[]).includes(k)) return { error: 'One of the settings is not known.' };
    if (typeof v !== 'boolean') return { error: 'Each setting is on or off.' };
    change[k as NotifyKey] = v;
  }
  if (!Object.keys(change).length) return { error: 'Send the settings to change.' };
  return { change };
}

/**
 * Which setting a notification falls under, from the Client Notifications Type (and title), as the n8n flows write
 * them: "Lead" (new interested lead), "Booked Meeting", "Call Feedback" (feedback after a call = meetings), campaign
 * ones; round 2: "Task", "Document" and the weekly report have their own switches. null = always shown (System and billing, never switched off; rule 2026-11-30). Pure.
 */
export function noteKeyOf(type: string, title = ''): NotifyKey | null {
  const t = type.trim().toLowerCase(), ti = title.trim().toLowerCase();
  if ((NOTIFY_KEYS as string[]).includes(type.trim())) return type.trim() as NotifyKey;
  if (t === 'lead' || t === 'interested' || t === 'interested lead' || /^new interested lead/.test(ti)) return 'interested';
  if (t === 'booked meeting' || t === 'meeting' || t === 'meeting booked' || t === 'call feedback') return 'meetings';
  if (t === 'summary' || t === 'daily summary') return 'summary';
  if (t === 'task' || t === 'tasks' || t === 'client task' || t === 'new task') return 'tasks';
  if (t === 'document' || t === 'documents') return 'documents';
  if (t === 'weekly report' || t === 'report' || t === 'weeklyreport') return 'weeklyReport';
  if (/campaign/.test(t)) return /review|approv|created|new campaign|ready/.test(`${t} ${ti}`) ? 'campaignReview' : 'campaignStatus';
  return null;
}

/** Keep the notifications this client wants. `typeOf` reads a row's Type and title. Pure. */
export function filterByPrefs<T>(rows: T[], prefs: NotifyPrefs, typeOf: (r: T) => { type: string; title: string }): T[] {
  return rows.filter((r) => { const { type, title } = typeOf(r); const k = noteKeyOf(type, title); return k === null || prefs[k]; });
}

export interface PrefsView { prefs: NotifyPrefs; saved: boolean; updatedAt: string | null; updatedBy: string; airtable: string }

/** The prefs of the client that any of these Workspace IDs records belongs to (no row = all on). */
export async function getPrefs(db: Db, recs: string[]): Promise<PrefsView> {
  const ids = recs.filter((r) => REC.test(r));
  const r = ids.length ? (await db.query(
    `SELECT prefs, updated_at, updated_by, airtable_state FROM client_notify_prefs WHERE client_rec = ANY($1::text[]) OR recs && $1::text[] ORDER BY updated_at DESC LIMIT 1`, [ids])).rows[0] : undefined;
  if (!r) return { prefs: { ...DEFAULT_PREFS }, saved: false, updatedAt: null, updatedBy: '', airtable: '' };
  return { prefs: normalizePrefs(r.prefs), saved: true, updatedAt: new Date(r.updated_at).toISOString(), updatedBy: String(r.updated_by ?? ''), airtable: String(r.airtable_state ?? '') };
}

/** The JSON n8n reads from Airtable (and the hook answers with): every key, plus when it changed. */
export const prefsJson = (prefs: NotifyPrefs, updatedAt: string) => JSON.stringify({ ...prefs, updatedAt });

/**
 * Save a change for one client (its Workspace IDs group, main record first), then copy it to Airtable. The Postgres
 * save never depends on Airtable: a missing field or a refused write is reported in `airtable`, never thrown.
 */
export async function savePrefs(db: Db, cfg: Pick<Config, 'clientNotifyPrefsField'>, at: { update(t: string, id: string, f: Record<string, unknown>): Promise<void> } | undefined,
  group: AirtableRecord[], change: Partial<NotifyPrefs>, by: string): Promise<PrefsView> {
  if (!group.length) throw new Error('no client');
  const recs = group.map((w) => w.id);
  const now = await getPrefs(db, recs);
  const prefs = normalizePrefs({ ...now.prefs, ...change });
  const row = (await db.query(
    `INSERT INTO client_notify_prefs (client_rec, recs, prefs, updated_at, updated_by) VALUES ($1, $2, $3::jsonb, now(), $4)
     ON CONFLICT (client_rec) DO UPDATE SET recs = EXCLUDED.recs, prefs = EXCLUDED.prefs, updated_at = now(), updated_by = EXCLUDED.updated_by
     RETURNING updated_at`, [recs[0], recs, JSON.stringify(prefs), by.slice(0, 120)])).rows[0];
  // An older row for another record of the same client (the group changed) is folded into this one.
  await db.query(`DELETE FROM client_notify_prefs WHERE client_rec <> $1 AND (client_rec = ANY($2::text[]) OR recs && $2::text[])`, [recs[0], recs]);
  const updatedAt = new Date(row.updated_at).toISOString();
  let airtable = 'off';
  if (cfg.clientNotifyPrefsField && at) {
    airtable = 'saved';
    for (const id of recs) {
      try { await at.update(WORKSPACES, id, { [cfg.clientNotifyPrefsField]: prefsJson(prefs, updatedAt) }); }
      catch (e) {
        const msg = String((e as Error)?.message ?? e);
        airtable = /UNKNOWN_FIELD_NAME|Unknown field name/i.test(msg) ? `field "${cfg.clientNotifyPrefsField}" is missing on Workspace IDs` : `not saved: ${msg.slice(0, 160)}`;
        break;
      }
    }
  }
  await db.query(`UPDATE client_notify_prefs SET airtable_state=$2 WHERE client_rec=$1`, [recs[0], airtable]);
  return { prefs, saved: true, updatedAt, updatedBy: by, airtable };
}

/** What the portal and HQ pages get: the settings with their labels. */
export const prefsBody = (v: PrefsView, canChange: boolean) => ({
  types: NOTIFY_TYPES.map((t) => ({ key: t.key, label: t.label, sub: t.sub, on: v.prefs[t.key] })),
  saved: v.saved, updatedAt: v.updatedAt, canChange,
});

// ---------- the n8n hook ----------
function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * GET /hooks/client-prefs/<Workspace IDs record>[?type=<key | Airtable Type>]. Authenticated like the other engine
 * hooks: X-Hook-Secret = the n8n (or Make) hook secret. Answers { client, prefs, slack, saved, send? } — `send` only with
 * ?type=: true when that type may be posted to the client's Slack channel (2026-12-01: when any login of the client wants
 * it in Slack). Read only. Returns false for any other path.
 */
export async function handleClientPrefsHook(db: Db, cfg: Config, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  const m = url.pathname.match(/^\/hooks\/client-prefs\/([^/]*)\/?$/);
  if (!m) return false;
  if (req.method !== 'GET') { send(res, 405, { error: 'GET only' }); return true; }
  const secrets = (await Promise.all((['n8n', 'make'] as const).map((s) => hookSecretNow(db, cfg, s).catch(() => null)))).filter((x): x is { secret: string; pending: boolean } => !!x?.secret);
  if (!secrets.length) { send(res, 404, { error: 'not found' }); return true; }
  const errs = secrets.map((s) => verifyShared(s.secret, req.headers, url, false));
  if (!errs.includes(null)) { send(res, 401, { error: errs.includes('bad secret') ? 'bad secret' : 'missing secret' }); return true; }
  const rec = m[1];
  if (!REC.test(rec)) { send(res, 400, { error: 'give a Workspace IDs record id (rec…)' }); return true; }
  const v = await getPrefs(db, [rec]);
  const type = (url.searchParams.get('type') ?? '').trim();
  // 2026-12-01 (portalNotify.ts): the choices are per login now. `slack` = per type, whether the client's shared Slack
  // channel gets it (any login of the client wants it there; a login that never chose follows `prefs`, the client's setting).
  const slack = Object.fromEntries(await Promise.all(NOTIFY_KEYS.map(async (k) => [k, await slackWanted(db, [rec], k)] as const)));
  const body: Record<string, unknown> = { client: rec, prefs: v.prefs, slack, saved: v.saved, updatedAt: v.updatedAt };
  if (type) { const k = noteKeyOf(type); body.type = k ?? type; body.send = k === null ? true : slack[k]; }
  send(res, 200, body);
  return true;
}
