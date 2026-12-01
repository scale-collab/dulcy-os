// Client notification texts, the pure rules (Alex 2026-12-01: "it doesnt need to be locked im not sure why it is. we
// can use that number to text them that is fine"). Whether texting is set up on the server, a login's mobile number
// (US, normalized to +1XXXXXXXXXX), the text itself, and the opt-out words. No database, no Twilio here: the sending
// is hq/portalSms.ts. Calls stay locked to Alex's own number (urgentCalls.ts, unchanged).
import type { Config } from '../config.js';
import { E164 } from './urgentQueue.js';
import { linkOk, phoneText } from './smsFormat.js';

export interface TextState { on: boolean; reason: string }
/**
 * Can the engine text client logins? Yes when the Twilio values are set (account SID, an auth token or API key pair,
 * the Twilio number) and CLIENT_NOTIFY_SMS_MIN is above 0. Independent of URGENT_CALLS. Setting names only. Pure.
 */
export function textState(cfg: Pick<Config, 'twilioAccountSid' | 'twilioAuthToken' | 'twilioApiKeySid' | 'twilioApiKeySecret' | 'twilioFrom' | 'clientNotifySmsMin'>): TextState {
  const missing: string[] = [];
  if (!/^AC[0-9a-f]{32}$/i.test(cfg.twilioAccountSid ?? '')) missing.push('TWILIO_ACCOUNT_SID');
  const apiKey = /^SK[0-9a-f]{32}$/i.test(cfg.twilioApiKeySid ?? '') && (cfg.twilioApiKeySecret ?? '').length >= 16;
  if (!(cfg.twilioAuthToken ?? '').length && !apiKey) missing.push('TWILIO_AUTH_TOKEN (or TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET)');
  if (!E164.test(cfg.twilioFrom ?? '')) missing.push('TWILIO_FROM');
  if (missing.length) return { on: false, reason: `Not set up on the server: ${missing.join(', ')}.` };
  if (!(cfg.clientNotifySmsMin > 0)) return { on: false, reason: 'Client texts are off on the server (CLIENT_NOTIFY_SMS_MIN=0).' };
  return { on: true, reason: '' };
}

/**
 * A US mobile number as typed ("(555) 123-4567", "555.123.4567", "+1 555 123 4567", "1-555-123-4567") → "+15551234567".
 * Only US / North American numbers (area code and exchange start 2-9; no 555-01XX fictional block check). Never the
 * Twilio number itself. Pure.
 */
export function normalizeMobile(raw: unknown, twilioFrom?: string): { mobile?: string; error?: string } {
  const s = String(raw ?? '').trim();
  const bad = { error: 'Enter a US mobile number, like (555) 123-4567.' };
  if (!s || s.length > 30 || /[^\d\s().+-]/.test(s)) return bad;
  let d = s.replace(/\D/g, '');
  if (s.startsWith('+') && !d.startsWith('1')) return bad; // another country
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  if (d.length !== 10 || !/^[2-9]\d{2}[2-9]\d{6}$/.test(d)) return bad;
  const mobile = `+1${d}`;
  if (twilioFrom && mobile === twilioFrom) return { error: 'That is our own number. Enter your mobile number.' };
  return { mobile };
}

/** "+15551234567" → "(555) 123-4567" (for the login's own settings screen only). Pure. */
export function prettyMobile(m: string | null | undefined): string {
  const x = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(m ?? ''));
  return x ? `(${x[1]}) ${x[2]}-${x[3]}` : '';
}

/** The words that stop texts (Twilio's and the carriers' standard opt-out keywords), the whole message only. */
export const STOP_WORDS: ReadonlySet<string> = new Set(['STOP', 'STOPALL', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'OPT OUT', 'REVOKE']);
export const isStop = (body: unknown) => STOP_WORDS.has(String(body ?? '').trim().replace(/[.!\s]+$/g, '').replace(/\s+/g, ' ').toUpperCase());

export const TEXT_LIMITS = {
  /** Texts per client login in any 24 hours. */
  perLoginPerDay: 20,
  /** The longest text (a few segments at most). */
  maxChars: 480,
} as const;
export const STOP_LINE = 'Reply STOP to opt out';

/**
 * One notification text, laid out like every engine text (Alex 2026-12-01, smsFormat.ts): "Dulcy: <type>", a blank line,
 * "• <title>", a blank line, "Open: <portal link>", plus "Reply STOP to opt out" on the first text to a number. The link
 * is always the new portal (portal.dulcy.io/#/…); anything else falls back to the portal's notifications page. Pure.
 */
export function textBody(x: { type: string; title: string; link: string; first: boolean; portalUrl?: string }): string {
  const link = linkOk(x.link) ? x.link : `${String(x.portalUrl ?? 'https://portal.dulcy.io').replace(/\/+$/, '')}/#/account/notifications`;
  return phoneText({ head: `Dulcy: ${x.type}`, items: [x.title], link, linkLabel: 'Open', more: 'more in your portal', footer: x.first ? STOP_LINE : undefined, max: TEXT_LIMITS.maxChars });
}
