// Airtable step 4 (Alex 2026-12-11): the engine's copy of n8n's Bounce Data Tracker. Pure tests always run; the
// Postgres ones (claims) use TEST_DATABASE_URL.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig } from '../src/config.js';
import { routeEvent } from '../src/instant/hooks.js';
import { parseBounce, writeBounce, BW } from '../src/agents/bounceWrite.js';
import { EMAILS, EF } from '../src/agents/emailsFields.js';
import { XE } from '../src/agents/reconcile.js';

const cfgOf = (env: Record<string, string> = {}) => loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', ...env } as NodeJS.ProcessEnv);
const body = (over: Record<string, unknown> = {}) => ({
  event: { type: 'EMAIL_BOUNCED', workspace_id: 2, workspace_name: 'Dulcy' },
  data: {
    lead: { id: 555, email: 'Pat@Acme.com', first_name: 'Pat', last_name: 'Lee' },
    campaign: { id: 77, name: 'Acme Q4' },
    sender_email: { id: 9, email: 'Alex@Dulcy-Mail.com' },
    reply: { id: 1234, uuid: 'u-1', email_subject: 'Undeliverable', text_body: 'Diagnostic-Code: smtp; 550 5.1.1 user unknown' },
    ...over,
  },
});

test('parse: SMTP code and type as n8n reads them', () => {
  assert.deepEqual(pick(parseBounce({ text_body: 'Diagnostic-Code: smtp; 550 5.1.1 user unknown' })), { code: '550', type: 'Hard Bounce' });
  assert.deepEqual(pick(parseBounce({ text_body: '421 4.7.0 try again later' })), { code: '421', type: 'Soft Bounce' });
  assert.deepEqual(pick(parseBounce({ text_body: '** Delivery incomplete ** There was a temporary problem delivering.\n550 5.1.1 retrying' })), { code: '550', type: 'Soft Bounce' }, 'a Gmail delay is soft even with a 5xx');
  assert.deepEqual(pick(parseBounce({ text_body: '** Address not found ** Your message wasn\'t delivered' })), { code: 'Unk', type: 'Hard Bounce' });
  assert.deepEqual(pick(parseBounce({ text_body: 'Thanks, I am out until Monday. Call 555 1234.' })), { code: 'Unk', type: null }, 'never a code from a stray number');
  assert.deepEqual(pick(parseBounce({ html_body: '<p>SMTP error 599</p>' })), { code: 'Unk', type: 'Hard Bounce' }, 'a code Airtable has no choice for is Unk');
});

test('parse: a weaker later notice never overwrites a stronger one', () => {
  const prev = { id: 'rec1', type: 'Hard Bounce', code: '550', status: 'Bounced', latest: 'first notice' };
  const p = parseBounce({ text_body: '** Delivery incomplete ** will retry for 48 hours' }, prev);
  assert.equal(p.type, 'Hard Bounce'); assert.equal(p.code, '550'); assert.equal(p.notice, 'first notice');
  const q = parseBounce({ text_body: 'Diagnostic-Code: smtp; 554 blocked' }, { id: 'rec1', type: 'Soft Bounce', code: 'Unk', status: 'Bounced' });
  assert.equal(q.type, 'Hard Bounce'); assert.equal(q.code, '554');
  // A row that was a real reply keeps its Latest Reply text.
  const r = parseBounce({ text_body: 'Diagnostic-Code: smtp; 550 x' }, { id: 'rec2', status: 'Interested', latest: 'Yes, call me' });
  assert.equal(r.notice, 'Yes, call me');
});
const pick = (p: { code: string; type: string | null }) => ({ code: p.code, type: p.type });

test('route: the bounce write job only with ENGINE_BOUNCE_WRITES=on, one per notice', () => {
  const off = routeEvent('emailbison', body(), {}, cfgOf());
  assert.equal(off.jobs.filter((j) => j.kind === 'inbox.bounce_write').length, 0);
  const on = routeEvent('emailbison', body(), {}, cfgOf({ ENGINE_BOUNCE_WRITES: 'on' }));
  const j = on.jobs.find((x) => x.kind === 'inbox.bounce_write')!;
  assert.equal(j.recordId, 'bounce-write:1234');
  assert.equal((j.input as any).body.data.lead.id, 555);
});

// ---------- writes (fake Airtable, real Postgres claims) ----------

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => { if (!skip) await db.query(`DELETE FROM bounce_write_claims`); });

function fakeAt(emails: { id: string; fields: Record<string, unknown> }[] = []) {
  const calls: { op: string; table: string; formula?: string; id?: string; fields?: Record<string, unknown> }[] = [];
  return {
    calls,
    async list(table: string, formula: string) {
      calls.push({ op: 'list', table, formula });
      if (table === EMAILS) return emails.map((e) => ({ ...e }));
      if (table === 'tblcjRBGJEWh5KgOt') return [{ id: 'recWS000000000001', fields: {} }];
      return [{ id: 'recCAMP0000000001', fields: {} }];
    },
    async create(table: string, fields: Record<string, unknown>) { calls.push({ op: 'create', table, fields }); return 'recNEW00000000001'; },
    async update(table: string, id: string, fields: Record<string, unknown>) { calls.push({ op: 'update', table, id, fields }); },
  };
}
const lead = async () => ({ company: 'Acme Inc', tag: 'Google' });

test('an existing conversation row is marked Bounced with the same fields n8n writes', { skip }, async () => {
  const at = fakeAt([{ id: 'recROW0000000001', fields: { [EF.leadStatus]: 'Bounced', [BW.bounceType]: 'Soft Bounce', [BW.bounceCode]: 'Unk' } }]);
  const r = await writeBounce({ at, lead, db, live: true }, body());
  assert.equal(r.action, 'updated');
  const u = at.calls.find((c) => c.op === 'update')!;
  assert.deepEqual(u.fields, { [XE.campaignLink]: ['recCAMP0000000001'], [BW.bounceCode]: '550', [BW.bounceType]: 'Hard Bounce', [EF.leadStatus]: 'Bounced', [EF.latestReply]: 'Diagnostic-Code: smtp; 550 5.1.1 user unknown' });
  // The lookup is n8n's: workspace + campaign + lead + lower-case mailbox.
  assert.match(at.calls.find((c) => c.op === 'list' && c.table === EMAILS)!.formula!, /\{Workspace ID \(Bison\)\}='2',\{campaign_id\}='77',\{lead_id\}=555,LOWER\(\{Inbox Email\}\)='alex@dulcy-mail.com'/);
});

test('no row: one is created (claimed first); a second run for the same conversation updates it instead', { skip }, async () => {
  const at = fakeAt([]);
  const r = await writeBounce({ at, lead, db, live: true, jobId: 1 }, body());
  assert.equal(r.action, 'created');
  const c = at.calls.find((x) => x.op === 'create')!.fields!;
  assert.equal(c[EF.leadStatus], 'Bounced'); assert.equal(c[EF.company], 'Acme Inc'); assert.equal(c[BW.espTag], 'Google');
  assert.equal(c[XE.leadId], 555); assert.equal(c[XE.campaignId], '77'); assert.equal(c[EF.workspace], '2'); assert.deepEqual(c[XE.clients], ['recWS000000000001']);
  assert.equal(c[EF.lastSent], 'Last Email Sent By Prospect'); assert.equal(c[EF.replyId], '1234');
  // Same conversation again, row not visible yet on the first look, then saved: it waits and updates.
  const rows: any[] = [];
  const at2 = { ...fakeAt([]), list: async (t: string) => (t === EMAILS ? rows : [{ id: 'recCAMP0000000001', fields: {} }]), calls: [] as any[] };
  let updated = '';
  (at2 as any).update = async (_t: string, id: string) => { updated = id; };
  const r2 = await writeBounce({ at: at2 as any, lead, db, live: true, sleep: async () => { rows.push({ id: 'recNEW00000000001', fields: {} }); } }, body());
  assert.equal(r2.action, 'updated'); assert.equal(updated, 'recNEW00000000001');
});

test('dry run writes nothing and says what it would do; bad identity is refused', { skip }, async () => {
  const at = fakeAt([]);
  const r = await writeBounce({ at, lead, db, live: false }, body());
  assert.equal(r.action, 'would_create');
  assert.equal(at.calls.filter((c) => c.op !== 'list').length, 0);
  assert.equal((await db.query(`SELECT count(*)::int n FROM bounce_write_claims`)).rows[0].n, 0);
  await assert.rejects(writeBounce({ at, lead, db, live: true }, body({ lead: { id: null } })), /identity incomplete/);
  const two = fakeAt([{ id: 'recA0000000000001', fields: {} }, { id: 'recB0000000000001', fields: {} }]);
  await assert.rejects(writeBounce({ at: two, lead, db, live: true }, body()), /Multiple bounce conversations/);
});
