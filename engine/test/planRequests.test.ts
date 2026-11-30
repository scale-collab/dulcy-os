// Campaign plan requests from Airtable (Alex, 2026-11-30): "I don't know why you're asking me to click a button. I'm
// giving you permission to go ahead and do it." Claude Code adds a row to "Campaign Plan Requests"; the bridge calls the
// same createPlan as HQ (same gates, cap and audit) and writes Status / Plan # / Engine Message back. Fake Airtable.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createAirtableClient } from '../src/providers/airtable.js';
import { _resetCampaignsCache } from '../src/hq/campaigns.js';
import { PLAN_REQUESTS, PLAN_REQUEST_FIELDS, _resetPlanRequests, planRequestsSetupText, pollPlanRequests, readRequest, requestActor, requestProblem } from '../src/airtable/planRequests.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const WS = 'tblcjRBGJEWh5KgOt';
const REQ = encodeURIComponent(PLAN_REQUESTS.table);
const ACME = 'recW0000000000001', SLEEPY = 'recW0000000000002';

test('the schema Alex creates, and the pure checks', () => {
  assert.deepEqual(PLAN_REQUEST_FIELDS.map((f) => f.name), ['Brief', 'Client', 'Requested By', 'Status', 'Plan #', 'Engine Message']);
  const txt = planRequestsSetupText();
  assert.match(txt, /^Create this table once in the Dulcy base \(the engine never creates it\):\nTable: Campaign Plan Requests\n/);
  assert.match(txt, /- Status: Single select \(New, Started, Refused \(exactly these names\)\)/);
  assert.match(txt, /- Client: Link to another record \(links to "Workspace IDs"/);
  assert.match(txt, /Nothing was created/);
  const r = readRequest({ id: 'recR1', fields: { Client: [ACME], Brief: '  Roofers in Texas ', 'Requested By': 'Ada (Claude Code)', Status: 'New' } } as any);
  assert.deepEqual(r, { id: 'recR1', clientRecs: [ACME], brief: 'Roofers in Texas', requestedBy: 'Ada (Claude Code)', status: 'New' });
  assert.equal(requestProblem(r), null);
  assert.match(requestProblem({ ...r, clientRecs: [] })!, /Link the client/);
  assert.match(requestProblem({ ...r, clientRecs: [ACME, SLEEPY] })!, /Link exactly one client \(2 are linked\)/);
  assert.match(requestProblem({ ...r, brief: 'x' })!, /Write a brief/);
  assert.match(requestProblem({ ...r, brief: 'x'.repeat(2001) })!, /under 2,000 characters/);
  assert.equal(requestActor('Ada (Claude Code)'), 'Ada (Claude Code) via Airtable request');
  assert.equal(requestActor(''), 'UNKNOWN requester via Airtable request');
});

let tables: Record<string, Record<string, Record<string, unknown>>> = {};
let reads = 0;
let db: Db, server: http.Server, base = '';
before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const u = new URL(req.url ?? '/', 'http://x');
      const table = u.pathname.split('/')[4];
      if (!(table in tables)) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'NOT_FOUND' })); }
      const rows = tables[table];
      if (req.method === 'GET') {
        if (table === REQ) reads++;
        return res.end(JSON.stringify({ records: Object.entries(rows).map(([id, fields]) => ({ id, fields, createdTime: '2026-11-30T00:00:00.000Z' })) }));
      }
      const b = JSON.parse(raw || '{}');
      return res.end(JSON.stringify({ records: (b.records ?? []).map((r: any) => { Object.assign((rows[r.id] ??= {}), r.fields); return r; }) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { server.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  tables = {
    [WS]: { [ACME]: { Name: 'Acme', Status: 'Active', 'Client Type': 'Paying Client' }, [SLEEPY]: { Name: 'Sleepy Co', Status: 'Inactive' } },
    tblAVAA6uBPaMj28P: {}, tblVOg9BkPOMmnitt: {},
    [REQ]: {},
  };
  reads = 0; _resetCampaignsCache(); _resetPlanRequests();
  if (!skip) await db.query('TRUNCATE campaign_plans, hq_settings_log RESTART IDENTITY CASCADE');
});
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), dryRun: false, liveStages: ['atlas.plan'], atlasCampaignsOn: true, airtableApiKey: 'at', airtableBaseUrl: `${base}/a`, ...over };
}
const at = () => createAirtableClient({ apiKey: 'at', baseId: 'appTest00000000000', baseUrl: `${base}/a` });
const req = (fields: Record<string, unknown>) => ({ Status: 'New', 'Requested By': 'Ada (Claude Code) for Alex', ...fields });

test('a New request starts a plan with the same createPlan (audit actor "<Requested By> via Airtable request"); Started / Plan # / message written back', { skip }, async () => {
  tables[REQ] = { recReq00000000001: req({ Client: [ACME], Brief: 'US roofers, missed calls' }) };
  const r = await pollPlanRequests(db, cfg(), at());
  assert.deepEqual(r, { started: 1, refused: 0 });
  const row = tables[REQ].recReq00000000001;
  assert.equal(row.Status, 'Started');
  assert.equal(row['Plan #'], 1);
  assert.match(String(row['Engine Message']), /^Atlas is planning Acme's next campaign \(plan #1\) from your brief/);
  const plan = (await db.query(`SELECT ws_rec, client, state, brief FROM campaign_plans`)).rows;
  assert.deepEqual(plan, [{ ws_rec: ACME, client: 'Acme', state: 'planning', brief: 'US roofers, missed calls' }]);
  const audit = (await db.query(`SELECT actor, action, changes FROM hq_settings_log`)).rows[0];
  assert.deepEqual([audit.actor, audit.action, audit.changes.note], ['Ada (Claude Code) for Alex via Airtable request', 'center:plan-create', 'Airtable plan request recReq00000000001']);
  // Started rows are not New any more: the next tick does nothing.
  assert.deepEqual(await pollPlanRequests(db, cfg(), at()), { started: 0, refused: 0 });
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM campaign_plans`)).rows[0].n, 1);
});

test('refused with the reason (no client, inactive client, cap); a request started before a failed write-back is never started twice', { skip }, async () => {
  tables[REQ] = {
    recReq00000000001: req({ Brief: 'No client linked' }),
    recReq00000000002: req({ Client: [SLEEPY], Brief: 'Dentists' }),
    recReq00000000003: req({ Client: [ACME], Brief: 'Plumbers' }),
    recReq00000000004: req({ Client: [ACME], Brief: 'HVAC' }),
  };
  const r = await pollPlanRequests(db, cfg({ plansPerClientMax: 1 }), at());
  assert.deepEqual(r, { started: 1, refused: 3 });
  const t = tables[REQ];
  assert.equal(t.recReq00000000001.Status, 'Refused');
  assert.match(String(t.recReq00000000001['Engine Message']), /^Refused: Link the client \(Client field is empty\)\. Nothing was started/);
  assert.match(String(t.recReq00000000002['Engine Message']), /^Refused: Sleepy Co is not an Active client\./);
  assert.equal(t.recReq00000000003.Status, 'Started');
  assert.equal(t.recReq00000000004.Status, 'Refused');
  assert.match(String(t.recReq00000000004['Engine Message']), /^Refused: Acme already has 1 campaign plan/);
  // The write-back of a started request failed (still New): written back from the audit, no second plan.
  t.recReq00000000003.Status = 'New'; delete t.recReq00000000003['Plan #'];
  t.recReq00000000004.Status = 'Done-by-hand';
  t.recReq00000000001.Status = 'Refused'; t.recReq00000000002.Status = 'Refused';
  assert.deepEqual(await pollPlanRequests(db, cfg({ plansPerClientMax: 1 }), at()), { started: 1, refused: 0 });
  assert.equal(t.recReq00000000003['Plan #'], 1);
  assert.match(String(t.recReq00000000003['Engine Message']), /found on a later check/);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM campaign_plans`)).rows[0].n, 1);
});

test('the table not created yet: one quiet skip, looked at again only after an hour', { skip }, async () => {
  delete tables[REQ];
  const t0 = Date.parse('2026-11-30T12:00:00Z');
  assert.deepEqual(await pollPlanRequests(db, cfg(), at(), { now: t0 }), { started: 0, refused: 0, skipped: 'table missing' });
  assert.equal((await pollPlanRequests(db, cfg(), at(), { now: t0 + 30_000 })).skipped, 'table missing (checked again within the hour)');
  tables[REQ] = { recReq00000000001: req({ Client: [ACME], Brief: 'Roofers' }) };
  assert.deepEqual(await pollPlanRequests(db, cfg(), at(), { now: t0 + 61 * 60_000 }), { started: 1, refused: 0 });
  assert.equal(reads, 1);
});
