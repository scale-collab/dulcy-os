// The one send from Alex's Gmail (Alex 2026-12-07: "make sure the email thing ... is universal"; "be careful not to
// double send"). Fake Google only: nothing real is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { ALEX_SIGNATURE, _clearSendAsCache, _setGmailFetch, withSignature } from '../src/hq/gmail.js';
import { alexSendRecord, reSubject, sameEmail, sendFromAlex } from '../src/hq/sendAlexEmail.js';
import { connectGmail, gmailFake } from './fakes/gmail.js';
import { REMINDER_SUBJECT, onboardingAction, onboardingView, reminderPlan } from '../src/agents/onboarding.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const SECRET = 'x'.repeat(40);
const cfg = (): Config => ({ ...loadConfig({ ENGINE_SECRET: SECRET, DATABASE_URL: url ?? 'postgres://x', HQ_GOOGLE_CLIENT_ID: 'gid', HQ_GOOGLE_CLIENT_SECRET: 'gsecret' } as NodeJS.ProcessEnv) });
const BODY = "Hi Jane,\n\nAs promised, here is the free campaign we built for Example Pets. Have a quick look at the emails and the list below.\n\nJust reply OK and we'll launch it.\n\nThanks,\nAlex";
const JANE = 'jane@example.com';

let db: Db; let g = gmailFake();
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { _setGmailFetch(undefined); if (!skip) await db.end(); });
beforeEach(async () => {
  g = gmailFake(); _setGmailFetch(g.fetchImpl); _clearSendAsCache();
  if (!skip) await db.query('TRUNCATE alex_email_sends, hq_gmail');
});

test('signature: Alex\'s exact block, added once, his own sign-off kept', () => {
  assert.equal(ALEX_SIGNATURE, '--\nAlexander Woung\nFounder of Dulcy\nO: +1 262-624-1152\nM: +1 908-415-3001\nhttps://www.linkedin.com/in/alexanderwoung/');
  const once = withSignature(BODY);
  assert.ok(once.startsWith(BODY), 'the body as written, "Thanks,\\nAlex" kept');
  assert.ok(once.endsWith(`Thanks,\nAlex\n\n${ALEX_SIGNATURE}`));
  assert.equal(withSignature(once), once, 'never twice');
  assert.equal(reSubject('Proposal'), 'Re: Proposal'); assert.equal(reSubject('RE: Proposal'), 'RE: Proposal');
  assert.equal(sameEmail(`${BODY.replace(/\n/g, '\r\n  ')}\n\n${ALEX_SIGNATURE}\n\nOn Mon, Jane wrote: …`, BODY), true, 'whitespace ignored');
  assert.equal(sameEmail('Thanks!', 'Thanks!'), false, 'too short to recognise: only the stored record protects it');
});

test('sends once (new email, signature appended once); a second run with the same key does not send again', { skip }, async () => {
  await connectGmail(db, SECRET);
  const a = await sendFromAlex(db, cfg(), { to: JANE, subject: 'Your free campaign', body: BODY, replyToThread: true, dedupeKey: 'test:1' });
  assert.equal(a.status, 'sent'); assert.equal(a.reply, false, 'no thread with Jane: a new email');
  assert.equal(g.st.sends.length, 1);
  const s = g.st.sends[0];
  assert.equal(s.headers.subject, 'Your free campaign'); assert.equal(s.headers.to, JANE);
  assert.equal(s.headers['in-reply-to'], undefined);
  assert.equal(s.body, `${BODY}\n\n${ALEX_SIGNATURE}`, 'the body exactly + the signature');
  assert.equal(s.body.split('Founder of Dulcy').length - 1, 1, 'signature once');
  assert.ok(g.st.calls.some((c) => /in%3Asent|in:sent/.test(c) && /newer_than%3A14d|newer_than:14d/.test(c)), 'the sent mail was checked first');
  const b = await sendFromAlex(db, cfg(), { to: JANE, subject: 'Your free campaign', body: BODY, replyToThread: true, dedupeKey: 'test:1' });
  assert.equal(b.status, 'already_sent'); assert.equal(b.messageId, a.messageId);
  assert.equal(g.st.sends.length, 1, 'never twice');
  assert.deepEqual(await alexSendRecord(db, 'test:1').then((r) => [r?.status, r?.messageId]), ['sent', 'gm-sent-1']);
});

test('already in Alex\'s Gmail sent mail (last 14 days) → not sent, recorded sent with that message', { skip }, async () => {
  await connectGmail(db, SECRET);
  g.add({ id: 'old1', threadId: 'tOld', from: 'Alex <alex@example.com>', to: JANE, subject: 'Your free campaign', messageId: '<old1@mail>', text: `${BODY}\n\n${ALEX_SIGNATURE}`, labels: ['SENT'] });
  g.st.sentSearch = ['old1'];
  const r = await sendFromAlex(db, cfg(), { to: JANE, subject: 'Your free campaign', body: BODY, dedupeKey: 'test:2' });
  assert.deepEqual([r.status, r.messageId, r.threadId], ['found_in_sent', 'old1', 'tOld']);
  assert.equal(g.st.sends.length, 0, 'nothing sent');
  const rec = await alexSendRecord(db, 'test:2');
  assert.deepEqual([rec?.status, rec?.messageId, rec?.foundInSent], ['sent', 'old1', true]);
});

test('a reply in the latest thread with the prospect: threadId, In-Reply-To, References, "Re:" subject, the From Alex used there', { skip }, async () => {
  await connectGmail(db, SECRET);
  g.st.sendAs.push({ sendAsEmail: 'alex@dulcy.example', displayName: 'Alex', verificationStatus: 'accepted' });
  g.add({ id: 'm1', threadId: 'tJane', from: 'Alex <alex@dulcy.example>', to: JANE, subject: 'Free campaign idea', messageId: '<a1@mail>', text: 'Want a free campaign?', labels: ['SENT'] });
  g.add({ id: 'm2', threadId: 'tJane', from: `Jane <${JANE}>`, to: 'alex@dulcy.example', subject: 'Re: Free campaign idea', messageId: '<j2@mail>', references: '<a1@mail>', text: 'Yes please!', labels: ['INBOX'] });
  g.st.threadSearch = ['m2', 'm1'];
  const r = await sendFromAlex(db, cfg(), { to: JANE, subject: 'Your free campaign', body: BODY, replyToThread: true, dedupeKey: 'test:3' });
  assert.equal(r.status, 'sent'); assert.equal(r.reply, true);
  const s = g.st.sends[0];
  assert.equal(s.threadId, 'tJane');
  assert.equal(s.headers['in-reply-to'], '<j2@mail>');
  assert.equal(s.headers.references, '<a1@mail> <j2@mail>');
  assert.equal(s.headers.subject, 'Re: Free campaign idea');
  assert.equal(s.headers.from, 'Alex <alex@dulcy.example>', 'the alias Alex used in that thread');
  assert.equal((await alexSendRecord(db, 'test:3'))?.threadId, 'tJane');
});

test('no Gmail connected / Gmail refuses the send → throws, nothing marked sent; the retry checks the sent mail first', { skip }, async () => {
  await assert.rejects(sendFromAlex(db, cfg(), { to: JANE, subject: 's', body: BODY, dedupeKey: 'test:4' }), /Gmail is not connected/);
  assert.equal(await alexSendRecord(db, 'test:4'), null);
  await connectGmail(db, SECRET);
  g.st.failSend = true;
  await assert.rejects(sendFromAlex(db, cfg(), { to: JANE, subject: 's', body: BODY, dedupeKey: 'test:4' }), /HTTP 500/);
  assert.equal((await alexSendRecord(db, 'test:4'))?.status, 'failed', 'not sent');
  // The failed send did go out after all (Gmail's answer was lost): the retry finds it and does not send again.
  g.st.failSend = false;
  g.add({ id: 'late', threadId: 'tL', from: 'alex@example.com', to: JANE, subject: 's', messageId: '<late@mail>', text: `${BODY}\n\n${ALEX_SIGNATURE}`, labels: ['SENT'] });
  g.st.sentSearch = ['late'];
  const r = await sendFromAlex(db, cfg(), { to: JANE, subject: 's', body: BODY, dedupeKey: 'test:4' });
  assert.equal(r.status, 'found_in_sent'); assert.equal(g.st.sends.length, 0);
});

test('a run already sending the same key is refused (two ✅ at once never send twice)', { skip }, async () => {
  await connectGmail(db, SECRET);
  await db.query(`INSERT INTO alex_email_sends (dedupe_key, to_email, status) VALUES ('test:5', $1, 'sending')`, [JANE]);
  await assert.rejects(sendFromAlex(db, cfg(), { to: JANE, subject: 's', body: BODY, dedupeKey: 'test:5' }), /already being sent/);
  assert.equal(g.st.sends.length, 0);
});

test('onboarding form reminder: Send (Alex\'s tap in HQ) sends it from his Gmail once; the checklist shows it sent; dry run sends nothing', { skip }, async () => {
  await db.query('TRUNCATE client_onboarding RESTART IDENTITY CASCADE');
  const rem = reminderPlan('2026-11-20', false, 'Jane', '2026-11-24');
  await db.query(`INSERT INTO client_onboarding (ws_rec, client_key, client, facts, reminders) VALUES ('recW0000000000001','acme','Acme',$1,$2)`, [JSON.stringify({ signer: { name: 'Jane Doe', email: JANE } }), JSON.stringify(rem)]);
  await connectGmail(db, SECRET);
  const dry = await onboardingAction(db, { ...cfg(), dryRun: true, liveStages: [] }, 'recW0000000000001', { action: 'send_reminder', n: 1 }, 'Alex');
  assert.match(String(dry.message), /^Dry run .*would send reminder 1 to jane@example\.com/);
  assert.equal(g.st.sends.length, 0);
  const live = { ...cfg(), dryRun: false };
  assert.equal((await onboardingAction(db, live, 'recW0000000000001', { action: 'send_reminder', n: 2 }, 'Alex')).status, 409, 'not due yet');
  const r = await onboardingAction(db, live, 'recW0000000000001', { action: 'send_reminder', n: 1 }, 'Alex');
  assert.equal(r.status, 200, r.error); assert.match(String(r.message), /^Reminder 1 sent to jane@example\.com from your Gmail/);
  const again = await onboardingAction(db, live, 'recW0000000000001', { action: 'send_reminder', n: 1 }, 'Alex');
  assert.match(String(again.message), /already sent .*not sent again/);
  assert.equal(g.st.sends.length, 1, 'never twice');
  assert.equal(g.st.sends[0].headers.subject, REMINDER_SUBJECT);
  assert.equal(g.st.sends[0].body, `${rem[0].text}\n\n${ALEX_SIGNATURE}`);
  const v = await onboardingView(db, ['recW0000000000001'], true);
  assert.ok(v!.reminders[0].sentAt); assert.equal(v!.reminders[0].messageId, 'gm-sent-1'); assert.equal(v!.reminders[1].sentAt, undefined);
});

// Guard (Alex 2026-12-07: "i dont want to run into these again"): no engine or HQ text may say the engine cannot send
// from Alex's email or tell him to send it himself. Every Gmail send goes through sendFromAlex.
test('guard: nothing in engine/src or hq/web/src says "no approved way to send" / "send it yourself"; only sendAlexEmail.ts calls sendGmail', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const engine = [path.join(here, '..', 'src'), path.join(here, '..', '..', 'src')].find((p) => fs.existsSync(path.join(p, 'hq', 'sendAlexEmail.ts')))!;
  assert.ok(engine, 'engine/src found');
  const web = path.join(engine, '..', '..', 'hq', 'web', 'src');
  const BAD = [/no approved (way to (send|email)|send path)/i, /\bsend (it )?yourself\b/i, /\bsend (it|them) from your (own )?inbox\b/i, /ready-to-paste/i, /engine has no send path/i, /no approved way to send from/i];
  const hits: string[] = []; const sendCalls: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
      if (!/\.(ts|tsx|sql)$/.test(e.name)) continue;
      const text = fs.readFileSync(p, 'utf8');
      text.split('\n').forEach((line, i) => { if (BAD.some((r) => r.test(line))) hits.push(`${path.relative(engine, p)}:${i + 1}: ${line.trim().slice(0, 120)}`); });
      if (/\bsendGmail\(/.test(text.replace(/export async function sendGmail\(/, ''))) sendCalls.push(path.basename(p));
    }
  };
  walk(engine); walk(web);
  assert.deepEqual(hits, [], 'say what ✅ / Send does instead: it sends from Alex\'s Gmail (hq/sendAlexEmail.ts)');
  assert.deepEqual(sendCalls, ['sendAlexEmail.ts'], 'every Gmail send goes through sendFromAlex');
});
