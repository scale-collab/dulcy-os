// The routes of the client notification settings (clientNotifyPrefs.ts, 2026-11-30):
//   portal  GET/POST /hq/api/portal/notify-prefs      since 2026-12-01 per login and per channel: portalNotify.ts
//   HQ      GET/POST /hq/api/clients/<rec>/notify-prefs  owner and members read; only the owner changes
// The HQ setting is per client (its shared Slack channel; the default for a login that never chose) and logged without values.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import { cachedPortalSource, groupOf } from './portal.js';
import { getPrefs, parsePrefsChange, prefsBody, savePrefs } from './clientNotifyPrefs.js';

type Out = { status: number; body: unknown };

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
