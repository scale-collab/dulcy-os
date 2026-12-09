// Alex's Gmail in HQ (Alex 2026-11-30: "things in my email — Cole should be able to send emails for me, Cole should be
// able to read my email"). Owner only.
//   Connect: HQ → Notifications & settings → "Connect Gmail" (owner) → Google consent with gmail.readonly + gmail.send
//   (same OAuth client as HQ's Google sign-in, offline access) → the refresh token is sealed with ENGINE_SECRET
//   (AES-256-GCM, bound to "gmail") into hq_gmail. Never logged or returned; Disconnect deletes it and revokes it at Google.
//   Read: gmail_search / gmail_thread chat tools (every agent, in the owner's own chats only: Alex 2026-11-30 "it should be
//   able to read anything").
//   Send: never by an agent on its own, and only through sendAlexEmail.ts (sendFromAlex: Alex's signature once, never twice,
//   a reply in the thread), on Alex's tap: Send on a chat draft card (chatSend.ts), ✅ on a PPC invoice card (ppcBilling.ts),
//   ✅ on the "Email the free campaign to <prospect>" card (agents/freeCampaign.ts), Send on an onboarding form reminder.
import { randomBytes } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { OAUTH_COOKIE, cookie, parseCookies, signValue, unsignValue } from './auth.js';
import { openSecret, sealSecret } from '../instant/secrets.js';
import { redactText } from './chatEngine.js';
import { splitQuoted } from './thread.js';

/**
 * Alex's Google account: Gmail, and Google Chat (Alex 2026-12-02: agents post in The Marketing Cartel's Google Chat
 * space "Dulcy Outbound" like a client Slack channel). Adding the Chat scopes needs one reconnect in HQ.
 */
export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/chat.messages', 'https://www.googleapis.com/auth/chat.spaces.readonly'];
/** Asked for, not required (Alex 2026-12-09: agents read every connected system): Calendar and Drive, read only. */
export const GOOGLE_READ_SCOPES = ['https://www.googleapis.com/auth/calendar.readonly', 'https://www.googleapis.com/auth/drive.readonly'];
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const AAD = 'gmail';

let gFetch: typeof fetch | undefined;
export function _setGmailFetch(f: typeof fetch | undefined): void { gFetch = f; tokenCache = null; }
const f = () => gFetch ?? fetch;

type ClientCfg = Pick<Config, 'hqGoogleClientId' | 'hqGoogleClientSecret' | 'gmailClientId' | 'gmailClientSecret'>;
export type GCfg = ClientCfg & Pick<Config, 'hqGoogleAuthUrl' | 'hqGoogleTokenUrl' | 'hqPublicUrl' | 'hqSessionSecret' | 'engineSecret'>;
/** The OAuth client for Gmail: GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET when both are set, else HQ's Google sign-in client. */
export function gmailClient(cfg: ClientCfg): { id: string; secret: string } | null {
  if (cfg.gmailClientId && cfg.gmailClientSecret) return { id: cfg.gmailClientId, secret: cfg.gmailClientSecret };
  if (cfg.hqGoogleClientId && cfg.hqGoogleClientSecret) return { id: cfg.hqGoogleClientId, secret: cfg.hqGoogleClientSecret };
  return null;
}
const NOT_SET = 'Google is not set up on this server (GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET, or HQ_GOOGLE_CLIENT_ID / HQ_GOOGLE_CLIENT_SECRET)';
export const gmailRedirectUri = (cfg: Pick<Config, 'hqPublicUrl'>) => `${cfg.hqPublicUrl}/hq/api/auth/gmail/callback`;

/** The Google consent address for Gmail (offline: Google returns a refresh token) and its state cookie. */
export function gmailConnectStart(cfg: GCfg, userId: number): { location: string; setCookie: string } {
  const client = gmailClient(cfg);
  if (!client) throw Object.assign(new Error(NOT_SET), { status: 404 });
  const state = randomBytes(18).toString('base64url');
  const q = new URLSearchParams({
    client_id: client.id, redirect_uri: gmailRedirectUri(cfg), response_type: 'code', scope: ['openid', 'email', ...GMAIL_SCOPES, ...GOOGLE_READ_SCOPES].join(' '),
    state, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true',
  });
  return { location: `${cfg.hqGoogleAuthUrl}?${q}`, setCookie: cookie(OAUTH_COOKIE, signValue(cfg.hqSessionSecret!, `${state}:${Date.now()}:gmail:${userId}`), 600, 'Lax') };
}

/** Google's redirect back: check state, swap the code, keep the refresh token sealed. */
/**
 * Google's redirect back is a cross-site navigation, so HQ's Strict session cookie is not sent: the signed state cookie
 * (set only by the owner's own Connect request) carries who started it, and that person must still be the owner.
 */
export async function gmailConnectFinish(db: Db, cfg: GCfg, query: URLSearchParams, cookieHeader: string | undefined): Promise<{ ok: boolean; message: string }> {
  const client = gmailClient(cfg);
  if (!client) return { ok: false, message: 'Google is not set up on this server.' };
  const saved = unsignValue(cfg.hqSessionSecret!, parseCookies(cookieHeader)[OAUTH_COOKIE]);
  const [state, at, mode, uid] = String(saved ?? '').split(':');
  if (!state || mode !== 'gmail' || state !== query.get('state') || Date.now() - Number(at) > 600_000) return { ok: false, message: 'Connecting Gmail expired. Try again.' };
  const who = (await db.query(`SELECT name, email, role FROM hq_users WHERE id=$1`, [Number(uid) || 0])).rows[0];
  if (!who || who.role !== 'owner') return { ok: false, message: 'Only the owner connects Gmail.' };
  const by = String(who.name || who.email);
  const code = query.get('code');
  if (!code) return { ok: false, message: 'Connecting Gmail was cancelled.' };
  let tok: any;
  try {
    const res = await f()(cfg.hqGoogleTokenUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: client.id, client_secret: client.secret, redirect_uri: gmailRedirectUri(cfg), grant_type: 'authorization_code' }),
      signal: AbortSignal.timeout(15_000),
    });
    tok = await res.json().catch(() => ({}));
    // Google's own error code (invalid_client = wrong client secret, redirect_uri_mismatch, invalid_grant…), never a secret.
    if (!res.ok) return { ok: false, message: `Google did not accept the connection (${String(tok?.error ?? `HTTP ${res.status}`).slice(0, 60)}${tok?.error === 'invalid_client' ? ': check GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET' : ''}).` };
  } catch { return { ok: false, message: 'Could not reach Google. Try again.' }; }
  const granted = String(tok.scope ?? '').split(/\s+/);
  const missing = GMAIL_SCOPES.filter((s) => !granted.includes(s));
  if (missing.length) return { ok: false, message: `Google did not grant ${missing.map((s) => s.split('/').pop()).join(' and ')}. Tick every Gmail box on the consent screen.` };
  if (!tok.refresh_token) return { ok: false, message: 'Google sent no refresh token. Remove HQ from your Google account\'s third-party access and connect again.' };
  let email = '';
  try { email = String(JSON.parse(Buffer.from(String(tok.id_token ?? '').split('.')[1] ?? '', 'base64url').toString('utf8')).email ?? '').toLowerCase(); } catch { /* checked below */ }
  if (!email) return { ok: false, message: 'Google did not say which mailbox this is.' };
  await db.query(`INSERT INTO hq_gmail (id, email, sealed_token, scopes, connected_by) VALUES (1,$1,$2,$3,$4)
    ON CONFLICT (id) DO UPDATE SET email=EXCLUDED.email, sealed_token=EXCLUDED.sealed_token, scopes=EXCLUDED.scopes, connected_by=EXCLUDED.connected_by, connected_at=now()`,
  [email, sealSecret(cfg.engineSecret, AAD, String(tok.refresh_token)), granted.filter((s) => GMAIL_SCOPES.includes(s) || GOOGLE_READ_SCOPES.includes(s)).join(' '), by.slice(0, 80)]);
  tokenCache = null;
  return { ok: true, message: `Gmail connected: ${email}` };
}

export async function gmailStatus(db: Db, cfg: ClientCfg) {
  const r = (await db.query(`SELECT email, scopes, connected_by, connected_at FROM hq_gmail WHERE id=1`)).rows[0];
  return { available: Boolean(gmailClient(cfg)), connected: Boolean(r), email: r?.email ?? null, scopes: r ? String(r.scopes).split(' ').filter(Boolean).map((s: string) => s.split('/').pop()) : [], connectedBy: r?.connected_by ?? null, connectedAt: r?.connected_at ? new Date(r.connected_at).toISOString() : null };
}

export async function gmailDisconnect(db: Db, cfg: Pick<Config, 'engineSecret'>): Promise<void> {
  const r = (await db.query(`DELETE FROM hq_gmail WHERE id=1 RETURNING sealed_token`)).rows[0];
  tokenCache = null;
  if (r) { try { await f()(`${REVOKE_URL}?token=${encodeURIComponent(openSecret(cfg.engineSecret, AAD, r.sealed_token))}`, { method: 'POST', signal: AbortSignal.timeout(10_000) }); } catch { /* deleted here either way */ } }
}

let tokenCache: { token: string; until: number } | null = null;
/** The access token of Alex's connected Google account (Gmail + Google Chat). */
export async function accessToken(db: Db, cfg: GCfg): Promise<string> {
  if (tokenCache && tokenCache.until > Date.now() + 60_000) return tokenCache.token;
  const r = (await db.query(`SELECT sealed_token FROM hq_gmail WHERE id=1`)).rows[0];
  if (!r) throw new Error('Gmail is not connected. Alex connects it once in HQ → Notifications & settings → Connect Gmail.');
  const client = gmailClient(cfg);
  if (!client) throw new Error(NOT_SET);
  const res = await f()(cfg.hqGoogleTokenUrl, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, refresh_token: openSecret(cfg.engineSecret, AAD, r.sealed_token), grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`Google refused the Gmail token (HTTP ${res.status}${j.error ? `: ${j.error}` : ''}); connect Gmail again in HQ`);
  tokenCache = { token: String(j.access_token), until: Date.now() + Number(j.expires_in ?? 3000) * 1000 };
  return tokenCache.token;
}

async function api(db: Db, cfg: GCfg, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const res = await f()(`${GMAIL_API}${path}`, { method, headers: { authorization: `Bearer ${await accessToken(db, cfg)}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Gmail ${path.split('?')[0]}: HTTP ${res.status}`);
  return res.json();
}

const header = (m: any, name: string) => String((m?.payload?.headers ?? []).find((h: any) => String(h.name).toLowerCase() === name.toLowerCase())?.value ?? '');
/** The plain text of a message (text/plain parts, else text/html without tags). Pure. */
export function messageText(payload: any): string {
  const plain: string[] = []; const html: string[] = [];
  const walk = (p: any) => {
    if (!p) return;
    const data = p.body?.data ? Buffer.from(String(p.body.data), 'base64url').toString('utf8') : '';
    if (p.mimeType === 'text/plain' && data) plain.push(data);
    else if (p.mimeType === 'text/html' && data) html.push(data.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&'));
    for (const c of p.parts ?? []) walk(c);
  };
  walk(payload);
  return (plain.length ? plain : html).join('\n').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').replace(/[ \t]+/g, ' ').trim();
}

// ---------- the watch's reads (Cole watches Alex's Gmail, hq/gmailWatch.ts; read only) ----------
/** One Gmail message as the watch reads it. */
export interface GmailMsg {
  id: string; threadId: string; internalMs: number; labels: string[];
  from: string; fromEmail: string; fromName: string; to: string; cc: string; subject: string; date: string; messageId: string;
  /** Every header, lower-case name → first value. */
  headers: Record<string, string>;
  text: string;
  /** An inline calendar invite (text/calendar part), as sent; '' when none. */
  calendar: string;
}
/** "Jane Doe <jane@acme.com>" → name and lower-case address. Pure. */
export function parseFrom(x: string): { name: string; email: string } {
  const s = String(x ?? '').trim();
  const m = /^(.*?)<([^<>@\s]+@[^<>\s]+)>\s*$/.exec(s);
  if (m) return { name: m[1].replace(/^["'\s]+|["'\s]+$/g, '').trim(), email: m[2].toLowerCase() };
  const e = /[^\s<>"',;]+@[^\s<>"',;]+/.exec(s)?.[0] ?? '';
  return { name: '', email: e.toLowerCase() };
}
/** A Gmail API message (format=full) → GmailMsg. Pure. */
export function toGmailMsg(raw: any): GmailMsg {
  const headers: Record<string, string> = {};
  for (const h of raw?.payload?.headers ?? []) { const k = String(h?.name ?? '').toLowerCase(); if (k && !(k in headers)) headers[k] = String(h?.value ?? ''); }
  const cal: string[] = [];
  const walk = (p: any) => { if (!p) return; if (p.mimeType === 'text/calendar' && p.body?.data) cal.push(Buffer.from(String(p.body.data), 'base64url').toString('utf8')); for (const c of p.parts ?? []) walk(c); };
  walk(raw?.payload);
  const from = parseFrom(headers.from ?? '');
  return {
    id: String(raw?.id ?? ''), threadId: String(raw?.threadId ?? ''), internalMs: Number(raw?.internalDate) || 0, labels: (raw?.labelIds ?? []).map(String),
    from: headers.from ?? '', fromEmail: from.email, fromName: from.name, to: headers.to ?? '', cc: headers.cc ?? '', subject: headers.subject ?? '', date: headers.date ?? '',
    messageId: headers['message-id'] ?? '', headers, text: messageText(raw?.payload), calendar: cal.join('\n').slice(0, 20_000),
  };
}
/** The connected mailbox (lower case), or null when Gmail is not connected. */
export async function gmailMailbox(db: Db): Promise<string | null> {
  const r = (await db.query(`SELECT email FROM hq_gmail WHERE id=1`)).rows[0];
  return r?.email ? String(r.email).toLowerCase() : null;
}
/** Message ids for a Gmail search, newest first (one call). */
export async function gmailListIds(db: Db, cfg: GCfg, q: string, max = 25): Promise<{ id: string; threadId: string }[]> {
  const list = await api(db, cfg, 'GET', `/messages?maxResults=${Math.min(100, Math.max(1, max))}&q=${encodeURIComponent(q)}`);
  return (list.messages ?? []).map((m: any) => ({ id: String(m.id), threadId: String(m.threadId ?? '') }));
}
export async function gmailMessage(db: Db, cfg: GCfg, id: string): Promise<GmailMsg> {
  return toGmailMsg(await api(db, cfg, 'GET', `/messages/${encodeURIComponent(id)}?format=full`));
}
export async function gmailThreadMessages(db: Db, cfg: GCfg, threadId: string): Promise<GmailMsg[]> {
  const t = await api(db, cfg, 'GET', `/threads/${encodeURIComponent(threadId.replace(/[^A-Za-z0-9]/g, ''))}?format=full`);
  return (t.messages ?? []).map(toGmailMsg);
}

export async function gmailSearch(db: Db, cfg: GCfg, input: { query?: unknown; limit?: unknown }) {
  const q = String(input.query ?? '').trim().slice(0, 300);
  const limit = Math.min(20, Math.max(1, Number(input.limit) || 10));
  const list = await api(db, cfg, 'GET', `/messages?maxResults=${limit}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
  const out = [];
  for (const m of (list.messages ?? []).slice(0, limit)) {
    const x = await api(db, cfg, 'GET', `/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`);
    out.push({ id: x.id, thread_id: x.threadId, from: header(x, 'From'), to: header(x, 'To'), subject: header(x, 'Subject'), date: header(x, 'Date'), snippet: redactText(String(x.snippet ?? ''), 300), unread: (x.labelIds ?? []).includes('UNREAD') });
  }
  return { source: "Alex's Gmail (live)", note: `${out.length} emails`, data: { query: q, emails: out, hint: 'snippet is only Gmail\'s short preview, never the message: read gmail_thread with thread_id for the full text' } };
}

/** Room for one gmail_thread answer: under the chat's 12,000-character tool-result cut, so nothing is cut blindly. */
export const THREAD_BUDGET = 10_000;
/**
 * A thread as an agent reads it (Alex 2026-12-04: agents kept saying Billy's email "gets cut off"; it was HQ, not Gmail).
 * Before: every message's whole text (its own words plus every earlier reply quoted under it) up to 3,000 characters,
 * oldest first, and the chat cut the answer at 12,000, so the NEWEST messages were the ones cut. Now: each message's
 * own words only (the quoted history is the earlier messages, already in the thread), newest first in the budget; an
 * older message that does not fit is shortened and says so, and message_id reads that one message whole. Pure.
 */
export function threadForChat(msgs: GmailMsg[], budget = THREAD_BUDGET) {
  const own = msgs.map((m) => {
    const { body, quoted } = splitQuoted(m.text);
    return { m, text: redactText(body || quoted, 8000), quotedRemoved: Boolean(body && quoted) };
  });
  let left = budget;
  const out = new Array(own.length);
  for (let i = own.length - 1; i >= 0; i--) {
    const { m, text, quotedRemoved } = own[i];
    const base = { id: m.id, from: m.from, to: m.to, cc: m.cc || undefined, subject: m.subject, date: m.date, message_id: m.messageId || undefined };
    const room = left - 300;
    const fits = text.length <= room;
    const t = fits ? text : `${text.slice(0, Math.max(200, Math.min(room, 600)))}…`;
    left -= t.length + 300;
    out[i] = { ...base, text: t, ...(quotedRemoved ? { quoted_history: 'left out (it is the earlier messages of this thread)' } : {}), ...(fits ? {} : { shortened: `${text.length} characters; gmail_thread with message_id "${m.id}" reads this message whole` }) };
  }
  return out;
}

export async function gmailThread(db: Db, cfg: GCfg, input: { thread_id?: unknown; message_id?: unknown }) {
  const id = String(input.thread_id ?? '').replace(/[^A-Za-z0-9]/g, '');
  if (!id) throw new Error('thread_id from gmail_search');
  const msgs = await gmailThreadMessages(db, cfg, id);
  const one = String(input.message_id ?? '').replace(/[^A-Za-z0-9]/g, '');
  if (one) {
    const m = msgs.find((x) => x.id === one);
    if (!m) throw new Error(`message ${one} is not in thread ${id}`);
    return { source: "Alex's Gmail (live)", note: '1 message, whole', data: { thread_id: id, message: { id: m.id, from: m.from, to: m.to, cc: m.cc || undefined, subject: m.subject, date: m.date, text: redactText(m.text, THREAD_BUDGET) } } };
  }
  const shown = threadForChat(msgs.slice(-25));
  return { source: "Alex's Gmail (live)", note: `${shown.length} messages`, data: { thread_id: id, messages: shown } };
}

/** Alex's email signature, exactly as he signs (Alex 2026-12-07). The one copy in the engine. */
export const ALEX_SIGNATURE = '--\nAlexander Woung\nFounder of Dulcy\nO: +1 262-624-1152\nM: +1 908-415-3001\nhttps://www.linkedin.com/in/alexanderwoung/';
/** The body with Alex's signature at the end, once (a body that already has it is left as is). Pure. */
export function withSignature(body: string): string {
  const b = String(body ?? '').replace(/\r/g, '').trimEnd();
  const squash = (t: string) => t.replace(/\s+/g, ' ').trim();
  return squash(b).includes(squash(ALEX_SIGNATURE)) ? b : `${b}\n\n${ALEX_SIGNATURE}`;
}

const encHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
/** The RFC 2822 message Gmail sends (plain text). Pure. */
export function rawEmail(e: { from: string; to: string; cc?: string; subject: string; body: string; inReplyTo?: string; references?: string }): string {
  const clean = (x: string) => String(x ?? '').replace(/[\r\n]+/g, ' ').trim();
  const lines = [`From: ${clean(e.from)}`, `To: ${clean(e.to)}`, ...(e.cc ? [`Cc: ${clean(e.cc)}`] : []), `Subject: ${encHeader(clean(e.subject))}`,
    ...(e.inReplyTo ? [`In-Reply-To: ${clean(e.inReplyTo)}`, `References: ${clean(e.references || e.inReplyTo)}`] : []),
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', Buffer.from(String(e.body ?? '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64')];
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

/**
 * The addresses Alex's Gmail may send as (Alex 2026-12-03: "most of my emails I send from alex@dulcy.io which is an alias
 * … how can i make it where we can choose?"). Gmail's own "Send mail as" list (Settings → Accounts): the connected
 * address plus every verified alias. Gmail's default first. gmail.readonly covers this read, so no reconnect.
 */
export interface SendAs { email: string; name: string; isDefault: boolean }
let sendAsCache: { at: number; list: SendAs[] } | null = null;
export function _clearSendAsCache(): void { sendAsCache = null; }
export async function gmailSendAs(db: Db, cfg: GCfg): Promise<SendAs[]> {
  if (sendAsCache && Date.now() - sendAsCache.at < 10 * 60_000) return sendAsCache.list;
  const r = await api(db, cfg, 'GET', '/settings/sendAs');
  const list: SendAs[] = (Array.isArray(r?.sendAs) ? r.sendAs : [])
    .filter((x: any) => x?.isPrimary || x?.verificationStatus === 'accepted')
    .map((x: any) => ({ email: String(x.sendAsEmail ?? '').toLowerCase().trim(), name: String(x.displayName ?? '').replace(/[\r\n"<>]+/g, ' ').trim(), isDefault: Boolean(x.isDefault) }))
    .filter((x: SendAs) => /^[^\s@"<>,;]+@[^\s@"<>,;]+\.[^\s@"<>,;]+$/.test(x.email));
  list.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  sendAsCache = { at: Date.now(), list };
  return list;
}

/** SEND. Called only by sendAlexEmail.ts (the one Gmail send; a guard test checks it). from: one of Gmail's "Send mail as" addresses; none = Gmail's default. */
export async function sendGmail(db: Db, cfg: GCfg, e: { from?: string; to: string; cc?: string; subject: string; body: string; threadId?: string; inReplyTo?: string; references?: string }): Promise<{ id: string; threadId: string; from: string }> {
  const connected = (await db.query(`SELECT email FROM hq_gmail WHERE id=1`)).rows[0]?.email;
  if (!connected) throw new Error('Gmail is not connected');
  let from = String(connected);
  let list: SendAs[] = [];
  try { list = await gmailSendAs(db, cfg); } catch { list = []; }
  const want = String(e.from ?? '').toLowerCase().trim();
  const pick = want ? list.find((x) => x.email === want) : list[0];
  if (want && !pick && want !== String(connected).toLowerCase()) throw new Error(`${want} is not a "Send mail as" address in this Gmail`);
  if (pick) from = pick.name ? `${pick.name} <${pick.email}>` : pick.email;
  const { from: _ignored, ...rest } = e;
  const r = await api(db, cfg, 'POST', '/messages/send', { raw: rawEmail({ ...rest, from }), ...(e.threadId ? { threadId: e.threadId } : {}) });
  return { id: String(r.id ?? ''), threadId: String(r.threadId ?? e.threadId ?? ''), from };
}

export const GMAIL_TOOLS = [
  { name: 'gmail_search', description: "Search Alex's own Gmail live (read-only), with Gmail's search words (from:, to:, subject:, newer_than:7d, is:unread ...): sender, recipient, subject, date, snippet, thread id.", input_schema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, additionalProperties: false } },
  { name: 'gmail_thread', description: "One Gmail conversation of Alex's (read-only): every message's sender, date and its own text (quoted earlier replies left out). The newest messages are always whole. A message marked \"shortened\" is read whole with message_id. Gmail itself never cuts a message: if text looks cut, call again with message_id before saying anything is missing.", input_schema: { type: 'object', properties: { thread_id: { type: 'string' }, message_id: { type: 'string', description: 'Optional: one message of the thread, returned whole.' } }, required: ['thread_id'], additionalProperties: false } },
] as const;
