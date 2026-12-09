// Draft cards close themselves (Alex 2026-12-09): once Alex answered the conversation himself in Gmail, Close (email,
// text, call) or Slack, the open Send card is cancelled and never sent. Fakes only: no live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { upsertUser } from '../src/hq/auth.js';
import { draftAnsweredWatch, gmailAnswered, isOutgoing, type DraftAnsweredDeps } from '../src/hq/draftAnswered.js';
import type { GmailMsg } from '../src/hq/gmail.js';
import type { CloseActivity } from '../src/providers/close.js';
import type { SlackMessage } from '../src/providers/slack.js';
import type { SlackReader } from '../src/hq/slackWatch.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const T0 = new Date('2026-12-09T17:00:00.000Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const ALEX = 'U070Z26377C';
let db: Db;
let uid = 0;

function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), SLACK_BOT_TOKEN: 'xoxb-test' } as NodeJS.ProcessEnv), closeApiKey: undefined, airtableApiKey: undefined };
}
const gm = (o: Partial<GmailMsg>): GmailMsg => ({ id: 'x', threadId: 't1', internalMs: T0.getTime(), labels: ['INBOX'], from: '', fromEmail: 'jane@lead.test', fromName: '', to: '', cc: '', subject: '', date: '', messageId: '', headers: {}, text: '', calendar: '', ...o });
const act = (o: Partial<CloseActivity>): CloseActivity => ({ id: 'a', type: 'SMS', at: at(5).toISOString(), direction: 'outgoing', subject: '', text: 'hi', status: 'sent', disposition: '', durationSec: null, userName: 'Alex', ...o });
const sm = (o: Partial<SlackMessage>): SlackMessage => ({ ts: String(at(5).getTime() / 1000), user: ALEX, text: 'on it', bot: false, files: [], ...o });

async function card(channel: string, payload: Record<string, unknown>, created = T0): Promise<number> {
  const th = Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title) VALUES ($1,'Cole','user','t') RETURNING id`, [uid])).rows[0].id);
  return Number((await db.query(`INSERT INTO hq_chat_sends (thread_id, agent, channel, payload, created_by, created_at) VALUES ($1,'Cole',$2,$3,$4,$5) RETURNING id`,
    [th, channel, JSON.stringify({ subject: '', body: 'draft', ...payload }), uid, created])).rows[0].id);
}
const status = async (id: number) => (await db.query(`SELECT status, decided_by, result FROM hq_chat_sends WHERE id=$1`, [id])).rows[0];

test('pure: what counts as Alex answering', () => {
  assert.equal(isOutgoing({ type: 'SMS', direction: 'outgoing', status: '' }), true);
  assert.equal(isOutgoing({ type: 'Call', direction: 'outgoing', status: '' }), true);
  assert.equal(isOutgoing({ type: 'Email', direction: 'outgoing', status: 'draft' }), false, 'a Close draft is not an answer');
  assert.equal(isOutgoing({ type: 'SMS', direction: 'incoming', status: '' }), false);
  assert.equal(gmailAnswered([gm({ labels: ['SENT'], internalMs: at(5).getTime() })], T0.getTime()), true);
  assert.equal(gmailAnswered([gm({ labels: ['SENT', 'DRAFT'], internalMs: at(5).getTime() })], T0.getTime()), false, 'a Gmail draft is not sent');
  assert.equal(gmailAnswered([gm({ labels: ['SENT'], internalMs: at(-30).getTime() })], T0.getTime()), false, 'sent before the card');
});

before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_chat_threads, hq_chat_messages, hq_chat_sends RESTART IDENTITY CASCADE');
  await upsertUser(db, 'owner@example.test', 'owner', 'correct horse battery staple', 'Alex');
  uid = Number((await db.query(`SELECT id FROM hq_users`)).rows[0].id);
});

test('Gmail, Close text and Slack: answered cards close; unanswered, sent and other cards stay', { skip }, async () => {
  const gThread = await card('gmail', { to: 'jane@lead.test', threadId: 't1' });
  const gOpen = await card('gmail', { to: 'sam@lead.test', threadId: 't2' });
  const gNoThread = await card('gmail', { to: 'pat@lead.test' });
  const sms = await card('sms', { to: '+16182014143', leadId: 'lead_abc' });
  const smsOpen = await card('sms', { to: '+16182014144', leadId: 'lead_def' });
  const closeMail = await card('close', { to: 'kim@lead.test', leadId: 'lead_ghi' });
  const slackThread = await card('slack', { channel: 'C0CLIENT01', threadTs: '1765299000.000100', client: 'Acme' });
  const slackTop = await card('slack', { channel: 'C0CLIENT02', threadTs: '1765299000.000200', client: 'Beta' });
  const slackOpen = await card('slack', { channel: 'C0CLIENT03', threadTs: '1765299000.000300', client: 'Gamma' });
  const old = await card('gmail', { to: 'old@lead.test', threadId: 't9' }, at(-20 * 24 * 60));
  const wise = await card('wise', { to: 'payroll' });
  await db.query(`UPDATE hq_chat_sends SET status='sent' WHERE id=$1`, [wise]);

  const threads: Record<string, GmailMsg[]> = {
    t1: [gm({ id: 'in' }), gm({ id: 'out', labels: ['SENT'], internalMs: at(4).getTime() })],
    t2: [gm({ id: 'in2', threadId: 't2' }), gm({ id: 'd', threadId: 't2', labels: ['SENT', 'DRAFT'], internalMs: at(4).getTime() })],
    t9: [gm({ id: 'o', threadId: 't9', labels: ['SENT'], internalMs: at(4).getTime() })],
  };
  const queries: string[] = [];
  const acts: Record<string, CloseActivity[]> = {
    lead_abc: [act({ type: 'SMS' })],
    lead_def: [act({ type: 'SMS', direction: 'incoming' }), act({ type: 'SMS', at: at(-60).toISOString() })],
    lead_ghi: [],
  };
  const replies: Record<string, SlackMessage[]> = {
    C0CLIENT01: [sm({ ts: '1765299000.000100', user: 'UCLIENT', text: 'question?' }), sm({ user: 'UJOSH' })],
    C0CLIENT02: [sm({ ts: '1765299000.000200', user: 'UCLIENT' })],
    C0CLIENT03: [sm({ ts: '1765299000.000300', user: 'UCLIENT' }), sm({ user: 'UBOT', bot: true })],
  };
  const history: Record<string, SlackMessage[]> = { C0CLIENT02: [sm({ user: ALEX, text: 'answered at the top' })], C0CLIENT03: [sm({ user: 'UJOSH', text: 'weekly report' })] };
  const slack: SlackReader = {
    channels: async () => [],
    history: async (ch) => history[ch] ?? [],
    replies: async (ch) => replies[ch] ?? [],
    user: async (id) => ({ id, name: id, teamId: id === 'UCLIENT' ? 'TCLIENT' : 'TDULCY', guest: false, bot: id === 'UBOT' }),
    team: async () => 'TDULCY',
  };
  const deps: DraftAnsweredDeps = {
    gmail: { thread: async (t) => threads[t] ?? [], sentTo: async (to, s) => { queries.push(`${to}>${s}`); return to === 'pat@lead.test' || to === 'kim@lead.test' ? [{ id: 'sent1' }] : []; } },
    close: { activities: async (lead) => acts[lead] ?? [] },
    slack,
  };
  const r = await draftAnsweredWatch(db, cfg(), deps, at(10));
  assert.equal(r.closed, 6, r.reasons.join('; '));
  for (const id of [gThread, gNoThread, closeMail]) assert.equal((await status(id)).status, 'cancelled', `#${id}`);
  assert.deepEqual(await status(sms), { status: 'cancelled', decided_by: 'Alex (answered in a text)', result: 'Not sent: Alex already answered in a text' });
  assert.equal((await status(gThread)).decided_by, 'Alex (answered in Gmail)');
  assert.equal((await status(slackThread)).decided_by, 'Alex (answered in Slack)', 'a Dulcy person replied in the thread');
  assert.equal((await status(slackTop)).status, 'cancelled', 'Alex wrote in the channel');
  for (const id of [gOpen, smsOpen, slackOpen, old]) assert.equal((await status(id)).status, 'draft', `#${id} stays open`);
  assert.equal((await status(wise)).status, 'sent');
  assert.ok(queries.includes(`pat@lead.test>${Math.floor((T0.getTime() - 10 * 60_000) / 1000)}`), 'Gmail search starts 10 minutes before the card');

  const again = await draftAnsweredWatch(db, cfg(), deps, at(15));
  assert.equal(again.closed, 0, 'nothing twice');
});

test('a system not connected or a failing check leaves the card as it is', { skip }, async () => {
  const g = await card('gmail', { to: 'jane@lead.test', threadId: 't1' });
  const s = await card('sms', { to: '+16182014143', leadId: 'lead_abc' });
  const r = await draftAnsweredWatch(db, cfg(), { gmail: { thread: async () => { throw new Error('token expired'); }, sentTo: async () => [] }, close: null, slack: null }, at(10));
  assert.equal(r.closed, 0);
  assert.match(r.reasons.join(' '), /token expired/);
  assert.equal((await status(g)).status, 'draft');
  assert.equal((await status(s)).status, 'draft');
});
