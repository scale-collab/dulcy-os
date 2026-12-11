import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../src/db/pool.js';
import { assignVideos, daysInNotes, weekCard, weekDays, weekToWrite, storyWeekPass, approveWeek, reviseWeek, WEEK_ACTION } from '../src/hq/storyWeek.js';
import { SQ, STORY_SEQ, STORY_FRAMES, STORY_CHANNEL, CF_STORIES, FR } from '../src/hq/contentStories.js';
import { CF, CONTENT } from '../src/agents/sienna.js';
import { XF } from '../src/hq/content.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';

test('weekly stories: Friday 6 PM New York starts next week; Friday off', () => {
  assert.equal(weekToWrite(Date.parse('2026-12-11T22:59:00Z')), null, 'Friday 5:59 PM ET: not yet');
  assert.equal(weekToWrite(Date.parse('2026-12-11T23:00:00Z')), '2026-12-14', 'Friday 6 PM ET');
  assert.equal(weekToWrite(Date.parse('2026-12-13T15:00:00Z')), '2026-12-14', 'Sunday catches up');
  assert.equal(weekToWrite(Date.parse('2026-12-14T15:00:00Z')), null, 'Monday: nothing');
  assert.deepEqual(weekDays('2026-12-14'), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-19', '2026-12-20']);
});

test('weekly stories: least used video first, only videos out by that day, never the same video two days running', () => {
  const v = (id: string, publish: string, used = 0) => ({ id, title: id, publish, used });
  const m = assignVideos(weekDays('2026-12-14'), [v('A', '2026-11-20', 3), v('B', '2026-12-01', 0), v('C', '2026-12-16', 0)]);
  const seq = [...m.values()].map((x) => x.id);
  assert.equal(seq[0], 'B', 'least used first');
  assert.ok(!seq.slice(0, 2).includes('C'), 'C is not out until Wednesday');
  for (let i = 1; i < seq.length; i++) assert.notEqual(seq[i], seq[i - 1], `day ${i} differs from the day before`);
  assert.equal(assignVideos(['2026-12-14'], [v('Z', '2026-12-20')]).size, 0, 'no video out yet: no story');
});

test('weekly stories: Request changes notes name the days (none named = all)', () => {
  const days = weekDays('2026-12-14');
  assert.deepEqual(daysInNotes('On Sunday I think it should be about hiring a VA', days), ['2026-12-20']);
  assert.deepEqual(daysInNotes("Tuesday's and Sat's are too salesy", days), ['2026-12-15', '2026-12-19']);
  assert.deepEqual(daysInNotes('Dec 17: less jargon', days), ['2026-12-17']);
  assert.deepEqual(daysInNotes('make them all shorter', days), days);
  const c = weekCard('2026-12-14', [{ id: 'recA', date: '2026-12-20', status: 'Needs Review', topic: 'VA hiring', video: 'V', frames: 5, notes: '', error: '' }]);
  assert.match(c.title, /Stories for the week of Dec 14 \(1\)/);
  assert.match(c.fix, /Sun, Dec 20 · Educational \+ talking head: VA hiring \(from "V"\)/);
  assert.match(c.fix, /Request changes: name the day/);
});

const url = process.env.TEST_DATABASE_URL;
const skip = !url;
let db: pg.Pool;
before(async () => { if (skip) return; db = new pg.Pool({ connectionString: url }); await migrate(db); await db.query(`DELETE FROM story_weeks`); });
after(async () => { if (!skip) await db.end(); });

function fakeAt(tables: Record<string, Record<string, Record<string, unknown>>>) {
  let n = 0;
  return {
    async list(t: string) { return Object.entries(tables[t] ?? {}).map(([id, f]) => ({ id, fields: { ...f } })); },
    async get(t: string, id: string) { return tables[t]?.[id] ? { id, fields: { ...tables[t][id] } } : null; },
    async create(t: string, f: Record<string, unknown>) { const id = `recNEW${String(++n).padStart(11, '0')}`; (tables[t] ??= {})[id] = { ...f }; return id; },
    async update(t: string, id: string, f: Record<string, unknown>) { Object.assign((tables[t][id] ??= {}), f); },
  };
}

test('weekly stories: Friday plans the missing days once, posts ONE card when written, ✅ approves all, notes rewrite only the named day', { skip }, async () => {
  const tables: Record<string, Record<string, Record<string, unknown>>> = {
    [STORY_SEQ]: { recHAVE0000000001: { [SQ.name]: 'Mon', [SQ.date]: '2026-12-14', [SQ.channel]: STORY_CHANNEL, [SQ.status]: 'Needs Review', [SQ.notes]: 'Written v5 (Credibility day). Topic: "Old".', [SQ.parent]: ['recVIDA0000000001'] } },
    [CONTENT]: {
      recVIDA0000000001: { [CF.title]: 'Video A', [CF.channel]: STORY_CHANNEL, [XF.publishDate]: '2026-12-01', [CF.transcript]: 'words', [CF_STORIES]: [] },
      recVIDB0000000001: { [CF.title]: 'Video B', [CF.channel]: STORY_CHANNEL, [XF.publishDate]: '2026-12-08', [CF.transcript]: 'words', [CF_STORIES]: [] },
      recVIDOLD00000001: { [CF.title]: 'Too old', [CF.channel]: STORY_CHANNEL, [XF.publishDate]: '2026-10-01', [CF.transcript]: 'words' },
      recVIDRAW00000001: { [CF.title]: 'Raw', [CF.channel]: 'Alex Woung Raw', [XF.publishDate]: '2026-12-08', [CF.transcript]: 'words' },
    },
    [STORY_FRAMES]: {}, [DECISIONS]: {},
  };
  const at = fakeAt(tables);
  const started: string[] = [];
  const engine = { start: async (_k: any, id: string) => { started.push(id); return 'queued' as const; }, active: async () => null };
  const d = { at: at as any, db, cfg: { contentHooks: {}, contentWebhookBase: '' } as any, engine, now: Date.parse('2026-12-11T23:05:00Z') };
  await storyWeekPass(d);
  await storyWeekPass(d);
  const week = (await db.query(`SELECT state, seq_ids FROM story_weeks WHERE monday='2026-12-14'`)).rows[0];
  assert.equal(week.state, 'writing');
  assert.equal(week.seq_ids.length, 6);
  assert.equal(started.length, 5, 'Monday was there; 5 new, planned once');
  const made = Object.entries(tables[STORY_SEQ]).filter(([id]) => id.startsWith('recNEW'));
  assert.ok(made.every(([, f]) => ['recVIDA0000000001', 'recVIDB0000000001'].includes((f[SQ.parent] as string[])[0])), 'only the last 4 weeks, main channel');
  const order = week.seq_ids.map((id: string) => (tables[STORY_SEQ][id][SQ.parent] as string[])[0]);
  for (let i = 1; i < order.length; i++) assert.notEqual(order[i], order[i - 1], 'no video two days running');
  assert.equal(Object.keys(tables[DECISIONS]).length, 0, 'no card while being written');
  // Written: one card for the week.
  for (const [id, f] of made) Object.assign(f, { [SQ.status]: 'Needs Review', [SQ.notes]: `Written v5 (x day). Topic: "T ${id.slice(-2)}".`, [SQ.frameLinks]: ['recFRAME000000001'] });
  tables[STORY_SEQ].recHAVE0000000001[SQ.frameLinks] = ['recFRAME000000002'];
  tables[STORY_FRAMES].recFRAME000000001 = { [FR.status]: 'Draft' }; tables[STORY_FRAMES].recFRAME000000002 = { [FR.status]: 'Draft' };
  await storyWeekPass(d);
  const cards = Object.entries(tables[DECISIONS]);
  assert.equal(cards.length, 1);
  const [cardId, card] = cards[0];
  assert.equal(card[DF.action], WEEK_ACTION);
  assert.equal(card[DF.agent], 'Sienna');
  assert.match(String(card[DF.fix]), /Mon, Dec 14 · Credibility: Old/);
  // Request changes on Sunday: only Sunday is rewritten.
  card[DF.status] = 'New';
  const input = JSON.parse(String(card[DF.actionInput]));
  const before = started.length;
  const rw = await reviseWeek(d, input, 'On Sunday, make it about hiring a VA', 'Alex');
  assert.deepEqual(rw.days, ['Sunday']);
  assert.equal(started.length, before + 1);
  const sun = input.seqs.find((id: string) => tables[STORY_SEQ][id][SQ.date] === '2026-12-20');
  assert.match(String(tables[STORY_SEQ][sun][SQ.brief]), /apply what is about Sunday.*hiring a VA/);
  await assert.rejects(approveWeek(d, input, 'Alex'), /Not ready, nothing approved: Sunday is Generating/);
  // Back: the card updates in place; then ✅ approves every day.
  Object.assign(tables[STORY_SEQ][sun], { [SQ.status]: 'Needs Review', [SQ.notes]: 'Written v5 (x). Topic: "Hiring a VA".', [SQ.frameLinks]: ['recFRAME000000001'] });
  await storyWeekPass(d);
  assert.match(String(tables[DECISIONS][cardId][DF.fix]), /Sun, Dec 20 · Educational \+ talking head: Hiring a VA/);
  const msg = await approveWeek(d, input, 'Alex');
  assert.match(msg, /^6 story sequences approved/);
  assert.ok(input.seqs.every((id: string) => tables[STORY_SEQ][id][SQ.status] === 'Approved'));
});
