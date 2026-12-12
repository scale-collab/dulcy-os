// Airtable step 4 writer 3 (2026-12-12): the engine's copy of n8n's Bison Untracked Replies.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig } from '../src/config.js';
import { routeEvent } from '../src/instant/hooks.js';
import { notAReply, untrackedRow, slackTexts, writeUntracked, type UntrackedDeps } from '../src/agents/untrackedWrite.js';
import { UNTRACKED_SENTIMENT_PROMPT, sentimentInput } from '../src/agents/untrackedFilter.js';
import { EMAILS, EF } from '../src/agents/emailsFields.js';
import { XE } from '../src/agents/reconcile.js';

const WS = 'tblcjRBGJEWh5KgOt';
const cfgOf = (env: Record<string, string> = {}) => loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', ...env } as NodeJS.ProcessEnv);
const body = (reply: Record<string, unknown> = {}, event: Record<string, unknown> = {}) => ({
  event: { type: 'UNTRACKED_REPLY_RECEIVED', workspace_id: 42, workspace_name: 'Acme', ...event },
  data: { sender_email: { id: 9, email: 'alex@dulcy-mail.com' }, reply: { id: 777, uuid: 'u-777', from_name: 'Jane Roe', from_email_address: 'jane@prospect.com', email_subject: 'Re: hello', text_body: 'Send it over please', ...reply } },
});

test('not a reply: bounces, Mixmax shield and manual sends are ignored, as n8n does', () => {
  assert.equal(notAReply(body({ email_subject: 'Delivery Status Notification (Failure)' })), 'a bounce notice');
  assert.equal(notAReply(body({ from_name: 'Mail Delivery Subsystem' })), 'a bounce notice');
  assert.equal(notAReply(body({ from_email_address: 'shield@mixmax.com' })), 'a Mixmax shield reply');
  assert.equal(notAReply(body({}, { type: 'MANUAL_EMAIL_SENT' })), 'a manual send');
  assert.equal(notAReply(body()), null);
});

test('the row has exactly the fields n8n writes; Not Sure has no Lead Status; Interested gets New Interested', () => {
  const i = untrackedRow(body(), 'recWS00000000001', 'Interested');
  assert.deepEqual(i, {
    [EF.leadName]: 'Jane Roe', [EF.replyUuid]: 'u-777', [XE.inboxEmail]: 'alex@dulcy-mail.com', [EF.leadEmail]: 'jane@prospect.com',
    [EF.latestReply]: 'Send it over please', [EF.subject]: 'Re: hello', [EF.campaign]: 'Untracked Reply', [XE.clients]: ['recWS00000000001'],
    [XE.emailStatsId]: '9', [EF.lastSent]: 'Last Email Sent By Prospect', [EF.replyId]: '777', [EF.history]: 'Send it over please', [EF.workspace]: '42',
    [EF.leadStatus]: 'Interested', [EF.stage]: 'New Interested',
  });
  const n = untrackedRow(body(), 'recWS00000000001', 'Not Sure');
  assert.equal(n[EF.leadStatus], undefined); assert.equal(n[EF.stage], undefined);
  assert.equal(untrackedRow(body(), 'recWS00000000001', 'Out Of Office')[EF.leadStatus], 'Out Of Office');
  assert.match(slackTexts(body()).client, /Main Inbox: https:\/\/send\.dulcy\.io\/inbox\?reply_uuid=u-777/);
  assert.match(slackTexts(body()).internal, /<!channel>/);
  assert.match(UNTRACKED_SENTIMENT_PROMPT, /Respond with only one of these exact category names/);
  assert.match(sentimentInput('S', 'B'), /Subject line: S\n\nEmail Body:\nB$/);
});

test('route: the untracked write job only with ENGINE_UNTRACKED_WRITES=on, one per reply, only for untracked replies', () => {
  const b = { event: { type: 'untracked_reply_received', workspace_id: 42 }, data: body().data };
  assert.equal(routeEvent('emailbison', b, {}, cfgOf()).jobs.filter((j) => j.kind === 'inbox.untracked_write').length, 0);
  const on = routeEvent('emailbison', b, {}, cfgOf({ ENGINE_UNTRACKED_WRITES: 'on' })).jobs.filter((j) => j.kind === 'inbox.untracked_write');
  assert.equal(on.length, 1); assert.equal(on[0].recordId, 'untracked-write:777');
  const replied = { event: { type: 'lead_replied', workspace_id: 42 }, data: body().data };
  assert.equal(routeEvent('emailbison', replied, {}, cfgOf({ ENGINE_UNTRACKED_WRITES: 'on' })).jobs.filter((j) => j.kind === 'inbox.untracked_write').length, 0);
});

// ---------- writes (fake Airtable, fake Slack / EmailBison / AI, real Postgres claims) ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => { if (!skip) await db.query(`DELETE FROM untracked_write_claims`); });

function fakes(o: { status?: string; name?: string; channel?: string; existing?: boolean; first?: string; second?: string; wants?: boolean; live?: boolean } = {}) {
  const calls: string[] = [];
  const deps: UntrackedDeps = {
    db, live: o.live ?? true, jobId: 1,
    at: {
      async list(table: string, formula: string) {
        calls.push(`list ${table === WS ? 'ws' : 'emails'} ${formula}`);
        if (table === WS) return o.status === 'none' ? [] : [{ id: 'recWS00000000001', fields: { Name: o.name ?? 'Acme', Status: o.status ?? 'Active', 'Slack Channel': o.channel ?? 'https://acme.slack.com/archives/C0123456789' } }];
        return o.existing ? [{ id: 'recOLD0000000001', fields: {} }] : [];
      },
      async create(table: string, f: Record<string, unknown>) { calls.push(`create ${table === EMAILS ? 'emails' : table} ${String(f[EF.leadStatus] ?? '-')}`); return 'recNEW0000000001'; },
    },
    sentiment: async () => { calls.push('sentiment'); return (o.first ?? 'Interested') as any; },
    filter: async () => { calls.push('filter'); return (o.second ?? 'Not Interested') as any; },
    post: async (channel: string) => { calls.push(`slack ${channel}`); },
    markInterested: async (teamId: number, id: number) => { calls.push(`mark ${teamId}/${id}`); },
    clientWantsSlack: async () => o.wants ?? true,
  };
  return { deps, calls };
}

test('interested: row, #bison-replies, EmailBison mark-as-interested, then the client channel by its ID', { skip }, async () => {
  const { deps, calls } = fakes();
  const r = await writeUntracked(deps, body());
  assert.equal(r.action, 'created'); assert.equal(r.category, 'Interested');
  assert.deepEqual(calls.filter((c) => !c.startsWith('list')), ['sentiment', 'create emails Interested', 'slack bison-replies', 'mark 42/777', 'slack C0123456789']);
  assert.match(calls[0], /\{ID\} = '42'/); assert.match(calls[1], /\{reply_message_id\} = '777'/);
});

test('not interested goes through the second pass; spam is dropped; a second-pass Interested is kept as Not Sure', { skip }, async () => {
  let f = fakes({ first: 'Not Interested', second: 'Not Interested' });
  assert.equal((await writeUntracked(f.deps, body())).category, 'Not Interested');
  assert.ok(f.calls.includes('create emails Not Interested')); assert.ok(!f.calls.some((c) => c.startsWith('slack')));
  await db.query(`DELETE FROM untracked_write_claims`);
  f = fakes({ first: 'Not Sure', second: 'Spam' });
  const s = await writeUntracked(f.deps, body());
  assert.equal(s.action, 'skipped'); assert.ok(!f.calls.some((c) => c.startsWith('create')));
  await db.query(`DELETE FROM untracked_write_claims`);
  f = fakes({ first: 'Not Sure', second: 'Interested' });
  assert.equal((await writeUntracked(f.deps, body())).category, 'Not Sure');
  assert.ok(f.calls.includes('create emails -'));
});

test('client Slack only when the client wants it and is not Dulcy; never for an inactive client, a duplicate, or twice', { skip }, async () => {
  let f = fakes({ wants: false });
  await writeUntracked(f.deps, body());
  assert.ok(!f.calls.includes('slack C0123456789'));
  await db.query(`DELETE FROM untracked_write_claims`);
  f = fakes({ name: 'Dulcy' });
  await writeUntracked(f.deps, body());
  assert.ok(!f.calls.includes('slack C0123456789')); assert.ok(f.calls.includes('slack bison-replies'));
  await db.query(`DELETE FROM untracked_write_claims`);
  f = fakes({ status: 'Inactive' });
  assert.match((await writeUntracked(f.deps, body())).message, /not an active client/);
  f = fakes({ existing: true });
  assert.match((await writeUntracked(f.deps, body())).message, /already in Emails/);
  await db.query(`DELETE FROM untracked_write_claims`);
  f = fakes();
  await writeUntracked(f.deps, body());
  const again = await writeUntracked(f.deps, body());
  assert.match(again.message, /being written by another job/);
  assert.equal(f.calls.filter((c) => c.startsWith('create')).length, 1);
});

test('dry run: no AI call, nothing written, posted or claimed', { skip }, async () => {
  const f = fakes({ live: false });
  const r = await writeUntracked(f.deps, body());
  assert.equal(r.action, 'would_create');
  assert.deepEqual(f.calls.filter((c) => !c.startsWith('list')), []);
  assert.equal((await db.query(`SELECT count(*)::int n FROM untracked_write_claims`)).rows[0].n, 0);
});
