// Talk to Sienna in the Content Center (Alex 2026-12-07): she reads and tweaks one video idea from chat. A safe write:
// Sienna + owner only, logged in hq_agent_writes, undoable, never a video already on YouTube. Fakes only, no live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { upsertUser } from '../src/hq/auth.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { CONTENT_TOOL_NAMES, descParts, descText, runContentTool, contentGuide } from '../src/hq/chatContent.js';
import { undoWrite, type WriteCtx } from '../src/hq/chatWrites.js';
import { CONTENT, CF } from '../src/agents/sienna.js';
import { XF } from '../src/hq/content.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
let ownerId = 0, memberId = 0;

function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined } as Config;
}
const V1 = 'recVIDEO000000001', V2 = 'recVIDEO000000002', V3 = 'recVIDEO000000003';
const DESC = '**Angle:** Show the real pre-launch checks.\n\n**Hook:** Most campaigns die before the first send.\n\n**Level:** Beginner\n\n**Pillar:** Cold email\n';
function fakeAt() {
  const rows: Record<string, Record<string, unknown>> = {
    [V1]: { [CF.title]: 'My Pre-Launch Checklist', [CF.description]: DESC, [CF.script]: 'old script', [CF.notes]: 'old notes', [CF.stage]: 'Script', [CF.channel]: 'Main', [CF.ideaDecision]: 'Approved' },
    [V2]: { [CF.title]: 'I Rewrote Bad Cold Emails Live', [CF.description]: DESC, [CF.stage]: 'Idea' },
    [V3]: { [CF.title]: 'Already Posted Video', [CF.description]: DESC, [XF.youtubeUrl]: 'https://youtu.be/x' },
  };
  const writes: { table: string; id: string; fields: Record<string, unknown> }[] = [];
  return {
    rows, writes,
    async get(table: string, id: string) { return table === CONTENT && rows[id] ? { id, fields: { ...rows[id] } } : null; },
    async list(table: string, formula = '') {
      if (table !== CONTENT) return [];
      const words = [...formula.matchAll(/FIND\('([^']*)'/g)].map((m) => m[1]);
      return Object.entries(rows).filter(([, f]) => words.every((w) => String(f[CF.title]).toLowerCase().includes(w))).map(([id, f]) => ({ id, fields: { ...f } }));
    },
    async update(table: string, id: string, fields: Record<string, unknown>) { writes.push({ table, id, fields }); Object.assign(rows[id], fields); },
  };
}
const OWNER = () => ({ id: ownerId, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const });
const MEMBER = () => ({ id: memberId, email: 'josh@dulcy.io', name: 'Josh', role: 'member' as const });
const ctx = (at: any, over: Partial<WriteCtx> = {}): WriteCtx => ({ db, at, cfg: cfg(), user: OWNER(), agent: 'Sienna', threadId: 1, ...over } as WriteCtx);

before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_chat_threads, hq_chat_messages, hq_agent_writes RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'correct horse battery staple', 'Josh');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE role='owner'`)).rows[0].id);
  memberId = Number((await db.query(`SELECT id FROM hq_users WHERE role='member'`)).rows[0].id);
});

test('video description: Angle / Hook / Level / Pillar parse and rebuild the same text', () => {
  const p = descParts(DESC);
  assert.deepEqual(p, { angle: 'Show the real pre-launch checks.', hook: 'Most campaigns die before the first send.', level: 'Beginner', pillar: 'Cold email' });
  assert.equal(descText(p), DESC);
  assert.deepEqual(descParts(''), { angle: '', hook: '', level: '', pillar: '' });
  assert.match(contentGuide(), /About the video/);
  assert.deepEqual(CONTENT_TOOL_NAMES, ['video_idea', 'update_video_idea']);
});

test('Sienna tweaks a video idea: only what changed is written, logged with the old value, and undo puts it back', { skip }, async () => {
  const at = fakeAt();
  const read = await runContentTool(ctx(at), 'video_idea', { search: 'pre-launch checklist' });
  assert.equal((read.data as any).id, V1);
  assert.equal((read.data as any).hook, 'Most campaigns die before the first send.');
  const r = await runContentTool(ctx(at), 'update_video_idea', { video_id: V1, title: '  The 8 Checks Before Any Cold Email Campaign ', hook: 'Skip one of these and the campaign is dead.', script: 'old script' });
  assert.equal(r.note, 'title, angle/hook/level changed', 'the unchanged script is not rewritten');
  assert.equal(at.writes.length, 1);
  assert.equal(at.writes[0].fields[CF.title], 'The 8 Checks Before Any Cold Email Campaign');
  assert.match(String(at.writes[0].fields[CF.description]), /\*\*Hook:\*\* Skip one of these and the campaign is dead\.\n\n\*\*Level:\*\* Beginner\n\n\*\*Pillar:\*\* Cold email/);
  assert.match(String(at.writes[0].fields[CF.description]), /\*\*Angle:\*\* Show the real pre-launch checks\./, 'the other parts stay');
  assert.ok(!(CF.script in at.writes[0].fields));
  const log = (await db.query(`SELECT id, agent, action, target, label FROM hq_agent_writes`)).rows;
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].agent, log[0].action, log[0].target], ['Sienna', 'video_idea_updated', `airtable:${CONTENT}/${V1}`]);
  const u = await undoWrite({ db, at: at as any, user: OWNER() }, Number(log[0].id));
  assert.ok(u.ok);
  assert.equal(at.rows[V1][CF.title], 'My Pre-Launch Checklist');
  assert.equal(at.rows[V1][CF.description], DESC);
  // Nothing new: nothing written.
  const same = await runContentTool(ctx(at), 'update_video_idea', { video_id: V1, level: 'Beginner' });
  assert.equal(same.note, 'nothing to change');
});

test('video ideas: refused on YouTube, for a member, for another agent, for a bad id or an unclear search', { skip }, async () => {
  const at = fakeAt();
  await assert.rejects(runContentTool(ctx(at), 'update_video_idea', { video_id: V3, title: 'New' }), /already on YouTube/);
  await assert.rejects(runContentTool(ctx(at, { user: MEMBER() }), 'update_video_idea', { video_id: V1, title: 'New' }), /only the owner/);
  await assert.rejects(runContentTool(ctx(at, { agent: 'Atlas' }), 'update_video_idea', { video_id: V1, title: 'New' }), /Sienna's/);
  await assert.rejects(runContentTool(ctx(at), 'update_video_idea', { video_id: 'nope', title: 'New' }), /not a video id/);
  await assert.rejects(runContentTool(ctx(at), 'video_idea', { search: 're' }), /3 videos match/);
  await assert.rejects(runContentTool(ctx(at), 'update_video_idea', { video_id: V1, title: 'x'.repeat(121) }), /1-120 characters/);
  assert.equal(at.writes.length, 0);
});

test('chat: Sienna gets the video tools in the owner chat only; another agent and a member do not', { skip }, async () => {
  const at = fakeAt();
  const seen: { agent: string; tools: string[]; stable: string }[] = [];
  const say = (agent: string): ChatModel => async (stable, _v, _m, tools) => { seen.push({ agent, tools: tools.map((t) => t.name), stable: stable[0] }); return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } as any; };
  await chatTurn({ db, cfg: cfg(), at: at as any, model: say('Sienna'), user: OWNER() }, { agent: 'Sienna', message: `About the video "My Pre-Launch Checklist" (${V1}): punchier hook` });
  await chatTurn({ db, cfg: cfg(), at: at as any, model: say('Atlas'), user: OWNER() }, { agent: 'Atlas', message: 'hi' });
  assert.ok(CONTENT_TOOL_NAMES.every((n) => seen[0].tools.includes(n)));
  assert.match(seen[0].stable, /Video ideas \(Content Center\)/);
  assert.ok(!seen[1].tools.includes('update_video_idea'));
});

test('chat: Sienna calls update_video_idea from a tweak request and the change lands', { skip }, async () => {
  const at = fakeAt();
  const script: any[] = [
    { content: [{ type: 'tool_use', id: 'v1', name: 'update_video_idea', input: { video_id: V1, hook: 'One missed check kills the whole campaign.' } }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Done: new hook on My Pre-Launch Checklist.' }], stop_reason: 'end_turn' },
  ];
  const model: ChatModel = async () => script.shift();
  const r = await chatTurn({ db, cfg: cfg(), at: at as any, model, user: OWNER() }, { agent: 'Sienna', message: `About the video "My Pre-Launch Checklist" (${V1}): make the hook punchier` });
  assert.equal(r.reply.tools[0].note, 'angle/hook/level changed');
  assert.match(String(at.rows[V1][CF.description]), /One missed check kills the whole campaign/);
});
