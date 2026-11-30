// Portal email codes (2026-11-30): nobody gets a client's portal by typing an email they do not own.
//   - Portal sign-up (password): the account stays pending until the 6-digit code emailed to that address
//     is entered. Only then does it try to link itself (portalAutoLink.ts). Google sign-in proves the email.
//   - "Forgot password": a code to that address, then a new password (Alex no longer sends links by hand).
//   - Codes go out through Close, from Dulcy's connected mailbox (CloseClient.sendEmail), filed on ONE fixed
//     Close lead (CLOSE_PORTAL_LEAD_ID), so no lead or contact is made per sign-up.
//   - Limits: a code works 10 minutes and 5 tries; a new code ends the older one; at most 4 codes per
//     address per hour (the first + 3 resends) and 20 per network address per 15 minutes; wrong codes count
//     against the address and the network address like failed logins.
//   - No Close (or a send that fails): nothing is auto-linked. The sign-up is held for Alex (To-do), and
//     "Forgot password" goes to Alex as before.
// Only the code's sha256 is kept; the code itself is never logged or returned.
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { createCloseClient } from '../providers/close.js';
import { FAIL_WINDOW_MIN, MAX_FAILS_PER_IP, MIN_PASSWORD, hashPassword, normEmail, toUser, type HqUser } from './auth.js';
import { logUserEvent } from './users.js';

export const CODE_MINUTES = 10;
export const CODE_TRIES = 5;
export const CODES_PER_HOUR = 4;
export type CodePurpose = 'verify' | 'reset';
/** Sends one plain email; true when it went out. */
export type CodeMailer = (to: string, subject: string, text: string) => Promise<boolean>;

/** The Close mailer, or null when codes are off on this server (no Close key or no CLOSE_PORTAL_LEAD_ID). */
export function closeCodeMailer(cfg: Pick<Config, 'closeApiKey' | 'portalCodeLeadId' | 'portalCodeSender'>, fetchImpl?: typeof fetch): CodeMailer | null {
  const close = cfg.portalCodeLeadId ? createCloseClient(cfg.closeApiKey, fetchImpl ?? fetch) : null;
  if (!close) return null;
  return async (to, subject, text) => {
    try { return Boolean((await close.sendEmail({ leadId: cfg.portalCodeLeadId, sender: cfg.portalCodeSender, to, subject, text })).id); } catch (e) {
      console.error(JSON.stringify({ level: 'warn', message: 'portal code email not sent', err: String((e as Error).message ?? e).slice(0, 200) }));
      return false;
    }
  };
}

const hashCode = (userId: number, code: string) => createHash('sha256').update(`portal-code:${userId}:${code}`).digest('hex');
/** The email for a code. Pure. */
export function codeEmail(purpose: CodePurpose, code: string): { subject: string; text: string } {
  return purpose === 'reset'
    ? { subject: `Your Dulcy portal code: ${code}`, text: `Your code to set a new password for your Dulcy portal is ${code}.\n\nIt works for ${CODE_MINUTES} minutes. If you did not ask for it, ignore this email.\n\nDulcy` }
    : { subject: `Your Dulcy portal code: ${code}`, text: `Your Dulcy portal code is ${code}.\n\nEnter it on portal.dulcy.io to finish creating your account. It works for ${CODE_MINUTES} minutes. If you did not ask for it, ignore this email.\n\nDulcy` };
}

/**
 * Make and send a code for one login. 'sent' | 'limited' (too many for this address or network) |
 * 'failed' (the mailer said no) | 'off' (no mailer). Never throws for a send problem.
 */
export async function sendCode(db: Db, mailer: CodeMailer | null, userId: number, email: string, purpose: CodePurpose, ip: string): Promise<'sent' | 'limited' | 'failed' | 'off'> {
  if (!mailer) return 'off';
  const lim = (await db.query(
    `SELECT (SELECT count(*)::int FROM hq_portal_codes WHERE user_id=$1 AND purpose=$2 AND created_at > now() - interval '1 hour') AS mine,
            (SELECT count(*)::int FROM hq_login_attempts WHERE kind='code' AND ip=$3 AND created_at > now() - make_interval(mins => $4)) AS by_ip`,
    [userId, purpose, ip, FAIL_WINDOW_MIN])).rows[0];
  if (lim.mine >= CODES_PER_HOUR || lim.by_ip >= MAX_FAILS_PER_IP) return 'limited';
  await db.query(`INSERT INTO hq_login_attempts (email, ip, ok, kind) VALUES ($1,$2,false,'code')`, [normEmail(email), ip]);
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await db.query(`UPDATE hq_portal_codes SET used_at=now() WHERE user_id=$1 AND purpose=$2 AND used_at IS NULL`, [userId, purpose]); // an older code stops working
  const id = (await db.query(`INSERT INTO hq_portal_codes (user_id, purpose, code_hash, expires_at) VALUES ($1,$2,$3, now() + make_interval(mins => $4)) RETURNING id`,
    [userId, purpose, hashCode(userId, code), CODE_MINUTES])).rows[0].id;
  const m = codeEmail(purpose, code);
  const ok = await mailer(normEmail(email), m.subject, m.text).catch(() => false);
  if (ok) await db.query(`UPDATE hq_portal_codes SET sent=true WHERE id=$1`, [id]);
  else await db.query(`UPDATE hq_portal_codes SET used_at=now() WHERE id=$1`, [id]);
  return ok ? 'sent' : 'failed';
}

/** Too many wrong codes from this network address or for this email lately. */
async function codeBlocked(db: Db, email: string, ip: string): Promise<boolean> {
  const r = await db.query(`SELECT count(*) FILTER (WHERE email=$1)::int AS e, count(*) FILTER (WHERE ip=$2)::int AS i FROM hq_login_attempts
     WHERE kind='verify' AND NOT ok AND created_at > now() - make_interval(mins => $3)`, [email, ip, FAIL_WINDOW_MIN]);
  return r.rows[0].e >= CODE_TRIES * 2 || r.rows[0].i >= MAX_FAILS_PER_IP;
}

const NOT_RIGHT = 'That code is not right. Check the email, or send a new code.';
const EXPIRED = 'That code has expired or was used. Send a new code.';
/** Check a code for this email and purpose. On success the code is used up and the login id is returned. */
export async function checkCode(db: Db, emailIn: string, code: string, purpose: CodePurpose, ip: string): Promise<{ userId?: number; error?: string; status: number }> {
  const email = normEmail(emailIn);
  if (!email || !/^\d{6}$/.test(String(code ?? '').trim())) return { error: 'Enter the 6-digit code from the email.', status: 400 };
  if (await codeBlocked(db, email, ip)) return { error: `Too many tries. Wait ${FAIL_WINDOW_MIN} minutes and try again.`, status: 429 };
  const fail = async (error: string) => { await db.query(`INSERT INTO hq_login_attempts (email, ip, ok, kind) VALUES ($1,$2,false,'verify')`, [email, ip]); return { error, status: 400 }; };
  const where = purpose === 'verify' ? `u.pending AND u.portal_signup AND u.email_verified_at IS NULL` : `u.role='client' AND NOT u.disabled AND NOT u.pending`;
  const c = (await db.query(`SELECT c.id, c.user_id, c.code_hash, c.tries, c.expires_at > now() AS live FROM hq_portal_codes c JOIN hq_users u ON u.id=c.user_id
      WHERE u.email=$1 AND c.purpose=$2 AND c.used_at IS NULL AND c.sent AND ${where} ORDER BY c.id DESC LIMIT 1`, [email, purpose])).rows[0];
  if (!c) return fail(EXPIRED);
  if (!c.live || c.tries >= CODE_TRIES) { await db.query(`UPDATE hq_portal_codes SET used_at=now() WHERE id=$1`, [c.id]); return fail(EXPIRED); }
  const want = Buffer.from(String(c.code_hash), 'hex'), got = Buffer.from(hashCode(Number(c.user_id), String(code).trim()), 'hex');
  if (!(want.length === got.length && timingSafeEqual(want, got))) {
    await db.query(`UPDATE hq_portal_codes SET tries=tries+1, used_at=CASE WHEN tries+1 >= $2 THEN now() ELSE used_at END WHERE id=$1`, [c.id, CODE_TRIES]);
    return fail(NOT_RIGHT);
  }
  const used = await db.query(`UPDATE hq_portal_codes SET used_at=now() WHERE id=$1 AND used_at IS NULL RETURNING user_id`, [c.id]);
  if (!used.rows.length) return fail(EXPIRED);
  await db.query(`INSERT INTO hq_login_attempts (email, ip, ok, kind) VALUES ($1,$2,true,'verify')`, [email, ip]);
  return { userId: Number(c.user_id), status: 200 };
}

/** A sign-up's code was right: the email is proven. */
export async function markVerified(db: Db, userId: number, how: string): Promise<void> {
  const r = await db.query(`UPDATE hq_users SET email_verified_at=COALESCE(email_verified_at, now()), updated_at=now() WHERE id=$1 RETURNING email`, [userId]);
  if (r.rows[0]) await logUserEvent(db, String(r.rows[0].email), 'email verified', String(r.rows[0].email), how);
}

/** "Forgot password" with a code: a new password, every session ended, the open ask handled. Returns the user to sign in. */
export async function resetWithCode(db: Db, b: any, ip: string): Promise<{ status: number; error?: string; user?: HqUser }> {
  const pw = String(b?.password ?? ''), again = String(b?.password2 ?? '');
  if (pw.length < MIN_PASSWORD || pw.length > 500) return { status: 400, error: `The password needs at least ${MIN_PASSWORD} characters.` };
  if (pw !== again) return { status: 400, error: 'The two passwords are not the same.' };
  const c = await checkCode(db, String(b?.email ?? ''), String(b?.code ?? ''), 'reset', ip);
  if (!c.userId) return { status: c.status, error: c.error };
  // The code proved the email too.
  await db.query(`UPDATE hq_users SET password_hash=$2, email_verified_at=COALESCE(email_verified_at, now()), updated_at=now() WHERE id=$1`, [c.userId, await hashPassword(pw)]);
  await db.query(`DELETE FROM hq_sessions WHERE user_id=$1`, [c.userId]);
  await db.query(`UPDATE hq_portal_resets SET handled_at=now() WHERE user_id=$1 AND handled_at IS NULL`, [c.userId]);
  const u = (await db.query(`SELECT id, email, name, role, client_rec FROM hq_users WHERE id=$1`, [c.userId])).rows[0];
  await logUserEvent(db, String(u.email), 'password set', String(u.email), 'with an emailed code');
  const user = toUser(u);
  return user ? { status: 200, user } : { status: 400, error: 'This login cannot be used.' };
}

/** Credentials (Access & logins) only for a login whose email is proven; each view is logged. */
export async function accessAllowed(db: Db, user: HqUser, ip: string): Promise<boolean> {
  const ok = Boolean((await db.query(`SELECT email_verified_at IS NOT NULL AS v FROM hq_users WHERE id=$1 AND role='client'`, [user.id])).rows[0]?.v);
  await db.query(`INSERT INTO hq_portal_views (user_id, user_email, client_rec, what, ip) VALUES ($1,$2,$3,$4,$5)`, [user.id, user.email, user.clientRec ?? '', ok ? 'access' : 'access refused: email not verified', ip.slice(0, 64)]);
  return ok;
}
