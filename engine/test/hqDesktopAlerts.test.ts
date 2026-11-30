// Desktop alerts follow the same switches as push (Alex 2026-11-30: "Is it just inbox replies for the alerts or all
// replies? It shouldn't just be inbox replies. It should be all. Whatever is checked above for what pings you.").
// While an HQ tab is open on a computer (it asks POST /hq/api/push/desktop), every kind this person has switched on is
// queued for them, even with no phone; switched-off kinds and things they may not see never are. Fake data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { upsertUser } from '../src/hq/auth.js';
import { desktopItems, notify, saveSettings, DESKTOP_SEEN_MS } from '../src/hq/push.js';
import { pushTick } from '../src/hq/pushWatch.js';
import { loadConfig } from '../src/config.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
let owner: { id: number; role: 'owner' }, josh: { id: number; role: 'member' };
const T0 = new Date('2026-11-30T15:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_push_watch, hq_push_seen RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@example.com', 'owner', 'correct horse battery staple', 'Alex');
  await upsertUser(db, 'josh@example.com', 'member', 'correct horse battery staple', 'Josh');
  owner = { id: Number((await db.query(`SELECT id FROM hq_users WHERE role='owner'`)).rows[0].id), role: 'owner' };
  josh = { id: Number((await db.query(`SELECT id FROM hq_users WHERE role='member'`)).rows[0].id), role: 'member' };
});

const decision = (k: string) => ({ type: 'decision' as const, audience: 'team' as const, agent: 'Atlas', title: `Approve plan ${k}`, body: 'Atlas', url: 'decisions/Campaigns', dedupeKey: `decision:${k}` });
const reply = (k: string) => ({ type: 'reply' as const, audience: 'team' as const, agent: 'Echo', title: `Reply to ${k}`, body: 'Acme', url: 'inbox', dedupeKey: `reply:${k}` });

test('every kind switched on reaches the desktop (not only replies); switched-off kinds never; nothing old pops up', { skip }, async () => {
  // Josh: desktop alerts on (members default), no phone. His switches: replies AND decisions on, agent messages off.
  await saveSettings(db, josh, { reply: true, decision: true, agent: false });
  const first = await desktopItems(db, josh, null, T0);
  assert.deepEqual([first.on, first.items.length], [true, 0], 'the first ask only records where the list is');
  assert.equal(await notify(db, reply('Sam'), at(1000)), 1, 'a reply is queued for Josh with no phone, because his HQ tab is open');
  assert.equal(await notify(db, decision('A'), at(2000)), 1, 'and a decision: every kind he switched on');
  assert.equal(await notify(db, { type: 'agent', audience: { userId: josh.id }, agent: 'Cole', title: 'Cole answered', url: 'chat/Cole/1', dedupeKey: 'chat:1' }, at(3000)), 0, 'agent messages are off for him');
  const next = await desktopItems(db, josh, first.lastId, at(4000));
  assert.deepEqual(next.items.map((i) => [i.type, i.title, i.url]), [['reply', 'Reply to Sam', '#/inbox'], ['decision', 'Approve plan A', '#/decisions/Campaigns']]);
  assert.deepEqual((await desktopItems(db, josh, next.lastId, at(5000))).items, [], 'each item once');
});

test('desktop alerts off, or no HQ tab open lately: nothing piles up for someone with no phone', { skip }, async () => {
  await saveSettings(db, josh, { reply: true });
  assert.equal(await notify(db, reply('Lee'), T0), 0, 'no tab has asked yet (and no phone): nothing queued');
  await desktopItems(db, josh, null, T0);
  assert.equal(await notify(db, reply('Kim'), at(DESKTOP_SEEN_MS + 1000)), 0, 'the tab went quiet over 10 minutes ago');
  await saveSettings(db, josh, { desktopReplies: false });
  await desktopItems(db, josh, null, at(DESKTOP_SEEN_MS + 2000));
  assert.equal(await notify(db, reply('Jo'), at(DESKTOP_SEEN_MS + 3000)), 0, 'switched off');
  const off = await desktopItems(db, josh, 0, at(DESKTOP_SEEN_MS + 4000));
  assert.deepEqual([off.on, off.items.length], [false, 0]);
});

test('the owner (desktop off by default) turns it on and gets his own kinds, money included; members never get owner items', { skip }, async () => {
  await saveSettings(db, owner, { desktopReplies: true });
  await saveSettings(db, josh, { decision: true, good: true });
  const a = await desktopItems(db, owner, null, T0); const j = await desktopItems(db, josh, null, T0);
  await notify(db, { type: 'good', audience: 'team', money: true, title: 'Client paid $1,500', url: 'finances', dedupeKey: 'paid:1' }, at(1000));
  await notify(db, { type: 'urgent', audience: 'owner', title: 'Inbox in spam', url: 'deliverability', dedupeKey: 'spam:1' }, at(1000));
  assert.deepEqual((await desktopItems(db, owner, a.lastId, at(2000))).items.map((i) => i.type), ['good', 'urgent']);
  assert.deepEqual((await desktopItems(db, josh, j.lastId, at(2000))).items, [], 'money and owner-only items never reach a member');
});

test('the watch loop runs for a computer with HQ open even when nobody has a phone', { skip }, async () => {
  const cfg = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv);
  const deps = { at: { list: async () => [], get: async () => null } as any, inboxes: async () => new Map(), deals: async () => [] };
  assert.equal((await pushTick(db, cfg, deps, T0)).skipped, 'no device has notifications on');
  await desktopItems(db, josh, null, T0);
  assert.equal((await pushTick(db, cfg, deps, at(1000))).skipped, undefined, 'a desktop tab counts as a device');
});
