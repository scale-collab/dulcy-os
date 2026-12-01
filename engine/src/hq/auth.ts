// Dulcy HQ login: email + password (scrypt) and optional "Sign in with Google" for emails that are
// already HQ users. Sessions are random ids in a signed, httpOnly, Secure, SameSite=Strict cookie;
// only the id's sha256 is stored. Failed logins are rate limited per email and per address.
import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const N = 16384, R = 8, P = 1, LEN = 32;

export const SESSION_COOKIE = '__Host-hq_session';
export const OAUTH_COOKIE = '__Host-hq_oauth';
export const SESSION_DAYS = 30;
export const MAX_FAILS_PER_EMAIL = 5;
export const MAX_FAILS_PER_IP = 20;
export const FAIL_WINDOW_MIN = 15;

/**
 * role client (2026-11-26) = one client's portal login: clientRec is its Workspace IDs record. The
 * server's route guard (server.ts clientMayCall) lets it reach /hq/api/portal/* only.
 */
export interface HqUser {
  id: number; email: string; name: string; role: 'owner' | 'member' | 'client'; clientRec?: string;
  /** How this session was made (sessionUser only). Money needs 'google' when MONEY_REQUIRES_GOOGLE is on. */
  loginMethod?: LoginMethod;
}
export type LoginMethod = 'password' | 'google';
export const MIN_PASSWORD = 12;
const REC_RE = /^rec[A-Za-z0-9]{14}$/;

/** A database row → the signed-in user. A client row without a valid client record gets no user at all (fail closed). */
export function toUser(u: any): HqUser | null {
  if (!u) return null;
  const base = { id: Number(u.id), email: String(u.email), name: String(u.name || firstName(String(u.email))), ...(u.login_method === 'google' || u.login_method === 'password' ? { loginMethod: u.login_method as LoginMethod } : {}) };
  if (u.role === 'owner') return { ...base, role: 'owner' };
  if (u.role === 'client') return REC_RE.test(String(u.client_rec ?? '')) ? { ...base, role: 'client', clientRec: String(u.client_rec) } : null;
  return { ...base, role: 'member' };
}

/**
 * "View as member" (Alex, 2026-11-27): the owner sees HQ exactly as a member (Josh) does. The page
 * sends this header on every call; the server then handles that request with role member.
 * Downgrade only: only an owner can switch, only to member, and a member or client sending it
 * (any value) changes nothing. The server also refuses every write while viewing (read only).
 */
export const VIEW_HEADER = 'x-hq-view';
export function viewAs(user: HqUser, header: string | string[] | undefined, as?: Pick<HqUser, 'email' | 'name'> | null): { user: HqUser; viewing: boolean } {
  const want = String(Array.isArray(header) ? header[0] : header ?? '').trim().toLowerCase();
  // "member:<id>" (Josh 2026-12-01): the owner sees that member's own things (their PM tasks by Assignee), not his own.
  // The session stays the owner's (id unchanged); only the email and name the screens match on are the member's.
  if (user.role === 'owner' && (want === 'member' || /^member:\d{1,9}$/.test(want))) return { user: { ...user, role: 'member', ...(as ? { email: as.email, name: as.name } : {}) }, viewing: true };
  return { user, viewing: false };
}
/** The member id in a "member:<id>" view header (0 = none). Pure. */
export const viewAsId = (header: string | string[] | undefined): number => Number(/^member:(\d{1,9})$/i.exec(String(Array.isArray(header) ? header[0] : header ?? '').trim())?.[1] ?? 0);

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password.normalize('NFKC'), salt, LEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parts = String(stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    // Same work for an unknown user, so timing does not tell which emails exist.
    await scrypt(password.normalize('NFKC'), Buffer.alloc(16), LEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
    return false;
  }
  const [, n, r, p, salt, hash] = parts;
  const want = Buffer.from(hash, 'base64');
  const got = await scrypt(password.normalize('NFKC'), Buffer.from(salt, 'base64'), want.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return got.length === want.length && timingSafeEqual(got, want);
}

const mac = (secret: string, v: string) => createHmac('sha256', secret).update(v).digest('base64url');
export function signValue(secret: string, v: string): string { return `${v}.${mac(secret, v)}`; }
export function unsignValue(secret: string, signed: string | undefined): string | null {
  if (!signed) return null;
  const i = signed.lastIndexOf('.');
  if (i <= 0) return null;
  const v = signed.slice(0, i), sig = Buffer.from(signed.slice(i + 1)), want = Buffer.from(mac(secret, v));
  return sig.length === want.length && timingSafeEqual(sig, want) ? v : null;
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function cookie(name: string, value: string, maxAgeSec: number, sameSite: 'Strict' | 'Lax' = 'Strict'): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`;
}

/** A new session. method = how the person signed in ('google' only from the Google callback; everything else is 'password'). */
export async function createSession(db: Db, cfg: Pick<Config, 'hqSessionSecret'>, userId: number, method: LoginMethod = 'password'): Promise<string> {
  const id = randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO hq_sessions (id_hash, user_id, expires_at, login_method) VALUES ($1,$2, now() + make_interval(days => $3), $4)`, [sha(id), userId, SESSION_DAYS, method === 'google' ? 'google' : 'password']);
  await db.query(`DELETE FROM hq_sessions WHERE expires_at < now()`);
  await db.query(`UPDATE hq_users SET last_login_at=now() WHERE id=$1`, [userId]);
  return cookie(SESSION_COOKIE, signValue(cfg.hqSessionSecret!, id), SESSION_DAYS * 86_400);
}

export async function sessionUser(db: Db, cfg: Pick<Config, 'hqSessionSecret'>, cookieHeader: string | undefined): Promise<HqUser | null> {
  if (!cfg.hqSessionSecret) return null;
  const id = unsignValue(cfg.hqSessionSecret, parseCookies(cookieHeader)[SESSION_COOKIE]);
  if (!id) return null;
  const r = await db.query(
    `UPDATE hq_sessions s SET last_seen=now() FROM hq_users u
     WHERE s.id_hash=$1 AND s.expires_at > now() AND u.id = s.user_id AND NOT u.disabled AND NOT u.pending
     RETURNING u.id, u.email, u.name, u.role, u.client_rec, s.login_method`, [sha(id)]);
  return toUser(r.rows[0]);
}

export async function endSession(db: Db, cfg: Pick<Config, 'hqSessionSecret'>, cookieHeader: string | undefined): Promise<void> {
  if (!cfg.hqSessionSecret) return;
  const id = unsignValue(cfg.hqSessionSecret, parseCookies(cookieHeader)[SESSION_COOKIE]);
  if (id) await db.query(`DELETE FROM hq_sessions WHERE id_hash=$1`, [sha(id)]);
}

/** true when this email or address has had too many failed logins in the last 15 minutes. */
export async function loginBlocked(db: Db, email: string, ip: string): Promise<boolean> {
  const r = await db.query(
    `SELECT count(*) FILTER (WHERE email=$1)::int AS by_email, count(*) FILTER (WHERE ip=$2)::int AS by_ip
     FROM hq_login_attempts WHERE kind='login' AND NOT ok AND created_at > now() - make_interval(mins => $3)`, [email, ip, FAIL_WINDOW_MIN]);
  return r.rows[0].by_email >= MAX_FAILS_PER_EMAIL || r.rows[0].by_ip >= MAX_FAILS_PER_IP;
}

export async function recordLogin(db: Db, email: string, ip: string, ok: boolean): Promise<void> {
  await db.query(`INSERT INTO hq_login_attempts (email, ip, ok) VALUES ($1,$2,$3)`, [email, ip, ok]);
  await db.query(`DELETE FROM hq_login_attempts WHERE created_at < now() - interval '2 days'`);
}

export const normEmail = (e: unknown) => String(e ?? '').trim().toLowerCase();
export const firstName = (email: string) => { const n = email.split('@')[0].split(/[._-]/)[0]; return n ? n[0].toUpperCase() + n.slice(1) : email; };

/** A client portal request with the right password, before the owner links it (Alex, 2026-11-30). */
export const PORTAL_WAITING = "Your account is waiting for your Dulcy team to finish setting it up. You'll be told when it's ready.";

/** Email + password. Returns the user, or the reason (never says whether the email exists). */
export async function passwordLogin(db: Db, email: string, password: string, ip: string): Promise<{ user?: HqUser; error?: string; status: number }> {
  const e = normEmail(email);
  if (!e || !password || password.length > 500) return { error: 'Email and password, please.', status: 400 };
  if (await loginBlocked(db, e, ip)) return { error: `Too many tries. Wait ${FAIL_WINDOW_MIN} minutes and try again.`, status: 429 };
  const u = (await db.query(`SELECT id, email, name, role, client_rec, password_hash, disabled, pending, portal_signup FROM hq_users WHERE email=$1`, [e])).rows[0];
  // A client portal request not linked yet: its own (correct) password says it is waiting. A wrong
  // password gets the same answer as an unknown email, so nobody learns whether the email exists.
  const waiting = Boolean(u && u.pending && u.portal_signup);
  const ok = await verifyPassword(password, u && ((!u.disabled && !u.pending) || waiting) ? u.password_hash : null);
  await recordLogin(db, e, ip, ok);
  if (ok && waiting) return { error: PORTAL_WAITING, status: 403 };
  const user = ok ? toUser(u) : null;
  if (!user) return { error: 'That email and password do not match.', status: 401 };
  return { status: 200, user };
}

/** Create or update a login (CLI only). The password is hashed here and never logged. */
export async function upsertUser(db: Db, email: string, role: 'owner' | 'member', password: string | null, name?: string): Promise<{ created: boolean }> {
  const e = normEmail(email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error('not an email address');
  if (password !== null && password.length < 12) throw new Error('the password must be at least 12 characters');
  if (role !== 'owner' && role !== 'member') throw new Error('role must be owner or member');
  const hash = password === null ? null : await hashPassword(password);
  // A client login is never turned into an owner/member here (that would open all of HQ to a client).
  const r = await db.query(
    `INSERT INTO hq_users (email, name, role, password_hash) VALUES ($1,$2,$3,$4)
     ON CONFLICT (email) DO UPDATE SET role=EXCLUDED.role, name=COALESCE(NULLIF($2,''), hq_users.name),
       password_hash=COALESCE(EXCLUDED.password_hash, hq_users.password_hash), disabled=false, pending=false, updated_at=now()
     WHERE hq_users.role <> 'client'
     RETURNING (xmax = 0) AS created`, [e, name ?? firstName(e), role, hash]);
  if (!r.rows.length) throw new Error('that email is a client portal login: manage it on the HQ Users page');
  if (password !== null) await db.query(`DELETE FROM hq_sessions WHERE user_id=(SELECT id FROM hq_users WHERE email=$1)`, [e]);
  return { created: Boolean(r.rows[0]?.created) };
}

// ---------- Google sign-in (OpenID Connect, code flow) ----------
export const googleOn = (cfg: Pick<Config, 'hqGoogleClientId' | 'hqGoogleClientSecret'>) => Boolean(cfg.hqGoogleClientId && cfg.hqGoogleClientSecret);
export const googleRedirectUri = (cfg: Pick<Config, 'hqPublicUrl'>) => `${cfg.hqPublicUrl}/hq/api/auth/google/callback`;

/** The Google sign-in address and the short-lived state cookie (SameSite=Lax: Google's redirect back is a cross-site navigation). */
export function googleStart(cfg: Config, mode: 'login' | 'signup' = 'login', redirectUri = googleRedirectUri(cfg)): { location: string; setCookie: string } {
  const state = randomBytes(24).toString('base64url');
  const q = new URLSearchParams({ client_id: cfg.hqGoogleClientId!, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email', state, prompt: 'select_account' });
  return { location: `${cfg.hqGoogleAuthUrl}?${q}`, setCookie: cookie(OAUTH_COOKIE, signValue(cfg.hqSessionSecret!, `${state}:${Date.now()}:${mode}`), 600, 'Lax') };
}

/** The Google callback: check state, swap the code for the id token (server to Google over TLS), return the verified email. */
export async function googleFinish(cfg: Config, query: URLSearchParams, cookieHeader: string | undefined, fetchImpl: typeof fetch = fetch, redirectUri = googleRedirectUri(cfg)): Promise<{ email?: string; error?: string; mode: 'login' | 'signup' }> {
  const saved = unsignValue(cfg.hqSessionSecret!, parseCookies(cookieHeader)[OAUTH_COOKIE]);
  const [state, at, m] = String(saved ?? '').split(':');
  const mode = m === 'signup' ? 'signup' : 'login';
  const done = (r: { email?: string; error?: string }) => ({ ...r, mode }) as { email?: string; error?: string; mode: 'login' | 'signup' };
  if (!state || state !== query.get('state') || Date.now() - Number(at) > 600_000) return done({ error: 'Sign-in expired. Try again.' });
  const code = query.get('code');
  if (!code) return done({ error: 'Google sign-in was cancelled.' });
  let tok: any;
  try {
    const res = await fetchImpl(cfg.hqGoogleTokenUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: cfg.hqGoogleClientId!, client_secret: cfg.hqGoogleClientSecret!, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
      signal: AbortSignal.timeout(15_000),
    });
    tok = await res.json();
    if (!res.ok) return done({ error: 'Google did not accept the sign-in.' });
  } catch { return done({ error: 'Could not reach Google. Try again.' }); }
  let claims: any;
  try { claims = JSON.parse(Buffer.from(String(tok.id_token ?? '').split('.')[1] ?? '', 'base64url').toString('utf8')); } catch { return done({ error: 'Google sent an unreadable answer.' }); }
  const issOk = claims?.iss === 'https://accounts.google.com' || claims?.iss === 'accounts.google.com';
  if (!issOk || claims?.aud !== cfg.hqGoogleClientId || !(Number(claims?.exp) * 1000 > Date.now()) || claims?.email_verified !== true) return done({ error: 'Google sign-in could not be verified.' });
  return done({ email: normEmail(claims.email) });
}

// ---------- Money needs Google sign-in (MONEY_REQUIRES_GOOGLE, 2026-11-28) ----------
export const MONEY_GOOGLE_ERROR = 'sign in with Google to see money';
/**
 * Why this signed-in person may not see money right now, or null when they may.
 * 'google': the flag is on and this session was not made through Google sign-in.
 * 'google-off': the flag is on but Google sign-in is not set up on the server (fail closed: nobody sees money).
 * Only owners reach money at all; members keep their own 403s.
 */
export function moneyLock(cfg: Pick<Config, 'moneyRequiresGoogle' | 'hqGoogleClientId' | 'hqGoogleClientSecret'>, user: Pick<HqUser, 'loginMethod'>): 'google' | 'google-off' | null {
  if (!cfg.moneyRequiresGoogle) return null;
  if (!googleOn(cfg)) return 'google-off';
  return user.loginMethod === 'google' ? null : 'google';
}
/** The startup warning when the flag is on but Google sign-in is not set up (money stays locked). */
export function moneyGoogleWarning(cfg: Pick<Config, 'moneyRequiresGoogle' | 'hqGoogleClientId' | 'hqGoogleClientSecret'>): string | null {
  return cfg.moneyRequiresGoogle && !googleOn(cfg)
    ? 'MONEY_REQUIRES_GOOGLE is on but Google sign-in is not set up (HQ_GOOGLE_CLIENT_ID / HQ_GOOGLE_CLIENT_SECRET): every money page stays locked until it is.'
    : null;
}

export async function userByEmail(db: Db, email: string): Promise<HqUser | null> {
  const u = (await db.query(`SELECT id, email, name, role, client_rec FROM hq_users WHERE email=$1 AND NOT disabled AND NOT pending`, [normEmail(email)])).rows[0];
  return toUser(u);
}
