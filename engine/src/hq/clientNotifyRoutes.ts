// The routes of the client notification settings (clientNotifyPrefs.ts, 2026-11-30):
//   portal  GET/POST /hq/api/portal/notify-prefs      a client login: its own client only (from the session), may change
//   HQ      GET/POST /hq/api/clients/<rec>/notify-prefs  owner and members read; only the owner changes
// Every change is per client (all its logins share it) and is logged without values (hq_portal_writes for a client).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import { cachedPortalSource, groupOf } from './portal.js';
import { logWrite, tooMany } from './portalWrites.js';
import { WORKSPACES } from './inbox.js';
import { getPrefs, parsePrefsChange, prefsBody, savePrefs } from './clientNotifyPrefs.js';

type Out = { status: number; body: unknown };
const NOT_SET_UP: Out = { status: 404, body: { error: 'Your account is not linked to a client yet. Please contact your Dulcy team.' } };

/** GET / POST /hq/api/portal/notify-prefs for a client session. */
export async function portalNotifyPrefs(db: Db, cfg: Config, at: HqAirtable, user: HqUser, method: string, b: unknown): Promise<Out> {
  if (user.role !== 'client' || !user.clientRec) return { status: 403, body: { error: 'The portal is for client logins.' } };
  const group = groupOf((await cachedPortalSource(at)).ws, user.clientRec);
  if (!group) return NOT_SET_UP;
  const recs = group.map((w) => w.id);
  if (method === 'GET') return { status: 200, body: prefsBody(await getPrefs(db, recs), true) };
  if (method !== 'POST') return { status: 405, body: { error: 'method not allowed' } };
  const p = parsePrefsChange(b);
  if (p.error) return { status: 400, body: { error: p.error } };
  if (await tooMany(db, user)) return { status: 429, body: { error: 'Too many changes in an hour. Try again later.' } };
  const v = await savePrefs(db, cfg, at, group, p.change!, `${user.name || user.email} (portal)`);
  await logWrite(db, user, 'notify_prefs', WORKSPACES, recs[0], Object.keys(p.change!));
  return { status: 200, body: { ok: true, ...prefsBody(v, true) } };
}

/** GET / POST /hq/api/clients/<rec>/notify-prefs: the same settings on the client's HQ page. */
export async function hqNotifyPrefs(db: Db, cfg: Config, at: HqAirtable | undefined, user: HqUser, rec: string, method: string, b: unknown): Promise<Out> {
  if (user.role !== 'owner' && user.role !== 'member') return { status: 403, body: { error: 'not for this login' } };
  const owner = user.role === 'owner';
  const group = at ? groupOf((await cachedPortalSource(at)).ws, rec) : null;
  const recs = group ? group.map((w) => w.id) : [rec];
  if (method === 'GET') {
    const v = await getPrefs(db, recs);
    return { status: 200, body: { ...prefsBody(v, owner), updatedBy: v.updatedBy, airtable: v.airtable, field: cfg.clientNotifyPrefsField || null } };
  }
  if (method !== 'POST') return { status: 405, body: { error: 'method not allowed' } };
  if (!owner) return { status: 403, body: { error: 'Only the owner changes a client’s notification settings.' } };
  if (!group) return { status: 404, body: { error: 'no such client' } };
  const p = parsePrefsChange(b);
  if (p.error) return { status: 400, body: { error: p.error } };
  const v = await savePrefs(db, cfg, at, group, p.change!, `${user.name || user.email} (HQ)`);
  return { status: 200, body: { ok: true, ...prefsBody(v, true), updatedBy: v.updatedBy, airtable: v.airtable, field: cfg.clientNotifyPrefsField || null } };
}
