// Deep work (Alex 2026-12-11): an HQ chat agent hands a job too big for a chat turn to its own full routine session,
// and the answer comes back into the SAME chat and its memory. Pure tests always run; the Postgres tests use
// TEST_DATABASE_URL. Fake model and fake fetch only: nothing here reaches a live system.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { upsertUser } from '../src/hq/auth.js';
import { applyAreaLink, areaLinkHowTo, DEEP_REPORT_MAX, REPORT_MAX } from '../src/agentArea/link.js';
import { AGENT_RUNBOOK, FIRE_MAX_PER_HOUR, fireRuntime, resetFireWarnings, sendUnsentTasks, settleFires } from '../src/agents/fire.js';
import { DEEP_WORK_TOOL, deepDetails, notSetUpLine, startLine } from '../src/hq/chatDeepWork.js';

function repoRoot(): string {
  let d = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) { if (fs.existsSync(path.join(d, 'CLAUDE.md')) && fs.existsSync(path.join(d, 'company'))) return d; d = path.dirname(d); }
  throw new Error('repo root not found');
}
const REPO = repoRoot();
const NOW = new Date('2026-12-11T17:00:00.000Z'); // 12:00 PM ET
const ATLAS_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_atlas_test/fire';
const TOKEN = 'test-atlas-token-not-a-secret-9Kq';

// ---------- pure ----------

test('runbooks: Atlas, Cole and Ada have one each, and the files exist and stay short', () => {
  for (const a of ['Atlas', 'Cole', 'Ada']) {
    const f = AGENT_RUNBOOK[a];
    assert.equal(f, `agents/${a.toLowerCase()}-session.md`);
    const text = fs.readFileSync(path.join(REPO, f), 'utf8');
    assert.ok(text.split('\n').length <= 130, `${f}: ${text.split('\n').length} lines`);
    assert.match(text, /routine-fire-payload/);
    assert.match(text, /Deep work from HQ chat/);
    assert.match(text, /"op":"report","thread"/);
    assert.match(text, /HQ task/);
    assert.match(text, /[Nn]ever send/);
    assert.ok(!/[—–]/.test(text), `${f}: no long or short dashes (RULES 2026-12-11)`);
  }
});

test('the lines: not set up names the exact settings; a start says where the answer lands; no dashes', () => {
  assert.equal(notSetUpLine('atlas'), 'Atlas\'s deep-work routine isn\'t set up yet: Alex adds ATLAS_FIRE_URL and ATLAS_FIRE_TOKEN on the server (engine/deploy/ROUTINES.md) and deploys. I\'ll answer what I can here.');
  assert.equal(startLine({ status: 'started', fireId: 1, sessionUrl: '' }, false), 'Running the full check now; the answer will land here (usually 5 to 20 min).');
  assert.match(startLine({ status: 'queued', dueAt: NOW.toISOString(), why: 'started less than 2 minutes ago' }, false), /^Queued: the full check starts by Fri, Dec 11, 12:00 PM ET \(started less than 2 minutes ago\)/);
  assert.match(startLine({ status: 'failed', fireId: 1, error: 'routine not found' }, false), /^Could not start my full session: routine not found\.$/);
  assert.match(startLine({ status: 'failed', fireId: 1, error: '500' }, true), /tries again by itself/);
  for (const s of [notSetUpLine('Cole'), startLine({ status: 'started', fireId: 1, sessionUrl: '' }, false), DEEP_WORK_TOOL.description]) assert.ok(!/[—–]/.test(s), s);
  const d = deepDetails({ agent: 'Atlas', job: 'Audit every automation that touches GMG', done: 'a list with a card per fix', threadId: 41, taskId: 7, by: 'Alex', at: NOW, client: 'GMG' });
  assert.match(d, /Alex asked Atlas in HQ chat \(thread 41, Fri, Dec 11, 12:00 PM ET\) about GMG/);
  assert.match(d, /Answer in HQ thread: 41/);
  assert.match(d, /HQ task #7/);
  assert.match(d, /\{"op":"report","thread":41,"task":7,"summary":/);
  assert.match(d, /agents\/atlas-session\.md/);
  assert.match(areaLinkHowTo('L'), /"thread":<the HQ thread from the item>/);
});

// ---------- Postgres ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
let sent: { url: string; text: string }[] = [];
const realRuntime = { ...fireRuntime };
let clock = NOW.getTime();
before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  fireRuntime.now = () => new Date(clock); fireRuntime.sleep = async () => undefined; fireRuntime.log = () => undefined;
  fireRuntime.fetch = (async (u: any, init: any) => {
    sent.push({ url: String(u), text: JSON.parse(String(init.body)).text });
    return new Response(JSON.stringify({ claude_code_session_id: `session_${sent.length}`, claude_code_session_url: `https://claude.ai/code/session_${sent.length}` }), { status: 200 });
  }) as typeof fetch;
});
after(async () => { Object.assign(fireRuntime, realRuntime); if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  sent = []; clock = NOW.getTime(); resetFireWarnings();
  await db.query(`TRUNCATE agent_memory, hq_agent_tasks, agent_fires, agent_fire_pending, agent_fire_state, agent_area_calls, hq_agent_writes, hq_chat_messages, hq_chat_threads RESTART IDENTITY CASCADE`);
});
function cfg(fire = true): Config {
  const base = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv);
  return { ...base, knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined, agentFire: fire ? { Atlas: { url: ATLAS_URL, token: TOKEN } } : {} } as Config;
}
async function user(email: string, role: 'owner' | 'member', name: string) {
  await upsertUser(db, email, role, 'correct horse battery staple', name);
  const id = Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [email])).rows[0].id);
  return { id, email, name, role };
}
/** A fake model: plays `script` (one reply per round) and records what it was given. */
function fakeModel(script: any[][]) {
  const seen: { stable: string[]; tools: string[]; results: string; all: string }[] = [];
  const model: ChatModel = async (stable, _v, m, tools) => {
    const last = m.at(-1);
    seen.push({ stable, tools: tools.map((t) => t.name), results: last && Array.isArray(last.content) ? JSON.stringify(last.content) : '', all: JSON.stringify(m) });
    const content = script.shift() ?? [{ type: 'text', text: 'ok' }];
    return { content, stop_reason: content.some((c: any) => c.type === 'tool_use') ? 'tool_use' : 'end_turn' };
  };
  return { model, seen };
}
const hand = (id: string, job: string, done = 'a list of every automation with a card to fix each') => ({ type: 'tool_use', id, name: 'hand_to_session', input: { job, done_when: done } });
const at = { list: async () => [] } as any;

test('the tool is offered only in the owner\'s own typed chat (not voice, phone, an asked agent or a member)', { skip }, async () => {
  const alex = await user('alex@dulcy.io', 'owner', 'Alex');
  const josh = await user('josh@dulcy.io', 'member', 'Josh');
  const { model, seen } = fakeModel([]);
  await chatTurn({ db, cfg: cfg(), at, model, user: alex, checker: null }, { agent: 'Atlas', message: 'hi' });
  assert.ok(seen[0].tools.includes('hand_to_session'));
  assert.match(seen[0].stable[0], /Deep work \(Alex 2026-12-11\)[\s\S]*more than about 40 look-ups/);
  await chatTurn({ db, cfg: cfg(), at, model, user: alex, checker: null }, { agent: 'Atlas', message: 'hi', voice: true });
  assert.ok(!seen.at(-1)!.tools.includes('hand_to_session'), 'voice');
  await chatTurn({ db, cfg: cfg(), at, model, user: alex, checker: null }, { agent: 'Atlas', message: 'hi', phone: 'PHONE CALL' });
  assert.ok(!seen.at(-1)!.tools.includes('hand_to_session'), 'phone');
  await chatTurn({ db, cfg: cfg(), at, model, user: alex, checker: null }, { agent: 'Atlas', message: 'hi', askedBy: 'Ada' });
  assert.ok(!seen.at(-1)!.tools.includes('hand_to_session'), 'asked agent');
  await chatTurn({ db, cfg: cfg(), at, model, user: josh, checker: null }, { agent: 'Echo', message: 'hi' });
  assert.ok(!seen.at(-1)!.tools.includes('hand_to_session'), 'member');
});

test('configured: an HQ task, ONE start whose text names the job, HQ task #N, the thread and the report; the one-line answer', { skip }, async () => {
  const alex = await user('alex@dulcy.io', 'owner', 'Alex');
  const job = 'Audit every n8n and Make automation that touches Global Media Group and list what is broken';
  const { model, seen } = fakeModel([[hand('t1', job)], [{ type: 'text', text: 'Running the full check now; the answer will land here (usually 5 to 20 min).' }]]);
  const r = await chatTurn({ db, cfg: cfg(), at, model, user: alex, checker: null }, { agent: 'Atlas', message: 'audit all GMG automations' });
  await settleFires();
  assert.match(seen[1].results, /Running the full check now; the answer will land here \(usually 5 to 20 min\)\./);
  const tasks = (await db.query(`SELECT id, agent, title, status, link, priority, notes, source_key FROM hq_agent_tasks`)).rows;
  assert.equal(tasks.length, 1);
  const t = tasks[0];
  assert.equal(t.agent, 'Atlas'); assert.equal(t.status, 'open'); assert.equal(t.priority, 'high');
  assert.equal(t.title, `Deep work: ${job}`);
  assert.equal(t.link, `chat/Atlas/${r.threadId}`);
  assert.match(t.notes, /Done looks like: a list of every automation/);
  assert.match(t.source_key, new RegExp(`^deep:${r.threadId}:[0-9a-f]{12}:\\d+$`));
  assert.equal(sent.length, 1, 'one start');
  assert.equal(sent[0].url, ATLAS_URL);
  const text = sent[0].text;
  assert.match(text, new RegExp(`Deep work from HQ chat: Audit every n8n and Make automation .*\\(HQ task #${t.id}, HQ thread ${r.threadId}\\)`));
  assert.match(text, new RegExp(`Answer in HQ thread: ${r.threadId}`));
  assert.match(text, new RegExp(`\\{"op":"report","thread":${r.threadId},"task":${t.id},"summary":`));
  assert.match(text, /HQ task update link: https:\/\/engine\.dulcy\.io\//, 'the task carries its signed update link');
  assert.match(text, /\/agent-area\?a=Atlas&e=\d+&s=/, 'and the agent-area link the report goes through');
  assert.match(text, /agents\/atlas-session\.md/);
  assert.ok(!text.includes(TOKEN), 'the token never appears in the text');
  const fire = (await db.query(`SELECT status, session_url FROM agent_fires`)).rows;
  assert.deepEqual(fire.map((f) => f.status), ['started']);
  assert.equal(Number((await db.query(`SELECT task_id FROM agent_fire_pending`)).rows[0].task_id), Number(t.id));
});

test('not configured: one line saying what Alex must add; no task, no start, no crash', { skip }, async () => {
  const alex = await user('alex@dulcy.io', 'owner', 'Alex');
  const { model, seen } = fakeModel([[hand('t1', 'Rebuild the Cartel hair restoration campaign plan from scratch')], [{ type: 'text', text: 'x' }]]);
  await chatTurn({ db, cfg: cfg(false), at, model, user: alex, checker: null }, { agent: 'Cole', message: 'rebuild it' });
  assert.match(seen[1].results, /Cole's deep-work routine isn't set up yet: Alex adds COLE_FIRE_URL and COLE_FIRE_TOKEN on the server/);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_agent_tasks`)).rows[0].n, 0);
  assert.equal(sent.length, 0);
});

test('limits: a second job inside 2 minutes is queued (no second start), the same job again is "already on it", one hand-off per answer, 20 an hour', { skip }, async () => {
  const alex = await user('alex@dulcy.io', 'owner', 'Alex');
  const c = cfg();
  const first = fakeModel([[hand('t1', 'Audit every automation that touches MJJ and list what is broken')], [{ type: 'text', text: 'ok' }]]);
  const r = await chatTurn({ db, cfg: c, at, model: first.model, user: alex, checker: null }, { agent: 'Atlas', message: 'a' });
  await settleFires();
  assert.equal(sent.length, 1);
  clock += 30_000;
  const second = fakeModel([[hand('t2', 'Investigate why the Dulcy manufacturers campaign replies dropped this week')], [{ type: 'text', text: 'ok' }]]);
  await chatTurn({ db, cfg: c, at, model: second.model, user: alex, checker: null }, { agent: 'Atlas', message: 'b', threadId: r.threadId });
  await settleFires();
  assert.equal(sent.length, 1, 'inside the 2-minute window: queued, not a second session');
  assert.match(second.seen[1].results, /Queued: the full check starts by Fri, Dec 11, 12:02 PM ET \(started less than 2 minutes ago\)/);
  const again = fakeModel([[hand('t3', 'audit every automation that touches MJJ   and list what is broken')], [{ type: 'text', text: 'ok' }]]);
  await chatTurn({ db, cfg: c, at, model: again.model, user: alex, checker: null }, { agent: 'Atlas', message: 'c', threadId: r.threadId });
  assert.match(again.seen[1].results, /Already on it \(HQ task #1\)/);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_agent_tasks`)).rows[0].n, 2);
  const twice = fakeModel([[hand('t4', 'Check every Make scenario for the old Airtable base id'), hand('t5', 'Check every n8n workflow for the old Airtable base id')], [{ type: 'text', text: 'ok' }]]);
  await chatTurn({ db, cfg: c, at, model: twice.model, user: alex, checker: null }, { agent: 'Atlas', message: 'd', threadId: r.threadId });
  assert.match(twice.seen[1].results, /one hand-off per answer/);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_agent_tasks`)).rows[0].n, 3);
  // 20 starts in the last hour: the next waits for the hour (fire.ts cap), it is never sent now.
  await db.query(`TRUNCATE agent_fires, agent_fire_pending, agent_fire_state RESTART IDENTITY`);
  for (let i = 0; i < FIRE_MAX_PER_HOUR; i++) await db.query(`INSERT INTO agent_fires (agent, status, reasons, created_at) VALUES ('Atlas','started','[]',$1)`, [new Date(clock - 50 * 60_000 + i * 1000)]);
  const capped = fakeModel([[hand('t6', 'Rebuild the Twenty West revive plan with past interested leads')], [{ type: 'text', text: 'ok' }]]);
  sent = [];
  await chatTurn({ db, cfg: c, at, model: capped.model, user: alex, checker: null }, { agent: 'Atlas', message: 'e', threadId: r.threadId });
  await settleFires();
  assert.equal(sent.length, 0);
  assert.match(capped.seen[1].results, new RegExp(`Queued: the full check starts by .* \\(${FIRE_MAX_PER_HOUR} starts in the last hour\\)`));
});

test('report into the exact chat: own chat only (403 for another agent\'s or an agent-to-agent chat), longer answers, gone = main chat', { skip }, async () => {
  const alex = await user('alex@dulcy.io', 'owner', 'Alex');
  const mk = async (agent: string, askedBy = 'user') => Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title) VALUES ($1,$2,$3,'t') RETURNING id`, [alex.id, agent, askedBy])).rows[0].id);
  const mine = await mk('Atlas');
  const coles = await mk('Cole');
  const asked = await mk('Atlas', 'Ada');
  const call = (body: unknown) => applyAreaLink(db, at, 'Atlas', body, NOW);
  assert.equal((await call({ op: 'report', thread: coles, summary: 'GMG: 3 automations broken' })).status, 403);
  assert.equal((await call({ op: 'report', thread: asked, summary: 'GMG: 3 automations broken' })).status, 403);
  assert.equal((await call({ op: 'report', thread: 'abc', summary: 'GMG: 3 automations broken' })).status, 400);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages`)).rows[0].n, 0, 'nothing posted by a refused report');
  const answer = ['**GMG: 3 automations broken**', 'Make "Reply webhook": 429s since Dec 9', 'n8n "Booked meeting": wrong base id', 'Card: Decision recABC for the fix', 'x'.repeat(3000)].join('\n');
  assert.ok(answer.length > REPORT_MAX && answer.length < DEEP_REPORT_MAX);
  assert.equal((await call({ op: 'report', summary: answer })).status, 400, 'a plain run report stays short');
  const r = await call({ op: 'report', thread: mine, task: 7, summary: answer });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.thread, mine);
  const msgs = (await db.query(`SELECT thread_id, text, proactive, kind FROM hq_chat_messages`)).rows;
  assert.equal(msgs.length, 1);
  assert.equal(Number(msgs[0].thread_id), mine, 'in the chat Alex asked in, not the main chat');
  assert.equal(msgs[0].proactive, true);
  assert.match(msgs[0].text, /^Full check done \(HQ task #7, Fri, Dec 11, 12:00 PM ET\):\n\*\*GMG: 3 automations broken\*\*/);
  const mem = (await db.query(`SELECT title, refs FROM agent_memory WHERE agent='Atlas'`)).rows;
  assert.equal(mem.length, 1);
  assert.equal(mem[0].title, 'Deep work report: **GMG: 3 automations broken**');
  assert.equal(mem[0].refs.thread, mine); assert.equal(mem[0].refs.task_id, 7);
  // A chat that no longer exists: the main chat, said so.
  const gone = await call({ op: 'report', thread: 999999, summary: 'GMG: done' });
  assert.equal(gone.status, 200);
  assert.equal(gone.body.thread, null);
  const inbox = (await db.query(`SELECT t.id, t.inbox FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id ORDER BY m.id DESC LIMIT 1`)).rows[0];
  assert.equal(inbox.inbox, true);
  assert.notEqual(Number(inbox.id), mine);
  // The next turn in that chat sees the answer (it is part of the chat's history).
  const { model, seen } = fakeModel([[{ type: 'text', text: 'ok' }]]);
  await chatTurn({ db, cfg: cfg(), at, model, user: alex, checker: null }, { agent: 'Atlas', message: 'what did you find?', threadId: mine });
  assert.match(seen[0].all, /Full check done \(HQ task #7[\s\S]*GMG: 3 automations broken[\s\S]*what did you find\?/);
});

test('an open task with an engine job or a planned wait is never sent to a routine (the engine works it)', { skip }, async () => {
  const old = new Date(clock - 10 * 60_000);
  const ins = async (title: string, extra = '') => Number((await db.query(`INSERT INTO hq_agent_tasks (agent, title, created_at${extra ? `, ${extra.split('=')[0]}` : ''}) VALUES ('Atlas',$1,$2${extra ? `, $3` : ''}) RETURNING id`,
    extra ? [title, old, extra.split('=')[1]] : [title, old])).rows[0].id);
  const plain = await ins('Look at the GMG reply drop');
  await ins('Bounce investigate 612', 'job_kind=bounce.investigate');
  await ins('Retest a rested inbox', `waiting_until=${new Date(clock + 3_600_000).toISOString()}`);
  assert.equal(await sendUnsentTasks(db, ['Atlas']), 1);
  assert.deepEqual((await db.query(`SELECT task_id FROM agent_fire_pending`)).rows.map((x) => Number(x.task_id)), [plain]);
});
