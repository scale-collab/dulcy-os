// Atlas calls Alex for a SERIOUS client-negative message (Alex 2026-12-11): upset, a billing dispute ("you billed me for
// 5 booked calls, 2 didn't show, can you relook?"), or wants to leave / cancel / pause. Routine notes ("today's call
// no-showed") never call. Sources: the client Slack channels (Atlas's watch) and client emails (the Gmail watch, only
// when the sender is a client). Fakes only: fake Slack, Gmail, model and client lookup; nothing is called or texted.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { upsertUser } from '../src/hq/auth.js';
import type { GmailMsg } from '../src/hq/gmail.js';
import { gmailWatch, type GmailBrain, type GmailReader, type ClassifyOut } from '../src/hq/gmailWatch.js';
import { slackClientWatch, type SlackBrain, type SlackReader, type JudgeOut } from '../src/hq/slackWatch.js';
import { URGENT_INFO, URGENT_TYPES, clientNegativeItem, queueUrgent, seriousNegative } from '../src/hq/urgentQueue.js';
import { TEXT_HEAD } from '../src/hq/urgentCalls.js';
import type { SlackMessage } from '../src/providers/slack.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const ME = 'alex@dulcy.test';
const T0 = new Date('2026-11-30T17:00:00.000Z'); // Monday 12:00 New York
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
// Fake values only (555 numbers, made-up SID and token).
const URGENT_ENV = { URGENT_CALLS: 'on', TWILIO_ACCOUNT_SID: `AC${'a'.repeat(32)}`, TWILIO_AUTH_TOKEN: 'test-auth-token-0123456789', TWILIO_FROM: '+15550001111', URGENT_CALL_TO: '+15550002222' };
function cfg(env: Record<string, string> = URGENT_ENV): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', SLACK_BOT_TOKEN: 'xoxb-test', ...env } as NodeJS.ProcessEnv), knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined, closeApiKey: undefined };
}

const BILLING = "Hey, you billed me for 5 booked calls, 2 didn't show, can you relook?";
const ROUTINE = "Today's call no-showed.";

// ---------- pure ----------
test('the classification → urgent mapping: serious vs routine (Alex\'s two examples)', () => {
  assert.equal(seriousNegative('billing_dispute', BILLING), 'billing_dispute', 'Alex: a billing dispute is urgent');
  assert.equal(seriousNegative('none', ROUTINE), 'none', 'Alex: a routine no-show note is not');
  assert.equal(seriousNegative('upset', ROUTINE), 'none', 'the model calling a routine note "upset" is not enough: no unhappy words');
  assert.equal(seriousNegative('billing_dispute', 'Can we move Thursday\'s call to Friday?'), 'none', 'a "billing dispute" must name money');
  assert.equal(seriousNegative('leaving', 'We want to pause the campaigns after this month.'), 'leaving');
  assert.equal(seriousNegative('leaving', 'We are thinking of cancelling, honestly.'), 'leaving');
  assert.equal(seriousNegative('leaving', 'Can you send the report?'), 'none', '"leaving" must say leave / cancel / pause');
  assert.equal(seriousNegative('upset', 'Honestly really disappointed, 6 weeks and no results.'), 'upset');
  for (const t of ['Can we add a new campaign for dentists?', 'What time is the call tomorrow?', 'Thanks, the list looks great!']) assert.equal(seriousNegative('none', t), 'none', t);
  // Only the client's own words count (a quoted older email saying "cancel" does not).
  assert.equal(seriousNegative('leaving', 'Sounds good.\n\nOn Mon, Nov 30, 2026 Alex wrote:\n> you can cancel anytime'), 'none');
  assert.equal(seriousNegative('something_else', BILLING), 'none');
});

test('the urgent item: Atlas, one key per message, client name + what they said + what is needed', () => {
  const it = clientNegativeItem({ source: 'slack', id: 'C0ACME0001:1764522000.000100', client: 'Acme Co', kind: 'billing_dispute', said: "2 of 5 billed calls didn't show", link: 'chat/Atlas/4', ref: 'slack-in:C0ACME0001:1764522000.000100' });
  assert.deepEqual([it.type, it.agent, it.key, it.link], ['client_negative', 'Atlas', 'client-negative:slack:C0ACME0001:1764522000.000100', 'chat/Atlas/4']);
  assert.equal(it.what, "Acme Co disputes a bill: 2 of 5 billed calls didn't show");
  assert.equal(it.need, 'Reply to Acme Co today; they dispute the invoice');
  assert.equal(clientNegativeItem({ source: 'email', id: 'm1', client: 'Acme Co', kind: 'leaving', said: 'wants to pause', link: 'x' }).need, 'Reply to Acme Co today; they want to leave or pause');
  assert.ok(URGENT_TYPES.includes('client_negative'));
  assert.equal(URGENT_INFO.client_negative.agent, 'Atlas');
  assert.equal(TEXT_HEAD.client_negative, 'Client upset');
});

// ---------- with Postgres ----------
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_chat_threads, hq_chat_messages, hq_chat_sends, hq_agent_msg_push, hq_push_watch, hq_push_seen, hq_watch_state, hq_gmail, hq_urgent_calls, hq_urgent_settings RESTART IDENTITY CASCADE');
  await db.query(`DELETE FROM hook_events WHERE source='slack'`);
  await upsertUser(db, 'owner@example.test', 'owner', 'correct horse battery staple', 'Alex');
});
const urgentRows = async () => (await db.query(`SELECT type, agent, dedupe_key, what, need, link, ref FROM hq_urgent_calls ORDER BY id`)).rows;

test('dedupe: the same message key queues one urgent call, ever; off on the server = nothing', { skip }, async () => {
  const it = clientNegativeItem({ source: 'email', id: 'm9', client: 'Acme Co', kind: 'upset', said: 'no results', link: 'clients/recACMEACMEACME01' });
  assert.ok(await queueUrgent(db, cfg(), it, T0));
  assert.equal(await queueUrgent(db, cfg(), it, at(5)), null, 'already handed over');
  assert.equal(await queueUrgent(db, cfg({ ...URGENT_ENV, URGENT_CALLS: '' }), { ...it, key: 'client-negative:email:m10' }, T0), null, 'calls off: nothing');
  assert.equal((await urgentRows()).length, 1);
});

// Slack fakes
const sm = (ts: string, user: string, text: string): SlackMessage => ({ ts, user, text, bot: false, files: [] });
function fakeSlack(history: SlackMessage[]): SlackReader {
  return {
    async channels() { return [{ channel: 'C0ACME0001', client: 'Acme Co', wsRec: 'recACMEACMEACME01', wsId: 7 }]; },
    async history(_ch, oldest) { return history.filter((m) => Number(m.ts) > Number(oldest)); },
    async replies(_ch, ts) { return history.filter((m) => m.ts === ts); },
    async user(id) { return id === 'U_CLIENT' ? { id, name: 'Carla Client', teamId: 'T_ACME', guest: false, bot: false } : null; },
    async team() { return 'T_DULCY'; },
  };
}
const slackBrain = (): SlackBrain => ({
  async judge(x): Promise<JudgeOut> {
    if (/billed/.test(x.text)) return { category: 'needs_alex', said: ['Disputes the bill for 2 no-shows'], needs: 'A relook at the invoice', reply: 'Hi Carla, looking at it now.', confident: true, unknown: [], negative: 'billing_dispute', negativeSaid: "2 of 5 billed calls didn't show" };
    if (/pause/.test(x.text)) return { category: 'fyi', said: ['Wants to pause'], needs: '', reply: '', confident: true, unknown: [], negative: 'leaving', negativeSaid: 'wants to pause after December' };
    return { category: 'fyi', said: ['A call no-showed'], needs: '', reply: '', confident: true, unknown: [], negative: 'none', negativeSaid: '' };
  },
});

test('Slack: a billing dispute and a "pause" → Atlas\'s message + one urgent call each (linked to the chat); a routine no-show note → nothing; never twice', { skip }, async () => {
  const c = cfg();
  const history: SlackMessage[] = [];
  const reader = fakeSlack(history);
  let r = await slackClientWatch(db, c, { reader, brain: slackBrain(), facts: null }, T0, { poll: true }); // first look records
  const ts = (n: number) => (T0.getTime() / 1000 + n).toFixed(6);
  history.push(sm(ts(60), 'U_CLIENT', BILLING), sm(ts(61), 'U_CLIENT', ROUTINE), sm(ts(62), 'U_CLIENT', 'We want to pause after December.'));
  r = await slackClientWatch(db, c, { reader, brain: slackBrain(), facts: null }, at(3), { poll: true });
  assert.equal(r.urgent, 2, JSON.stringify(r.reasons));
  assert.equal(r.messages, 2, 'the "pause" is an fyi by category but still reaches Alex');
  const u = await urgentRows();
  assert.deepEqual(u.map((x) => [x.type, x.agent, x.dedupe_key]), [
    ['client_negative', 'Atlas', `client-negative:slack:C0ACME0001:${ts(60)}`],
    ['client_negative', 'Atlas', `client-negative:slack:C0ACME0001:${ts(62)}`],
  ]);
  assert.equal(u[0].what, "Acme Co disputes a bill: 2 of 5 billed calls didn't show.");
  assert.equal(u[0].need, 'Reply to Acme Co today; they dispute the invoice.');
  const thread = Number((await db.query(`SELECT id FROM hq_chat_threads WHERE agent='Atlas'`)).rows[0].id);
  assert.equal(u[0].link, `chat/Atlas/${thread}`);
  assert.equal(u[0].ref, `slack-in:C0ACME0001:${ts(60)}`);
  assert.equal(u[1].what, 'Acme Co wants to leave, cancel or pause: wants to pause after December.');
  // A restart: the cursor goes back; nothing calls again.
  await db.query(`UPDATE hq_watch_state SET cursor=$1 WHERE name='atlas-slack:C0ACME0001'`, [ts(1)]);
  r = await slackClientWatch(db, c, { reader, brain: slackBrain(), facts: null }, at(6), { poll: true });
  assert.equal(r.urgent ?? 0, 0);
  assert.equal((await urgentRows()).length, 2);
});

// Gmail fakes
const mk = (o: Partial<GmailMsg> & { id: string }): GmailMsg => ({
  threadId: o.id, internalMs: at(1).getTime(), labels: ['INBOX', 'UNREAD'], from: 'Carla <carla@acme.test>', fromEmail: 'carla@acme.test', fromName: 'Carla',
  to: ME, cc: '', subject: 'Invoice', date: 'Mon, 30 Nov 2026', messageId: `<${o.id}@mail.test>`, headers: {}, text: BILLING, calendar: '', ...o,
});
function fakeGmail(box: GmailMsg[]): GmailReader {
  return {
    async mailbox() { return ME; },
    async list(q) { return /^\(from:/.test(q) ? [] : box.filter((m) => m.labels.includes('INBOX')).slice().reverse().map((m) => ({ id: m.id, threadId: m.threadId })); },
    async message(id) { const m = box.find((x) => x.id === id); if (!m) throw new Error('gone'); return m; },
    async thread(t) { return box.filter((x) => x.threadId === t); },
  };
}
const gmailBrain = (): GmailBrain => ({
  async classify(x): Promise<ClassifyOut> {
    // The model may flag anyone's email; only a client's calls (the sender check).
    if (/billed/.test(x.text)) return { category: /acme/.test(x.from) ? 'client_request' : 'prospect_question', needsAlex: true, why: '', negative: 'billing_dispute', negativeSaid: "2 of 5 billed calls didn't show" };
    return { category: 'fyi', needsAlex: false, why: '', negative: 'none', negativeSaid: '' };
  },
  async draft() { return { who: 'Carla, Acme Co', said: ['Disputes the bill'], needs: 'A relook', missing: [], reply: 'Hi Carla, checking now.\nAlex', prep: [], meetingTitle: '' }; },
});

test('Gmail: a client\'s billing dispute → Atlas + one urgent call; the same words from a non-client → no call; never twice', { skip }, async () => {
  const c = cfg();
  const box: GmailMsg[] = [mk({ id: 'old', internalMs: T0.getTime() - 13 * 3_600_000 })];
  const reader = fakeGmail(box);
  const looked: string[] = [];
  const clientOf = async (email: string) => { looked.push(email); return email.endsWith('@acme.test') ? { id: 'recACMEACMEACME01', name: 'Acme Co' } : null; };
  await gmailWatch(db, c, { reader, brain: gmailBrain(), closeFacts: null, clientOf }, T0); // first look records
  box.push(
    mk({ id: 'g1' }),
    mk({ id: 'g2', fromEmail: 'pat@prospect.test', from: 'Pat <pat@prospect.test>', fromName: 'Pat' }),
    mk({ id: 'g3', fromEmail: 'bob@acme.test', from: 'Bob <bob@acme.test>', text: ROUTINE, subject: 'Call today' }),
  );
  const r = await gmailWatch(db, c, { reader, brain: gmailBrain(), closeFacts: null, clientOf }, at(2));
  assert.equal(r.urgent, 1, JSON.stringify(r.reasons));
  assert.deepEqual(looked.sort(), ['carla@acme.test', 'pat@prospect.test'], 'the client check runs only for a serious negative');
  const u = await urgentRows();
  assert.equal(u.length, 1);
  assert.deepEqual([u[0].type, u[0].agent, u[0].dedupe_key, u[0].ref], ['client_negative', 'Atlas', 'client-negative:email:g1', 'gmail-in:g1']);
  assert.equal(u[0].need, 'Reply to Acme Co today; they dispute the invoice.');
  const thread = Number((await db.query(`SELECT id FROM hq_chat_threads WHERE agent='Atlas'`)).rows[0].id);
  assert.equal(u[0].link, `chat/Atlas/${thread}`, 'links to Atlas\'s message about it');
  const authors = (await db.query(`SELECT author, dedupe_key FROM hq_chat_messages ORDER BY id`)).rows.map((x) => `${x.author}:${String(x.dedupe_key).split(':')[1]}`);
  assert.deepEqual(authors, ['Atlas:g1', 'Cole:g2'], 'the client\'s email goes to Atlas; the non-client\'s stays a normal Cole message, no call');
  // Seen again (overlap after a restart): no second call.
  await db.query(`UPDATE hq_watch_state SET cursor=$1 WHERE name='cole-gmail'`, [String(T0.getTime())]);
  await gmailWatch(db, c, { reader, brain: gmailBrain(), closeFacts: null, clientOf }, at(4));
  assert.equal((await urgentRows()).length, 1);
});

test('Gmail: no client lookup available (no Airtable) → never a call', { skip }, async () => {
  const c = cfg();
  const box: GmailMsg[] = [mk({ id: 'old', internalMs: T0.getTime() - 13 * 3_600_000 })];
  const reader = fakeGmail(box);
  await gmailWatch(db, c, { reader, brain: gmailBrain(), closeFacts: null }, T0);
  box.push(mk({ id: 'g1' }));
  const r = await gmailWatch(db, c, { reader, brain: gmailBrain(), closeFacts: null }, at(2));
  assert.equal(r.urgent ?? 0, 0);
  assert.equal((await urgentRows()).length, 0);
});
