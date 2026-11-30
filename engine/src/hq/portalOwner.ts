// Alex's own login on the client portal (round 2, 2026-11-30: "I'm trying to sign up right now for alex@dulcy.io… who
// cares? I already had a password."). The HQ OWNER signs in on portal.dulcy.io with the same email and password (or
// Google) and lands in the portal as Dulcy's own client account: the active Workspace IDs group his email links to
// (identifyClient: a known contact, else the dulcy.io domain), else the active client named "Dulcy".
// "View as client" (owner only): the header x-portal-client = a client's opaque key opens that active client's portal
// READ ONLY (every write refused). Team members (role member) never get the portal (it shows money). Clients never:
// a client session ignores the header (server.ts only reads it for the owner).
import type { AirtableRecord } from '../providers/airtable.js';
import { val } from '../agents/emailsFields.js';
import { groupWorkspaces } from './clients.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import { cachedPortalSource, groupName, groupOf, opaque, KEY_RE } from './portal.js';
import { identifyClient } from './portalAutoLink.js';

export const PORTAL_CLIENT_HEADER = 'x-portal-client';
export const VIEW_READ_ONLY = 'Read only while you view another client. Switch back to Dulcy to make changes.';

export interface OwnerView {
  /** The session as the portal reads it: the owner's id, email and name, as a client of the picked group. */
  user: HqUser;
  /** The picked client's key; own = Dulcy's own account's key ('' when there is none). */
  current: string; own: string;
  readOnly: boolean;
  /** Every active client (for the picker), by name. */
  clients: { key: string; name: string }[];
}

const isActive = (g: AirtableRecord[]) => g.some((w) => val(w.fields.Status) === 'Active');
/** The active client groups, by name, with their keys (the main record's opaque key). Pure. */
export function activeClients(ws: AirtableRecord[]): { key: string; name: string; rec: string }[] {
  return groupWorkspaces(ws).filter(isActive).map((g) => ({ key: opaque(g[0].id), name: groupName(g), rec: g[0].id }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Dulcy's own account per owner email, kept 10 minutes (identifyClient reads Airtable). */
const ownCache = new Map<string, { at: number; rec: string }>();
export function _resetOwnerViewCache() { ownCache.clear(); }
async function ownRecOf(at: Pick<HqAirtable, 'list'>, ws: AirtableRecord[], email: string, now: number): Promise<string> {
  const c = ownCache.get(email);
  if (c && now - c.at < 10 * 60_000) return c.rec;
  const m = await identifyClient(at, email).catch(() => null);
  let g = m?.client ? groupOf(ws, m.client.id) : null;
  // Fallback: the active client named "Dulcy" (Dulcy's own Workspace IDs record).
  if (!g) g = groupWorkspaces(ws).filter(isActive).find((x) => /^dulcy$/i.test(groupName(x))) ?? null;
  const rec = g ? g[0].id : '';
  ownCache.set(email, { at: now, rec });
  return rec;
}

/**
 * The owner's portal view: Dulcy's own account, or (wantKey) another active client read only. Errors are plain
 * messages (404 = no such active client / no Dulcy account).
 */
export async function ownerPortalView(at: Pick<HqAirtable, 'list'>, owner: HqUser, wantKey: string, now = Date.now()): Promise<OwnerView | { status: number; error: string }> {
  if (owner.role !== 'owner') return { status: 403, error: 'The portal is for client logins.' };
  const ws = (await cachedPortalSource(at)).ws;
  const list = activeClients(ws);
  const ownRec = await ownRecOf(at, ws, owner.email, now);
  const own = ownRec ? opaque(ownRec) : '';
  const want = String(wantKey ?? '').trim();
  if (want && !KEY_RE.test(want)) return { status: 404, error: 'That client is not in the list.' };
  const pick = want ? list.find((c) => c.key === want) : list.find((c) => c.key === own) ?? (ownRec ? { key: own, name: groupName(groupOf(ws, ownRec) ?? []), rec: ownRec } : undefined);
  if (!pick) return { status: 404, error: want ? 'That client is not active (or not in the list).' : 'No Dulcy client account was found for your email.' };
  return {
    user: { id: owner.id, email: owner.email, name: owner.name, role: 'client', clientRec: pick.rec },
    current: pick.key, own, readOnly: pick.key !== own,
    clients: list.map(({ key, name }) => ({ key, name })),
  };
}
