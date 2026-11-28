// Per-client AI replier settings (Alex 2026-11-28): the settings check (one client and every active client) and
// Atlas's new-client setup card (draft → ✅ writes / Request changes → new round / ❌ defaults stay). In-memory
// Airtable, fake people only. Automatic sending is never switched on by any of it.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser, type HqUser } from '../src/hq/auth.js';
import { runOnce } from '../src/worker.js';
import { enqueue, getJob } from '../src/queue.js';
import { checkSettings, replierCheck, replierCheckAll, summarizeCheck } from '../src/hq/replierCheck.js';
import { SF, valuesOf } from '../src/hq/replier.js';
import { SETTINGS } from '../src/agents/emailsFields.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { applyChanges, defaultTemplate, draftValues, forceSafe, personName, replierSetupForNew, settingsLines, SETUP_ACTION } from '../src/agents/replierSetup.js';
import { requestChanges } from '../src/hq/decisionFeedback.js';
import { decisionsTick } from '../src/decisions/loop.js';
import { ACTIVITY } from '../src/activity.js';
import { memAirtable, serveAirtable, type MemAirtable, type Tables } from './fakes/airtableMem.js';

const WS = 'tblcjRBGJEWh5KgOt', ONB = 'tbljhM1JmUwr99tu4';
const NEW = 'recWSNEWCLIENT001', OLD = 'recWSOLDCLIENT001', DULCY = 'recWSDULCY0000002', FREE = 'recWSDULCYFREE041', GONE = 'recWSGONE00000009';
const ONB_REC = 'recONBNEWCLIENT01';

/** A complete settings row (every setting set, valid). */
function completeRow(ws: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [SF.wsRec]: ws, [SF.wsName]: 'x', [SF.enabled]: true, [SF.handoff]: 'Disabled', [SF.replyTypes]: ['Interested', 'Info Request', 'Meeting Request', 'Cost Objection'],
    [SF.defaultMode]: 'Approval Required', [SF.oooMode]: 'Approval Required', [SF.minConfidence]: 0.92, [SF.maxAuto]: 3, [SF.alwaysReview]: ['Cost Objection', 'Process Objection'],
    [SF.tone]: 'Warm', [SF.length]: 'Brief', [SF.firstName]: 'Sam', [SF.lastName]: 'Seller', [SF.companyName]: 'Old Client Co', [SF.companyUrl]: 'https://old.example.test',
    [SF.context]: 'Sell the audit.', [SF.calendarLink]: 'https://cal.example.test/sam', [SF.timezone]: 'America/Chicago', [SF.officeStart]: '08:00', [SF.officeEnd]: '17:00',
    [SF.noWeekends]: true, [SF.noHolidays]: true, [SF.calStatus]: 'Connected', ...over,
  };
}

test('check: a complete row passes; empty, invalid and contradicting settings are named in plain English', () => {
  const ok = summarizeCheck('rec', 'Old Client', true, checkSettings(completeRow(OLD), { calendarConnected: true }));
  assert.equal(ok.complete, true, JSON.stringify(ok.items));
  assert.deepEqual([ok.missing, ok.invalid], [0, 0]);
  const none = checkSettings(null);
  assert.equal(none.length, 1); assert.equal(none[0].level, 'missing'); assert.match(none[0].text, /no AI replier settings/);
  const bad = checkSettings(completeRow(OLD, { [SF.defaultMode]: 'Yolo', [SF.minConfidence]: 3, [SF.maxAuto]: 2.5, [SF.officeStart]: '18:00', [SF.timezone]: 'Mars/Base', [SF.tone]: '', [SF.context]: '', [SF.firstName]: '',
    [SF.nudge]: true, [SF.alwaysReview]: [], [SF.oooMode]: '', [SF.calendarLink]: 'not a link', [SF.ccBcc]: '{bad json', [SF.plan]: '{"steps":' }), { rows: 2 });
  const by = (s: string) => bad.filter((i) => i.setting === s).map((i) => i.level);
  assert.deepEqual(by('Settings row'), ['invalid'], 'two rows');
  assert.deepEqual(by('Send mode'), ['invalid']);
  assert.deepEqual(by('Minimum confidence'), ['invalid']);
  assert.deepEqual(by('Max automatic replies'), ['invalid']);
  assert.deepEqual(by('Always review'), ['missing']);
  assert.deepEqual(by('Out-of-office handling'), ['missing']);
  assert.deepEqual(by('Not-interested nudge'), ['invalid'], 'nudge on without the Not Interested type');
  assert.deepEqual(by('Timezone'), ['invalid']);
  assert.deepEqual(by('Office hours'), ['invalid'], 'end before start');
  assert.deepEqual(by('Tone'), ['missing']);
  assert.deepEqual(by('Rules for this client'), ['missing']);
  assert.deepEqual(by('Signature'), ['missing']);
  assert.deepEqual(by('Booking link'), ['invalid']);
  assert.deepEqual(by('CC / BCC'), ['invalid']);
  assert.deepEqual(by('Follow-up plan'), ['invalid']);
  assert.ok(bad.every((i) => i.text.length > 10 && !/undefined|NaN/.test(i.text)));
  // Auto mode without a person for price questions: a warning, not a block.
  const auto = checkSettings(completeRow(OLD, { [SF.defaultMode]: 'Autopilot', [SF.alwaysReview]: ['Process Objection'] }), { calendarConnected: true });
  assert.ok(auto.some((i) => i.setting === 'Always review' && i.level === 'warning'));
});

test('draft: default template + onboarding; signer, company, website, booking link; every type reviewed; never automatic', () => {
  assert.deepEqual(personName('Jane Doe, CEO'), { first: 'Jane', last: 'Doe' });
  assert.deepEqual(personName('Bob (founder) and Ann'), { first: 'Bob', last: '' });
  const d = draftValues({ client: 'New Client', clientFile: { name: 'New Client' }, existing: null, today: '11/28/2026',
    onboarding: { fldgvimk1wMZjiqdW: 'Jane Doe, CEO', fldVkfXhGnNgKwDYN: 'New Client LLC', fld6EvR6lV0EnmVFK: 'newclient.example.test', fldlJLGSZvNXtwrbD: 'Yes', fldGfZGcQbaRpzdKU: 'https://cal.example.test/jane',
      fld1AjmO7gSRAZTnw: 'Bookkeeping for dentists', fldt14pabzQ15V55U: 'US dental practices', fldhVMoa5gJ4fBhfB: '$2,000 a month' } });
  const v = d.values;
  assert.deepEqual([v.defaultMode, v.oooMode, v.maxAuto, v.nudge, v.enabled], ['Approval Required', 'Approval Required', 0, false, true]);
  assert.equal(v.alwaysReview.length, 10, 'every reply type always reviewed');
  assert.deepEqual([v.firstName, v.lastName, v.companyName, v.companyUrl, v.calendarLink], ['Jane', 'Doe', 'New Client LLC', 'https://newclient.example.test', 'https://cal.example.test/jane']);
  assert.match(v.context, /What they sell: Bookkeeping for dentists/);
  assert.ok(!v.context.includes('2,000'), 'pricing from onboarding never goes into reply rules');
  assert.match(v.context, /Pricing: UNKNOWN/);
  assert.ok(d.sources.some((s) => /onboarding/.test(s)) && d.sources.some((s) => /client file/.test(s)));
  // An existing row: its set values are kept; its automatic mode is not.
  const kept = draftValues({ client: 'Old', onboarding: null, clientFile: null, existing: completeRow(OLD, { [SF.defaultMode]: 'Autopilot', [SF.tone]: 'Direct' }) });
  assert.equal(kept.values.tone, 'Direct'); assert.equal(kept.values.timezone, 'America/Chicago'); assert.equal(kept.values.defaultMode, 'Approval Required');
  assert.ok(kept.kept.includes('Response Tone'));
  assert.ok(draftValues({ client: 'X', onboarding: null, clientFile: null, existing: null }).unknown.some((u) => /signs the replies/.test(u)));
  const lines = settingsLines(v);
  assert.match(lines[0], /^Send mode: Approval Required/);
  assert.ok(lines.some((l) => l === 'Always reviewed by a person: all reply types'));
  assert.ok(lines.some((l) => /^Signed by: Jane Doe, New Client LLC/.test(l)));
});

test('Request changes: setting lines change settings, other lines become rules; automatic sending is refused', () => {
  const r = applyChanges(defaultTemplate(), 'Tone: Professional\nBooking link: https://cal.example.test/new\nSigned by: Ann Lee\nOffice hours: 8:00-16:30\nSend mode: Autopilot\nOOO: auto send\nNever mention competitors.', undefined, '11/28/2026');
  assert.deepEqual([r.values.tone, r.values.calendarLink, r.values.firstName, r.values.lastName, r.values.officeStart, r.values.officeEnd], ['Professional', 'https://cal.example.test/new', 'Ann', 'Lee', '08:00', '16:30']);
  assert.equal(r.values.defaultMode, 'Approval Required'); assert.equal(r.values.oooMode, 'Approval Required');
  assert.ok(r.notes.some((n) => /Send mode stays Approval Required/.test(n)));
  assert.match(r.values.context, /Alex's notes \(11\/28\/2026\): Never mention competitors\./);
  const s = applyChanges(defaultTemplate(), '', { tone: 'Direct', defaultMode: 'Autopilot' });
  assert.equal(s.values.tone, 'Direct'); assert.equal(s.values.defaultMode, 'Approval Required', 'the HQ form cannot switch on automatic sending here either');
  const badTime = applyChanges(defaultTemplate(), 'Office start: 25:00');
  assert.equal(badTime.values.officeStart, '09:00', 'an impossible time changes nothing');
  assert.match(badTime.values.context, /Office start: 25:00/, 'it is kept as a note for Alex to see');
  assert.deepEqual(forceSafe({ ...defaultTemplate(), defaultMode: 'Auto High Confidence' }).values.defaultMode, 'Approval Required');
});

// ---------- With Postgres: the stages, the card, the decisions loop, HQ ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
let db: Db; let tables: Tables; let at: MemAirtable; let srv: { url: string; close: () => void };
let server: http.Server; let port = 0;

function seed() {
  tables = {
    [WS]: {
      [NEW]: { Name: 'New Client', Status: 'Active', 'Client Type': 'Paying Client', ID: 70, fld48x6Yg3v6RP30W: 'New Client', fldO0DrfcpgxtpBw5: 70, fldbwnPMVNU24k7Dq: [ONB_REC] },
      [OLD]: { Name: 'Old Client', Status: 'Active', 'Client Type': 'Paying Client', ID: 66, fld48x6Yg3v6RP30W: 'Old Client', fldO0DrfcpgxtpBw5: 66 },
      [DULCY]: { Name: 'Dulcy', Status: 'Active', 'Client Type': 'Internal', ID: 2, fld48x6Yg3v6RP30W: 'Dulcy' },
      [FREE]: { Name: 'Dulcy Free Campaigns', Status: 'Active', 'Client Type': 'Internal', ID: 41, fld48x6Yg3v6RP30W: 'Dulcy Free Campaigns' },
      [GONE]: { Name: 'Gone Client', Status: 'Inactive', 'Client Type': 'Paying Client', ID: 9 },
    },
    [ONB]: { [ONB_REC]: { fldgvimk1wMZjiqdW: 'Jane Doe', fldVkfXhGnNgKwDYN: 'New Client LLC', fld6EvR6lV0EnmVFK: 'https://newclient.example.test', fld1AjmO7gSRAZTnw: 'Bookkeeping for dentists' } },
    [SETTINGS]: { recSETOLD00000001: completeRow(OLD), recSETDULCY000002: completeRow(DULCY, { [SF.context]: '' }) },
    [DECISIONS]: {}, [ACTIVITY]: {},
  };
  at = memAirtable(tables);
}
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv),
    airtableApiKey: 'at', airtableBaseUrl: srv?.url ?? '', dryRun: true, liveStages: ['atlas.replier_draft', 'atlas.replier_apply'], knowledgeDir: '/nonexistent', ...over };
}
async function run(kind: string, input: Record<string, unknown>, conf = cfg()) {
  const q = await enqueue(db, { kind, recordId: `${kind}:${JSON.stringify(input)}`, input, dryRun: !conf.liveStages.includes(kind), maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, conf); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!.job; }
  throw new Error('job did not settle');
}
function call(method: string, p: string, cookie?: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`; const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host, ...(cookie ? { cookie } : {}), ...(data ? { origin: `https://${host}`, 'content-type': 'application/json' } : {}) } }, (res) => {
      const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let b: any = null; try { b = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode ?? 0, body: b, text }); });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}
async function login(email: string, password: string): Promise<string> {
  const host = `127.0.0.1:${port}`;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host, origin: `https://${host}`, 'content-type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(([] as string[]).concat(res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? ''));
    });
    req.on('error', reject); req.write(JSON.stringify({ email, password })); req.end();
  });
}

before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  seed(); srv = await serveAirtable(at);
  server = createServer(db, cfg(), { at: { list: (...a: Parameters<MemAirtable['list']>) => at.list(...a), get: (...a: Parameters<MemAirtable['get']>) => at.get(...a), create: (...a: Parameters<MemAirtable['create']>) => at.create(...a), update: (...a: Parameters<MemAirtable['update']>) => at.update(...a) } as any });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); srv.close(); await db.end(); } });
beforeEach(async () => {
  if (skip) return;
  seed();
  // The HTTP fake reads the current store.
  srv.close(); srv = await serveAirtable(at);
  await db.query('TRUNCATE replier_drafts, hq_decision_feedback, hq_settings_log, jobs, steps, receipts, events RESTART IDENTITY CASCADE');
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'josh long password 1', 'Josh');
});

test('check across clients: active only, Dulcy and Dulcy Free Campaigns separate, incomplete first', { skip }, async () => {
  const all = await replierCheckAll(at);
  assert.equal(all.total, 4, 'inactive excluded');
  assert.deepEqual(all.clients.map((c) => c.client).sort(), ['Dulcy', 'Dulcy Free Campaigns', 'New Client', 'Old Client']);
  assert.equal(all.complete, 1); assert.equal(all.incomplete, 3);
  assert.equal(all.clients[all.clients.length - 1].client, 'Old Client', 'complete last');
  assert.match(all.line, /^3 of 4 active clients have incomplete AI reply settings/);
  const one = await replierCheck(at, DULCY);
  assert.deepEqual(one!.items.filter((i) => i.level !== 'warning').map((i) => i.setting), ['Rules for this client']);
  assert.equal(await replierCheck(at, 'recNOPE0000000000'), null);
});

test('new client: Atlas drafts once and posts ONE card; ✅ writes a new settings row with safe defaults', { skip }, async () => {
  const c = cfg({ airtableBaseUrl: srv.url });
  const msgs = await replierSetupForNew(db, c, at, [{ ws: NEW, client: 'New Client' }], false);
  assert.deepEqual(msgs, ['AI reply settings draft queued for New Client']);
  assert.deepEqual(await replierSetupForNew(db, c, at, [{ ws: NEW, client: 'New Client' }], false), [], 'queued once');
  for (let i = 0; i < 5; i++) await runOnce(db, c);
  const cards = Object.entries(tables[DECISIONS]);
  assert.equal(cards.length, 1);
  const [decId, card] = cards[0];
  assert.equal(card[DF.title], 'Approve AI reply settings for New Client');
  assert.equal(card[DF.action], SETUP_ACTION); assert.equal(card[DF.agent], 'Atlas');
  assert.match(String(card[DF.checked]), /Send mode: Approval Required/);
  assert.match(String(card[DF.checked]), /Signed by: Jane Doe, New Client LLC/);
  assert.match(String(card[DF.checked]), /UNKNOWN: A booking link/);
  assert.equal(Object.keys(tables[SETTINGS]).length, 2, 'drafting writes no settings');
  // Already drafted: another trigger posts nothing.
  for (let i = 0; i < 3; i++) await runOnce(db, c);
  assert.equal(Object.keys(tables[DECISIONS]).length, 1);
  // ✅ in Slack / HQ → the decisions loop starts atlas.replier_apply (the card's action).
  tables[DECISIONS][decId][DF.status] = 'Approved';
  const slack = { async post() { return { channel: 'C1', ts: '1.1' }; }, async reactions() { return []; }, async react() { /* */ } };
  const tick = await decisionsTick(db, { ...c, slackDecisionsOn: false }, at, slack);
  assert.equal(tick.started, 1);
  const job = (await db.query(`SELECT kind, input, dry_run FROM jobs WHERE request_id=$1`, [`decision:${decId}`])).rows[0];
  assert.equal(job.kind, 'atlas.replier_apply'); assert.equal(job.dry_run, false);
  for (let i = 0; i < 5; i++) await runOnce(db, c);
  const row = Object.values(tables[SETTINGS]).find((r) => r[SF.wsRec] === NEW)!;
  assert.ok(row, 'a new settings row');
  assert.deepEqual([row[SF.defaultMode], row[SF.oooMode], row[SF.maxAuto], row[SF.firstName], row[SF.wsKey], row[SF.minConfidence]], ['Approval Required', 'Approval Required', 0, 'Jane', '70', 0.9]);
  assert.equal((row[SF.alwaysReview] as string[]).length, 10);
  const d = (await db.query(`SELECT state, result FROM replier_drafts`)).rows[0];
  assert.equal(d.state, 'applied'); assert.match(d.result, /Automatic sending is off/);
  assert.equal((await db.query(`SELECT action FROM hq_settings_log`)).rows[0].action, 'atlas_setup_new_row');
});

test('existing row: ✅ writes only the drafted gaps; a setting someone changed after the draft is kept; dry run writes nothing', { skip }, async () => {
  tables[SETTINGS].recSETNEW00000001 = { [SF.wsRec]: NEW, [SF.wsName]: 'New Client', [SF.defaultMode]: 'Approval Required', [SF.tone]: 'Direct' };
  const c = cfg({ airtableBaseUrl: srv.url });
  const j = await run('atlas.replier_draft', { wsRec: NEW }, c);
  assert.equal(j.status, 'succeeded', JSON.stringify(j.error));
  const draftId = j.result.draftId;
  const draft = (await db.query(`SELECT draft FROM replier_drafts WHERE id=$1`, [draftId])).rows[0].draft;
  assert.equal(draft.tone, 'Direct', 'kept from the row');
  // Alex changes the timezone in HQ after the draft.
  tables[SETTINGS].recSETNEW00000001[SF.timezone] = 'America/Denver';
  const dry = await run('atlas.replier_apply', { draftId }, cfg({ airtableBaseUrl: srv.url, liveStages: ['atlas.replier_draft'] }));
  assert.equal(dry.result.dryRun, true); assert.equal(tables[SETTINGS].recSETNEW00000001[SF.firstName], undefined, 'dry run wrote nothing');
  const live = await run('atlas.replier_apply', { draftId }, c);
  assert.equal(live.status, 'succeeded', JSON.stringify(live.error));
  const row = tables[SETTINGS].recSETNEW00000001;
  assert.equal(row[SF.timezone], 'America/Denver', 'his newer value kept');
  assert.equal(row[SF.firstName], 'Jane'); assert.equal(row[SF.tone], 'Direct');
  assert.deepEqual(live.result.keptNewer, ['Timezone']);
});

test('Request changes on the card: a new round with the edits, the old card closed; ❌ leaves the defaults', { skip }, async () => {
  const c = cfg({ airtableBaseUrl: srv.url });
  const j = await run('atlas.replier_draft', { wsRec: NEW }, c);
  const first = String(j.result.decision);
  const owner = { id: 1, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } as unknown as HqUser;
  const r = await requestChanges({ at, db, cfg: c, user: owner, owner: true }, first, { text: 'Tone: Professional\nSend mode: Autopilot\nAlways mention the free audit.' });
  assert.equal(r.status, 200, r.error); assert.equal(r.routed, 'settings'); assert.equal(r.closed, true);
  assert.equal(tables[DECISIONS][first][DF.status], 'Rejected');
  assert.match(String(tables[DECISIONS][first][DF.result]), /^Changes requested by Alex/);
  const cards = Object.entries(tables[DECISIONS]).filter(([id]) => id !== first);
  assert.equal(cards.length, 1);
  assert.equal(cards[0][1][DF.title], 'Approve AI reply settings for New Client (round 2)');
  assert.match(String(cards[0][1][DF.checked]), /Tone: Professional/);
  assert.match(String(cards[0][1][DF.issue]), /Send mode stays Approval Required/);
  const rows = (await db.query(`SELECT round, state, draft FROM replier_drafts ORDER BY id`)).rows;
  assert.deepEqual(rows.map((x) => [x.round, x.state]), [[1, 'changes'], [2, 'posted']]);
  assert.match(rows[1].draft.context, /Always mention the free audit/);
  // A member cannot change a client's settings.
  const member = { id: 2, email: 'josh@dulcy.io', name: 'Josh', role: 'member' } as unknown as HqUser;
  assert.equal((await requestChanges({ at, db, cfg: c, user: member, owner: false }, cards[0][0], { text: 'Tone: Warm' })).status, 403);
  // ❌: the card is rejected; the sync marks the draft rejected; nothing is written.
  tables[DECISIONS][cards[0][0]][DF.status] = 'Rejected';
  await replierSetupForNew(db, c, at, [], false);
  assert.equal((await db.query(`SELECT state FROM replier_drafts WHERE round=2`)).rows[0].state, 'rejected');
  assert.ok(!Object.values(tables[SETTINGS]).some((x) => x[SF.wsRec] === NEW));
});

test('HQ: GET /clients/:id/replier/check and /clients/replier/check for everyone; "Have Atlas draft them" owner only', { skip }, async () => {
  const alex = await login('alex@dulcy.io', PW), josh = await login('josh@dulcy.io', 'josh long password 1');
  const one = await call('GET', `/hq/api/clients/${OLD}/replier/check`, josh);
  assert.equal(one.status, 200, one.text); assert.equal(one.body.complete, true); assert.equal(one.body.setup, null);
  const all = await call('GET', '/hq/api/clients/replier/check', josh);
  assert.equal(all.status, 200); assert.equal(all.body.total, 4);
  assert.equal((await call('GET', '/hq/api/clients/recNOPE0000000000/replier/check', alex)).status, 404);
  assert.equal((await call('POST', `/hq/api/clients/${NEW}/replier/draft`, josh, {})).status, 403);
  const d = await call('POST', `/hq/api/clients/${NEW}/replier/draft`, alex, {});
  assert.equal(d.status, 200, d.text); assert.ok(d.body.jobId > 0);
  const job = (await db.query(`SELECT kind, input FROM jobs WHERE id=$1`, [d.body.jobId])).rows[0];
  assert.equal(job.kind, 'atlas.replier_draft'); assert.equal(job.input.wsRec, NEW);
  const rec = await call('GET', '/hq/api/inbox/reconcile', josh);
  assert.equal(rec.status, 200, rec.text); assert.equal(rec.body.recoveredToday, 0); assert.equal(rec.body.live, false);
  void valuesOf;
});
