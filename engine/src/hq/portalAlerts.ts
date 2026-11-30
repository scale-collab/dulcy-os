// Alex is told about client portal asks (2026-11-30): a new portal account request and a client's
// "Forgot password" each give the owner ONE phone push (the usual push rules: one per minute, 60 a day,
// each kind can be switched off; never twice for the same request) and a To-do item that stays until
// it is handled (linked or denied; a new-password link made). Owner only: members never see them.
//   "Pat from twentywest.com asked for a portal account — link to Twenty West Media"
//   "Pat (Twenty West Media) asked for a new portal password — send a link"
// The browser never learns any of this: the client's answer stays the same for every email.
import type { Db } from '../db/pool.js';
import type { HqAirtable } from './decisions.js';
import { firstName } from './auth.js';
import { notifySafe, pushText } from './push.js';
import { suggestedClient } from './portalAccounts.js';

export interface PortalAsk {
  kind: 'request' | 'reset';
  /** request: the hq_users id; reset: the hq_portal_resets id. */
  id: number;
  name: string; email: string;
  /** request: the client Airtable Portal Users suggests (or null); reset: the client the login is for. */
  client: string | null;
  at: string;
}

/** "twentywest.com" from "pat@twentywest.com". Pure. */
export const emailDomain = (email: string) => String(email ?? '').split('@')[1]?.trim().toLowerCase() || 'an unknown domain';

/** The one line for a request or a reset ask (push body and To-do title). Pure. */
export function portalAskText(a: Pick<PortalAsk, 'kind' | 'name' | 'email' | 'client'>): string {
  const name = pushText(a.name, 60) || firstName(a.email);
  if (a.kind === 'reset') return `${name}${a.client ? ` (${pushText(a.client, 60)})` : ''} asked for a new portal password — send a link`;
  return `${name} from ${emailDomain(a.email)} asked for a portal account — ${a.client ? `link to ${pushText(a.client, 60)}` : 'no match in Airtable Portal Users: check who they are'}`;
}

type Kick = () => void;
const at0 = (x: unknown) => (x ? new Date(x as string).toISOString() : '');

/** A new portal request (sign-up or Google): one push to the owner. Never throws. */
export async function alertPortalRequest(db: Db, at: Pick<HqAirtable, 'list'> | undefined, requestId: number, kick?: Kick): Promise<number> {
  try {
    const u = (await db.query(`SELECT id, email, name FROM hq_users WHERE id=$1 AND pending AND portal_signup`, [requestId])).rows[0];
    if (!u) return 0;
    const s = at ? await suggestedClient(at, String(u.email)).catch(() => null) : null;
    const n = await notifySafe(db, { type: 'agent', audience: 'owner', title: 'Portal account request', body: portalAskText({ kind: 'request', name: String(u.name ?? ''), email: String(u.email), client: s?.name ?? null }), url: 'users', dedupeKey: `portal-request:${u.id}` });
    if (n) kick?.();
    return n;
  } catch { return 0; }
}

/** A client's "Forgot password" (a new ask only): one push to the owner. Never throws. */
export async function alertPortalReset(db: Db, resetId: number, kick?: Kick): Promise<number> {
  try {
    const r = (await db.query(`SELECT r.id, u.email, u.name, u.client_name FROM hq_portal_resets r JOIN hq_users u ON u.id=r.user_id WHERE r.id=$1 AND r.handled_at IS NULL`, [resetId])).rows[0];
    if (!r) return 0;
    const n = await notifySafe(db, { type: 'agent', audience: 'owner', title: 'Portal password request', body: portalAskText({ kind: 'reset', name: String(r.name ?? ''), email: String(r.email), client: String(r.client_name ?? '') || null }), url: 'users', dedupeKey: `portal-reset:${r.id}` });
    if (n) kick?.();
    return n;
  } catch { return 0; }
}

/** What waits on the owner (To-do): open portal requests and open new-password asks, oldest first. */
export async function openPortalAsks(db: Db, at: Pick<HqAirtable, 'list'> | undefined): Promise<PortalAsk[]> {
  const [req, resets] = await Promise.all([
    db.query(`SELECT id, email, name, requested_at, created_at FROM hq_users WHERE pending AND portal_signup ORDER BY COALESCE(requested_at, created_at), id LIMIT 50`),
    db.query(`SELECT DISTINCT ON (r.user_id) r.id, r.created_at, u.email, u.name, u.client_name FROM hq_portal_resets r JOIN hq_users u ON u.id=r.user_id
       WHERE r.handled_at IS NULL AND u.role='client' AND NOT u.disabled AND NOT u.pending ORDER BY r.user_id, r.created_at LIMIT 50`),
  ]);
  const out: PortalAsk[] = [];
  for (const u of req.rows) {
    const s = at ? await suggestedClient(at, String(u.email)).catch(() => null) : null;
    out.push({ kind: 'request', id: Number(u.id), name: String(u.name ?? ''), email: String(u.email), client: s?.name ?? null, at: at0(u.requested_at ?? u.created_at) });
  }
  for (const r of resets.rows) out.push({ kind: 'reset', id: Number(r.id), name: String(r.name ?? ''), email: String(r.email), client: String(r.client_name ?? '') || null, at: at0(r.created_at) });
  return out;
}
