// Ada texts Alex first (Alex 2026-12-11). Fake Twilio (a fake fetch: nothing leaves the machine) and fake cards.
// Checks: which signals are texted, quiet hours, the daily cap, each item once, one text per 30 minutes (items that
// come together share one text), no overlap with urgent calls, the switches, and only URGENT_CALL_TO is ever texted.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { upsertUser } from '../src/hq/auth.js';
import { agentMessage } from '../src/hq/agentMessages.js';
import { ADA_TEXTS, adaText, adaTextsTick, adaTextsView, ageLabel, cardItems, pickItems, workingDeadline, type AdaItem, type AdaTextsDeps } from '../src/hq/adaTexts.js';
import { adaTextsState } from '../src/hq/urgentQueue.js';
import { saveUrgentSettings, getUrgentSettings } from '../src/hq/urgentCalls.js';
import { WATCHES, IMPORTANCE_RULES } from '../src/hq/watches.js';
import type { DecisionCard } from '../src/hq/decisions.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
// Fake values only (555 numbers, made-up SID and token).
const ALEX = '+15550002222', FROM = '+15550001111';
const URGENT_ENV = { URGENT_CALLS: 'on', TWILIO_ACCOUNT_SID: `AC${'a'.repeat(32)}`, TWILIO_AUTH_TOKEN: 'test-auth-token-0123456789', TWILIO_FROM: FROM, URGENT_CALL_TO: ALEX };
function cfg(over: Record<string, string> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', ...URGENT_ENV, ...over } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined };
}
const HQ = 'https://hq.test.local/#/';

// Mon 30 Nov 2026, New York is UTC-5.
const NOON = new Date('2026-11-30T17:00:00.000Z'); // 12:00 ET
const LATE = new Date('2026-12-01T04:30:00.000Z'); // 23:30 ET (quiet hours)
const plus = (d: Date, min: number) => new Date(d.getTime() + min * 60_000);
const REC = (n: number) => `rec${String(n).padStart(14, '0')}`;
type Card = Pick<DecisionCard, 'id' | 'title' | 'agent' | 'client' | 'pile' | 'action' | 'created' | 'isReply'>;
const card = (n: number, o: Partial<Card> = {}): Card => ({ id: REC(n), title: `Card ${n}`, agent: 'Atlas', client: 'Acme Co', pile: 'Campaigns', action: 'Approve Plan', created: plus(NOON, -60).toISOString(), isReply: false, ...o });

// ---------- fake Twilio ----------
let sent: { to: string; from: string; body: string }[];
let twilioFails = false;
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  assert.ok(String(input).startsWith('https://api.twilio.com/2010-04-01/Accounts/'), 'only Twilio');
  const f = new URLSearchParams(String(init?.body ?? ''));
  assert.ok(String(input).endsWith('/Messages.json'), 'texts only, never a call');
  if (twilioFails) return new Response(JSON.stringify({ code: 30003, message: 'Unreachable' }), { status: 400 });
  sent.push({ to: f.get('To') ?? '', from: f.get('From') ?? '', body: f.get('Body') ?? '' });
  return new Response(JSON.stringify({ sid: `SM${'1'.repeat(32)}`, status: 'queued' }), { status: 201 });
}) as typeof fetch;

// ---------- pure ----------
test('working hours: 4 working hours from Friday 5 PM ET end Monday noon ET; weekends do not count', () => {
  const fri5pm = Date.parse('2026-11-27T22:00:00.000Z');
  assert.equal(new Date(workingDeadline(fri5pm, 4 * 3_600_000)!).toISOString(), '2026-11-30T17:00:00.000Z');
  const sat = Date.parse('2026-11-28T15:00:00.000Z');
  assert.equal(new Date(workingDeadline(sat, 3_600_000)!).toISOString(), '2026-11-30T15:00:00.000Z', 'Monday 10 AM ET');
  assert.deepEqual([ageLabel(40 * 60_000), ageLabel(5 * 3_600_000), ageLabel(3 * 86_400_000)], ['40 min', '5 h', '3 d']);
});

test('signal selection: a card that holds up a launch (30 min), any card over 4 working hours; never Echo\'s reply drafts', () => {
  const now = NOON.getTime();
  const items = cardItems([
    card(1, { action: 'Launch Campaign', title: 'Launch MJJ #33', created: plus(NOON, -40).toISOString() }),
    card(2, { created: plus(NOON, -120).toISOString() }), // 2 working hours: not yet
    card(3, { created: '2026-11-27T22:00:00.000Z' }), // Fri 5 PM ET: 4 working hours at Mon noon
    card(4, { pile: 'Replies', isReply: true, action: 'Approve Reply', created: '2026-11-25T15:00:00.000Z' }),
    card(5, { action: 'Launch Campaign', created: plus(NOON, -10).toISOString() }), // 10 minutes: not yet
  ], now);
  assert.deepEqual(items.map((i) => [i.key, i.rank, i.link]), [['card:' + REC(1), 0, `decisions/${REC(1)}`], ['card:' + REC(3), 2, `decisions/${REC(3)}`]]);
  assert.equal(items[0].what, 'Your OK holds up "Launch MJJ #33" (40 min)');
  assert.equal(items[1].what, 'Card waiting 3 d: Card 3');
});

test('the text: one item on one line; several = a heading and one line each; long lists end "+N more"', () => {
  const c = cfg();
  const it = (n: number): AdaItem => ({ key: `k${n}`, ref: `r${n}`, what: `Thing ${n}`, link: `decisions/${REC(n)}`, rank: 0, dueAt: 0 });
  assert.equal(adaText(c, [it(1)]), `Ada: Thing 1 → ${HQ}decisions/${REC(1)}`);
  const many = adaText(c, [1, 2, 3, 4, 5, 6, 7].map(it));
  const lines = many.split('\n');
  assert.equal(lines[0], 'Ada: 7 things need you');
  assert.equal(lines.filter((l) => l.startsWith('• ')).length, ADA_TEXTS.maxLines);
  assert.equal(lines[lines.length - 1], `+2 more → ${HQ}needs`);
});

test('pickItems: each item once, never what an urgent call covered, only the last 24 hours, by rank', () => {
  const now = NOON.getTime();
  const it = (key: string, ref: string, rank: number, dueAt = now - 60_000, link = `x/${key}`): AdaItem => ({ key, ref, what: key, link, rank, dueAt });
  const items = [it('a', 'ra', 4), it('b', 'rb', 0), it('c', 'rc', 1), it('d', 'rd', 2), it('e', 're', 2, now - 25 * 3_600_000), it('f', 'rf', 3, now - 60_000, 'decisions/recF')];
  const out = pickItems(items, { texted: new Set(['a']), covered: { refs: new Set(['rc']), keys: new Set(), links: new Set(['decisions/recF']) }, now });
  assert.deepEqual(out.map((i) => i.key), ['b', 'd'], 'a texted before, c and f covered by a call, e became due over 24 hours ago');
});

test('the switch: on once urgent calls are set up; ADA_TEXTS=off or a cap of 0 forces it off; never a number in the reason', () => {
  assert.equal(adaTextsState(cfg()).on, true);
  assert.match(adaTextsState(cfg({ ADA_TEXTS: 'off' })).reason, /ADA_TEXTS=off/);
  assert.equal(adaTextsState(cfg({ ADA_TEXTS_PER_DAY: '0' })).on, false);
  const noCalls = adaTextsState(cfg({ URGENT_CALLS: '' }));
  assert.equal(noCalls.on, false); assert.match(noCalls.reason, /urgent calls/);
  assert.ok(!JSON.stringify(noCalls).includes(ALEX));
  assert.equal(cfg().adaTextsPerDay, 3, 'default 3 a day');
  const w = WATCHES.find((x) => x.id === 'ada-texts')!;
  assert.deepEqual([w.agent, w.where, w.stateName, w.ownerOnly], ['Ada', 'Text (SMS)', 'ada-texts', true], 'an Ada watch, on Ada\'s page');
  assert.ok(IMPORTANCE_RULES.Ada.some((r) => /quiet hours/.test(r)));
});

// ---------- with Postgres ----------
let db: Db;
let ownerId = 0;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  sent = []; twilioFails = false;
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_chat_threads, hq_chat_messages, hq_chat_sends, hq_agent_msg_push, hq_agent_tasks, hq_asks, jobs, hq_push_watch, hq_push_seen, hq_watch_state, hq_urgent_calls, hq_urgent_settings, hq_ada_texts RESTART IDENTITY CASCADE');
  await upsertUser(db, 'owner@example.test', 'owner', 'correct horse battery staple', 'Alex');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE role='owner'`)).rows[0].id);
});
const deps = (cards: Card[] = []): AdaTextsDeps => ({ twilioFetch: fakeFetch, cards: async () => cards });
const textRows = async () => (await db.query(`SELECT status, item_keys, body FROM hq_ada_texts ORDER BY id`)).rows;

test('one text for everything that came together: a launch card, a client message unread 2 h, a task stuck 30 h, a failing job; only to URGENT_CALL_TO', { skip }, async () => {
  const c = cfg();
  // (b) Atlas's client message, posted 2 hours ago, unread.
  await agentMessage(db, 'Atlas', '**Carla Client** (Acme Co) wrote in your Slack channel:\n\n- The leads look off', { kind: 'needs_you', push: 'client', link: 'clients/recACMEACMEACME01', dedupeKey: 'slack-in:C0ACME0001:1764500000.000100' }, plus(NOON, -120));
  // A read one, and a Cole message: never.
  await agentMessage(db, 'Atlas', '**Bob** (Acme Co) wrote in your Slack channel:', { kind: 'needs_you', push: 'client', dedupeKey: 'slack-in:C0ACME0001:1764500001.000100' }, plus(NOON, -120));
  await db.query(`UPDATE hq_chat_messages SET read_at=$1 WHERE dedupe_key LIKE 'slack-in:C0ACME0001:1764500001.000100%'`, [plus(NOON, -60)]);
  await agentMessage(db, 'Cole', 'Jane emailed you', { kind: 'needs_you', push: 'client', dedupeKey: 'gmail-in:m1' }, plus(NOON, -120));
  // (c) a task waiting on Alex for 30 hours, and one for 2 hours (not yet).
  await db.query(`INSERT INTO hq_agent_tasks (agent, title, status, updated_at) VALUES ('Riley','Approve the n8n fix','waiting_alex',$1), ('Atlas','Pick the offer','waiting_alex',$2)`, [plus(NOON, -30 * 60), plus(NOON, -120)]);
  // (c) a non-core job failing 3 times in 2 hours; a core one (Riley's urgent call covers it) never.
  for (let i = 0; i < 3; i++) await db.query(`INSERT INTO jobs (kind, record_id, status, dry_run, updated_at) VALUES ('list.enrich',$2,'failed',false,$1), ('reply.send',$2,'failed',false,$1)`, [plus(NOON, -30 - i), REC(100 + i)]);
  const r = await adaTextsTick(db, c, deps([card(1, { action: 'Launch Campaign', title: 'Launch MJJ #33', created: plus(NOON, -40).toISOString() }), card(2, { pile: 'Replies', isReply: true })]), NOON);
  assert.deepEqual([r.sent, r.items], [1, 4], r.skipped);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].to, sent[0].from], [ALEX, FROM]);
  const lines = sent[0].body.split('\n');
  assert.equal(lines[0], 'Ada: 4 things need you');
  assert.equal(lines[2], `• Your OK holds up "Launch MJJ #33" (40 min) → ${HQ}decisions/${REC(1)}`);
  assert.match(lines[3], /^• Client message unread 2 h: Carla Client \(Acme Co\) → https:\/\/hq\.test\.local\/#\/chat\/Atlas\/\d+$/);
  assert.equal(lines[4], `• Stuck on you 30 h: Riley, Approve the n8n fix → ${HQ}agents/Riley/task/1`);
  assert.equal(lines[5], `• list.enrich failed 3 times in 2 h → ${HQ}agents/Riley/runs/list.enrich`);
  assert.equal((await textRows())[0].status, 'sent');
  const v = await adaTextsView(db, c, NOON);
  assert.deepEqual([v.on, v.perDay, v.sentToday], [true, 3, 1]);
});

test('each item once; one text per 30 minutes (items wait and go together); the daily cap', { skip }, async () => {
  const c = cfg({ ADA_TEXTS_PER_DAY: '2' });
  const cards = [card(1, { action: 'Launch Campaign', created: plus(NOON, -40).toISOString() })];
  assert.equal((await adaTextsTick(db, c, deps(cards), NOON)).sent, 1);
  // 5 minutes later: two new launch cards are due, but a text went out 5 minutes ago.
  cards.push(card(2, { action: 'Resume Campaign', created: plus(NOON, -35).toISOString() }), card(3, { action: 'Top Up Campaign', created: plus(NOON, -31).toISOString() }));
  let r = await adaTextsTick(db, c, deps(cards), plus(NOON, 5));
  assert.deepEqual([r.sent, r.skipped], [0, 'texted in the last 30 minutes']);
  // 31 minutes later: one text with both new cards, never card 1 again.
  r = await adaTextsTick(db, c, deps(cards), plus(NOON, 31));
  assert.deepEqual([r.sent, r.items], [1, 2]);
  assert.ok(!sent[1].body.includes(REC(1)) && sent[1].body.includes(REC(2)) && sent[1].body.includes(REC(3)));
  // The cap (2 today) is reached: a new item waits for tomorrow.
  cards.push(card(4, { action: 'Launch Campaign', created: plus(NOON, 30).toISOString() }));
  r = await adaTextsTick(db, c, deps(cards), plus(NOON, 75));
  assert.deepEqual([r.sent, r.skipped], [0, 'daily cap (2) reached']);
  assert.equal(sent.length, 2);
});

test('quiet hours: no text (it comes after quiet hours); never an item an urgent call covered in the last 24 hours', { skip }, async () => {
  const c = cfg();
  const late = [card(1, { action: 'Launch Campaign', created: plus(LATE, -40).toISOString() })];
  assert.deepEqual([(await adaTextsTick(db, c, deps(late), LATE)).skipped, sent.length], ['quiet hours', 0]);
  // An urgent call already covered the client message (same ref) and card 2 (same link): Ada stays out.
  await agentMessage(db, 'Atlas', '**Carla** (Acme Co) emailed you', { kind: 'needs_you', push: 'client', dedupeKey: 'gmail-in:g1' }, plus(NOON, -120));
  await db.query(`INSERT INTO hq_urgent_calls (type, agent, dedupe_key, what, link, ref, status, created_at) VALUES
    ('client_negative','Atlas','client-negative:email:g1','Acme Co disputes a bill','chat/Atlas/1','gmail-in:g1','called',$1),
    ('campaign_alert','Atlas','report:9','A campaign was paused','decisions/${REC(2)}',NULL,'called',$1)`, [plus(NOON, -90)]);
  const r = await adaTextsTick(db, c, deps([card(2, { action: 'Resume Campaign', created: plus(NOON, -60).toISOString() })]), NOON);
  assert.deepEqual([r.sent, r.skipped], [0, 'nothing new']);
  assert.equal(sent.length, 0);
});

test('switches: off in HQ, ADA_TEXTS=off, urgent calls not set up → nothing; a failed text counts toward the gap and is not retried at once', { skip }, async () => {
  const cards = [card(1, { action: 'Launch Campaign', created: plus(NOON, -40).toISOString() })];
  assert.equal((await adaTextsTick(db, cfg({ ADA_TEXTS: 'off' }), deps(cards), NOON)).skipped, 'off on the server');
  assert.equal((await adaTextsTick(db, cfg({ URGENT_CALLS: '' }), deps(cards), NOON)).skipped, 'off on the server');
  assert.equal(typeof (await saveUrgentSettings(db, { adaTexts: false })), 'object');
  assert.equal((await getUrgentSettings(db)).adaTexts, false);
  assert.equal(await saveUrgentSettings(db, { adaTexts: 'yes' }), 'adaTexts is true or false.');
  assert.equal((await adaTextsTick(db, cfg(), deps(cards), NOON)).skipped, 'off in HQ');
  assert.equal((await getUrgentSettings(db)).on, true, 'the call switch is separate');
  await saveUrgentSettings(db, { adaTexts: true });
  twilioFails = true;
  const r = await adaTextsTick(db, cfg(), deps(cards), NOON);
  assert.match(r.skipped, /^text failed/);
  assert.ok(!r.skipped.includes(ALEX), 'no number in the error');
  twilioFails = false;
  assert.equal((await adaTextsTick(db, cfg(), deps(cards), plus(NOON, 5))).skipped, 'texted in the last 30 minutes');
  assert.equal((await adaTextsTick(db, cfg(), deps(cards), plus(NOON, 31))).sent, 1, 'the item was not marked texted by the failed try');
  assert.equal(sent.length, 1);
  assert.equal(ownerId > 0, true);
});
