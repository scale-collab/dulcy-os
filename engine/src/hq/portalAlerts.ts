// What waits on Alex from the client portal (2026-11-30), as To-do items (no phone push: Alex, "I don't
// want to review or approve anything"): a sign-up that could NOT link itself (portalAutoLink.ts: no
// match, two clients, inactive) and a client's "Forgot password" (HQ sends no email, so Alex sends the
// link). Each stays until handled (linked or denied; a new-password link made). Owner only.
//   "Pat from twentywest.com asked for a portal account — link to Twenty West Media"
//   "Pat (Twenty West Media) asked for a new portal password — send a link"
// The browser never learns any of this: the client's answer stays the same for every email.
import type { Db } from '../db/pool.js';
import type { HqAirtable } from './decisions.js';
import { firstName } from './auth.js';
import { pushText } from './push.js';
import { identifyClient } from './portalAutoLink.js';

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

const at0 = (x: unknown) => (x ? new Date(x as string).toISOString() : '');

/** What waits on the owner (To-do): open portal requests and open new-password asks, oldest first. */
export async function openPortalAsks(db: Db, at: Pick<HqAirtable, 'list'> | undefined): Promise<PortalAsk[]> {
  const [req, resets] = await Promise.all([
    // A request still waiting for its emailed code is not Alex's (it may never be finished); a proven one, or one
    // no code could be sent to (codes off or the send failed), is.
    db.query(`SELECT u.id, u.email, u.name, u.requested_at, u.created_at FROM hq_users u WHERE u.pending AND u.portal_signup
       AND (u.email_verified_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM hq_portal_codes c WHERE c.user_id=u.id AND c.purpose='verify' AND c.sent))
       ORDER BY COALESCE(u.requested_at, u.created_at), u.id LIMIT 50`),
    db.query(`SELECT DISTINCT ON (r.user_id) r.id, r.created_at, u.email, u.name, u.client_name FROM hq_portal_resets r JOIN hq_users u ON u.id=r.user_id
       WHERE r.handled_at IS NULL AND u.role='client' AND NOT u.disabled AND NOT u.pending ORDER BY r.user_id, r.created_at LIMIT 50`),
  ]);
  const out: PortalAsk[] = [];
  for (const u of req.rows) {
    // The same match the auto-link uses (contact, else company domain), shown as a suggestion for Alex.
    const s = at ? (await identifyClient(at, String(u.email)).catch(() => null))?.client ?? null : null;
    out.push({ kind: 'request', id: Number(u.id), name: String(u.name ?? ''), email: String(u.email), client: s?.name ?? null, at: at0(u.requested_at ?? u.created_at) });
  }
  for (const r of resets.rows) out.push({ kind: 'reset', id: Number(r.id), name: String(r.name ?? ''), email: String(r.email), client: String(r.client_name ?? '') || null, at: at0(r.created_at) });
  return out;
}
