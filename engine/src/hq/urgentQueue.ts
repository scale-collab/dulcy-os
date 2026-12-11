// Urgent phone calls, the light part (Alex 2026-11-29: "Is it possible for the agent to call me when there is
// something urgent, like 'hey, this client said they're ready to sign and want to be onboarded'?"). This file is
// what other code imports to hand over an urgent item (Echo's "ready to sign" reply): the types, whether the
// feature is on, and queueUrgent(). It imports nothing heavy, so an agent can use it without import cycles.
// The calling itself (Twilio, the agent's voice, quiet hours, limits, HQ) is hq/urgentCalls.ts.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';

/** What may call Alex (each can be switched off in HQ → Notifications → Urgent phone calls). */
export const URGENT_TYPES = ['ready_to_sign', 'meeting_today', 'campaign_alert', 'client_negative', 'system_down'] as const;
export type UrgentType = (typeof URGENT_TYPES)[number];
export const isUrgentType = (x: unknown): x is UrgentType => (URGENT_TYPES as readonly unknown[]).includes(x);
export const URGENT_INFO: Record<UrgentType, { label: string; sub: string; agent: string }> = {
  ready_to_sign: { label: 'Ready to sign', sub: 'A prospect or client replies that they are ready to sign, start or be onboarded, or asks for the contract.', agent: 'Cole' },
  meeting_today: { label: 'Meeting booked for today', sub: 'A meeting is booked for later today.', agent: 'Echo' },
  campaign_alert: { label: 'Campaign paused or launch refused', sub: 'A campaign was auto-paused for bounces over 4%, or a launch was refused by the launch checks.', agent: 'Atlas' },
  client_negative: { label: 'Client upset, disputing a bill or leaving', sub: 'A client is upset, disputes a bill, or wants to leave, cancel or pause (client Slack channels and client emails). Routine notes do not call.', agent: 'Atlas' },
  system_down: { label: 'System down (Riley)', sub: 'The engine is stuck or a core job keeps failing. Calls even in quiet hours.', agent: 'Riley' },
};

/** A number in +E.164 form (+ then 8 to 15 digits, no leading 0). */
export const E164 = /^\+[1-9]\d{7,14}$/;

export interface UrgentState { on: boolean; reason: string; missing: string[] }
type UrgentCfg = Pick<Config, 'urgentCallsOn' | 'twilioAccountSid' | 'twilioAuthToken' | 'twilioApiKeySid' | 'twilioApiKeySecret' | 'twilioFrom' | 'urgentCallTo'>;
/**
 * Is calling on, and if not, why (setting NAMES only: no value, no number is ever returned). On only with
 * URGENT_CALLS=on, the account SID, an auth token or API key pair, and two valid, different +E.164 numbers. Pure.
 */
export function urgentState(cfg: UrgentCfg): UrgentState {
  const missing: string[] = [];
  if (!/^AC[0-9a-f]{32}$/i.test(cfg.twilioAccountSid ?? '')) missing.push('TWILIO_ACCOUNT_SID');
  const apiKey = /^SK[0-9a-f]{32}$/i.test(cfg.twilioApiKeySid ?? '') && (cfg.twilioApiKeySecret ?? '').length >= 16;
  if (!(cfg.twilioAuthToken ?? '').length && !apiKey) missing.push('TWILIO_AUTH_TOKEN (or TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET)');
  if (!E164.test(cfg.twilioFrom ?? '')) missing.push('TWILIO_FROM');
  if (!E164.test(cfg.urgentCallTo ?? '')) missing.push('URGENT_CALL_TO');
  if (!missing.length && cfg.twilioFrom === cfg.urgentCallTo) missing.push('URGENT_CALL_TO (must not be the Twilio number)');
  if (!cfg.urgentCallsOn) return { on: false, reason: 'Urgent calls are off on the server: add URGENT_CALLS=on (engine/GUIDE.md → "Urgent phone calls").', missing };
  if (missing.length) return { on: false, reason: `Not set up on the server yet: ${missing.join(', ')} (engine/GUIDE.md → "Urgent phone calls").`, missing };
  return { on: true, reason: '', missing };
}

/**
 * Ada's "text me first" (Alex 2026-12-11): on only when urgent calls are set up (same Twilio number and Alex's
 * number), ADA_TEXTS is not "off" and the daily cap is above 0. The HQ switch is checked by the loop. Pure.
 */
export function adaTextsState(cfg: UrgentCfg & Pick<Config, 'adaTextsOn' | 'adaTextsPerDay'>): UrgentState {
  const u = urgentState(cfg);
  if (!u.on) return { ...u, reason: `Needs urgent calls set up first. ${u.reason}` };
  if (!cfg.adaTextsOn) return { on: false, reason: 'Ada texts are off on the server (ADA_TEXTS=off).', missing: [] };
  if (!(cfg.adaTextsPerDay > 0)) return { on: false, reason: 'Ada texts are off on the server (ADA_TEXTS_PER_DAY=0).', missing: [] };
  return u;
}

/** One sentence: no control characters, one line, at most max characters, ending with a full stop. Pure. */
export function sentence(x: unknown, max: number): string {
  let t = String(x ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim();
  if (t.length > max) t = `${t.slice(0, max - 1).replace(/[\s,;:.!?-]+\S*$/, '').trimEnd()}`;
  if (t && !/[.!?]$/.test(t)) t += '.';
  return t;
}

export interface UrgentItem {
  type: UrgentType;
  agent: string;
  /** The same key calls once, ever. */
  key: string;
  /** One sentence each: what happened, what is needed. */
  what: string;
  need: string;
  /** The HQ route the text links to (thread/rec…, report/12, agents/Riley). */
  link: string;
  ref?: string;
  meetingAt?: Date | null;
  /** The text's full list (optional): first line = the heading, then one line per item ("• …"). The call stays short. */
  text?: string;
}

/**
 * Hand over one urgent item (the urgent loop calls within a minute, or after quiet hours). Returns the new row's
 * id, or null (already handed over, calls off on the server, or the item is not valid). Never throws: a problem
 * here never stops the agent's own work.
 */
export async function queueUrgent(db: Db, cfg: Parameters<typeof urgentState>[0], it: UrgentItem, now = new Date()): Promise<number | null> {
  return urgentState(cfg).on ? insertUrgent(db, it, now) : null;
}
/** queueUrgent without the server check (the urgent loop's own detectors, which run only while calls are on). Never throws. */
export async function insertUrgent(db: Db, it: UrgentItem, now = new Date()): Promise<number | null> {
  try {
    if (!isUrgentType(it.type)) return null;
    const key = String(it.key ?? '').slice(0, 200);
    const what = sentence(it.what, 180), need = sentence(it.need, 160);
    if (!key || !what) return null;
    const link = /^[A-Za-z0-9_\-./%?=&]{1,200}$/.test(String(it.link ?? '')) ? String(it.link) : 'today';
    const r = await db.query(
      `INSERT INTO hq_urgent_calls (type, agent, dedupe_key, what, need, link, ref, meeting_at, created_at, updated_at, sms_text) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10)
       ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
      [it.type, String(it.agent || URGENT_INFO[it.type].agent).slice(0, 20), key, what, need, link, it.ref ? String(it.ref).slice(0, 100) : null, it.meetingAt ?? null, now,
        it.text ? String(it.text).replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').slice(0, 8000) : null]);
    return r.rows[0] ? Number(r.rows[0].id) : null;
  } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'urgent item not queued', type: it?.type, err: String((e as Error).message ?? e).slice(0, 200) }));
    return null;
  }
}

// ---------- Echo: "ready to sign" (conservative) ----------
/** Intents that can never be "ready to sign". */
const NOT_READY_INTENTS = new Set(['Not Interested', 'Do Not Contact', 'Out of Office', 'Automatic Reply', 'Wrong Person', 'Referred', 'Check Back Later']);
/** A stop / unsubscribe, or a "not ready yet", anywhere in the message: never urgent. */
const NOT_READY_TEXT = /\b(unsubscribe|remove me|stop (emailing|contacting|sending)|do not (email|contact)|not (yet )?ready|not (right )?now|not interested|no thanks|maybe (later|next)|next (year|quarter))\b/i;
/** Words that say "we want to buy / start now" (one must be in the message too: the model's flag alone is not enough). */
const READY_TEXT = /\b(sign|signed|signing|contract|agreement|onboard\w*|get (started|going)|let'?s (start|go|do (it|this)|move forward|kick)|move forward|ready to (go|start|begin|proceed)|send (over )?(the |an |your )?(invoice|payment link|paperwork|docs?|proposal)|where do (i|we) (sign|pay)|how do (i|we) (pay|start|get started|sign up)|start (on|this|next|monday|tomorrow|asap)|kick ?off|sign me up|we'?re in|i'?m in)\b/i;

/** The prospect's own words: the quoted earlier emails ("On … wrote:", "> …", "From: …") cut off. Pure. */
export function ownWords(message: string): string {
  const t = String(message ?? '').slice(0, 8000);
  const cut = t.search(/\n\s*(On .{4,200}wrote:|-{2,}\s*Original Message|From:\s.+\n\s*(Sent|Date):)|\n>/i);
  return (cut >= 0 ? t.slice(0, cut) : t).slice(0, 4000);
}

/**
 * Is this reply a "ready to sign / start / onboard / send the contract"? Conservative: Echo must say so
 * (ready_to_sign), the intent must be a buying one, the message must use buying words, and it must not say
 * stop or "not yet". Pure.
 */
export function readyToSign(d: { ready_to_sign?: boolean; intent?: string; action?: string }, latestMessage: string): boolean {
  if (d?.ready_to_sign !== true || d.action === 'skip' || NOT_READY_INTENTS.has(String(d.intent ?? ''))) return false;
  const t = ownWords(latestMessage);
  return READY_TEXT.test(t) && !NOT_READY_TEXT.test(t);
}

// ---------- Atlas: a serious client-negative message (Alex 2026-12-11) ----------
/** What the classifier says about a client's message: nothing serious, upset, a billing dispute, or leaving. */
export const CLIENT_NEGATIVE_KINDS = ['none', 'upset', 'billing_dispute', 'leaving'] as const;
export type ClientNegativeKind = (typeof CLIENT_NEGATIVE_KINDS)[number];
/** Money words: a "billing dispute" must name the bill. */
const BILLING_TEXT = /\b(bill(ed|ing|s)?|invoic\w*|charg\w*|refund\w*|credit(ed|s)?|pa(y|id|yment)|overcharg\w*|price|pricing|cost|fees?|money back|relook|re-?look)\b/i;
/** Leave words: "leaving" must say leave, cancel, pause, stop, not renew or switch. */
const LEAVING_TEXT = /\b(cancel\w*|pause\w*|leav(e|ing)|terminat\w*|end (the|our|this) (contract|agreement|engagement|service)|quit\w*|(not|won'?t|don'?t) (be )?renew\w*|another (agency|provider|vendor)|switch\w*|(give|giving|gave) (you )?notice|part ways|done with|stop (the|our|this|working)|wind (it )?down|move on)\b/i;
/** Unhappy words: a routine note without any of these is never "upset". */
const UPSET_TEXT = /\b(upset|unhappy|disappoint\w*|frustrat\w*|annoy\w*|angry|not happy|not (seeing|getting) (results|anything|value)|no results|waste|unacceptable|ridiculous|concern\w*|worried|not working|isn'?t working|what'?s going on|not what (we|i) (signed|paid|agreed)|expected (more|better)|poor|terrible|bad|complain\w*|serious(ly)?|why (is|are|did|has|have))\b/i;

/**
 * Is this a SERIOUS client-negative message (call Alex), or routine ("today's call no-showed")? The classifier's
 * kind must be backed by the client's own words: a billing dispute names money, leaving names leave/cancel/pause,
 * upset uses unhappy words. Everything else is routine. Pure.
 */
export function seriousNegative(kind: unknown, text: string): ClientNegativeKind {
  const t = ownWords(text);
  if (kind === 'billing_dispute') return BILLING_TEXT.test(t) ? 'billing_dispute' : 'none';
  if (kind === 'leaving') return LEAVING_TEXT.test(t) ? 'leaving' : 'none';
  if (kind === 'upset') return UPSET_TEXT.test(t) || LEAVING_TEXT.test(t) || BILLING_TEXT.test(t) ? 'upset' : 'none';
  return 'none';
}

const NEG_WHAT: Record<Exclude<ClientNegativeKind, 'none'>, string> = { billing_dispute: 'disputes a bill', leaving: 'wants to leave, cancel or pause', upset: 'is unhappy' };
const NEG_NEED: Record<Exclude<ClientNegativeKind, 'none'>, string> = { billing_dispute: 'they dispute the invoice', leaving: 'they want to leave or pause', upset: 'they are unhappy' };

/**
 * The urgent item for a serious client-negative message: one call per message, ever (key = source + message id).
 * what = "<client> disputes a bill: <their words>", need = "Reply to <client> today; they dispute the invoice". Pure.
 */
export function clientNegativeItem(x: { source: 'slack' | 'email'; id: string; client: string; kind: Exclude<ClientNegativeKind, 'none'>; said: string; link: string; ref?: string }): UrgentItem {
  const client = sentence(x.client, 60).replace(/\.$/, '') || 'A client';
  const said = sentence(x.said, 110).replace(/\.$/, '');
  return {
    type: 'client_negative', agent: 'Atlas', key: `client-negative:${x.source}:${String(x.id).slice(0, 150)}`,
    what: `${client} ${NEG_WHAT[x.kind]}${said ? `: ${said}` : ''}`,
    need: `Reply to ${client} today; ${NEG_NEED[x.kind]}`,
    link: x.link, ref: x.ref,
  };
}
