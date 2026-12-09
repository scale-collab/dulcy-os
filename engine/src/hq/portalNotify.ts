// Where each client login gets each notification (Alex, 2026-12-01): "for each notification type, let the client pick
// where to get it: Text (SMS), Email, Slack, plus in the portal always. Store the choices per client user."
//
// - Per LOGIN (client_user_notify_prefs). Every type is always in the portal's list (no switch).
// - Defaults (a login that never saved): Slack = the client's own setting (client_notify_prefs, all on by default, which is
//   what the client's Slack channel gets today); Email on only for "Campaign needs your review" (Alex 2026-12-09); Text off.
// - Slack: the client's ONE shared channel, posted by the existing automations (the Dulcy Agents bot / n8n). A type is
//   posted there when at least one login of the client wants it there (GET /hooks/client-prefs answers `send`).
// - Email: this engine sends it (plain SMTP, the same setup as the portal's sign-in codes) to each login that chose Email:
//   every new Client Notifications row of its client (interested lead, meeting booked, campaign review / status, task,
//   document) within minutes, and the daily summary at 9 AM and 3 PM Eastern ("You have N new updates"). Once per row,
//   login and channel (client_note_sends); only rows created after the login turned Email on; never another client's row
//   (a row that names two clients is nobody's, the same rule as the portal's).
// - Text (SMS) (Alex 2026-12-01: "it doesnt need to be locked ... we can use that number to text them that is fine"):
//   available when the Twilio values are set on the server (clientText.ts textState). Only to the login's own saved
//   mobile number (hq_users.mobile, US, validated), only for the types that login set to Text, once per notification,
//   at most 20 a day per login, no retries; the sending is portalSms.ts. Calls stay locked to Alex's own number.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { val } from '../agents/emailsFields.js';
import { channelIdOf } from './slackWatch.js';
import { getPrefs, NOTIFY_KEYS, NOTIFY_TYPES, noteKeyOf, type NotifyKey, type NotifyPrefs } from './clientNotifyPrefs.js';
import { cachedWs, clientSource, groupOf, noteTarget, owners, slice } from './portal.js';
import { NOTE, T } from './portalFields.js';
import { nodemailerSend, safeReason, smtpConfigured, type SmtpSend } from './portalVerify.js';
import { logWrite, tooMany } from './portalWrites.js';
import { normalizeMobile, prettyMobile, textState } from './clientText.js';

export const CHANNELS = ['sms', 'email', 'slack'] as const;
export type Channel = (typeof CHANNELS)[number];
export type ChannelSet = Record<Channel, boolean>;
export type UserNotifyPrefs = Record<NotifyKey, ChannelSet>;
export const CHANNEL_LABEL: Record<Channel, string> = { sms: 'Text', email: 'Email', slack: 'Slack' };
const REC = /^rec[A-Za-z0-9]{14}$/;

/** A login that never saved: Slack follows the client's setting; Email on only for "Campaign needs your review"
 *  (Alex 2026-12-09: no client misses a review); Text off. Pure. */
export function defaultUserPrefs(client: NotifyPrefs): UserNotifyPrefs {
  return Object.fromEntries(NOTIFY_KEYS.map((k) => [k, { sms: false, email: k === 'campaignReview', slack: client[k] !== false }])) as UserNotifyPrefs;
}
/** Saved choices over the defaults; anything that is not a boolean keeps the default (Text: off). Pure. */
export function normalizeUserPrefs(raw: unknown, base: UserNotifyPrefs): UserNotifyPrefs {
  const o = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
  return Object.fromEntries(NOTIFY_KEYS.map((k) => {
    const v = o[k] && typeof o[k] === 'object' ? o[k] : {};
    return [k, { sms: typeof v.sms === 'boolean' ? v.sms : base[k].sms, email: typeof v.email === 'boolean' ? v.email : base[k].email, slack: typeof v.slack === 'boolean' ? v.slack : base[k].slack }];
  })) as UserNotifyPrefs;
}
/** A change: { prefs: { <type>: { email?: bool, slack?: bool, sms?: bool } } }; Text can be turned on only when the server can text. Pure. */
export function parseChannelChange(b: unknown, smsAvailable = false): { change?: Partial<Record<NotifyKey, Partial<ChannelSet>>>; error?: string } {
  const p = (b as any)?.prefs;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { error: 'Send the settings to change.' };
  const change: Partial<Record<NotifyKey, Partial<ChannelSet>>> = {};
  for (const [k, v] of Object.entries(p)) {
    if (!(NOTIFY_KEYS as string[]).includes(k)) return { error: 'One of the settings is not known.' };
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'Each setting says where to get it.' };
    const c: Partial<ChannelSet> = {};
    for (const [ch, on] of Object.entries(v as Record<string, unknown>)) {
      if (!(CHANNELS as readonly string[]).includes(ch)) return { error: 'One of the channels is not known.' };
      if (typeof on !== 'boolean') return { error: 'Each channel is on or off.' };
      if (ch === 'sms' && on && !smsAvailable) return { error: 'Text messages are not set up yet.' };
      c[ch as Channel] = on;
    }
    if (Object.keys(c).length) change[k as NotifyKey] = c;
  }
  if (!Object.keys(change).length) return { error: 'Send the settings to change.' };
  return { change };
}

export interface UserPrefsView { prefs: UserNotifyPrefs; saved: boolean; updatedAt: string | null }
/** One login's choices (defaults from its client's setting when never saved). */
export async function getUserPrefs(db: Db, userId: number, recs: string[]): Promise<UserPrefsView> {
  const base = defaultUserPrefs((await getPrefs(db, recs)).prefs);
  const r = (await db.query(`SELECT prefs, updated_at FROM client_user_notify_prefs WHERE user_id=$1`, [userId])).rows[0];
  return r ? { prefs: normalizeUserPrefs(r.prefs, base), saved: true, updatedAt: new Date(r.updated_at).toISOString() } : { prefs: base, saved: false, updatedAt: null };
}
/** Save a change for one login (its client's Workspace IDs group, main record first). */
export async function saveUserPrefs(db: Db, userId: number, recs: string[], change: Partial<Record<NotifyKey, Partial<ChannelSet>>>): Promise<UserPrefsView> {
  const now = await getUserPrefs(db, userId, recs);
  const merged = Object.fromEntries(NOTIFY_KEYS.map((k) => [k, { ...now.prefs[k], ...(change[k] ?? {}) }])) as UserNotifyPrefs;
  const r = (await db.query(
    `INSERT INTO client_user_notify_prefs (user_id, client_rec, recs, prefs) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (user_id) DO UPDATE SET client_rec = EXCLUDED.client_rec, recs = EXCLUDED.recs, prefs = EXCLUDED.prefs, updated_at = now()
     RETURNING updated_at`, [userId, recs[0], recs, JSON.stringify(merged)])).rows[0];
  return { prefs: merged, saved: true, updatedAt: new Date(r.updated_at).toISOString() };
}

/**
 * Whether the client's shared Slack channel gets this type: yes when any login of the client wants it there (a login that
 * never saved follows the client's setting); with no login at all, the client's setting. `recs` = the client's records.
 */
export async function slackWanted(db: Db, recs: string[], key: NotifyKey): Promise<boolean> {
  const ids = recs.filter((r) => REC.test(r));
  const client = (await getPrefs(db, ids)).prefs;
  if (!ids.length) return client[key];
  const saved = (await db.query(`SELECT p.user_id, p.recs, p.prefs FROM client_user_notify_prefs p JOIN hq_users u ON u.id = p.user_id
    WHERE u.role = 'client' AND NOT u.disabled AND NOT u.pending AND (p.recs && $1::text[] OR p.client_rec = ANY($1::text[]))`, [ids])).rows;
  const all = [...new Set([...ids, ...saved.flatMap((r) => (r.recs ?? []) as string[])])];
  const logins = (await db.query(`SELECT id FROM hq_users WHERE role = 'client' AND NOT disabled AND NOT pending AND client_rec = ANY($1::text[])`, [all])).rows.map((r) => Number(r.id));
  const savedIds = new Set(saved.map((r) => Number(r.user_id)));
  const base = defaultUserPrefs(client);
  if (saved.some((r) => normalizeUserPrefs(r.prefs, base)[key].slack)) return true;
  // A login that never saved follows the client's setting; no login at all = the client's setting.
  if (!logins.length || logins.some((id) => !savedIds.has(id))) return client[key];
  return false;
}

/** The channels this server and this client can use. Text: when the Twilio values are set on the server (clientText.ts). */
export function channelState(cfg: Pick<Config, 'smtpUser' | 'smtpPass' | 'clientNotifyEmailMin'> & Parameters<typeof textState>[0], group: AirtableRecord[]) {
  const slack = group.some((w) => !!channelIdOf(w.fields['Slack Channel']));
  const sms = textState(cfg).on;
  return [
    { key: 'sms' as const, label: CHANNEL_LABEL.sms, available: sms, note: sms ? 'To your mobile' : 'Text not set up yet' },
    { key: 'email' as const, label: CHANNEL_LABEL.email, available: smtpConfigured(cfg) && cfg.clientNotifyEmailMin > 0, note: smtpConfigured(cfg) && cfg.clientNotifyEmailMin > 0 ? '' : 'Not available yet' },
    { key: 'slack' as const, label: CHANNEL_LABEL.slack, available: slack, note: slack ? 'Your shared channel with us' : 'No Slack channel yet' },
  ];
}

/** What the portal's settings screen gets. `mobile` = this login's OWN number (never another login's). */
export function userPrefsBody(v: UserPrefsView, channels: ReturnType<typeof channelState>, canChange: boolean, email: string, mobile: string | null = null) {
  return {
    types: NOTIFY_TYPES.map((t) => ({ key: t.key, label: t.label, sub: t.sub, channels: v.prefs[t.key] })),
    channels, email, mobile: prettyMobile(mobile), saved: v.saved, updatedAt: v.updatedAt, canChange,
  };
}

/** The login's own saved mobile (client logins only). */
export async function ownMobile(db: Db, userId: number): Promise<string | null> {
  const r = (await db.query(`SELECT mobile FROM hq_users WHERE id=$1 AND role='client'`, [userId])).rows[0];
  return r?.mobile ? String(r.mobile) : null;
}

/** { mobile: "<number>" | "" | null } in a settings change: undefined = not sent, null = remove it. Pure. */
export function parseMobileChange(b: unknown, twilioFrom?: string): { mobile?: string | null; error?: string } {
  if (!b || typeof b !== 'object' || !('mobile' in (b as object))) return {};
  const raw = (b as any).mobile;
  if (raw === null || (typeof raw === 'string' && !raw.trim())) return { mobile: null };
  if (typeof raw !== 'string') return { error: 'Enter a US mobile number, like (555) 123-4567.' };
  const m = normalizeMobile(raw, twilioFrom);
  return m.error ? { error: m.error } : { mobile: m.mobile! };
}

type Out = { status: number; body: unknown };
/** GET / POST /hq/api/portal/notify-prefs: the session's own login, its own client only. */
export async function portalChannelPrefs(db: Db, cfg: Config, at: HqAirtable, user: HqUser, method: string, b: unknown, readOnly = false): Promise<Out> {
  if (user.role !== 'client' || !user.clientRec) return { status: 403, body: { error: 'The portal is for client logins.' } };
  const group = groupOf(await cachedWs(at), user.clientRec);
  if (!group) return { status: 404, body: { error: 'Your account is not linked to a client yet. Please contact your Dulcy team.' } };
  const recs = group.map((w) => w.id);
  const channels = channelState(cfg, group);
  if (method === 'GET') return { status: 200, body: userPrefsBody(await getUserPrefs(db, user.id, recs), channels, !readOnly, user.email, await ownMobile(db, user.id)) };
  if (method !== 'POST') return { status: 405, body: { error: 'method not allowed' } };
  if (readOnly) return { status: 403, body: { error: 'Read only: you are viewing this client\'s portal.' } };
  // Text (2026-12-01): the body may carry the login's own mobile number, with or without channel changes.
  const m = parseMobileChange(b, cfg.twilioFrom);
  if (m.error) return { status: 400, body: { error: m.error } };
  const onlyMobile = m.mobile !== undefined && (b as any)?.prefs === undefined;
  const p = onlyMobile ? { change: {} as Partial<Record<NotifyKey, Partial<ChannelSet>>>, error: undefined } : parseChannelChange(b, textState(cfg).on);
  if (p.error) return { status: 400, body: { error: p.error } };
  if (await tooMany(db, user)) return { status: 429, body: { error: 'Too many changes in an hour. Try again later.' } };
  if (m.mobile !== undefined) {
    const ok = ((await db.query(`UPDATE hq_users SET mobile=$2, updated_at=now() WHERE id=$1 AND role='client'`, [user.id, m.mobile])).rowCount ?? 0) > 0;
    if (!ok) return { status: 400, body: { error: 'Text messages go to client logins only.' } };
  }
  const v = Object.keys(p.change!).length ? await saveUserPrefs(db, user.id, recs, p.change!) : await getUserPrefs(db, user.id, recs);
  // Logged: which settings changed (the word "mobile", never the number).
  await logWrite(db, user, 'notify_channels', 'client_user_notify_prefs', recs[0], [...Object.keys(p.change!), ...(m.mobile !== undefined ? ['mobile'] : [])]);
  return { status: 200, body: { ok: true, ...userPrefsBody(v, channels, true, user.email, await ownMobile(db, user.id)) } };
}

// ---------- email delivery ----------
export interface NotifyMailDeps { db: Db; cfg: Config; at: Pick<HqAirtable, 'list' | 'get'>; mail: SmtpSend; now?: Date }
export interface Login { id: number; email: string; clientRec: string; prefs: UserNotifyPrefs; since: number }

/**
 * Client logins with `channel` on for at least one type (saved choices only: Email and Text are off by default).
 * Text: only logins with a saved mobile number (no number = no text).
 */
export async function channelLogins(db: Db, channel: 'email' | 'sms'): Promise<Login[]> {
  const rows = (await db.query(`SELECT u.id, u.email, u.client_rec, p.prefs, p.recs, p.updated_at FROM client_user_notify_prefs p JOIN hq_users u ON u.id = p.user_id
    WHERE u.role = 'client' AND NOT u.disabled AND NOT u.pending AND u.client_rec IS NOT NULL ${channel === 'sms' ? 'AND u.mobile IS NOT NULL' : ''}`)).rows;
  const out: Login[] = [];
  for (const r of rows) {
    const base = defaultUserPrefs((await getPrefs(db, (r.recs ?? []).length ? r.recs : [r.client_rec])).prefs);
    const prefs = normalizeUserPrefs(r.prefs, base);
    if (NOTIFY_KEYS.some((k) => prefs[k][channel])) out.push({ id: Number(r.id), email: String(r.email), clientRec: String(r.client_rec), prefs, since: new Date(r.updated_at).getTime() });
  }
  return out;
}

/** Claim one send (once per row, login and channel; a failed send is tried again up to 3 times). */
async function claim(db: Db, note: string, userId: number, channel: Channel): Promise<boolean> {
  const r = await db.query(`INSERT INTO client_note_sends (note_id, user_id, channel) VALUES ($1, $2, $3)
    ON CONFLICT (note_id, user_id, channel) DO UPDATE SET attempts = client_note_sends.attempts + 1, sent_at = now()
      WHERE NOT client_note_sends.ok AND client_note_sends.attempts < 3
    RETURNING attempts`, [note, userId, channel]);
  return r.rows.length > 0;
}
const settle = (db: Db, note: string, userId: number, channel: Channel, ok: boolean) =>
  db.query(`UPDATE client_note_sends SET ok = $4 WHERE note_id = $1 AND user_id = $2 AND channel = $3`, [note, userId, channel, ok]);

export const label = (k: NotifyKey) => NOTIFY_TYPES.find((t) => t.key === k)?.label ?? 'Update';
const footer = (k: NotifyKey, url: string) => `You get this email because you chose Email for "${label(k)}" in your client portal. Change it there: ${url}/#/account/notifications`;

/** The email for one notification row. Pure. */
export function noteEmail(x: { title: string; message: string; key: NotifyKey; path: string | null; portalUrl: string }): { subject: string; text: string } {
  const url = x.portalUrl.replace(/\/+$/, '');
  return {
    subject: x.title.replace(/\s+/g, ' ').slice(0, 150),
    text: [x.title, x.message.trim(), `Open it in your portal: ${url}/#/${x.path ?? 'account/notifications'}`, footer(x.key, url)].filter(Boolean).join('\n\n'),
  };
}

/** Eastern time parts for the summary slots (9 AM, 3 PM). Pure. */
export function etSlot(now: Date): { day: string; hour: number; minute: number } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
}
export const SUMMARY_HOURS = [9, 15];

export interface NoteHit { note: string; login: Login; key: NotifyKey; title: string; message: string; path: string | null }
/**
 * New Client Notifications rows (last 90 minutes), each matched to the logins of the ONE client it names that chose
 * `channel` for its type, and only rows created after the login last saved its choices. A row naming two clients is
 * nobody's; System / billing rows are never sent. `path` = the portal page the row opens (this client's own item).
 */
export async function newNoteHits(at: Pick<HqAirtable, 'list' | 'get'>, logins: Login[], channel: 'email' | 'sms'): Promise<NoteHit[]> {
  const hits: NoteHit[] = [];
  const o = owners(await cachedWs(at));
  const groupIdx = (rec: string) => o.byRec.get(rec);
  const rows = await at.list(T.notifications, `AND(NOT({Dismissed}),IS_AFTER({Created Time},DATEADD(NOW(),-90,'minutes')))`, [NOTE.title, NOTE.message, NOTE.client, NOTE.type, NOTE.created], 300);
  const mineCache = new Map<string, Awaited<ReturnType<typeof slice>>>();
  for (const r of rows) {
    const links = (Array.isArray(r.fields[NOTE.client]) ? r.fields[NOTE.client] as unknown[] : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x): x is string => typeof x === 'string');
    const gs = new Set(links.map(groupIdx));
    if (gs.size !== 1 || gs.has(undefined)) continue; // nobody's, or two clients'
    const g = [...gs][0]!;
    const groupRecs = new Set(o.groups[g].map((w) => w.id));
    const title = val(r.fields[NOTE.title]) || 'Update', type = val(r.fields[NOTE.type]);
    const key = noteKeyOf(type, title);
    if (!key) continue; // System / billing: the portal list and the existing automations only
    const created = Date.parse(val(r.fields[NOTE.created]) || r.createdTime || '');
    const who = logins.filter((l) => groupRecs.has(l.clientRec) && l.prefs[key][channel] && (!Number.isFinite(created) || created >= l.since));
    if (!who.length) continue;
    const main = o.groups[g][0].id;
    if (!mineCache.has(main)) { const src = await clientSource(at, main, ['emails', 'portalUsers', 'campaigns']).catch(() => null); mineCache.set(main, src ? slice(src, main) : null); }
    const mine = mineCache.get(main);
    const target = mine ? noteTarget(mine, type, title) : null;
    for (const l of who) hits.push({ note: r.id, login: l, key, title, message: val(r.fields[NOTE.message]), path: target?.path ?? null });
  }
  return hits;
}

/**
 * The daily summary slot (9 AM and 3 PM Eastern, the same times as the Slack summary): for each login that chose
 * `channel` for the summary, how many updates its client has (only logins with something new). Empty outside a slot.
 */
export async function summaryHits(at: Pick<HqAirtable, 'list' | 'get'>, logins: Login[], channel: 'email' | 'sms', now: Date): Promise<{ note: string; login: Login; n: number }[]> {
  const t = etSlot(now);
  if (!SUMMARY_HOURS.includes(t.hour) || t.minute >= 30) return [];
  const o = owners(await cachedWs(at));
  const out: { note: string; login: Login; n: number }[] = [];
  for (const l of logins.filter((x) => x.prefs.summary[channel])) {
    const g = o.byRec.get(l.clientRec);
    if (g === undefined) continue;
    const main = o.groups[g][0].id;
    const src = await clientSource(at, main, ['notifications']).catch(() => null);
    const n = src ? slice(src, main)?.notifications.length ?? 0 : 0;
    if (n) out.push({ note: `summary:${t.day}:${t.hour}`, login: l, n });
  }
  return out;
}

/**
 * One look: email every new Client Notifications row (last 90 minutes) to the logins of its client that chose Email for
 * its type, and the daily summary at 9 AM / 3 PM Eastern. Reads nothing when no login chose Email. Returns how many went.
 */
export async function deliverClientEmails(d: NotifyMailDeps): Promise<{ sent: number; failed: number }> {
  const out = { sent: 0, failed: 0 };
  const logins = await channelLogins(d.db, 'email');
  if (!logins.length) return out;
  const now = d.now ?? new Date();
  const portalUrl = d.cfg.portalPublicUrl;
  const send = async (note: string, l: Login, subject: string, text: string) => {
    if (!(await claim(d.db, note, l.id, 'email'))) return;
    try { await d.mail({ from: d.cfg.portalCodeSender, to: l.email, subject, text }); await settle(d.db, note, l.id, 'email', true); out.sent++; }
    catch (e) { await settle(d.db, note, l.id, 'email', false); out.failed++; console.error(JSON.stringify({ level: 'warn', message: 'client notification email not sent', note: note.slice(0, 40), err: safeReason(e, d.cfg) })); }
  };
  // 1) New rows (each to the logins of the ONE client it names).
  for (const h of await newNoteHits(d.at, logins, 'email')) {
    const m = noteEmail({ title: h.title, message: h.message, key: h.key, path: h.path, portalUrl });
    await send(h.note, h.login, m.subject, m.text);
  }
  // 2) The daily summary: only with something new.
  const url = portalUrl.replace(/\/+$/, '');
  for (const h of await summaryHits(d.at, logins, 'email', now)) {
    await send(h.note, h.login, `You have ${h.n} new update${h.n === 1 ? '' : 's'} in your client portal`,
      [`You have ${h.n} new update${h.n === 1 ? '' : 's'} in your client portal. Take a look when you get a moment.`, `Open your notifications: ${url}/#/account/notifications`, footer('summary', url)].join('\n\n'));
  }
  return out;
}

/** Look every `everyMs` (one look at a time). Off without SMTP or with CLIENT_NOTIFY_EMAIL_MIN=0. Returns a stop function. */
export function startClientEmails(db: Db, cfg: Config, at: Pick<HqAirtable, 'list' | 'get'>, smtp?: SmtpSend): () => void {
  if (!smtpConfigured(cfg) || cfg.clientNotifyEmailMin <= 0) return () => undefined;
  const mail = smtp ?? nodemailerSend(cfg);
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try { const r = await deliverClientEmails({ db, cfg, at, mail }); if (r.sent || r.failed) console.log(JSON.stringify({ level: 'info', message: 'client notification emails', ...r })); }
    catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'client notification emails: look failed', err: safeReason(e, cfg) })); }
    finally { busy = false; }
  };
  const h = setInterval(() => void tick(), cfg.clientNotifyEmailMin * 60_000);
  h.unref?.();
  return () => clearInterval(h);
}
