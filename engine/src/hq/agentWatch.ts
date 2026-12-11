// The agents' own watch (Alex 2026-11-30: "anytime something important came into my email I got a notification saying
// 'hey, they said this, I drafted a reply for you', or 'this happened but it needs you'"). Once a minute, on the engine:
//   • Riley's health: the n8n error check has not run for 30 minutes while it should → Riley says so in chat, once
//     (agents/rileyAlerts.ts rileyHealthCheck).
//   • Every 10 minutes, Close (CLOSE_API_KEY): a NEW incoming email, SMS or call on a deal in Dulcy's pipeline (open
//     opportunities updated in the last 3 days, the 15 newest), plus every incoming SMS or call on ANY lead (2026-12-09) → Cole tells Alex in chat: who, what they said, the
//     deal, and a suggested reply draft. Nothing is ever sent: Alex replies from Close himself.
//   • Agents watch everything (2026-11-30, hq/watches.ts is the list): every 2 minutes Cole reads Alex's Gmail for sales
//     mail (hq/gmailWatch.ts); Atlas reads the Slack client channels on every Slack event and on a poll
//     (hq/slackWatch.ts); every 15 minutes Ledger reads Xero for money events (hq/ledgerWatch.ts).
//   • Every 2 minutes, Ada texts Alex first (2026-12-11, hq/adaTexts.ts): a short SMS when something needs him (a
//     time-sensitive card, a client problem, something stuck), quiet hours, 3 a day, never what an urgent call covered.
//   • Every hour, Ledger: an open money task in the Airtable Tasks table (payroll, invoices, taxes, bills) due in 2 days
//     or today → one heads-up in Ledger's chat with Alex (myTasks.ts ledgerTaskWatch; once per task + date + step).
// Echo's replies (EmailBison) come from sean.ts, not from this loop (Decisions only). Read only on Close; the drafts use the chat model (at most 5 per run, 30 a day,
// COLE_INBOUND_DRAFTS=off stops them; COLE_INBOUND=off stops the Close watch).
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { createCloseClient, type CloseActivity, type CloseClient, type CloseOpportunity } from '../providers/close.js';
import { agentMessageSafe } from './agentMessages.js';
import { firstSeen, watchDue } from './pushWatch.js';
import { adaTextsState, ownWords } from './urgentQueue.js';
import { ADA_TEXTS, type AdaTextsDeps } from './adaTexts.js';
import { pushText } from './push.js';
import { gmailMailbox } from './gmail.js';
import { gmailWatch, type GmailWatchDeps } from './gmailWatch.js';
import { slackClientWatch, type SlackWatchDeps } from './slackWatch.js';
import { LEDGER_WATCH, ledgerMoneyWatch, type MoneyReader } from './ledgerWatch.js';
import { LEDGER_ESTIMATES, defaultEstimateDeps, ledgerEstimates, type EstimateDeps } from './ledgerEstimates.js';
import type { HqAirtable } from './decisions.js';
import { createAirtableClient } from '../providers/airtable.js';
import { registerLoop, unregisterLoop } from '../instant/kick.js';
import { alexVoice } from '../agents/alexVoice.js';

export const INBOUND_LIMITS = { everyMs: 10 * 60_000, deals: 15, activities: 10, maxAgeMs: 2 * 86_400_000, dealAgeMs: 3 * 86_400_000, draftsPerRun: 5, draftsPerDay: 30, messagesPerRun: 10 } as const;

/** An incoming email, SMS or call (Close's direction "incoming"; an email still a draft is not one). Pure. */
export function isInbound(a: Pick<CloseActivity, 'type' | 'direction' | 'status'>): boolean {
  if (a.direction !== 'incoming') return false;
  if (a.type === 'Email') return !['draft', 'scheduled', 'outbox'].includes(String(a.status ?? '').toLowerCase());
  return a.type === 'SMS' || a.type === 'Call';
}

/** "emailed", "sent an SMS", "called (missed)". Pure. */
export function inboundVerb(a: Pick<CloseActivity, 'type' | 'disposition' | 'durationSec'>): string {
  if (a.type === 'SMS') return 'sent an SMS';
  if (a.type === 'Call') return /answered/i.test(a.disposition) || (a.durationSec ?? 0) > 0 ? `called (${a.durationSec ? `${Math.round(a.durationSec / 60) || 1} min` : 'answered'})` : 'called (missed: no answer)';
  return 'emailed';
}

const money = (o: Pick<CloseOpportunity, 'value' | 'valuePeriod'>) => (o.value ? `$${Math.round(o.value).toLocaleString('en-US')}${o.valuePeriod === 'monthly' ? '/month' : o.valuePeriod === 'annual' ? '/year' : ''}` : '');
const quote = (t: string) => t.split('\n').map((l) => `> ${l}`).join('\n');

/** Cole's chat message for one incoming touch. Pure. */
export function inboundMessage(o: Pick<CloseOpportunity, 'leadName' | 'contactName' | 'status' | 'value' | 'valuePeriod'>, a: CloseActivity, draft: string, draftNote = ''): string {
  const who = o.contactName && o.contactName !== o.leadName ? `${o.contactName} (${o.leadName})` : o.leadName || 'A lead';
  const said = ownWords(`${a.subject && a.type === 'Email' ? `${a.subject}: ` : ''}${a.text}`).replace(/\s+/g, ' ').trim().slice(0, 600);
  const deal = [o.status, money(o)].filter(Boolean).join(' · ');
  return [
    `**${who}** ${inboundVerb(a)} in Close.`,
    said ? quote(said) : a.type === 'Call' ? '' : '> (no text)',
    deal ? `Deal: ${deal}.` : '',
    draft ? `My suggested reply (nothing is sent; reply from Close yourself, or tell me what to change):\n${quote(draft)}` : draftNote || 'No draft this time.',
  ].filter(Boolean).join('\n\n');
}

export type InboundDraft = (x: { lead: string; contact: string; deal: string; type: string; said: string }) => Promise<string>;
const DraftOut = z.object({ draft: z.string() });
const COLE_DRAFT = `You are Cole, Dulcy's sales closer (Closers.io method). Dulcy (run by Alex) sells done-for-you cold email that books sales meetings for B2B service businesses. A lead in Dulcy's sales pipeline just sent Alex a message (or called). Write the short reply Alex could send back (SMS: one or two lines; email: under 70 words). Plain, warm, direct, Alex's voice. Answer what they asked, then one clear next step (usually a call). Never invent prices, terms, guarantees, results or dates: if the answer needs one, say Alex will confirm it. For a missed call: a short "sorry I missed you, when is good to call back?" text. Put only the reply text in "draft".`;
/** Cole's Close-reply instructions with Alex's voice (Talk like Alex, 2026-11-30). */
export const coleDraftSystem = (knowledgeDir: string) => `${COLE_DRAFT}\n\n${alexVoice(knowledgeDir)}`;

/** The default drafter: the chat model, one short structured answer. Null when the server has no ANTHROPIC_API_KEY. */
export function defaultInboundDraft(cfg: Config): InboundDraft | null {
  if (!cfg.anthropicApiKey) return null;
  return async (x) => {
    const { createClaude } = await import('../providers/claude.js');
    const c = createClaude({ tag: { agent: 'Cole', job: 'Close reply drafts' }, apiKey: cfg.anthropicApiKey, model: cfg.lightModel, baseURL: cfg.anthropicBaseUrl });
    const r = await c.structured(DraftOut, [coleDraftSystem(cfg.knowledgeDir)], `Now: ${new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })} (New York).`,
      `Lead: ${x.lead}\nContact: ${x.contact || 'unknown'}\nDeal: ${x.deal || 'open'}\nThey ${x.type}:\n${x.said || '(no text)'}`, 'low');
    return String(r.draft ?? '').trim().slice(0, 1200);
  };
}

export interface InboundDeps { close?: CloseClient | null; draft?: InboundDraft | null; gmailOn?: boolean }
/** One Close look: new incoming touches on open deals → one Cole message each (first run only records what is there). */
export async function closeInboundWatch(db: Db, cfg: Config, deps: InboundDeps = {}, now = new Date()): Promise<{ deals: number; fresh: number; messages: number; drafts: number }> {
  const out = { deals: 0, fresh: 0, messages: 0, drafts: 0 };
  const close = deps.close !== undefined ? deps.close : createCloseClient(cfg.closeApiKey);
  if (!close) return out;
  const opps = (await close.opportunities({ maxPages: 1 }))
    .filter((o) => o.statusType === 'active' && now.getTime() - Date.parse(o.updated || o.created || '') < INBOUND_LIMITS.dealAgeMs)
    .slice(0, INBOUND_LIMITS.deals);
  out.deals = opps.length;
  // One card per email (Alex 2026-12-04): with Gmail connected, Cole's Gmail watch owns emails (the draft card with
  // Send, read from the full thread); Close only adds SMS and calls, never a second card for the same email.
  const gmailOn = deps.gmailOn !== undefined ? deps.gmailOn : Boolean(cfg.coleGmailOn && (await gmailMailbox(db)));
  const seenLead = new Set<string>();
  const touches: { o: CloseOpportunity; a: CloseActivity }[] = [];
  for (const o of opps) {
    if (seenLead.has(o.leadId)) continue;
    seenLead.add(o.leadId);
    const acts = await close.activities(o.leadId, INBOUND_LIMITS.activities).catch(() => [] as CloseActivity[]);
    for (const a of acts) if (isInbound(a) && !(gmailOn && a.type === 'Email') && now.getTime() - Date.parse(a.at) < INBOUND_LIMITS.maxAgeMs && a.id) touches.push({ o, a });
  }
  // Every lead, not only open deals (Alex 2026-12-09: a text didn't pop up in Cole): incoming texts and calls anywhere in Close.
  if (close.recentInbound) {
    const have = new Set(touches.map((t) => t.a.id));
    const extra = await close.recentInbound(new Date(now.getTime() - INBOUND_LIMITS.maxAgeMs).toISOString()).catch(() => []);
    for (const x of extra) if (!have.has(x.a.id) && isInbound(x.a)) touches.push({ o: { leadId: x.leadId, leadName: x.leadName, contactName: '', status: '', value: 0, valuePeriod: '' } as unknown as CloseOpportunity, a: x.a });
  }
  const fresh = new Set(await firstSeen(db, 'close-inbound', 'closein', touches.map((t) => t.a.id), now));
  const list = touches.filter((t) => fresh.has(t.a.id)).sort((x, y) => x.a.at.localeCompare(y.a.at)).slice(0, INBOUND_LIMITS.messagesPerRun);
  out.fresh = list.length;
  const draft = deps.draft !== undefined ? deps.draft : (cfg.coleInboundDraftsOn ? defaultInboundDraft(cfg) : null);
  const usedToday = Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages WHERE author='Cole' AND proactive AND dedupe_key LIKE 'close-in:%' AND created_at > $1 AND kind='needs_you'`, [new Date(now.getTime() - 86_400_000)])).rows[0].n);
  for (const { o, a } of list) {
    const said = ownWords(`${a.subject && a.type === 'Email' ? `${a.subject}: ` : ''}${a.text}`).slice(0, 1500);
    let text = '', note = '';
    if (!draft) note = cfg.anthropicApiKey ? 'No draft: Cole\'s drafts are switched off on the server (COLE_INBOUND_DRAFTS=off).' : 'No draft: the chat model is off on the server (ANTHROPIC_API_KEY).';
    else if (out.drafts >= INBOUND_LIMITS.draftsPerRun || usedToday + out.drafts >= INBOUND_LIMITS.draftsPerDay) note = 'No draft this time (the drafts limit was reached); ask me here and I\'ll write one.';
    else {
      try { text = await draft({ lead: o.leadName, contact: o.contactName, deal: [o.status, money(o)].filter(Boolean).join(' · '), type: inboundVerb(a), said }); out.drafts++; }
      catch { note = 'No draft: the model did not answer; ask me here and I\'ll write one.'; }
    }
    const posted = await agentMessageSafe(db, 'Cole', inboundMessage(o, a, text, note), {
      kind: 'needs_you', push: 'client', link: 'sales', dedupeKey: `close-in:${a.id}`,
    }, now);
    if (posted.length) out.messages++;
  }
  return out;
}

export interface AgentWatchDeps extends InboundDeps {
  startedAt?: number;
  gmail?: GmailWatchDeps;
  slack?: SlackWatchDeps;
  ledger?: { reader?: MoneyReader | null };
  /** Ledger's estimate upkeep (tests pass fakes); null = off. */
  ledgerEstimates?: EstimateDeps | null;
  payroll?: import('./payroll.js').PayrollWatchDeps;
  at?: HqAirtable | null;
  /** Draft cards that close themselves once Alex answered (fakes in tests). */
  draftAnswered?: import('./draftAnswered.js').DraftAnsweredDeps;
  /** Ada's texts (fake Twilio and cards in tests). */
  adaTexts?: AdaTextsDeps;
  /** Cole's no-show watch fakes (tests). */
  noShow?: Partial<Omit<import('./noShowWatch.js').NoShowDeps, 'at'>>;
}
export const LEDGER_TASKS_EVERY_MS = 60 * 60_000;
export const NOSHOW_EVERY_MS = 15 * 60_000;

const warn = (message: string, e: unknown) => console.error(JSON.stringify({ level: 'warn', message, err: String((e as Error)?.message ?? e).slice(0, 200) }));

/** Atlas's Slack look: the events since the last look, plus each channel's history when the poll is due. */
export async function atlasSlackTick(db: Db, cfg: Config, deps: AgentWatchDeps = {}, now = new Date()): Promise<string | null> {
  if (!cfg.atlasSlackOn || (!deps.slack?.reader && (!cfg.slackBotToken || !(deps.at ?? deps.slack?.at)))) return null;
  // With Slack events on, the poll is only the backup (15 minutes); without them it is the watch (ATLAS_SLACK_POLL_MIN).
  const pollMin = cfg.hookSecrets?.slack ? Math.max(15, cfg.atlasSlackPollMin) : cfg.atlasSlackPollMin;
  const poll = await watchDue(db, 'agent-atlas-slack-poll', pollMin * 60_000, now);
  const r = await slackClientWatch(db, cfg, { at: deps.at ?? undefined, ...deps.slack }, now, { poll });
  return `atlas-slack:${r.messages}/${r.candidates}`;
}
/** One minute of the agents' watch. Each part is bounded and a failing part never stops the other. */
export async function agentWatchTick(db: Db, cfg: Config, deps: AgentWatchDeps = {}, now = new Date()): Promise<{ ran: string[] }> {
  const ran: string[] = [];
  try {
    const { rileyHealthCheck } = await import('../agents/rileyAlerts.js');
    if (await rileyHealthCheck(db, cfg, now, deps.startedAt)) ran.push('riley-stale');
  } catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'riley health check failed', err: String((e as Error).message ?? e).slice(0, 200) })); }
  if ((deps.close !== undefined ? deps.close : cfg.closeApiKey) && cfg.coleInboundOn && (await watchDue(db, 'agent-close-inbound', INBOUND_LIMITS.everyMs, now))) {
    try { const r = await closeInboundWatch(db, cfg, deps, now); ran.push(`close-inbound:${r.messages}`); }
    catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'close inbound watch failed', err: String((e as Error).message ?? e).slice(0, 200) })); }
  }
  // Cole: Alex's Gmail (sales), every COLE_GMAIL_EVERY_MIN minutes once Gmail is connected.
  if (cfg.coleGmailOn && (deps.gmail?.reader || (await gmailMailbox(db))) && (await watchDue(db, 'agent-cole-gmail', cfg.coleGmailEveryMin * 60_000, now))) {
    try { const r = await gmailWatch(db, cfg, { ...(deps.at ? { at: deps.at } : {}), ...(deps.gmail ?? {}) }, now); ran.push(`cole-gmail:${r.messages}/${r.fresh}`); }
    catch (e) { warn('cole gmail watch failed', e); }
  }
  // Atlas: the Slack client channels.
  try { const r = await atlasSlackTick(db, cfg, deps, now); if (r) ran.push(r); } catch (e) { warn('atlas slack watch failed', e); }
  // Cole's and Atlas's reply cards close themselves once Alex answered in Gmail, Close (text/email) or Slack (2026-12-09).
  if (cfg.draftAutoCloseOn && (await watchDue(db, 'draft-answered', 5 * 60_000, now))) {
    try {
      const { draftAnsweredWatch } = await import('./draftAnswered.js');
      // The other watches' readers (fakes in tests) are reused; missing ones are built from the config.
      const g = deps.gmail?.reader;
      const r = await draftAnsweredWatch(db, cfg, {
        at: deps.at ?? undefined,
        ...(g !== undefined ? { gmail: g && { thread: (t: string) => g.thread(t), sentTo: (to: string, s: number) => g.list(`in:sent to:${to} after:${s}`, 5) } } : {}),
        ...(deps.slack?.reader !== undefined ? { slack: deps.slack.reader } : {}),
        ...(deps.close !== undefined ? { close: deps.close } : {}),
        ...(deps.draftAnswered ?? {}),
      }, now);
      if (r.closed) ran.push(`draft-answered:${r.closed}/${r.checked}`);
    } catch (e) { warn('draft answered watch failed', e); }
  }
  // Ledger: money events in Xero, every 15 minutes.
  if ((deps.ledger?.reader || (cfg.ledgerOn && cfg.xeroClientId)) && (await watchDue(db, 'agent-ledger-money', LEDGER_WATCH.everyMs, now))) {
    try { const r = await ledgerMoneyWatch(db, cfg, deps.ledger ?? {}, now); ran.push(`ledger-money:${r.events}`); }
    catch (e) { warn('ledger money watch failed', e); }
  }
  const at = deps.at !== undefined ? deps.at : cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : null;
  if (at && (await watchDue(db, 'ledger-task-watch', LEDGER_TASKS_EVERY_MS, now))) {
    try { const { ledgerTaskWatch } = await import('./myTasks.js'); ran.push(`ledger-tasks:${await ledgerTaskWatch(db, at, now)}`); }
    catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'ledger task watch failed', err: String((e as Error).message ?? e).slice(0, 200) })); }
  }
  // Ledger keeps the estimates current (2026-12-01): a client gone Inactive comes off the inbox estimate, once an hour.
  const est = deps.ledgerEstimates !== undefined ? deps.ledgerEstimates : at && cfg.ledgerOn ? defaultEstimateDeps(at, db, cfg) : null;
  if (est && (await watchDue(db, 'ledger-estimates', LEDGER_ESTIMATES.everyMs, now))) {
    try { const r = await ledgerEstimates(db, est, now); ran.push(`ledger-estimates:${r.drops}`); }
    catch (e) { warn('ledger estimates failed', e); }
  }
  // Cole: no-show watch (2026-12-01), every 15 minutes, from HQ Sales' own cached read (hq/noShowWatch.ts).
  if (at && cfg.coleNoShowOn && (await watchDue(db, 'cole-noshow-watch', NOSHOW_EVERY_MS, now))) {
    try {
      const { noShowWatch } = await import('./noShowWatch.js');
      const r = await noShowWatch(db, cfg, { at, ...(deps.noShow ?? {}) }, now);
      if (r.candidates) ran.push(`cole-noshow:${r.cards} cards/${r.held} held/${r.candidates}`);
    } catch (e) { warn('cole no-show watch failed', e); }
  }
  // Ledger: payroll via Wise (2026-11-30): on the pay date, one Pay card; only Alex's tap pays.
  if (cfg.payrollOn && (at || cfg.payrollFirstDate) && (await watchDue(db, 'ledger-payroll-watch', LEDGER_TASKS_EVERY_MS, now))) {
    try { const { ledgerPayrollWatch } = await import('./payroll.js'); const d = await ledgerPayrollWatch(db, cfg, at, now, deps.payroll ?? {}); if (d) ran.push(`payroll:${d}`); }
    catch (e) { warn('ledger payroll watch failed', e); }
  }
  // Ledger: pay-per-qualified-call billing (2026-12-01), once an hour with PPC_BILLING=on: a client whose billing period
  // just closed gets its run queued once (Xero draft + one card; nothing sent before Alex's ✅).
  if (cfg.ppcBillingOn && at && (await watchDue(db, 'ledger-ppc-billing', LEDGER_TASKS_EVERY_MS, now))) {
    try { const { ppcBillingWatch } = await import('../agents/ppcBilling.js'); const n = await ppcBillingWatch(db, cfg, at as any, now); if (n) ran.push(`ppc-billing:${n}`); }
    catch (e) { warn('ledger ppc billing watch failed', e); }
  }
  // Ada texts Alex first (2026-12-11): every 2 minutes once urgent calls are set up (hq/adaTexts.ts has the guards).
  if (adaTextsState(cfg).on && (await watchDue(db, 'ada-texts-run', ADA_TEXTS.everyMs, now))) {
    try {
      const { adaTextsTick } = await import('./adaTexts.js');
      const r = await adaTextsTick(db, cfg, { at, ...(deps.adaTexts ?? {}) }, now);
      if (r.sent) ran.push(`ada-texts:${r.items}`);
    } catch (e) { warn('ada texts failed', e); }
  }
  return { ran };
}

/** Start the loop (every minute). Off without HQ (HQ_SESSION_SECRET). */
export function startAgentWatch(db: Db, cfg: Config, signal: AbortSignal, deps: AgentWatchDeps = {}): void {
  if (!cfg.hqSessionSecret) return;
  if (!deps.at && cfg.airtableApiKey) deps = { ...deps, at: createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) };
  // A Slack message event (POST /hooks/slack) kicks Atlas's look at once (seconds, not the next minute).
  registerLoop('atlas.slack', async () => { const r = await atlasSlackTick(db, cfg, deps); if (r) console.log(JSON.stringify({ level: 'info', message: 'agent watch', ran: [r] })); });
  signal.addEventListener('abort', () => unregisterLoop('atlas.slack'));
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { const r = await agentWatchTick(db, cfg, deps); if (r.ran.length) console.log(JSON.stringify({ level: 'info', message: 'agent watch', ...r })); }
    catch (e) { console.error(JSON.stringify({ level: 'error', message: 'agent watch failed', err: String((e as Error).message ?? e).slice(0, 200) })); }
    finally { busy = false; }
  };
  const t = setInterval(() => { void tick(); }, 60_000);
  signal.addEventListener('abort', () => clearInterval(t));
}
