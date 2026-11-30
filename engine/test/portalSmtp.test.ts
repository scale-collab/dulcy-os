// Portal code emails by plain SMTP (Alex, 2026-11-30: "it doesn't need to send through Close"; the first Close
// send failed). SMTP when SMTP_USER + SMTP_PASS are set, else Close, else off (held for Alex). A failed send is
// logged without the password and the sign-up is held. The CLI test email says OK or the exact error.
// No real services: a fake SMTP sender and a fake Close fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, type Config } from '../src/config.js';
import { codeTransport, portalCodeMailer, safeReason, sendTestEmail, TEST_SUBJECT, type SmtpSend } from '../src/hq/portalVerify.js';

const PASS = 'abcdefghijklmnop';
const base = { ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' };
const cfgOf = (env: Record<string, string> = {}): Config => loadConfig({ ...base, ...env } as NodeJS.ProcessEnv);
const SMTP = { SMTP_USER: 'scale@dulcy.io', SMTP_PASS: PASS };
const CLOSE = { CLOSE_API_KEY: 'close-test-key', CLOSE_PORTAL_LEAD_ID: 'lead_PortalCodes' };

let sent: { from: string; to: string; subject: string; text: string }[] = [];
const okSmtp: SmtpSend = async (m) => { sent.push(m); };
let closeCalls = 0;
const fakeClose = (async (u: string | URL, init?: RequestInit) => {
  if (String(u) === 'https://api.close.com/api/v1/activity/email/' && init?.method === 'POST') { closeCalls++; return new Response(JSON.stringify({ id: 'acti_1' }), { status: 200 }); }
  return new Response('{}', { status: 404 });
}) as typeof fetch;

/** Run fn and collect what it writes to console.error / console.log. */
async function captured<T>(fn: () => Promise<T>): Promise<{ out: T; logs: string }> {
  const lines: string[] = [];
  const [e, l, w] = [console.error, console.log, console.warn];
  console.error = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  console.log = console.error; console.warn = console.error;
  try { return { out: await fn(), logs: lines.join('\n') }; } finally { console.error = e; console.log = l; console.warn = w; }
}

test('config: SMTP defaults (smtp.gmail.com:465), From = "Dulcy <SMTP_USER>" unless PORTAL_CODE_SENDER; App Password spaces dropped', () => {
  const c = cfgOf(SMTP);
  assert.deepEqual([c.smtpHost, c.smtpPort, c.smtpUser, c.smtpPass, c.portalCodeSender], ['smtp.gmail.com', 465, 'scale@dulcy.io', PASS, 'Dulcy <scale@dulcy.io>']);
  assert.equal(cfgOf({ SMTP_USER: 'codes@dulcy.io', SMTP_PASS: PASS }).portalCodeSender, 'Dulcy <codes@dulcy.io>');
  assert.equal(cfgOf({ ...SMTP, PORTAL_CODE_SENDER: 'Dulcy Portal <portal@dulcy.io>' }).portalCodeSender, 'Dulcy Portal <portal@dulcy.io>');
  assert.equal(cfgOf({}).portalCodeSender, 'Dulcy <scale@dulcy.io>', 'no SMTP_USER: the old default');
  assert.equal(cfgOf({ ...SMTP, SMTP_PASS: 'abcd efgh ijkl mnop' }).smtpPass, PASS, "Google's display form");
  assert.equal(cfgOf({ ...SMTP, SMTP_PASS: 'My pass word!' }).smtpPass, 'My pass word!', 'any other password is kept as typed');
  assert.equal(cfgOf({ SMTP_USER: 'scale@dulcy.io', SMTP_PASS: '  ' }).smtpPass, undefined);
  const p = cfgOf({ ...SMTP, SMTP_HOST: 'smtp.example.com', SMTP_PORT: '587' });
  assert.deepEqual([p.smtpHost, p.smtpPort], ['smtp.example.com', 587]);
});

test('SMTP is chosen when configured (even with Close set up): plain text, From = PORTAL_CODE_SENDER, Close untouched', async () => {
  sent = []; closeCalls = 0;
  const cfg = cfgOf({ ...SMTP, ...CLOSE });
  assert.equal(codeTransport(cfg, { fetchImpl: fakeClose, smtpSend: okSmtp })?.via, 'smtp');
  const mailer = portalCodeMailer(cfg, { fetchImpl: fakeClose, smtpSend: okSmtp })!;
  assert.equal(await mailer('kim@boltlegal.com', 'Your Dulcy portal code: 123456', 'Your Dulcy portal code is 123456.'), true);
  assert.deepEqual(sent, [{ from: 'Dulcy <scale@dulcy.io>', to: 'kim@boltlegal.com', subject: 'Your Dulcy portal code: 123456', text: 'Your Dulcy portal code is 123456.' }]);
  assert.equal(closeCalls, 0);
  // Only one of SMTP_USER / SMTP_PASS: not SMTP.
  assert.equal(codeTransport(cfgOf({ SMTP_USER: 'scale@dulcy.io', ...CLOSE }), { fetchImpl: fakeClose, smtpSend: okSmtp })?.via, 'close');
  assert.equal(codeTransport(cfgOf({ SMTP_PASS: PASS, ...CLOSE }), { fetchImpl: fakeClose, smtpSend: okSmtp })?.via, 'close');
});

test('Close is the fallback without SMTP; nothing configured = off', async () => {
  sent = []; closeCalls = 0;
  const mailer = portalCodeMailer(cfgOf(CLOSE), { fetchImpl: fakeClose, smtpSend: okSmtp })!;
  assert.equal(await mailer('kim@boltlegal.com', 's', 't'), true);
  assert.deepEqual([closeCalls, sent.length], [1, 0]);
  assert.equal(portalCodeMailer(cfgOf({}), { fetchImpl: fakeClose, smtpSend: okSmtp }), null);
  assert.equal(portalCodeMailer(cfgOf({ CLOSE_API_KEY: 'k' }), { fetchImpl: fakeClose, smtpSend: okSmtp }), null, 'Close without the lead id is off');
});

test('a failed SMTP send is false and logged with the reason, never the password (as typed, base64, AUTH PLAIN)', async () => {
  const cfg = cfgOf(SMTP);
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const leaky: SmtpSend = async () => {
    throw Object.assign(new Error(`Invalid login: 535-5.7.8 Username and Password not accepted. pass=${PASS} b=${b64(PASS)} plain=${b64(`\u0000scale@dulcy.io\u0000${PASS}`)}`), { code: 'EAUTH', responseCode: 535 });
  };
  const { out, logs } = await captured(() => portalCodeMailer(cfg, { smtpSend: leaky })!('kim@boltlegal.com', 's', 't'));
  assert.equal(out, false);
  assert.match(logs, /portal code email not sent/);
  assert.match(logs, /"via":"smtp"/);
  assert.match(logs, /EAUTH: Invalid login: 535-5\.7\.8 Username and Password not accepted/);
  for (const secret of [PASS, b64(PASS), b64(`\u0000scale@dulcy.io\u0000${PASS}`)]) assert.ok(!logs.includes(secret), `no ${secret.slice(0, 4)}… in the log`);
  assert.equal(safeReason(new Error(`x ${PASS} y`), cfg), 'x *** y');
  assert.equal(safeReason('plain string', cfg), 'plain string');
});

test('portal-code-test: one test email by the configured path; OK or the exact error (no password); a bad address or no path says so', async () => {
  sent = []; closeCalls = 0;
  const ok = await sendTestEmail(cfgOf({ ...SMTP, ...CLOSE }), 'Alex@Dulcy.io', { fetchImpl: fakeClose, smtpSend: okSmtp });
  assert.deepEqual(ok, { ok: true, via: 'smtp', from: 'Dulcy <scale@dulcy.io>' });
  assert.deepEqual([sent.length, sent[0].to, sent[0].subject, closeCalls], [1, 'alex@dulcy.io', TEST_SUBJECT, 0]);
  assert.equal(TEST_SUBJECT, 'Dulcy portal: test email');
  const fail = await sendTestEmail(cfgOf(SMTP), 'alex@dulcy.io', { smtpSend: async () => { throw Object.assign(new Error(`Connection timeout (pass ${PASS})`), { code: 'ETIMEDOUT' }); } });
  assert.deepEqual(fail, { ok: false, via: 'smtp', from: 'Dulcy <scale@dulcy.io>', error: 'ETIMEDOUT: Connection timeout (pass ***)' });
  assert.equal((await sendTestEmail(cfgOf(CLOSE), 'alex@dulcy.io', { fetchImpl: fakeClose })).via, 'close');
  assert.equal(closeCalls, 1);
  const none = await sendTestEmail(cfgOf({}), 'alex@dulcy.io');
  assert.deepEqual([none.ok, none.via], [false, 'none']);
  assert.match(none.error!, /set SMTP_USER and SMTP_PASS/);
  assert.match((await sendTestEmail(cfgOf(SMTP), 'not-an-email', { smtpSend: okSmtp })).error!, /usage: portal-code-test/);
});
