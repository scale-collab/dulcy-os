// Client notification texts (Alex 2026-12-01: "it doesnt need to be locked im not sure why it is. we can use that
// number to text them that is fine"). A separate, narrow path next to Alex's urgent calls (urgentCalls.ts, unchanged:
// calls and its texts still go only to URGENT_CALL_TO):
// - TEXTS ONLY: nothing here can place a call (no call method exists on this path).
// - Only to a client login's OWN saved mobile number (hq_users.mobile, US, validated), looked up here by the login's id:
//   the caller never passes a number, so a prospect's number (or any number in a notification) can never be texted.
// - Only for the notification types that login set to Text (portal → Account → Notifications); default off for every login.
// - Once per notification, login and channel (client_note_sends, the same bookkeeping as the Email channel); no retries:
//   a failed text is not tried again. At most 20 texts per login in any 24 hours.
// - "Dulcy: <type>", "• <title>", "Open: <portal link>" (smsFormat.ts), plus "Reply STOP to opt out" on the first text to a number.
// - STOP: Twilio's inbound webhook POST /twilio/sms (Twilio's signature checked, like the call routes) turns Text off for
//   every login with that number. Twilio itself also blocks texts to a number that replied STOP (error 21610): such a
//   failure turns Text off for that login too.
// - Phone numbers are never logged, never in another client's API answer, never committed.
import http from 'node:http';
import { createHmac } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import { NOTIFY_TYPES, type NotifyKey } from './clientNotifyPrefs.js';
import { channelLogins, newNoteHits, summaryHits, type Login } from './portalNotify.js';
import { isStop, normalizeMobile, textBody, textState, TEXT_LIMITS } from './clientText.js';
import { readForm, same, scrub, twilioRequest, twilioSignature } from './urgentCalls.js';

export class TextRefused extends Error {}
const typeLabel = (k: NotifyKey) => NOTIFY_TYPES.find((t) => t.key === k)?.label ?? 'Update';
/** A keyed hash of a number (the "already texted once" list keeps no number). */
export const numHash = (cfg: Pick<Config, 'engineSecret'>, mobile: string) => createHmac('sha256', `client-sms:${cfg.engineSecret ?? ''}`).update(mobile).digest('hex');

export interface ClientTexter {
  /** Text one client login at its own saved mobile. Refuses anything else. `text(first)` builds the message. */
  sendToLogin(userId: number, text: (first: boolean) => string): Promise<{ sid: string }>;
}
/** The only way a client text is sent: by login id, to that login's own saved number (client, active, valid US mobile). */
export function createClientTexter(db: Db, cfg: Config, fetchImpl: typeof fetch = fetch): ClientTexter {
  const req = twilioRequest(cfg, fetchImpl);
  return {
    async sendToLogin(userId, text) {
      if (!textState(cfg).on) throw new TextRefused('refused: client texts are not set up on the server');
      const r = (await db.query(`SELECT mobile FROM hq_users WHERE id=$1 AND role='client' AND NOT disabled AND NOT pending AND client_rec IS NOT NULL AND mobile IS NOT NULL`, [userId])).rows[0];
      const to = r ? normalizeMobile(r.mobile, cfg.twilioFrom).mobile : undefined;
      if (!to || to !== r.mobile) throw new TextRefused('refused: client texts only go to a client login\'s own saved mobile');
      const h = numHash(cfg, to);
      const first = !(await db.query(`SELECT 1 FROM client_sms_numbers WHERE num_hash=$1`, [h])).rows.length;
      const body = text(first).slice(0, TEXT_LIMITS.maxChars);
      const j = await req('POST', '/Messages.json', new URLSearchParams({ To: to, From: cfg.twilioFrom ?? '', Body: body }));
      await db.query(`INSERT INTO client_sms_numbers (num_hash) VALUES ($1) ON CONFLICT DO NOTHING`, [h]);
      return { sid: String(j.sid ?? '') };
    },
  };
}

/** Turn Text off (every type) for these logins. Other channels and choices stay as they are. */
export async function textOff(db: Db, userIds: number[]): Promise<number> {
  if (!userIds.length) return 0;
  const r = await db.query(
    `UPDATE client_user_notify_prefs p SET prefs = COALESCE((SELECT jsonb_object_agg(k, CASE WHEN jsonb_typeof(v) = 'object' THEN v || '{"sms": false}'::jsonb ELSE v END) FROM jsonb_each(p.prefs) AS e(k, v)), '{}'::jsonb)
     WHERE p.user_id = ANY($1::int[])`, [userIds]);
  return r.rowCount ?? 0;
}
/** STOP from a number: Text off for every login with that number. Returns how many logins. */
export async function stopTextsTo(db: Db, mobile: string): Promise<number> {
  const ids = (await db.query(`SELECT id FROM hq_users WHERE mobile=$1`, [mobile])).rows.map((x) => Number(x.id));
  await textOff(db, ids);
  return ids.length;
}

export interface TextDeps { db: Db; cfg: Config; at: Pick<HqAirtable, 'list' | 'get'>; fetchImpl?: typeof fetch; now?: Date }
export interface TextResult { sent: number; failed: number; capped: number }

/**
 * One look: text every new Client Notifications row (last 90 minutes) to the logins of its client that chose Text for
 * its type and saved a mobile, and the daily summary at 9 AM / 3 PM Eastern. Reads nothing when nobody chose Text.
 */
export async function deliverClientTexts(d: TextDeps): Promise<TextResult> {
  const out: TextResult = { sent: 0, failed: 0, capped: 0 };
  if (!textState(d.cfg).on) return out;
  const logins = await channelLogins(d.db, 'sms');
  if (!logins.length) return out;
  const now = d.now ?? new Date();
  const url = d.cfg.portalPublicUrl.replace(/\/+$/, '');
  const texter = createClientTexter(d.db, d.cfg, d.fetchImpl);
  const send = async (note: string, l: Login, text: (first: boolean) => string) => {
    // At most 20 a login in any 24 hours (counted before the claim, so a capped one is simply not sent).
    const n = Number((await d.db.query(`SELECT count(*)::int AS n FROM client_note_sends WHERE user_id=$1 AND channel='sms' AND sent_at > $2`, [l.id, new Date(now.getTime() - 24 * 3_600_000)])).rows[0].n);
    if (n >= TEXT_LIMITS.perLoginPerDay) { out.capped++; return; }
    // Once per notification and login; no retries (a failed text keeps its row and is never tried again).
    const claimed = (await d.db.query(`INSERT INTO client_note_sends (note_id, user_id, channel, sent_at) VALUES ($1, $2, 'sms', $3) ON CONFLICT DO NOTHING RETURNING 1`, [note, l.id, now])).rows.length > 0;
    if (!claimed) return;
    try {
      await texter.sendToLogin(l.id, text);
      await d.db.query(`UPDATE client_note_sends SET ok = true WHERE note_id=$1 AND user_id=$2 AND channel='sms'`, [note, l.id]);
      out.sent++;
    } catch (e) {
      out.failed++;
      const msg = String((e as Error)?.message ?? e);
      // Twilio 21610: the number replied STOP (Twilio blocks it): Text off for this login.
      if (/code 21610\b/.test(msg)) await textOff(d.db, [l.id]);
      console.error(JSON.stringify({ level: 'warn', message: 'client notification text not sent', note: note.slice(0, 40), err: scrub(msg) }));
    }
  };
  for (const h of await newNoteHits(d.at, logins, 'sms')) {
    const link = `${url}/#/${h.path ?? 'account/notifications'}`;
    await send(h.note, h.login, (first) => textBody({ type: typeLabel(h.key), title: h.title, link, first, portalUrl: url }));
  }
  for (const h of await summaryHits(d.at, logins, 'sms', now)) {
    await send(h.note, h.login, (first) => textBody({ type: typeLabel('summary'), title: `You have ${h.n} new update${h.n === 1 ? '' : 's'}`, link: `${url}/#/account/notifications`, first, portalUrl: url }));
  }
  return out;
}

/** Look every CLIENT_NOTIFY_SMS_MIN minutes (one look at a time). Off without the Twilio values. Returns a stop function. */
export function startClientTexts(db: Db, cfg: Config, at: Pick<HqAirtable, 'list' | 'get'>, fetchImpl?: typeof fetch): () => void {
  if (!textState(cfg).on) return () => undefined;
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try { const r = await deliverClientTexts({ db, cfg, at, fetchImpl }); if (r.sent || r.failed || r.capped) console.log(JSON.stringify({ level: 'info', message: 'client notification texts', ...r })); }
    catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'client notification texts: look failed', err: scrub((e as Error)?.message ?? e) })); }
    finally { busy = false; }
  };
  const h = setInterval(() => void tick(), cfg.clientNotifySmsMin * 60_000);
  h.unref?.();
  return () => clearInterval(h);
}

/**
 * POST /twilio/sms: Twilio's "a message comes in" webhook for the Twilio number (engine host only). Checked with
 * Twilio's signature (needs TWILIO_AUTH_TOKEN) and the account. A STOP word turns Text off for every login with that
 * number. Answers an empty TwiML (Twilio sends its own opt-out confirmation). Returns false for any other path.
 */
export async function handleTextInbound(db: Db, cfg: Config, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/twilio/sms') return false;
  const plain = (status: number, text: string) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(text); };
  if (!textState(cfg).on || req.method !== 'POST') { plain(404, 'not found'); return true; }
  const params = new URLSearchParams(await readForm(req));
  const sig = String(req.headers['x-twilio-signature'] ?? '');
  if (!cfg.twilioAuthToken || !sig || !same(twilioSignature(cfg.twilioAuthToken, `${cfg.enginePublicUrl}${url.pathname}${url.search}`, params), sig)) { plain(403, 'bad signature'); return true; }
  if (params.get('AccountSid') !== cfg.twilioAccountSid) { plain(403, 'wrong account'); return true; }
  const from = normalizeMobile(params.get('From')).mobile;
  if (from && isStop(params.get('Body'))) {
    const n = await stopTextsTo(db, from);
    console.log(JSON.stringify({ level: 'info', message: 'client texts: STOP received, Text turned off', logins: n }));
  }
  res.writeHead(200, { 'content-type': 'text/xml; charset=utf-8', 'cache-control': 'no-store' });
  res.end('<?xml version="1.0" encoding="UTF-8"?><Response/>');
  return true;
}
