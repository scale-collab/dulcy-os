// The second look at chat answers (Alex 2026-12-10): which answers get checked, and in a real chat turn a problem the
// checker finds is fixed by the agent before the answer is saved. Fake model and checker; no live calls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsCheck, evidenceText, rewriteAsk, type AnswerChecker } from '../src/hq/answerCheck.js';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { upsertUser } from '../src/hq/auth.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('only answers with numbers from look-ups are checked', () => {
  assert.equal(needsCheck('Overdue: Acme $1,500 and Beta $840, total $2,340.', 2), true);
  assert.equal(needsCheck('Bounce rate is 3.1% on the new campaign this week.', 1), true);
  assert.equal(needsCheck('Overdue: Acme $1,500 and Beta $840, total $2,340.', 0), false); // nothing looked up
  assert.equal(needsCheck('Sure, I will draft that email for you now.', 3), false); // no numbers
  assert.equal(needsCheck('ok', 3), false);
});

test('evidence keeps the latest look-ups when there is too much', () => {
  assert.match(evidenceText(['a', 'b']), /Look-up 1 ---\na\n\n--- Look-up 2 ---\nb/);
  const cut = evidenceText(['x'.repeat(50), 'LATEST'], 30);
  assert.ok(cut.startsWith('(earlier look-ups cut)') && cut.endsWith('LATEST'));
  assert.match(rewriteAsk(['Acme listed twice']), /- Acme listed twice[\s\S]*Rewrite your whole answer/);
});

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });
const cfg = (): Config => ({ ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined });
const at = { list: async () => [{ id: 'rec1', fields: { Name: 'Acme', Status: 'Active', 'Client Type': 'Retainer' } }] };

async function alex() {
  await upsertUser(db, 'alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  return { id: Number((await db.query(`SELECT id FROM hq_users WHERE email='alex@dulcy.io'`)).rows[0].id), email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
}
/** Looks something up, answers, and (if asked) rewrites. Records what it was told. */
function scripted(texts: string[], told: string[]): ChatModel {
  let round = 0;
  return async (_s, _v, messages) => {
    const last = messages.at(-1); const c = Array.isArray(last?.content) ? (last!.content as any[]) : [];
    if (c[0]?.type === 'text') told.push(c[0].text);
    if (round++ === 0) return { content: [{ type: 'tool_use', id: 't1', name: 'list_clients', input: {} }], stop_reason: 'tool_use' } as any;
    return { content: [{ type: 'text', text: texts.shift() }], stop_reason: 'end_turn' } as any;
  };
}

test('a problem the checker finds is fixed before the answer is saved', { skip }, async () => {
  const user = await alex(); const told: string[] = []; const seen: string[] = [];
  const checker: AnswerChecker = async (_q, answer, evidence) => { seen.push(evidence); return answer.includes('$4,600') ? { ok: false, problems: ['Acme\'s 4 invoices are listed twice: the total is $2,800, not $4,600.'] } : { ok: true, problems: [] }; };
  const model = scripted(['Overdue total $4,600: Acme $2,000, then Workspace $1,000, ESP $500, proxies $500.', 'Overdue total $2,800: Acme $2,000 (4 invoices), Beta $840.'], told);
  const r = await chatTurn({ db, cfg: cfg(), at: at as any, model, user, checker }, { agent: 'Ledger', message: 'what is overdue?' });
  assert.equal(r.reply.text, 'Overdue total $2,800: Acme $2,000 (4 invoices), Beta $840.');
  assert.match(told.at(-1)!, /listed twice[\s\S]*Rewrite your whole answer/);
  assert.match(seen[0], /list_clients[\s\S]*Acme/); // the checker saw what was looked up
});

test('a correct answer is saved as written; chat with no numbers is not checked; a failing checker never blocks', { skip }, async () => {
  const user = await alex(); let calls = 0;
  const ok: AnswerChecker = async () => { calls++; return { ok: true, problems: [] }; };
  const a = await chatTurn({ db, cfg: cfg(), at: at as any, model: scripted(['Acme owes $1,500 and Beta owes $840 right now.'], []), user, checker: ok }, { agent: 'Ledger', message: 'who owes us?' });
  assert.equal(a.reply.text, 'Acme owes $1,500 and Beta owes $840 right now.'); assert.equal(calls, 1);
  await chatTurn({ db, cfg: cfg(), at: at as any, model: scripted(['Acme is your only active client right now.'], []), user, checker: ok }, { agent: 'Atlas', message: 'clients?' });
  assert.equal(calls, 1);
  const broken: AnswerChecker = async () => { throw new Error('model down'); };
  const b = await chatTurn({ db, cfg: cfg(), at: at as any, model: scripted(['Acme owes $1,500 and Beta owes $840 right now.'], []), user, checker: broken }, { agent: 'Ledger', message: 'who owes us?' });
  assert.equal(b.reply.text, 'Acme owes $1,500 and Beta owes $840 right now.');
});
