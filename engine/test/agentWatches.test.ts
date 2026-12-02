// Agents watch everything (Alex 2026-11-30): Cole watches Alex's Gmail, Atlas the Slack client channels, Ledger the money
// in Xero, all in one registry with importance rules ("IMPORTANT things only, never noise"). Fakes only: a fake Gmail
// reader, Slack reader, Xero reader and model; no live calls. Nothing is ever sent: replies are draft cards.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { upsertUser } from '../src/hq/auth.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { sendDraft, _setChatSlackFetch } from '../src/hq/chatSend.js';
import type { GmailMsg } from '../src/hq/gmail.js';
import { gmailPreFilter, gmailWatch, icsEvent, whenLabel, type GmailBrain, type GmailReader, type ClassifyOut } from '../src/hq/gmailWatch.js';
import { slackChitChat, slackClientWatch, channelIdOf, weekStartMs, type SlackBrain, type SlackReader, type JudgeOut, type ClientChannel } from '../src/hq/slackWatch.js';
import { ledgerMoneyWatch, moneyEvents, type MoneyInvoice, type MoneyReader } from '../src/hq/ledgerWatch.js';
import { IMPORTANCE_RULES, MID_CONVERSATION_MS, WATCHES, gmailImportance, ledgerImportance, slackImportance, watchLines, watchSummary } from '../src/hq/watches.js';
import { agentWatchTick } from '../src/hq/agentWatch.js';
import { routeEvent } from '../src/instant/hooks.js';
import { AGENT_NAMES } from '../src/hq/agents.js';
import type { SlackMessage } from '../src/providers/slack.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const ME = 'alex@dulcy.test';
let db: Db;
let ownerId = 0;
const T0 = new Date('2026-11-30T17:00:00.000Z'); // Monday 12:00 New York
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', SLACK_BOT_TOKEN: 'xoxb-test', ALEX_TIME_ZONE: 'America/Chicago' } as NodeJS.ProcessEnv), knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined, closeApiKey: undefined, ...over };
}

// ---------- pure ----------
const mk = (o: Partial<GmailMsg> & { id: string }): GmailMsg => ({
  threadId: o.id, internalMs: T0.getTime(), labels: ['INBOX', 'UNREAD'], from: 'Jane Doe <jane@bigpxl.test>', fromEmail: 'jane@bigpxl.test', fromName: 'Jane Doe',
  to: ME, cc: '', subject: 'Question about the proposal', date: 'Mon, 30 Nov 2026', messageId: `<${o.id}@mail.test>`, headers: {}, text: 'Hi Alex, does the $3,000 plan include LinkedIn? Can we start Monday?', calendar: '', ...o,
});
const ICS = 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nSUMMARY:BigPxl follow-up\r\nDTSTART;TZID=America/Chicago:20261201T110000\r\nEND:VEVENT\r\nEND:VCALENDAR';

test('importance rules: every agent has a rule list; low-importance items never post', () => {
  for (const a of AGENT_NAMES) assert.ok(IMPORTANCE_RULES[a]?.length, `${a} has rules`);
  const now = T0.getTime();
  for (const c of ['fyi', 'thanks', 'not_sales'] as const) assert.equal(gmailImportance({ category: c, needsAlex: true, now }).post, false, c);
  assert.equal(gmailImportance({ category: 'prospect_question', needsAlex: false, now }).post, false, 'does not need Alex');
  assert.equal(gmailImportance({ category: 'prospect_question', needsAlex: true, lastAlexAt: now - 10 * 60_000, now }).post, false, 'Alex mid-conversation');
  assert.equal(gmailImportance({ category: 'prospect_question', needsAlex: true, lastAlexAt: now - MID_CONVERSATION_MS - 60_000, now }).post, true);
  assert.equal(gmailImportance({ category: 'meeting', needsAlex: false, now }).post, true, 'an invite always counts');
  for (const c of ['fyi', 'chit_chat', 'thanks'] as const) assert.equal(slackImportance({ category: c, now }).post, false, c);
  for (const c of ['question', 'data_question', 'problem', 'request', 'needs_alex'] as const) assert.equal(slackImportance({ category: c, now }).post, true, c);
  assert.equal(slackImportance({ category: 'problem', lastDulcyAt: now - 5 * 60_000, now }).post, false, 'Dulcy already talking');
  for (const k of ['invoice_new', 'payment_received', 'overdue', 'charge_failed']) assert.equal(ledgerImportance(k).post, true, k);
  for (const k of ['bill_paid', 'bank_transaction', 'report']) assert.equal(ledgerImportance(k).post, false, k);
});

test('registry: what each agent watches, Echo stays in Decisions, Scout and Scribe have none', () => {
  const by = (a: string) => WATCHES.filter((w) => w.agent === a).map((w) => w.id);
  assert.deepEqual(by('Cole'), ['cole-gmail', 'cole-close', 'cole-calls']);
  assert.ok(by('Atlas').includes('atlas-slack') && by('Atlas').includes('atlas-60') && by('Atlas').includes('atlas-bounce'));
  assert.deepEqual(by('Riley'), ['riley-errors', 'riley-engine']);
  assert.ok(by('Ledger').includes('ledger-money'));
  assert.equal(WATCHES.find((w) => w.id === 'echo-replies')!.where, 'Decisions');
  assert.equal(watchSummary('Cole'), 'Cole watches: Your Gmail (sales), Close (incoming email, SMS, calls on open deals), Sales calls (Fathom).');
  assert.equal(watchSummary('Cole', false), 'Cole watches: Close (incoming email, SMS, calls on open deals), Sales calls (Fathom).', 'members never see Alex\'s Gmail');
  assert.equal(watchSummary('Scout'), 'Scout has no watch of its own.');
  assert.equal(new Set(WATCHES.map((w) => w.id)).size, WATCHES.length, 'ids unique');
});

test('Gmail rules: newsletters, receipts, automated mail and our own sends skipped; invites are meetings; ICS time in Alex\'s zone', () => {
  assert.deepEqual(gmailPreFilter(mk({ id: 'a' }), ME), { kind: 'person' });
  assert.match((gmailPreFilter(mk({ id: 'b', headers: { 'list-unsubscribe': '<mailto:x>' } }), ME) as any).skip, /newsletter/);
  assert.match((gmailPreFilter(mk({ id: 'c', labels: ['INBOX', 'CATEGORY_PROMOTIONS'] }), ME) as any).skip, /promotions/);
  assert.match((gmailPreFilter(mk({ id: 'd', fromEmail: 'no-reply@stripe.test', from: 'Stripe <no-reply@stripe.test>' }), ME) as any).skip, /no-reply/);
  assert.match((gmailPreFilter(mk({ id: 'e', subject: 'Your receipt from Acme' }), ME) as any).skip, /receipt/);
  assert.match((gmailPreFilter(mk({ id: 'f', headers: { 'auto-submitted': 'auto-replied' } }), ME) as any).skip, /automated/);
  assert.match((gmailPreFilter(mk({ id: 'g', fromEmail: ME }), ME) as any).skip, /own send/);
  assert.match((gmailPreFilter(mk({ id: 'h', fromEmail: 'josh@dulcy.test' }), ME) as any).skip, /own team/);
  assert.match((gmailPreFilter(mk({ id: 'i', labels: ['SENT'] }), ME) as any).skip, /not inbox/);
  assert.deepEqual(gmailPreFilter(mk({ id: 'j', fromEmail: 'calendar-notification@google.com', subject: 'Invitation: BigPxl follow-up', calendar: ICS, headers: { 'auto-submitted': 'auto-generated' } }), ME), { kind: 'meeting' });
  assert.match((gmailPreFilter(mk({ id: 'k', subject: 'Accepted: BigPxl follow-up' }), ME) as any).skip, /calendar answer/);
  const ev = icsEvent(ICS);
  assert.equal(ev.title, 'BigPxl follow-up');
  assert.equal(new Date(ev.startMs!).toISOString(), '2026-12-01T17:00:00.000Z');
  assert.equal(whenLabel(ev.startMs!, 'America/Chicago', T0.getTime()), 'tomorrow 11:00 AM CST');
  assert.equal(icsEvent('DTSTART:20261201T170000Z\nMETHOD:CANCEL').cancelled, true);
});

test('Slack rules: chit-chat, channel ids, Monday in Alex\'s zone', () => {
  for (const t of ['thanks!', 'Thank you so much', 'ok', '👍', ':pray:', 'sounds good.', '<@U123> thx', '']) assert.equal(slackChitChat(t), true, t);
  for (const t of ['How many meetings have we booked this week?', 'The leads look off this week', 'Can you pause the campaign?']) assert.equal(slackChitChat(t), false, t);
  assert.equal(channelIdOf('https://dulcy.slack.com/archives/C07U1639LSE'), 'C07U1639LSE');
  assert.equal(channelIdOf('#acme (C0ABCDEFGH)'), 'C0ABCDEFGH');
  assert.equal(channelIdOf('acme-channel'), '');
  assert.equal(new Date(weekStartMs(T0.getTime(), 'America/New_York')).toISOString(), '2026-11-30T05:00:00.000Z');
});

test('Ledger money events: new, paid, overdue; drafts nothing', () => {
  const inv = (o: Partial<MoneyInvoice>): MoneyInvoice => ({ id: 'i1', number: 'INV-1', contact: 'Acme', total: 3000, amountDue: 3000, amountPaid: 0, status: 'AUTHORISED', dueMs: T0.getTime() + 86_400_000 * 5, currency: 'USD', ...o });
  assert.deepEqual(moneyEvents(inv({}), T0.getTime()).map((e) => e.kind), ['invoice_new']);
  assert.deepEqual(moneyEvents(inv({ status: 'PAID', amountDue: 0, amountPaid: 3000 }), T0.getTime()).map((e) => e.kind), ['invoice_new', 'payment_received']);
  assert.deepEqual(moneyEvents(inv({ dueMs: T0.getTime() - 3 * 86_400_000 }), T0.getTime()).map((e) => e.kind), ['invoice_new', 'overdue']);
  assert.deepEqual(moneyEvents(inv({ status: 'DRAFT' }), T0.getTime()), []);
});

test('Slack hook: a person\'s message kicks Atlas (where and when only, never the text); bots do not', () => {
  const c = cfg();
  const r = routeEvent('slack', { type: 'event_callback', event_id: 'Ev9', event: { type: 'message', channel: 'C0CLIENT01', user: 'U9', ts: '1764522000.000100', text: 'secret numbers?' } }, {}, c);
  assert.deepEqual(r.kicks, ['atlas.slack']);
  assert.deepEqual(r.info, { channel: 'C0CLIENT01', ts: '1764522000.000100', user: 'U9' });
  assert.ok(!JSON.stringify(r.info).includes('secret'));
  assert.deepEqual(routeEvent('slack', { type: 'event_callback', event: { type: 'message', channel: 'C0CLIENT01', bot_id: 'B1', ts: '1.2' } }, {}, c).kicks, []);
  assert.deepEqual(routeEvent('slack', { type: 'event_callback', event: { type: 'message', subtype: 'channel_join', channel: 'C0CLIENT01', ts: '1.2' } }, {}, c).kicks, []);
});

// ---------- with Postgres ----------
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); _setChatSlackFetch(undefined); });
beforeEach(async () => {
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_chat_threads, hq_chat_messages, hq_chat_sends, hq_agent_msg_push, hq_push_watch, hq_push_seen, hq_watch_state, hq_gmail RESTART IDENTITY CASCADE');
  await db.query(`DELETE FROM hook_events WHERE source='slack'`);
  await upsertUser(db, 'owner@example.test', 'owner', PW, 'Alex');
  await upsertUser(db, 'member@example.test', 'member', PW, 'Josh');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE role='owner'`)).rows[0].id);
});

function fakeGmail(box: GmailMsg[]): GmailReader & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async mailbox() { return ME; },
    async list(q) {
      calls.push(q);
      const who = /^\(from:(\S+) OR/.exec(q)?.[1];
      const list = who ? box.filter((m) => m.fromEmail === who || m.to.includes(who)) : box.filter((m) => m.labels.includes('INBOX'));
      return list.slice().reverse().map((m) => ({ id: m.id, threadId: m.threadId }));
    },
    async message(id) { const m = box.find((x) => x.id === id); if (!m) throw new Error('gone'); return m; },
    async thread(t) { return box.filter((x) => x.threadId === t); },
  };
}
function gmailBrain(map: Record<string, ClassifyOut['category']>): GmailBrain & { classified: string[]; drafted: { subject: string; facts: string }[] } {
  const classified: string[] = []; const drafted: { subject: string; facts: string }[] = [];
  return {
    classified, drafted,
    async classify(x) { classified.push(x.subject); const c = Object.entries(map).find(([k]) => x.subject.includes(k))?.[1] ?? 'not_sales'; return { category: c, needsAlex: c !== 'fyi', why: '' }; },
    async draft(x) {
      drafted.push({ subject: x.subject, facts: x.facts });
      return { who: 'Jane Doe, CEO at BigPxl', said: ['Asks if the $3,000 plan includes LinkedIn', 'Wants to start Monday'], needs: 'A yes/no on LinkedIn and a start date', missing: ['whether LinkedIn is in the $3,000 plan'], reply: 'Hi Jane,\nMonday works. I will confirm the LinkedIn part today.\nAlex', prep: x.kind === 'meeting' ? ['Proposal sent last week', 'Open question: LinkedIn'] : [], meetingTitle: x.kind === 'meeting' ? 'BigPxl follow-up' : '' };
    },
  };
}

test('Cole watches Gmail: first look records; a prospect email → one message + a send-on-tap draft in the same thread; noise and mid-conversation stay quiet; no repeat after a restart', { skip }, async () => {
  const c = cfg();
  const old = mk({ id: 'm0', subject: 'Old question about the proposal', internalMs: T0.getTime() - 13 * 3_600_000 }); // older than the 12-hour switch-over look
  const box: GmailMsg[] = [old];
  const reader = fakeGmail(box);
  const brain = gmailBrain({ proposal: 'proposal_reply', 'FYI': 'fyi', Invitation: 'meeting', 'Quick one': 'prospect_question' });
  const closeFacts = async (e: string) => `Close lead: BigPxl (${e}). Deals: Proposal sent $3,000/month.`;
  let r = await gmailWatch(db, c, { reader, brain, closeFacts }, T0);
  assert.equal(r.first, true);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages`)).rows[0].n, 0, 'what was there is never messaged');

  box.push(
    mk({ id: 'm1', subject: 'Re: Your proposal', internalMs: at(1).getTime() }),
    mk({ id: 'm2', subject: 'Weekly digest', headers: { 'list-unsubscribe': '<x>' }, fromEmail: 'news@saas.test', from: 'SaaS <news@saas.test>', internalMs: at(1).getTime() }),
    mk({ id: 'm3', subject: 'FYI the office is closed', fromEmail: 'bob@client.test', from: 'Bob <bob@client.test>', internalMs: at(1).getTime() }),
    mk({ id: 'm4', threadId: 't4', subject: 'Quick one', fromEmail: 'sam@prospect.test', from: 'Sam <sam@prospect.test>', internalMs: at(1).getTime() }),
    mk({ id: 'm4a', threadId: 't4', subject: 'Re: Quick one', fromEmail: ME, from: `Alex <${ME}>`, labels: ['SENT'], internalMs: at(-10).getTime() }),
  );
  r = await gmailWatch(db, c, { reader, brain, closeFacts }, at(2));
  assert.deepEqual([r.fresh, r.skipped, r.quiet, r.messages, r.drafts], [4, 1, 2, 1, 1], JSON.stringify(r.reasons));
  assert.ok(!brain.classified.includes('Weekly digest'), 'the newsletter never reaches the classifier');
  assert.ok(r.reasons.some((x) => /Alex replied in this thread/.test(x)), 'mid-conversation: quiet');
  assert.ok(r.reasons.some((x) => /not important: fyi/.test(x)), 'FYI: quiet');
  const msgs = (await db.query(`SELECT m.author, m.kind, m.push_kind, m.text, m.tools, t.title, t.watch_key FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id`)).rows;
  assert.equal(msgs.length, 1);
  assert.deepEqual([msgs[0].author, msgs[0].kind, msgs[0].push_kind, msgs[0].watch_key, msgs[0].title], ['Cole', 'needs_you', 'client', null, 'Messages from Cole'], 'one ongoing chat per agent (2026-12-01)');
  assert.match(msgs[0].text, /\*\*Jane Doe\*\* \(jane@bigpxl\.test\) emailed you: "Re: Your proposal"/);
  assert.match(msgs[0].text, /- Asks if the \$3,000 plan includes LinkedIn/);
  assert.match(msgs[0].text, /\*\*What they need:\*\*/);
  assert.match(msgs[0].text, /\*\*Missing facts:\*\* whether LinkedIn/);
  assert.match(msgs[0].text, /Nothing is sent until you tap Send/);
  assert.match(brain.drafted[0].facts, /Close lead: BigPxl/);
  assert.match(brain.drafted[0].facts, /DULCY KNOWLEDGE BASE/);
  assert.deepEqual(msgs[0].tools.map((t: any) => [t.name, t.card]), [['draft_email', 'send:1']]);
  const send = (await db.query(`SELECT channel, status, payload, agent FROM hq_chat_sends`)).rows;
  assert.equal(send.length, 1);
  assert.deepEqual([send[0].channel, send[0].status, send[0].agent, send[0].payload.to, send[0].payload.threadId, send[0].payload.inReplyTo, send[0].payload.subject, send[0].payload.from],
    ['gmail', 'draft', 'Cole', 'jane@bigpxl.test', 'm1', '<m1@mail.test>', 'Re: Your proposal', ME], 'a draft in the same Gmail thread; nothing sent');

  // A restart: the same mail is listed again (cursor overlap); nothing repeats and nothing is classified again.
  const before = brain.classified.length;
  r = await gmailWatch(db, c, { reader, brain, closeFacts }, at(4));
  assert.deepEqual([r.fresh, r.messages], [0, 0]);
  assert.equal(brain.classified.length, before);

  // A new email in the same Gmail thread, and a meeting invite (time in Alex's zone + prep): all in Cole's ONE chat (2026-12-01).
  box.push(mk({ id: 'm5', threadId: 'm1', subject: 'Re: Your proposal', text: 'Also, what about Slack?', internalMs: at(5).getTime() }));
  box.push(mk({ id: 'm6', threadId: 't6', subject: 'Invitation: BigPxl follow-up', fromEmail: 'calendar-notification@google.com', from: 'Google Calendar <calendar-notification@google.com>', calendar: ICS, internalMs: at(5).getTime() }));
  r = await gmailWatch(db, c, { reader, brain, closeFacts }, at(6));
  assert.equal(r.messages, 2);
  const threads = (await db.query(`SELECT t.id, t.watch_key, count(m.id)::int AS n FROM hq_chat_threads t JOIN hq_chat_messages m ON m.thread_id=t.id GROUP BY t.id ORDER BY t.id`)).rows;
  assert.deepEqual(threads.map((t) => [t.watch_key, t.n]), [[null, 3]], 'never a new chat per email');
  const invite = (await db.query(`SELECT text FROM hq_chat_messages ORDER BY id DESC LIMIT 1`)).rows[0].text;
  assert.match(invite, /\*\*Meeting:\*\* BigPxl follow-up tomorrow 11:00 AM CST/);
  assert.match(invite, /Prep:\n- Proposal sent last week/);
});

test('Cole: Alex answers "make it shorter" in that chat and Cole sees his draft to redraft it', { skip }, async () => {
  const c = cfg();
  const box = [mk({ id: 'z0', internalMs: T0.getTime() - 13 * 3_600_000 })]; // older than the 12-hour switch-over look
  const reader = fakeGmail(box);
  const brain = gmailBrain({ proposal: 'proposal_reply' });
  await gmailWatch(db, c, { reader, brain, closeFacts: null }, T0);
  box.push(mk({ id: 'z1', subject: 'Re: proposal', internalMs: at(1).getTime() }));
  await gmailWatch(db, c, { reader, brain, closeFacts: null }, at(2));
  const threadId = Number((await db.query(`SELECT id FROM hq_chat_threads WHERE agent='Cole' AND inbox`)).rows[0].id);
  let seen = '';
  const model: ChatModel = async (_s, _v, messages) => { seen = JSON.stringify(messages); return { content: [{ type: 'text', text: 'Shorter draft coming.' }], stop_reason: 'end_turn' }; };
  await chatTurn({ db, cfg: c, at: { list: async () => [] } as any, model, user: { id: ownerId, email: 'owner@example.test', name: 'Alex', role: 'owner' } as any }, { agent: 'Cole', message: 'make it shorter', threadId });
  assert.match(seen, /Your draft #1 in the card under this message, draft: email via gmail to jane@bigpxl\.test/);
  assert.match(seen, /Monday works\. I will confirm the LinkedIn part today\./);
});

function fakeSlack(o: { history?: Record<string, SlackMessage[]>; threads?: Record<string, SlackMessage[]> }): SlackReader & { replyCalls: number } {
  const chans: ClientChannel[] = [{ channel: 'C0ACME0001', client: 'Acme Co', wsRec: 'recACMEACMEACME01', wsId: 7 }];
  const users: Record<string, { name: string; teamId: string; guest: boolean; bot: boolean }> = { U_CLIENT: { name: 'Carla Client', teamId: 'T_ACME', guest: false, bot: false }, U_JOSH: { name: 'Josh', teamId: 'T_DULCY', guest: false, bot: false } };
  const r = {
    replyCalls: 0,
    async channels() { return chans; },
    async history(ch: string, oldest: string) { return (o.history?.[ch] ?? []).filter((m) => Number(m.ts) > Number(oldest)); },
    async replies(_ch: string, ts: string) { r.replyCalls++; return o.threads?.[ts] ?? []; },
    async user(id: string) { const u = users[id]; return u ? { id, ...u } : null; },
    async team() { return 'T_DULCY'; },
  };
  return r;
}
const sm = (ts: string, user: string, text: string, threadTs?: string): SlackMessage => ({ ts, user, text, bot: false, files: [], ...(threadTs ? { threadTs } : {}) });
function slackBrain(): SlackBrain & { seen: { text: string; facts: string }[] } {
  const seen: { text: string; facts: string }[] = [];
  return {
    seen,
    async judge(x): Promise<JudgeOut> {
      seen.push({ text: x.text, facts: x.facts });
      if (/meetings/.test(x.text)) { const n = /this week since [^:]+: (\d+)/.exec(x.facts)?.[1]; return { category: 'data_question', said: ['Asks how many meetings were booked this week'], needs: 'The number', reply: n ? `We've booked ${n} meetings this week so far (from our booking records).` : 'Let me check and come back.', confident: !!n, unknown: n ? [] : ['meetings this week'] }; }
      if (/FYI/.test(x.text)) return { category: 'fyi', said: [], needs: '', reply: '', confident: true, unknown: [] };
      return { category: 'problem', said: ['Says the leads look off'], needs: 'A look at the lead list', reply: 'Thanks Carla, looking into the list now.', confident: true, unknown: [] };
    },
  };
}
const ev = (ts: string, extra: Record<string, string> = {}, channel = 'C0ACME0001') => db.query(`INSERT INTO hook_events (source, event, info) VALUES ('slack','message',$1)`, [{ channel, ts, user: 'U_CLIENT', ...extra }]);

test('Atlas watches Slack: a client question / problem → one message + a Slack draft card with real numbers; thanks, FYI, Dulcy\'s own, other channels and "already talking" stay quiet; no repeat after a restart', { skip }, async () => {
  const c = cfg();
  const threads: Record<string, SlackMessage[]> = {
    '1764522000.000100': [sm('1764522000.000100', 'U_CLIENT', 'How many meetings have we booked this week?')],
    '1764522001.000100': [sm('1764522001.000100', 'U_CLIENT', 'thanks!')],
    '1764522002.000100': [sm('1764522002.000100', 'U_CLIENT', 'FYI we are off Friday')],
    '1764522003.000100': [sm('1764522003.000100', 'U_JOSH', 'Posted the report')],
    '1764522004.000100': [sm('1764522004.000100', 'U_CLIENT', 'Earlier question'), sm('1764522005.000100', 'U_JOSH', 'On it', '1764522004.000100'), sm('1764522006.000100', 'U_CLIENT', 'The leads look off this week', '1764522004.000100')],
  };
  const reader = fakeSlack({ threads });
  const brain = slackBrain();
  const facts = async () => 'Meetings booked (Airtable Emails, Meeting Booked At): this week since Mon, Nov 30: 3; last 7 days: 4; this month: 9.';
  // First look: the events cursor starts at the newest event (old events are never messaged).
  await ev('1764500000.000100');
  let r = await slackClientWatch(db, c, { reader, brain, facts }, T0, { poll: false });
  assert.equal(r.candidates, 0);

  await ev('1764522000.000100'); await ev('1764522001.000100'); await ev('1764522002.000100');
  await ev('1764522003.000100', { user: 'U_JOSH' }); await ev('1764522006.000100', { thread_ts: '1764522004.000100' });
  await ev('1764522007.000100', {}, 'C0INTERNAL1');
  const now = new Date(Number('1764522007') * 1000);
  r = await slackClientWatch(db, c, { reader, brain, facts }, now, { poll: false });
  assert.equal(r.candidates, 5, 'the internal channel is not a candidate');
  assert.equal(r.messages, 1, JSON.stringify(r.reasons));
  assert.ok(!brain.seen.some((s) => /thanks/.test(s.text)), 'thanks never reaches the model');
  assert.ok(!brain.seen.some((s) => /leads look off/.test(s.text)), 'Josh replied 1 second earlier in that thread: quiet, no model call');
  assert.ok(r.reasons.some((x) => /not important: fyi/.test(x)));
  assert.ok(r.reasons.some((x) => /from the Dulcy team/.test(x)));
  const m = (await db.query(`SELECT m.author, m.kind, m.text, m.tools, m.link, t.watch_key FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id`)).rows;
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].author, m[0].kind, m[0].link, m[0].watch_key], ['Atlas', 'needs_you', 'clients/recACMEACMEACME01', null], "Atlas's one ongoing chat");
  assert.match(m[0].text, /\*\*Carla Client\*\* \(Acme Co\) wrote in your Slack channel/);
  assert.match(m[0].text, /Nothing is posted until you tap Send/);
  assert.deepEqual(m[0].tools.map((t: any) => [t.name, t.card]), [['draft_slack', 'send:1']]);
  const d = (await db.query(`SELECT channel, status, payload FROM hq_chat_sends WHERE id=1`)).rows[0];
  assert.deepEqual([d.channel, d.status, d.payload.channel, d.payload.threadTs, d.payload.body], ['slack', 'draft', 'C0ACME0001', '1764522000.000100', 'We\'ve booked 3 meetings this week so far (from our booking records).'], 'the real number, from the facts');

  // A restart: the same events are read again from scratch (cursor reset); nothing repeats.
  await db.query(`UPDATE hq_watch_state SET cursor='0' WHERE name='atlas-slack-events'`);
  const calls = brain.seen.length;
  r = await slackClientWatch(db, c, { reader, brain, facts }, now, { poll: false });
  assert.deepEqual([r.messages, brain.seen.length], [0, calls]);

  // Posting needs Alex's tap: the card's Send posts once, in the client's thread, by the bot.
  const posts: any[] = [];
  _setChatSlackFetch((async (u: string, init: any) => { posts.push({ u: String(u), body: JSON.parse(init.body) }); return new Response(JSON.stringify({ ok: true, channel: 'C0ACME0001', ts: '1764522100.000100' })); }) as any);
  const s1 = await sendDraft(db, c, 1, 'Alex');
  assert.equal((s1.view as any).status, 'sent');
  assert.deepEqual([posts.length, posts[0].u.endsWith('/chat.postMessage'), posts[0].body.channel, posts[0].body.thread_ts], [1, true, 'C0ACME0001', '1764522000.000100']);
  assert.equal((await sendDraft(db, c, 1, 'Alex')).status, 409, 'once');
  assert.equal(posts.length, 1);
});

test('Atlas Slack poll (no events): first look records, then a new client message is handled once', { skip }, async () => {
  const c = cfg();
  const history: Record<string, SlackMessage[]> = { C0ACME0001: [] };
  const threads: Record<string, SlackMessage[]> = {};
  const reader = fakeSlack({ history, threads });
  const brain = slackBrain();
  let r = await slackClientWatch(db, c, { reader, brain, facts: null }, T0, { poll: true });
  assert.equal(r.messages, 0);
  const ts = (T0.getTime() / 1000 + 60).toFixed(6);
  history.C0ACME0001.push(sm(ts, 'U_CLIENT', 'The leads look off this week'));
  threads[ts] = [sm(ts, 'U_CLIENT', 'The leads look off this week')];
  r = await slackClientWatch(db, c, { reader, brain, facts: null }, at(3), { poll: true });
  assert.equal(r.messages, 1);
  r = await slackClientWatch(db, c, { reader, brain, facts: null }, at(6), { poll: true });
  assert.equal(r.messages, 0, 'never twice');
});

test('Ledger watches money: first look records; a payment → one Ledger message; a draft invoice → nothing; no repeat', { skip }, async () => {
  const c = cfg();
  let invoices: MoneyInvoice[] = [{ id: 'i1', number: 'INV-1', contact: 'Acme', total: 3000, amountDue: 3000, amountPaid: 0, status: 'AUTHORISED', dueMs: T0.getTime() + 5 * 86_400_000, currency: 'USD' }];
  const reader: MoneyReader = { async changedSince() { return invoices; }, async overdue() { return []; } };
  let r = await ledgerMoneyWatch(db, c, { reader }, T0);
  assert.equal(r.first, true);
  invoices = [{ ...invoices[0], amountDue: 0, amountPaid: 3000, status: 'PAID' }, { id: 'i2', number: 'INV-2', contact: 'Beta', total: 500, amountDue: 500, amountPaid: 0, status: 'DRAFT', dueMs: 0, currency: 'USD' }];
  r = await ledgerMoneyWatch(db, c, { reader }, at(15));
  assert.deepEqual([r.events, r.messages], [1, 1]);
  const m = (await db.query(`SELECT author, text FROM hq_chat_messages`)).rows;
  assert.equal(m[0].author, 'Ledger');
  assert.match(m[0].text, /\*\*Payment received:\*\* Acme paid invoice INV-1 \(\$3,000, paid in full\)/);
  assert.ok(!/Beta/.test(m[0].text), 'a draft invoice is not news');
  r = await ledgerMoneyWatch(db, c, { reader }, at(30));
  assert.equal(r.messages, 0);
});

test('agent watch tick runs the watches on their cadence (Gmail every 2 minutes); the HQ registry shows each agent\'s watches', { skip }, async () => {
  const c = cfg();
  const box = [mk({ id: 'q0', internalMs: T0.getTime() - 13 * 3_600_000 })]; // older than the 12-hour switch-over look
  const reader = fakeGmail(box);
  const brain = gmailBrain({ proposal: 'proposal_reply' });
  const deps = { close: null, gmail: { reader, brain, closeFacts: null }, slack: { reader: null }, ledger: { reader: null } };
  let t = await agentWatchTick(db, c, deps as any, T0);
  assert.ok(t.ran.some((x) => x.startsWith('cole-gmail')));
  box.push(mk({ id: 'q1', subject: 'Re: proposal', internalMs: at(1).getTime() }));
  t = await agentWatchTick(db, c, deps as any, at(1));
  assert.ok(!t.ran.some((x) => x.startsWith('cole-gmail')), 'not due yet');
  t = await agentWatchTick(db, c, deps as any, at(2));
  assert.ok(t.ran.includes('cole-gmail:1/1'), 'within 2–3 minutes of arriving');

  await db.query(`INSERT INTO hq_gmail (id, email, sealed_token) VALUES (1,$1,'sealed')`, [ME]);
  const owner = await watchLines(db, c, { agent: 'Cole', owner: true });
  const gm = owner.lines.find((l) => l.id === 'cole-gmail')!;
  assert.equal(gm.on, true);
  assert.ok(gm.lastCheck, 'last check shown');
  assert.ok(owner.rules.some((x) => /30 minutes/.test(x)));
  const member = await watchLines(db, c, { agent: 'Cole', owner: false });
  assert.ok(!member.lines.some((l) => l.id === 'cole-gmail'), 'members never see Alex\'s Gmail watch');
  const atlas = await watchLines(db, cfg({ slackBotToken: undefined }), { agent: 'Atlas', owner: true });
  assert.equal(atlas.lines.find((l) => l.id === 'atlas-slack')!.why, 'no SLACK_BOT_TOKEN');
});

// 2026-12-02: Atlas answered "No answer." after reading the GMG tasks (it ended right after its look-ups with no words).
test('an empty reply is asked for once more, with no tools, and that answer is saved', { skip }, async () => {
  const c = cfg();
  const calls: { tools: number; last: string }[] = [];
  const model: ChatModel = async (_s, _v, messages, tools) => {
    calls.push({ tools: tools.length, last: JSON.stringify(messages.at(-1)) });
    return calls.length === 1 ? { content: [], stop_reason: 'end_turn' } : { content: [{ type: 'text', text: 'Held: nothing goes to GMG.' }], stop_reason: 'end_turn' };
  };
  const r = await chatTurn({ db, cfg: c, at: { list: async () => [] } as any, model, user: { id: ownerId, email: 'owner@example.test', name: 'Alex', role: 'owner' } as any }, { agent: 'Atlas', message: 'hold the GMG copy' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].tools, 0, 'the second ask has no tools');
  assert.match(calls[1].last, /You wrote no answer/);
  assert.equal(r.reply.text, 'Held: nothing goes to GMG.');
});

// 2026-12-02: Echo could only count 30 days of replies ("why can't the agent look back more than 30 days?").
test('reply_counts reaches 60+ days and filters one client in Airtable', { skip }, async () => {
  const c = cfg();
  const formulas: string[] = [];
  const at = { list: async (table: string, formula: string) => {
    formulas.push(formula);
    if (table === 'tblcjRBGJEWh5KgOt') return [{ id: 'recW1', fields: { ID: 72, Name: 'Twenty West Media (Internal)' } }, { id: 'recW2', fields: { ID: 5, Name: 'Dulcy' } }];
    return [{ id: 'e1', fields: { 'Workspace ID (Bison)': 72, 'Lead Status': 'Interested' } }, { id: 'e2', fields: { 'Workspace ID (Bison)': 72, 'Lead Status': 'Interested' } }];
  } };
  let result = '';
  const model: ChatModel = async (_s, _v, messages) => {
    if (!result && JSON.stringify(messages.at(-1)).includes('tool_result')) result = JSON.stringify(messages.at(-1));
    return result ? { content: [{ type: 'text', text: '2 interested in 60 days.' }], stop_reason: 'end_turn' }
      : { content: [{ type: 'tool_use', id: 't1', name: 'reply_counts', input: { client: 'Twenty West', days: 60 } }], stop_reason: 'tool_use' };
  };
  await chatTurn({ db, cfg: c, at: at as any, model, user: { id: ownerId, email: 'owner@example.test', name: 'Alex', role: 'owner' } as any }, { agent: 'Echo', message: 'positive replies last 60 days?' });
  const emails = formulas.find((f) => f.includes('Latest Reply Time'))!;
  assert.match(emails, /DATEADD\(NOW\(\),-60,'days'\)/);
  assert.match(emails, /'72'/, 'filtered to the client\'s workspace in Airtable');
  assert.doesNotMatch(emails, /'5'/);
  assert.match(result, /Interested\\":2/);
});
