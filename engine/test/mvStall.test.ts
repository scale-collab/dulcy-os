// MillionVerifier stall watch (2026-11-30): live job 32694659 sat at 97% of 822 emails for 60+ minutes and the list
// waited forever. A fake MillionVerifier (real HTTP, no credits): stall → stop + download + cut; progress resets the
// timer; a normal finish is unchanged; a failed stop / download is tried again without re-uploading.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { createMvClient } from '../src/providers/millionverifier.js';
import { isStalled, stallLine, STALL_REASON } from '../src/verify/stall.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recSTALLSTALL0001';
const KEY = 'stall-key';
const SHEET = '1STALLsheetSTALLsheetSTALLsheet001';
let db: Db;
let google: FakeGoogle;

// ---------- fake MillionVerifier ----------
interface File { emails: string[]; status: string; percent: number; processed: number; reverify?: number }
const fake = {
  uploads: [] as string[][], files: new Map<string, File>(), stops: 0, stopPaths: ['/bulkapi/stop'], stopFail: 0, downloads: 0, downloadFail: 0,
  /** How a new upload starts: stuck at 97% with all but 2 emails checked (the live case), or done. */
  next: 'stuck' as 'stuck' | 'done',
  /** A different download body for a file (e.g. MillionVerifier's answer after a stop); null = the normal CSV. */
  body: null as null | ((id: string, filter: string | null) => string | null),
  /** Each download: file id and filter (null = no filter). */
  dlLog: [] as [string, string | null][],
};
function resetFake() { Object.assign(fake, { uploads: [], files: new Map(), stops: 0, stopPaths: ['/bulkapi/stop'], stopFail: 0, downloads: 0, downloadFail: 0, next: 'stuck', body: null, dlLog: [] }); }
let mvServer: http.Server;
let mvUrl = '';
function startFake(): Promise<void> {
  mvServer = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.searchParams.get('key') !== KEY) { res.writeHead(401); return res.end('{"error":"bad key"}'); }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    const json = (o: unknown, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/bulkapi/v2/upload') {
      const emails = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(l));
      fake.uploads.push(emails);
      const id = `stall-${fake.uploads.length}`;
      fake.files.set(id, fake.next === 'stuck' ? { emails, status: 'in_progress', percent: 97, processed: emails.length - 2 } : { emails, status: 'finished', percent: 100, processed: emails.length });
      return json({ file_id: id, status: 'in_progress' });
    }
    const id = u.searchParams.get('file_id') ?? '';
    const f = fake.files.get(id);
    if (u.pathname === '/bulkapi/v2/fileinfo') return json({ file_id: id, status: f?.status ?? 'error', percent: f?.percent ?? 0, reverify: f?.reverify ?? 0 });
    if (u.pathname.endsWith('/stop') && fake.stopPaths.includes(u.pathname)) {
      fake.stops++;
      if (fake.stopFail > 0) { fake.stopFail--; res.writeHead(500); return res.end('oops'); }
      if (f) f.status = 'canceled';
      return json({ result: 'ok' });
    }
    if (u.pathname === '/bulkapi/v2/download') {
      fake.downloads++;
      if (fake.downloadFail > 0) { fake.downloadFail--; res.writeHead(503); return res.end('busy'); }
      fake.dlLog.push([id, u.searchParams.get('filter')]);
      const other = fake.body?.(id, u.searchParams.get('filter'));
      if (typeof other === 'string') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(other); }
      const lines = ['email,quality,result', ...(f?.emails ?? []).map((e, i) => `${e},x,${i < (f?.processed ?? 0) ? 'ok' : ''}`)];
      res.writeHead(200, { 'content-type': 'text/csv' });
      return res.end(lines.join('\n'));
    }
    res.writeHead(404); res.end('{"error":"not found"}');
  });
  return new Promise((r) => mvServer.listen(0, () => { mvUrl = `http://localhost:${(mvServer.address() as { port: number }).port}`; r(); }));
}

function cfg(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    millionVerifierApiKey: KEY, millionVerifierBaseUrl: mvUrl, verifyPollMs: 5, dryRun: false,
    googleKeyFile: google.keyFile, googleImpersonateUser: 'scale@dulcy.io', googleSheetsBaseUrl: google.url, ...over,
  };
}

before(async () => { await startFake(); google = await startFakeGoogle(); if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => {
  mvServer.close(); google.close();
  if (!skip) { await db.query(`TRUNCATE jobs, steps, receipts, events, lead_contacts, lead_list_sheets, mv_progress RESTART IDENTITY CASCADE`); await db.end(); }
});
beforeEach(async () => {
  resetFake();
  if (skip) return;
  await db.query(`TRUNCATE jobs, steps, receipts, events, lead_contacts, lead_list_sheets, mv_progress RESTART IDENTITY CASCADE`);
  await db.query(`INSERT INTO lead_list_sheets (list_id, kind, sheet_id, tab) VALUES ($1,'companies',$2,'Engine Companies'), ($1,'contacts',$2,'Contacts')`, [REC, SHEET]);
  for (const [i, p] of PEOPLE.entries()) {
    await db.query(`INSERT INTO lead_contacts (list_id, email, domain, tier, data, batch) VALUES ($1,$2,$3,'Tier 1',$4::jsonb,1)`,
      [REC, p.email, p.domain, JSON.stringify({ email: p.email, first_name: p.first, last_name: 'Lee', company_name: `Co${i}`, domain: p.domain })]);
  }
  sheetShows(PEOPLE.map((p) => p.email));
  google.written = {}; google.grid = {};
});

const PEOPLE = ['ann', 'bob', 'cal', 'dee', 'eve', 'fay', 'gus', 'hal', 'ivy', 'jon'].map((first, i) => ({ first, email: `${first}@co${i}.com`, domain: `co${i}.com` }));
/** The sheet's Contacts tab holds these emails (Verify reads it). */
function sheetShows(emails: string[]) {
  const by = new Map(PEOPLE.map((p, i) => [p.email, [p.email, p.first, 'Lee', `Co${i}`, p.domain]]));
  google.tabs = { Contacts: [['Email', 'First Name', 'Last Name', 'Company', 'Domain'], ...emails.map((e) => by.get(e)!)] };
}
const source = { sheetId: SHEET, contactsTab: 'Contacts' };
const enqueueVerify = () => enqueue(db, { kind: 'leadlist.verify', recordId: REC, dryRun: false, input: { source, includeDirect: true, includeGeneric: false, name: 'Stall test' }, maxAttempts: 3, deadlineMs: 10 * 60_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One worker pass for this job (waiting jobs come back after verifyPollMs). */
async function pass(c: Config, id: number) { await sleep(15); await runOnce(db, c); return (await getJob(db, id))!.job; }
async function settle(c: Config, id: number, max = 30) {
  for (let i = 0; i < max; i++) { const j = await pass(c, id); if (['succeeded', 'failed', 'needs_review'].includes(j.status)) return j; }
  throw new Error('job did not settle');
}
const backdate = (min: number) => db.query(`UPDATE mv_progress SET changed_at = now() - make_interval(mins => $1)`, [min]);
const cutOf = async () => Object.fromEntries((await db.query(`SELECT email, verify_cut FROM lead_contacts WHERE list_id=$1 AND verify_cut IS NOT NULL ORDER BY email`, [REC])).rows.map((r) => [r.email, r.verify_cut]));

test('stall rule and Engine Message line (live numbers)', () => {
  const w = { percent: 97, changedAt: Date.now() - 31 * 60_000, stoppedAt: null, stalledMin: null, failures: 0 };
  assert.equal(isStalled(w, { pct: 95, min: 30 }), true);
  assert.equal(isStalled({ ...w, percent: 94 }, { pct: 95, min: 30 }), false, 'below the percent limit: keep waiting');
  assert.equal(isStalled({ ...w, changedAt: Date.now() - 29 * 60_000 }, { pct: 95, min: 30 }), false, 'moved within 30 min');
  assert.equal(stallLine({ percent: 97, minutes: 30, checked: 797, unverified: 25 }), 'MillionVerifier stalled at 97% for 30 min: used 797 checked emails, 25 left out unverified');
  const c = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', MV_STALL_PCT: '90', MV_STALL_MIN: '45' } as NodeJS.ProcessEnv);
  assert.deepEqual([c.mvStallPct, c.mvStallMin], [90, 45]);
  const d = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv);
  assert.deepEqual([d.mvStallPct, d.mvStallMin], [95, 30]);
});

test('stop call: documented path first, v2 spelling on 404; no endpoint = ok false; never an upload', async () => {
  const mv = createMvClient({ apiKey: KEY, baseUrl: mvUrl });
  fake.files.set('f1', { emails: [], status: 'in_progress', percent: 97, processed: 0 });
  assert.deepEqual(await mv.stop('f1'), { ok: true, endpoint: 'bulkapi/stop', answer: '{"result":"ok"}' });
  fake.stopPaths = ['/bulkapi/v2/stop'];
  assert.equal((await mv.stop('f1')).endpoint, 'bulkapi/v2/stop');
  fake.stopPaths = [];
  assert.deepEqual(await mv.stop('f1'), { ok: false, endpoint: '', answer: 'no stop endpoint answered (404)' });
  fake.stopPaths = ['/custom/stop'];
  assert.equal((await createMvClient({ apiKey: KEY, baseUrl: mvUrl, stopPath: 'custom/stop' }).stop('f1')).endpoint, 'custom/stop', 'MV_STOP_PATH wins');
  assert.equal(fake.uploads.length, 0);
});

test('stalled at 97% for 30 min: stop, download what was checked, unverified left out of Final and put in Contacts (Cut); the next run checks only those', { skip }, async () => {
  const q = await enqueueVerify();
  let j = await pass(cfg(), q.job.id);
  assert.equal(j.status, 'queued', 'waiting on MillionVerifier');
  assert.match(String(j.progress ?? j.error ?? ''), /97% of 10 emails/);
  assert.equal(fake.stops, 0);
  await backdate(31);
  j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.uploads.length, 1, 'never re-uploaded');
  assert.equal(fake.stops, 1);
  assert.equal(j.result.millionVerifierStall.checked, 8);
  assert.equal(j.result.millionVerifierStall.notVerified, 2);
  assert.equal(j.result.finalDirectCount, 8, 'only checked Good emails reach Final');
  assert.ok(!j.result.finalDirect.some((r: any) => ['ivy@co8.com', 'jon@co9.com'].includes(r.email)), 'an unverified email never reaches Final');
  assert.equal(j.result.counts.pending, 2);
  assert.match(j.result.message, /^MillionVerifier stalled at 97% for 31 min: used 8 checked emails, 2 left out unverified; verified: 8 good/);
  assert.deepEqual(await cutOf(), { 'ivy@co8.com': STALL_REASON, 'jon@co9.com': STALL_REASON });
  const cutTab = google.written[SHEET]['Contacts (Cut)'];
  assert.deepEqual(cutTab.slice(1).map((r) => [r[0], r[11]]), [['ivy@co8.com', STALL_REASON], ['jon@co9.com', STALL_REASON]]);
  assert.equal(google.written[SHEET]['Contacts'].length, 9, 'header + the 8 checked');
  const final = google.written[SHEET]['Final Direct'];
  assert.equal(final, undefined, 'writeFinalTabs is off in this test');

  // Verify again later: the sheet's Contacts tab holds the 8; the 2 cut ones come back and ONLY they are uploaded.
  sheetShows(PEOPLE.slice(0, 8).map((p) => p.email));
  fake.next = 'done';
  const q2 = await enqueueVerify();
  const j2 = await settle(cfg(), q2.job.id);
  assert.equal(j2.status, 'succeeded', j2.error);
  assert.deepEqual(fake.uploads[1].sort(), ['ivy@co8.com', 'jon@co9.com'], 'the 8 checked emails are reused from the stopped file (never paid twice)');
  assert.equal(j2.result.finalDirectCount, 10);
  assert.equal(j2.result.millionVerifierStall, undefined);
  assert.deepEqual(await cutOf(), {});
  assert.equal(google.written[SHEET]['Contacts (Cut)'].length, 1, 'header only');
});

test('progress resets the timer; below 95% it keeps waiting; a normal finish is unchanged', { skip }, async () => {
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  const file = fake.files.get('stall-1')!;
  await backdate(31);
  file.percent = 98;
  let j = await pass(cfg(), q.job.id);
  assert.equal(j.status, 'queued');
  assert.equal(fake.stops, 0, 'it moved: not stalled');
  const moved = (await db.query(`SELECT now() - changed_at < interval '1 minute' AS fresh FROM mv_progress WHERE file_id='stall-1'`)).rows[0];
  assert.equal(moved.fresh, true, 'the timer restarted');
  file.percent = 80;
  await pass(cfg(), q.job.id);
  await backdate(60);
  j = await pass(cfg(), q.job.id);
  assert.equal(j.status, 'queued');
  assert.equal(fake.stops, 0, '80% for an hour is not the stall rule (MillionVerifier is still working)');
  Object.assign(file, { status: 'finished', percent: 100, processed: file.emails.length });
  j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.stops, 0);
  assert.equal(j.result.finalDirectCount, 10);
  assert.equal(j.result.millionVerifierStall, undefined);
  assert.match(j.result.message, /^verified: 10 good/);
  assert.deepEqual(await cutOf(), {});
});

test('a failed stop and a failed download are tried again; nothing is uploaded again and no attempt is used', { skip }, async () => {
  fake.stopFail = 2;
  fake.downloadFail = 1;
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  await backdate(40);
  let j = await pass(cfg(), q.job.id);
  assert.equal(j.status, 'queued');
  assert.match(String(j.progress ?? ''), /stalled; the stop failed .*trying again \(1 of 10\), nothing uploaded again/);
  j = await pass(cfg(), q.job.id);
  assert.match(String(j.progress ?? ''), /trying again \(2 of 10\)/);
  j = await pass(cfg(), q.job.id);
  assert.match(String(j.progress ?? ''), /the download failed/);
  j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.deepEqual([fake.uploads.length, fake.stops, fake.downloads], [1, 3, 2]);
  assert.ok(j.attempts <= 1, 'waiting must not use up attempts');
  assert.match(j.result.message, /MillionVerifier stalled at 97% for 40 min: used 8 checked emails, 2 left out unverified/);
});

test('a stop that errored but worked (file now canceled) is taken as stopped, not sent to review', { skip }, async () => {
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  await backdate(35);
  fake.stopFail = 1;
  let j = await pass(cfg(), q.job.id);
  assert.equal(j.status, 'queued');
  fake.files.get('stall-1')!.status = 'canceled';
  j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.stops, 1, 'not stopped twice');
  assert.equal(j.result.millionVerifierStall.notVerified, 2);
});

// ---------- 2026-11-30 live: after the stop, file 32694659's download was not the CSV the reader expected ----------
const rows = (id: string, sep: string, header: string) => {
  const f = fake.files.get(id)!;
  return [header, ...f.emails.map((e, i) => `${e}${sep}${i < f.processed ? 'ok' : ''}`)].join('\r\n');
};

test('stopped file with a JSON answer for filter=all and a semicolon CSV with a BOM and other header names without a filter: read, nothing re-uploaded', { skip }, async () => {
  fake.body = (id, filter) => filter === 'all' ? '{"error":"File is not finished"}' : '\uFEFF' + rows(id, ';', 'Email Address;MillionVerifier Result');
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  await backdate(31);
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.uploads.length, 1, 'read from the no-filter download: no re-upload');
  assert.deepEqual(fake.dlLog, [['stall-1', 'all'], ['stall-1', null]]);
  assert.equal(j.result.millionVerifierStall.checked, 8);
  assert.equal(j.result.millionVerifierReupload, undefined);
  assert.match(j.result.message, /^MillionVerifier stalled at 97% for 31 min: used 8 checked emails, 2 left out unverified/);
});

test('stopped file that cannot be read (empty body): its emails are uploaded again ONCE and that file is used; a later Verify uploads nothing', { skip }, async () => {
  fake.body = (id) => id === 'stall-1' ? '' : null;
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  fake.next = 'done';
  await backdate(31);
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.uploads.length, 2, 'one re-upload');
  assert.deepEqual([...fake.uploads[1]].sort(), PEOPLE.map((p) => p.email).sort(), 'every email of the unreadable file (cost = those emails)');
  assert.equal(j.result.millionVerifierJobId, 'stall-2');
  assert.equal(j.result.finalDirectCount, 10);
  assert.equal(j.result.millionVerifierStall, undefined);
  assert.deepEqual(j.result.millionVerifierReupload, { from: 'stall-1', reason: 'MillionVerifier download was empty', percent: 97, minutes: 31, to: 'stall-2', emails: 10 });
  assert.match(j.result.message, /^MillionVerifier file stall-1 stalled at 97% for 31 min and its results could not be read \(MillionVerifier download was empty\); its 10 emails were uploaded again once as file stall-2 \(10 credits\)\nverified: 10 good/);
  assert.deepEqual(await cutOf(), {});
  const receipts = (await db.query(`SELECT receipt_key, units FROM receipts WHERE provider='millionverifier' ORDER BY receipt_key`)).rows;
  assert.equal(receipts.length, 2);
  assert.ok(receipts.some((r) => /:upload:reupload-stall-1$/.test(r.receipt_key) && Number(r.units) === 10));

  // Verify pressed again: the re-uploaded file's results are reused; nothing is uploaded.
  const q2 = await enqueueVerify();
  const j2 = await settle(cfg(), q2.job.id);
  assert.equal(j2.status, 'succeeded', j2.error);
  assert.equal(fake.uploads.length, 2);
  assert.equal(j2.result.finalDirectCount, 10);
});

test('the re-upload also stalls and cannot be read: never uploaded a third time; all its emails left out unverified (not Needs review)', { skip }, async () => {
  fake.body = (_id, filter) => filter === 'all' ? '{"error":"file canceled"}' : 'File not found';
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  await backdate(31);
  let j = await pass(cfg(), q.job.id);
  assert.equal(j.status, 'queued', 'waiting on the re-upload');
  assert.equal(fake.uploads.length, 2);
  assert.match(String(j.progress ?? ''), /Re-upload.*once: file stall-1 stalled and its results could not be read/s);
  await backdate(31);
  j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.uploads.length, 2, 'never a third upload');
  assert.equal(fake.stops, 2);
  assert.equal(j.result.finalDirectCount, 0, 'an unverified email is never sent');
  assert.equal(j.result.millionVerifierStall.notVerified, 10);
  assert.equal(j.result.millionVerifierStall.unreadable, 'MillionVerifier answered: "{"error":"file canceled"}"');
  assert.match(j.result.message, /^MillionVerifier file stall-1 stalled .*could not be read \(MillionVerifier answered: "\{"error":"file canceled"\}"\); its 10 emails were uploaded again once as file stall-2 \(10 credits\)\nMillionVerifier stalled at 97% for 31 min: used 0 checked emails, 10 left out unverified \(the re-upload's results could not be read either: MillionVerifier answered: "\{"error":"file canceled"\}"; nothing uploaded again, check the file with mv-file-peek stall-2\)/);
  assert.equal(Object.keys(await cutOf()).length, 10);

  // Verify pressed again: still no new upload (each of the two files was paid once).
  const q2 = await enqueueVerify();
  const j2 = await settle(cfg(), q2.job.id);
  assert.equal(j2.status, 'succeeded', j2.error);
  assert.equal(fake.uploads.length, 2);
});

test('a finished file whose download is a JSON error goes to review with MillionVerifier\'s own words', { skip }, async () => {
  fake.next = 'done';
  fake.body = () => '{"error":"Invalid file_id"}';
  const q = await enqueueVerify();
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'needs_review');
  assert.match(String(j.error), /MillionVerifier answered: "\{"error":"Invalid file_id"\}"/);
  assert.doesNotMatch(String(j.error), /missing the email or result column/);
  assert.equal(fake.uploads.length, 1);
});

test('live case: the list already went to Needs review after the stop; Verify pressed again re-uploads the unreadable file once', { skip }, async () => {
  // The state the live list is in: file uploaded, stopped by the engine, the job ended in Needs review.
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  await db.query(`UPDATE jobs SET status='needs_review', error='MillionVerifier file is missing the email or result column' WHERE id=$1`, [q.job.id]);
  await db.query(`UPDATE mv_progress SET stopped_at = now(), stalled_min = 60, stop_note = 'stopped (bulkapi/stop: ok)' WHERE file_id='stall-1'`);
  fake.files.get('stall-1')!.status = 'canceled';
  fake.body = (id) => id === 'stall-1' ? '{"error":"File was cancelled"}' : null;
  fake.next = 'done';
  const q2 = await enqueueVerify();
  const j = await settle(cfg(), q2.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.uploads.length, 2, 'one re-upload, the same 10 emails');
  assert.equal(fake.stops, 0, 'already stopped: not stopped again');
  assert.equal(j.result.finalDirectCount, 10);
  assert.match(j.result.message, /^MillionVerifier file stall-1 stalled at 97% for 60 min and its results could not be read \(MillionVerifier answered: "\{"error":"File was cancelled"\}"\); its 10 emails were uploaded again once as file stall-2 \(10 credits\)\nverified: 10 good/);
});

test('live case, readable now: Verify pressed again reads the stopped file (semicolon CSV) and uploads only the unchecked emails', { skip }, async () => {
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  await db.query(`UPDATE jobs SET status='needs_review' WHERE id=$1`, [q.job.id]);
  await db.query(`UPDATE mv_progress SET stopped_at = now(), stalled_min = 60 WHERE file_id='stall-1'`);
  fake.files.get('stall-1')!.status = 'canceled';
  fake.body = (id) => id === 'stall-1' ? rows(id, ';', 'Email;Result') : null;
  fake.next = 'done';
  const q2 = await enqueueVerify();
  const j = await settle(cfg(), q2.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.deepEqual([...fake.uploads[1]].sort(), ['ivy@co8.com', 'jon@co9.com'], 'the 8 checked are reused; only the 2 unchecked are paid');
  assert.equal(j.result.finalDirectCount, 10);
});

test('live 2026-12-04: the first file finishes after its re-upload went up; the first file is used and the re-upload is not waited on', { skip }, async () => {
  // MillionVerifier gives nothing for an unfinished file; the re-upload sticks at 97% too.
  fake.body = (id, _f) => fake.files.get(id)?.status === 'finished' ? null : '{"error":"file not finished"}';
  fake.stopPaths = [];
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  await backdate(31);
  await db.query(`UPDATE mv_progress SET stopped_at = now() - interval '91 minutes' WHERE file_id='stall-1'`).catch(() => null);
  let j = await pass(cfg(), q.job.id);
  // first pass after the stall: still running, stop did not take -> waits (stop just happened)
  for (let i = 0; i < 5 && fake.uploads.length < 2; i++) {
    await db.query(`UPDATE mv_progress SET stopped_at = now() - interval '91 minutes' WHERE file_id='stall-1' AND stopped_at IS NOT NULL`);
    j = await pass(cfg(), q.job.id);
  }
  assert.equal(fake.uploads.length, 2, 'the one re-upload went up');
  assert.equal(j.status, 'queued');
  // The first file finishes after all.
  Object.assign(fake.files.get('stall-1')!, { status: 'finished', percent: 100, processed: 10 });
  j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.uploads.length, 2, 'never a third upload');
  assert.equal(j.result.millionVerifierJobId, 'stall-1');
  assert.equal(j.result.finalDirectCount, 10);
  assert.equal(j.result.millionVerifierStall, undefined);
  assert.deepEqual(await cutOf(), {});
});

test('a stopped file MillionVerifier is still finishing is waited on, not re-uploaded; read when it finishes', { skip }, async () => {
  fake.body = (id) => fake.files.get(id)?.status === 'finished' ? null : '{"error":"file not finished"}';
  fake.stopPaths = [];
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  await backdate(31);
  let j = await pass(cfg(), q.job.id);
  j = await pass(cfg(), q.job.id);
  assert.equal(j.status, 'queued');
  assert.equal(fake.uploads.length, 1, 'nothing uploaded again while it is still finishing');
  assert.match(String(j.progress ?? ''), /still finishing/);
  Object.assign(fake.files.get('stall-1')!, { status: 'finished', percent: 100, processed: 10 });
  j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.uploads.length, 1);
  assert.equal(j.result.finalDirectCount, 10);
  assert.equal(j.result.millionVerifierStall, undefined);
});

test('a file only re-checking a few emails is not stopped at 30 min (120 min limit)', { skip }, async () => {
  const q = await enqueueVerify();
  await pass(cfg(), q.job.id);
  fake.files.get('stall-1')!.reverify = 2;
  await backdate(31);
  let j = await pass(cfg(), q.job.id);
  assert.equal(j.status, 'queued');
  assert.equal(fake.stops, 0, 'not stopped');
  assert.match(String(j.progress ?? ''), /stops waiting at 120 min/);
  Object.assign(fake.files.get('stall-1')!, { status: 'finished', percent: 100, processed: 10, reverify: 0 });
  j = await settle(cfg(), q.job.id);
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(fake.uploads.length, 1);
  assert.equal(j.result.finalDirectCount, 10);
});
