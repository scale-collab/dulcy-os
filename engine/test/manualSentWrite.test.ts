// Airtable step 4 (2026-12-12): the engine's copy of n8n's Manual Emails Sent (Including Dulcy Reply Agent).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig } from '../src/config.js';
import { routeEvent } from '../src/instant/hooks.js';
import { placementTest, resolveManualIdentity, selectExisting, selectVerifiedThread, updateFields, createFields, learningCandidate, moveToInConversation, prepareAdmission, writeManualSent, type ManualDeps } from '../src/agents/manualSentWrite.js';
import { EMAILS, REPLY_LEARNING } from '../src/agents/emailsFields.js';
import { EVENTS } from '../src/agents/historyAdmit.js';

const cfgOf = (env: Record<string, string> = {}) => loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', ...env } as NodeJS.ProcessEnv);
const body = (reply: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
  event: { type: 'MANUAL_EMAIL_SENT', workspace_id: 12, workspace_name: 'Acme' },
  data: {
    sender_email: { id: 77, email: 'alex@client.co' }, lead: { id: 555, email: 'pat@prospect.com', first_name: 'Pat', last_name: 'Lee', company: 'Prospect Co', custom_variables: [{ name: 'Phone', value: '555-1' }, { name: 'DULCY_VERIFICATION_9', value: '{"emailType":"Direct","path":"A","provider":"LeadMagic"}' }] },
    campaign: { id: 9, name: 'Q4' },
    reply: { id: 1001, uuid: 'u-1001', type: 'Outgoing Email', folder: 'Sent', from_name: 'Alex', from_email_address: 'alex@client.co', primary_to_email_address: 'pat@prospect.com', to: [{ address: 'pat@prospect.com', name: 'Pat Lee' }], parent_id: 900, email_subject: 'Re: hi', text_body: 'Thanks Pat, Tuesday works.\nOn Mon, Dec 8 Pat <pat@prospect.com> wrote:\n> hi', date_sent: '2026-12-11T15:00:00.000000Z', ...reply },
    ...data,
  },
});
const row = (o: Record<string, unknown> = {}) => ({ id: 'recEMAIL000000001', 'Workspace ID (Bison)': '12', campaign_id: '9', 'Inbox Email': 'alex@client.co', reply_message_id: '900', lead_id: 555, 'Leads Email': 'pat@prospect.com', 'Clients Table': ['recWS0000000000001'.slice(0, 17)], ...o });

test('placement tests and EmailBison\'s connection test are not real sends', () => {
  assert.equal(placementTest(body({ to: [{ address: 'x@inbox.emailtestingapps.co' }] })), true);
  assert.equal(placementTest(body({ text_body: 'hello egipt_ABCDEFGHIJKL' })), true);
  assert.equal(placementTest(body()), false);
  const self = body({ primary_to_email_address: 'alex@client.co', to: ['alex@client.co'], parent_id: null, cc: [], bcc: [], attachments: [], email_subject: 'Dulcy Connection Test', text_body: 'Hi there. If you receive this email, then everything is working correctly!' }, { lead: null, campaign: null });
  assert.equal(resolveManualIdentity(self), null);
});

test('identity: the one outside recipient, n8n\'s search formula and history key; unclear = held', () => {
  const r = resolveManualIdentity(body())!;
  assert.equal(r.manualIdentity.email, 'pat@prospect.com'); assert.equal(r.manualIdentity.leadId, '555'); assert.equal(r.manualIdentity.phone, '555-1');
  assert.equal(r.contactFormula, `AND({Workspace ID (Bison)}='12',OR(LOWER(TRIM({Leads Email}))='pat@prospect.com',({lead_id}&'')='555',({reply_message_id}&'')='900'))`);
  assert.equal(r.historyEvent.key, 'history:v1:emailbison:12:900:1001');
  assert.equal(r.historyEvent.body, 'Thanks Pat, Tuesday works.\nOn Mon, Dec 8 Pat <pat@prospect.com> wrote:\n> hi');
  assert.equal(r.manualSentAt, '2026-12-11T15:00:00.000Z');
  assert.throws(() => resolveManualIdentity(body({ to: [], primary_to_email_address: '' })), /ambiguous external lead identity/);
  assert.throws(() => resolveManualIdentity(body({ date_sent: '2026-01-01T00:00:00Z' })), /not provably post-cutover/);
  const two = resolveManualIdentity(body({ to: [{ address: 'pat@prospect.com' }, { address: 'sam@prospect.com' }], primary_to_email_address: '' }))!;
  assert.equal(two.manualIdentity.needsParentResolution, true);
});

test('select: same message, parent, lead, contact; conflicts ask for the EmailBison thread; nothing = new', () => {
  const src = resolveManualIdentity(body())!;
  assert.equal((selectExisting([row()], src) as any).record.id, 'recEMAIL000000001');
  assert.equal((selectExisting([row({ reply_message_id: '1001', id: 'recSAME0000000001' }), row()], src) as any).record.id, 'recSAME0000000001');
  assert.equal(selectExisting([row({ reply_message_id: '', lead_id: '' })], src).kind, 'match'); // by contact
  const conflict = selectExisting([row({ reply_message_id: '', 'Inbox Email': 'other@client.co' })], src);
  assert.equal(conflict.kind, 'thread'); assert.equal((conflict as any).replyId, '1001');
  const noParent = resolveManualIdentity(body({ parent_id: null }))!;
  assert.equal(selectExisting([], noParent).kind, 'new');
  assert.throws(() => selectExisting([], src), /Unresolved parent conversation/);
  assert.throws(() => selectExisting([row(), row({ id: 'recDUP00000000001' })], src), /Duplicate records for parent message/);
});

test('thread walk: back from the sent message to one saved ancestor', () => {
  const src = resolveManualIdentity(body({ parent_id: 950 }))!;
  const thread = { current_reply: { id: 1001, parent_id: 950, from_email_address: 'alex@client.co' }, older_messages: [{ id: 950, parent_id: 900 }, { id: 900, parent_id: null }] };
  assert.equal(selectVerifiedThread(thread, [row()], src).id, 'recEMAIL000000001');
  assert.throws(() => selectVerifiedThread({ ...thread, current_reply: { ...thread.current_reply, from_email_address: 'x@y.co' } }, [row()], src), /sender mismatch/);
  assert.throws(() => selectVerifiedThread(thread, [], src), /No unique saved ancestor/);
});

test('fields: the update, the new row and the learning candidate are n8n\'s', () => {
  const src = resolveManualIdentity(body())!;
  assert.deepEqual(updateFields(row({ 'Touchpoints to Meeting': 2 }), src, false), {
    'Phone Number': '555-1', 'Last Sent From': 'Outside Airtable', 'Last Email Sent': 'Last Email Sent By Dulcy', 'First Response At': '2026-12-11T15:00:00.000Z',
    'Touchpoints to Meeting': 3, 'Original Campaign Email': 'pat@prospect.com',
  });
  assert.equal(updateFields(row({ 'First Response At': '2026-12-01T00:00:00.000Z' }), src, true)['First Response At'], '2026-12-01T00:00:00.000Z');
  assert.equal(updateFields(row(), src, true)['OOO - Subsequence Email Sent'], true);
  const c = createFields(src, 'recCAMP000000001x'.slice(0, 17), { id: 'recWS00000000001x'.slice(0, 17) });
  assert.equal(c['Leads Name'], 'Pat Lee'); assert.equal(c['Lead Status'], 'Interested'); assert.equal(c['Pipeline Stage'], 'In Conversation');
  assert.equal(c['Email Type'], 'Direct'); assert.equal(c['Verification Provider'], 'LeadMagic'); assert.equal(c['Verification Path'], 'A');
  assert.equal(c['reply_message_id'], '1001'); assert.equal(c['campaign_id'], '9'); assert.equal(c['Workspace ID (Bison)'], '12'); assert.equal(c['email_stats_id'], '77');
  const rec = row({ 'Clients Table': ['recWS000000000001'], 'Latest Reply': 'Can you do Tuesday?', 'Lead Status': 'Interested', 'Leads Name': 'Pat' });
  const l = learningCandidate(src, rec, new Date('2026-12-11T15:01:00.000Z'))!;
  assert.equal(l.source, 'EmailBison manual reply: 12:u-1001');
  assert.equal(l.fields['Approved Reply'], 'Thanks Pat, Tuesday works.'); assert.equal(l.fields['Review Status'], 'Candidate'); assert.equal(l.fields['Situation'], 'Interested');
  assert.equal(learningCandidate(src, { ...rec, 'Dulcy Reply Agent Draft': 'Thanks Pat, Tuesday works.' }, new Date()), null);
  assert.equal(moveToInConversation('New Interested', 'Interested'), true);
  assert.equal(moveToInConversation('Booked Meeting', 'Interested'), false);
  assert.equal(moveToInConversation('', 'Not Interested'), false);
  assert.equal(prepareAdmission(row({ 'Conversation History': 'old' }), src).legacyHistory, 'old');
  assert.throws(() => prepareAdmission(row(), resolveManualIdentity(body({ email_subject: 'Back to work?' }))!), /does not exactly match both/);
});

test('route: one write job per sent message only with ENGINE_MANUAL_SENT_WRITES=on; Echo\'s follow-up job unchanged', () => {
  const b = { ...body(), event: { ...body().event, type: 'manual_email_sent' } };
  assert.equal(routeEvent('emailbison', b, {}, cfgOf()).jobs.filter((j) => j.kind === 'inbox.manual_sent_write').length, 0);
  const on = routeEvent('emailbison', b, {}, cfgOf({ ENGINE_MANUAL_SENT_WRITES: 'on' })).jobs;
  const w = on.filter((j) => j.kind === 'inbox.manual_sent_write');
  assert.equal(w.length, 1); assert.equal(w[0].recordId, 'manual-sent-write:1001');
  assert.equal((w[0].input as any).body.data.lead.id, 555);
});

// ---------- the writer (fake Airtable and EmailBison, real Postgres claims) ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => { if (!skip) await db.query(`DELETE FROM manual_create_claims`); });

function fakes(o: { rows?: Record<string, unknown>[]; live?: boolean; ws?: boolean; learned?: boolean; stageAfter?: string } = {}) {
  const calls: string[] = [];
  const events: { id: string; fields: Record<string, unknown> }[] = [];
  const emails = (o.rows ?? [row({ 'Conversation History': 'Old', 'Lead Status': 'Interested', 'Pipeline Stage': 'New Interested', 'Latest Reply': 'Tuesday?', 'Clients Table': ['recWS000000000001'] })]).map((r) => ({ ...r }));
  const deps: ManualDeps = {
    db, live: o.live ?? true, jobId: 7, now: () => new Date('2026-12-11T15:00:05.000Z'),
    thread: async () => { calls.push('thread'); return null; },
    at: {
      async list(table: string, formula: string) {
        const id = /RECORD_ID\(\)='(rec\w+)'/.exec(formula)?.[1];
        if (table === EMAILS) {
          const hit = id ? emails.filter((r) => r.id === id) : emails;
          return hit.map((r) => { const { id: rid, ...f } = r as any; return { id: rid, fields: id && o.stageAfter ? { ...f, 'Pipeline Stage': o.stageAfter } : f }; });
        }
        if (table === EVENTS) return id ? events.filter((e) => e.id === id) : events;
        if (table === REPLY_LEARNING) return o.learned ? [{ id: 'recLEARN00000001', fields: {} }] : [];
        if (table === 'tblcjRBGJEWh5KgOt') return o.ws === false ? [] : [{ id: 'recWS000000000001', fields: { ID: '12', Name: 'Acme' } }];
        if (table === 'tblAVAA6uBPaMj28P') return [{ id: 'recCAMP0000000001', fields: { ID: '9' } }];
        throw new Error(`unexpected table ${table}`);
      },
      async create(table: string, fields: Record<string, unknown>) {
        calls.push(`create ${table}`);
        if (table === EVENTS) { const id = `recEV00000000000${events.length + 1}`; events.push({ id, fields }); return id; }
        return table === EMAILS ? 'recNEWROW00000001' : 'recLEARN00000002';
      },
      async update(table: string, id: string, fields: Record<string, unknown>) { calls.push(`update ${table} ${id} ${Object.keys(fields).join('|')}`); },
    },
  };
  return { deps, calls, events };
}

test('dry run: reads only, says it would update and save the history event', { skip }, async () => {
  const { deps, calls } = fakes({ live: false });
  const r = await writeManualSent(deps, body());
  assert.equal(r.action, 'would_update'); assert.equal(r.history, 'would_admit');
  assert.deepEqual(calls, []);
  assert.match(r.message, /would set In Conversation; would save a learning candidate/);
});

test('live, thread found: update, history event, In Conversation, learning candidate (in n8n\'s order)', { skip }, async () => {
  const { deps, calls, events } = fakes();
  const r = await writeManualSent(deps, body());
  assert.equal(r.action, 'updated'); assert.equal(r.history, 'admitted');
  assert.deepEqual(calls, [
    `update ${EMAILS} recEMAIL000000001 Phone Number|Last Sent From|Last Email Sent|First Response At|Touchpoints to Meeting|Original Campaign Email`,
    `create ${EVENTS}`,
    `update ${EMAILS} recEMAIL000000001 Pipeline Stage`,
    `create ${REPLY_LEARNING}`,
  ]);
  assert.equal(JSON.parse(String(events[0].fields['Payload JSON'])).legacyHistory, 'Old');
  // The same send again: the history event is a replay, and a saved learning example is not repeated.
  const again = fakes({ learned: true, stageAfter: 'Booked Meeting' });
  again.events.push(...events);
  const r2 = await writeManualSent(again.deps, body());
  assert.equal(r2.history, 'replayed');
  assert.deepEqual(again.calls, [`update ${EMAILS} recEMAIL000000001 Phone Number|Last Sent From|Last Email Sent|First Response At|Touchpoints to Meeting|Original Campaign Email`]);
});

test('live, no thread row: a new row once (claimed), then its first history event; a second try is held', { skip }, async () => {
  const { deps, calls, events } = fakes({ rows: [] });
  const r = await writeManualSent(deps, body({ parent_id: null }));
  assert.equal(r.action, 'created'); assert.equal(r.recordId, 'recNEWROW00000001');
  assert.deepEqual(calls, [`create ${EMAILS}`, `create ${EVENTS}`]);
  assert.equal(JSON.parse(String(events[0].fields['Payload JSON'])).legacyHistory, '');
  const again = await writeManualSent(fakes({ rows: [] }).deps, body({ parent_id: null }));
  assert.equal(again.action, 'held'); assert.match(again.message, /already claimed/);
  const noWs = await writeManualSent(fakes({ rows: [], ws: false }).deps, body({ parent_id: null, id: 1002 }));
  assert.equal(noWs.action, 'held'); assert.match(noWs.message, /No Workspace IDs row/);
});

test('skipped and held: placement test, unclear recipient, a reply to a thread that is not saved', { skip }, async () => {
  assert.equal((await writeManualSent(fakes().deps, body({ text_body: 'egipt_ABCDEFGHIJKL' }))).action, 'skipped');
  const unclear = await writeManualSent(fakes().deps, body({ to: [], primary_to_email_address: '' }));
  assert.equal(unclear.action, 'held'); assert.match(unclear.message, /ambiguous external lead identity/);
  const lost = await writeManualSent(fakes({ rows: [] }).deps, body());
  assert.equal(lost.action, 'held'); assert.match(lost.message, /Unresolved parent conversation/);
});
