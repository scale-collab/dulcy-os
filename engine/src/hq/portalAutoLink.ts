// A portal sign-up links ITSELF to its client (Alex, 2026-11-30: "I don't want to have to manually link
// them… I don't want to review or approve anything"). Only on the portal host (portal.dulcy.io).
//   1. The person: the sign-up email is a known contact of exactly one active client:
//        Airtable Portal Users (Email → Client), the Onboarding form's "Email address" (→ Workspace IDs),
//        Workspace IDs "Billing Email".
//   2. Else the company: the email's domain is the website domain of exactly one active client
//        (Onboarding "Website Link" / its "Domain" formula). Never free mail (gmail.com, outlook.com, …),
//        dulcy.io / dulcymedia.com link to Dulcy's own client account (2026-11-30), never sending domains (they are not read at all).
//   Anything else (no match, two clients, an inactive client, a contact match pointing at two clients)
//   is held: the person sees "waiting", and Alex gets one To-do item (portalAlerts.ts). No push.
// Client = the Workspace IDs group's main record (portal.ts groupOf), as every other client login.
import type { Db } from '../db/pool.js';
import type { HqAirtable } from './decisions.js';
import { val } from '../agents/emailsFields.js';
import { normEmail, toUser, type HqUser } from './auth.js';
import { logUserEvent } from './users.js';
import { cachedPortalSource, groupName, groupOf } from './portal.js';
import { portalUsers, upsertPortalUser, type PortalUsersSync } from './portalAccounts.js';
import { ONB_CLIENT, T } from './portalFields.js';
import { WORKSPACES } from './inbox.js';

const ONB = { email: 'fld0aNQPMhyEZRhn5', website: 'fld6EvR6lV0EnmVFK', domain: 'fldb25eU2V0Wv7kgt' } as const;
const WS_BILLING_EMAIL = 'fld2wJOvMqJjLEYVW';

/** Personal mailbox providers: a domain anyone can sign up with, so never proof of a company. */
export const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com', 'rocketmail.com', 'icloud.com', 'me.com', 'mac.com',
  'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.net', 'gmx.de', 'web.de', 'zoho.com', 'zohomail.com', 'mail.com', 'yandex.com', 'yandex.ru', 'hey.com',
  'fastmail.com', 'tutanota.com', 'tuta.io', 'comcast.net', 'att.net', 'verizon.net', 'sbcglobal.net', 'cox.net', 'charter.net', 'qq.com', '163.com', '126.com',
  'yahoo.co.uk', 'hotmail.co.uk', 'live.co.uk', 'btinternet.com', 'outlook.co.uk', 'yahoo.ca', 'hotmail.ca', 'yahoo.com.au', 'bigpond.com', 'orange.fr', 'free.fr', 'laposte.net',
]);
/** Dulcy's own domains: a team email is never auto-linked to a client (staff sign in at HQ). */
export const STAFF_DOMAINS = new Set(['dulcy.io', 'dulcymedia.com']);
const isFree = (d: string) => FREE_MAIL.has(d) || /^(?:yahoo|hotmail|outlook|live|gmx|aol)\.[a-z.]+$/.test(d);

/** "acme.com" from "https://www.Acme.com/about" or "acme.com". '' when it is not a domain. Pure. */
export function siteDomain(x: unknown): string {
  const s = String(x ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#:].*$/, '');
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(s) ? s : '';
}
export const emailDomainOf = (email: string) => siteDomain(normEmail(email).split('@')[1] ?? '');

export type LinkMatch = { client: { id: string; name: string }; how: 'contact' | 'domain' } | { client: null; why: 'none' | 'ambiguous' | 'inactive' | 'staff' };

let onbCache: { at: number; data: Promise<{ email: string; domain: string; clients: string[] }[]> } | null = null;
export function _resetAutoLinkCache() { onbCache = null; }
function onboardingRows(at: Pick<HqAirtable, 'list'>, now = Date.now()) {
  if (onbCache && now - onbCache.at < 60_000) return onbCache.data;
  const data = at.list(T.onboarding, '', [ONB.email, ONB.website, ONB.domain, ONB_CLIENT], 1000).then((rows) => rows.map((r) => ({
    email: normEmail(val(r.fields[ONB.email])),
    domain: siteDomain(val(r.fields[ONB.domain])) || siteDomain(val(r.fields[ONB.website])),
    clients: (Array.isArray(r.fields[ONB_CLIENT]) ? r.fields[ONB_CLIENT] as unknown[] : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x): x is string => typeof x === 'string'),
  })));
  onbCache = { at: now, data };
  data.catch(() => { if (onbCache?.data === data) onbCache = null; });
  return data;
}

/** Who this email is: one active client by contact, else by company domain, else why not. Reads Airtable only. */
export async function identifyClient(at: Pick<HqAirtable, 'list'>, email: string): Promise<LinkMatch> {
  const e = normEmail(email);
  const domain = emailDomainOf(e);
  if (!e || !domain) return { client: null, why: 'none' };
  // Dulcy's own people (dulcy.io / dulcymedia.com) link to Dulcy's own client account like any other client
  // (Alex 2026-11-30: "why wouldn't dulcy.io go to Dulcy then?"). Staff still sign in to HQ with their HQ login.
  const [ws, pu, onb] = await Promise.all([cachedPortalSource(at).then((s) => s.ws), portalUsers(at), onboardingRows(at)]);
  // Billing Email is not in the portal's cached Workspace IDs read (it never goes to a client): one small read here.
  const billing = await at.list(WORKSPACES, `{Billing Email}!=''`, [WS_BILLING_EMAIL], 300).catch(() => []);
  const groupsOf = (recs: string[]) => {
    const m = new Map<string, NonNullable<ReturnType<typeof groupOf>>>();
    for (const r of recs) { const g = groupOf(ws, r); if (g) m.set(g[0].id, g); }
    return [...m.values()];
  };
  const decide = (recs: string[], how: 'contact' | 'domain'): LinkMatch | null => {
    const groups = groupsOf(recs);
    if (!groups.length) return null;
    const active = groups.filter((g) => g.some((w) => val(w.fields.Status) === 'Active'));
    if (groups.length > 1) return { client: null, why: 'ambiguous' }; // two clients know this person or domain: never guess
    if (!active.length) return { client: null, why: 'inactive' };
    return { client: { id: active[0][0].id, name: groupName(active[0]) }, how };
  };
  // 1. The person.
  const contactRecs = [
    ...pu.filter((r) => r.email === e).flatMap((r) => r.clients),
    ...onb.filter((r) => r.email === e).flatMap((r) => r.clients),
    ...billing.filter((r) => normEmail(val(r.fields[WS_BILLING_EMAIL])) === e).map((r) => r.id),
  ];
  const byContact = decide(contactRecs, 'contact');
  if (byContact) return byContact;
  // 2. The company (never free mail).
  if (isFree(domain)) return { client: null, why: 'none' };
  const dom = STAFF_DOMAINS.has(domain) ? 'dulcy.io' : domain;
  const domainRecs = onb.filter((r) => r.domain && r.domain === dom).flatMap((r) => r.clients);
  return decide(domainRecs, 'domain') ?? { client: null, why: 'none' };
}

/**
 * A pending client portal request → that client's login when identifyClient finds exactly one active
 * client; also adds the person to Airtable Portal Users (the campaign-review email list). Returns the
 * user to sign in, or null (held: waiting, one To-do item for Alex).
 */
export async function autoLinkPortalRequest(db: Db, at: Pick<HqAirtable, 'list' | 'create' | 'update'> | undefined, requestId: number): Promise<{ user: HqUser; portalUsers: PortalUsersSync } | null> {
  if (!at) return null;
  // Only a proven email (an emailed code or Google, portalVerify.ts): typing someone's address is never enough.
  const u = (await db.query(`SELECT id, email, name FROM hq_users WHERE id=$1 AND pending AND portal_signup AND email_verified_at IS NOT NULL`, [requestId])).rows[0];
  if (!u) return null;
  const m = await identifyClient(at, String(u.email)).catch(() => ({ client: null, why: 'none' } as LinkMatch));
  if (!m.client) return null;
  const r = await db.query(`UPDATE hq_users SET role='client', client_rec=$2, client_name=$3, pending=false, disabled=false, portal_signup=false, updated_at=now()
      WHERE id=$1 AND pending AND portal_signup RETURNING id, email, name, role, client_rec`, [u.id, m.client.id, m.client.name]);
  const user = toUser(r.rows[0]);
  if (!user) return null;
  await logUserEvent(db, String(u.email), 'auto-link', String(u.email), `client for ${m.client.name} (${m.how === 'contact' ? 'known contact' : `company domain ${emailDomainOf(String(u.email))}`})`);
  const portalUsers = await upsertPortalUser(at, { email: String(u.email), name: String(u.name ?? ''), clientRec: m.client.id });
  return { user, portalUsers };
}
