// MillionVerifier download reader (2026-11-30): live file 32694659 went to "Needs review: MillionVerifier file is
// missing the email or result column" after the stall stop. Fake bodies: header names, semicolon / tab, BOM, no
// header, JSON rows, and the answers that are NOT a file (JSON error, empty, text, web page, zip) quoted as they came.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readMvFile, MvFileUnreadable } from '../src/verify/mvFile.js';
import { parseResults, parseResultsLoose, mapVerdict } from '../src/verify/rules.js';
import { downloadReadable } from '../src/stages/verify.js';
import { NeedsReviewError, PermanentError } from '../src/errors.js';

const LIST = ['ann@co0.com', 'bob@co1.com', 'cal@co2.com'];
const verdicts = (csv: string) => Object.fromEntries(parseResults(csv, LIST).map((r) => [r.email, r.verdict]));
const WANT = { 'ann@co0.com': 'Good', 'bob@co1.com': 'Risky', 'cal@co2.com': 'Bad' };

test('header variants: result / quality / status / mv_result / "MillionVerifier Result" / "Verification Result" / "Email Address"', () => {
  for (const [e, r] of [['email', 'result'], ['Email', 'quality'], ['EMAIL', 'Status'], ['email address', 'mv_result'], ['E-mail', 'MillionVerifier Result'], ['Email_Address', 'Verification Result']]) {
    const csv = `${e},${r}\nann@co0.com,${r.toLowerCase() === 'quality' ? 'good' : 'ok'}\nbob@co1.com,${r.toLowerCase() === 'quality' ? 'risky' : 'catch_all'}\ncal@co2.com,${r.toLowerCase() === 'quality' ? 'bad' : 'invalid'}\n`;
    assert.deepEqual(verdicts(csv), WANT, `${e} / ${r}`);
  }
  // MillionVerifier's own export: the uploaded columns, then quality and result.
  assert.deepEqual(verdicts('email,quality,result,free,role\nann@co0.com,good,ok,no,no\nbob@co1.com,risky,catch_all,no,no\ncal@co2.com,bad,invalid,no,no'), WANT);
});

test('semicolon and tab delimiters, BOM, CRLF, quotes, "Catch All" spelling', () => {
  assert.deepEqual(verdicts('﻿email;result\r\nann@co0.com;ok\r\nbob@co1.com;catch_all\r\ncal@co2.com;invalid\r\n'), WANT);
  assert.deepEqual(verdicts('"email"\t"result"\n"ann@co0.com"\t"ok"\n"bob@co1.com"\t"Catch All"\n"cal@co2.com"\t"disposable"'), WANT);
  const r = readMvFile('﻿email;result\nann@co0.com;ok');
  assert.ok(r.ok && r.table.delimiter === ';');
  assert.equal(mapVerdict('Catch-All'), 'Risky');
});

test('columns found by content: unknown header names, or no header row at all', () => {
  const odd = 'Contact,Outcome,Note\nann@co0.com,ok,x\nbob@co1.com,unknown,y\ncal@co2.com,invalid,z';
  const r = readMvFile(odd);
  assert.ok(r.ok);
  assert.deepEqual([r.table.found.email, r.table.found.result], ['content', 'content']);
  assert.deepEqual(Object.values(verdicts(odd)), ['Good', 'Risky', 'Bad']);
  const bare = 'ann@co0.com,ok\nbob@co1.com,catch_all\ncal@co2.com,invalid\n';
  const b = readMvFile(bare);
  assert.ok(b.ok && b.table.headerless);
  assert.deepEqual(verdicts(bare), WANT);
  // A "status" column that is not a verdict (e.g. the upload's own data) is passed over for the real one.
  assert.deepEqual(verdicts('email,status,quality\nann@co0.com,lead,good\nbob@co1.com,lead,risky\ncal@co2.com,lead,bad'), WANT);
});

test('a stopped file: unchecked rows (empty or "unverified") are Pending, never Good', () => {
  const { results } = parseResultsLoose('email,result\nann@co0.com,ok\nbob@co1.com,\ncal@co2.com,unverified', LIST);
  assert.deepEqual(results.map((r) => r.verdict), ['Good', 'Pending', 'Pending']);
  // Only empty results so far: the named column still counts.
  assert.equal(parseResultsLoose('email,result\nann@co0.com,\nbob@co1.com,', LIST).results.length, 2);
});

test('a JSON list of rows is read; a JSON error, empty body, text, web page or zip is quoted, not "missing column"', () => {
  assert.deepEqual(verdicts(JSON.stringify([{ email: 'ann@co0.com', result: 'ok' }, { email: 'bob@co1.com', result: 'catch_all' }, { email: 'cal@co2.com', result: 'invalid' }])), WANT);
  const cases: [string, RegExp][] = [
    ['{"error":"File is not finished yet","status":"canceled"}', /^MillionVerifier answered: "\{"error":"File is not finished yet","status":"canceled"\}"$/],
    ['', /^MillionVerifier download was empty$/],
    ['  \n\n', /^MillionVerifier download was empty$/],
    ['﻿', /^MillionVerifier download was empty$/],
    ['File not found', /^MillionVerifier answered: "File not found"$/],
    ['Error\nThe file was cancelled', /^MillionVerifier answered: "Error The file was cancelled"$/],
    ['<!DOCTYPE html><html><body>502 Bad Gateway</body></html>', /^MillionVerifier answered with a web page: "<!DOCTYPE html>/],
    ['PK\u0003\u0004binary', /zip file/],
    ['email,score\nann@co0.com,12', /^MillionVerifier file is missing the result column \(columns: "email,score"; 1 rows\)$/],
  ];
  for (const [body, re] of cases) {
    const r = readMvFile(body);
    assert.ok(!r.ok, JSON.stringify(body));
    assert.match(r.reason, re);
    assert.throws(() => parseResults(body, LIST), (e: Error) => e instanceof MvFileUnreadable && e instanceof NeedsReviewError && re.test(e.message));
  }
  const long = `{"error":"${'x'.repeat(500)}"}`;
  const r = readMvFile(long);
  assert.ok(!r.ok && r.reason.length < 240, 'quotes the first 200 characters only');
});

test('downloadReadable: filter=all first, no filter when that is not readable, the filter=all answer quoted when neither is', async () => {
  const calls: string[] = [];
  const mv = (all: string, none: string | Error) => ({
    async download(_id: string, filter?: string) { calls.push(filter ?? 'all'); if (filter === '' && none instanceof Error) throw none; return filter === '' ? none as string : all; },
  });
  const good = 'email,result\nann@co0.com,ok';
  assert.deepEqual(await downloadReadable(mv(good, 'x'), 'f'), { csv: good, unreadable: null, filter: 'all' });
  assert.deepEqual(calls, ['all']);
  assert.deepEqual(await downloadReadable(mv('{"error":"not ready"}', good), 'f'), { csv: good, unreadable: null, filter: '' });
  const bad = await downloadReadable(mv('{"error":"not ready"}', new PermanentError('MillionVerifier download: HTTP 400 filter required')), 'f');
  assert.equal(bad.unreadable, 'MillionVerifier answered: "{"error":"not ready"}"');
  await assert.rejects(downloadReadable(mv('', new Error('network')), 'f'), /network/, 'a passing error is tried again (not taken as unreadable)');
});
