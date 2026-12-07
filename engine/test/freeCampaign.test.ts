// Who reviews after approval 2 (Alex, 2026-11-29: "Yeah skip [client review] for Dulcy, and we have to email it
// for the Dulcy Free Campaign"). Dulcy's own campaigns skip the client portal; Dulcy Free Campaigns go to the
// prospect by email, drafted by Atlas, on one Decision card, never sent by the engine. Fake data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { approval2Text, type PlanT } from '../src/agents/campaignPlan.js';
import {
  DULCY_WS, FREE_CAMPAIGNS_WS, SKIP_NOTE, FREE_EMAIL_ACTION, UNKNOWN_PROSPECT, companyFromCampaign, copySteps, dropGreeting, oneGreeting, findProspect, freeEmailCard, notesAskRewrite, prospectEmail, prospectIn, reviewPath,
} from '../src/agents/freeCampaign.js';
import { DULCY_WS as SALES_DULCY_WS } from '../src/hq/salesInsights.js';
import { LEAD_LISTS, F } from '../src/airtable/bridge.js';
import { CAMPAIGNS } from '../src/airtable/campaignBuild.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { CC, type CopyT } from '../src/agents/scribe.js';
import { listPlans, pressPlanAction } from '../src/hq/centerActions.js';
import { requestChanges } from '../src/hq/decisionFeedback.js';
import { decide } from '../src/hq/decisions.js';
import { createAirtableClient } from '../src/providers/airtable.js';
import { ALEX_SIGNATURE, _clearSendAsCache, _setGmailFetch } from '../src/hq/gmail.js';
import { connectGmail, gmailFake } from './fakes/gmail.js';
import type { HqUser } from '../src/hq/auth.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;

const PLAN = (name: string): PlanT => ({
  move: 'first_campaign', why_move: 'No campaign yet.', campaign_name: name, icp: 'US agencies', targeting: 'US marketing agencies', persona: 'Owners',
  pain: 'Few sales calls', dream_outcome: 'More calls', proof: 'UNKNOWN: ask Alex for proof', structure: 'Question → Proof → CTA',
  angles: [{ name: 'A', tests: 'pain point', hypothesis: 'x' }, { name: 'B', tests: 'USP', hypothesis: 'y' }], objections_to_preempt: [], lead_goal: 2000, questions_for_alex: [],
});
const COPY: CopyT = {
  email1: [{ angle: 'A', subject: 'quick idea', body: 'Hi {FIRST_NAME},\n\nVersion one body for {COMPANY}.\n\nWorth a look?' }, { angle: 'B', subject: 'another idea', body: 'Hi {FIRST_NAME},\n\nVersion two body.\n\nOpen to it?' }],
  followups: [{ step: 2, purpose: 'clarify', thread_reply: true, subject: '', body: 'Short follow-up for {COMPANY}.' }],
  custom_variables: [], claims: [], questions_for_alex: [], notes: 'Two angles.',
} as unknown as CopyT;
const DULCY_NAME = '[Dulcy] US Marketing Agencies, 11-200 Empl - DiscoLike (Free 1,000 Leads)';
const SHEET = 'https://docs.google.com/spreadsheets/d/fakeSheetId000/edit';

test('Who reviews: by the Workspace IDs record, never by a name ("[Dulcy] … (Free 1,000 Leads)" is Dulcy\'s own)', () => {
  assert.equal(reviewPath(DULCY_WS), 'dulcy');
  assert.equal(reviewPath(FREE_CAMPAIGNS_WS), 'free');
  assert.equal(reviewPath('recW0000000000001'), 'portal');
  assert.equal(reviewPath(null), 'portal');
  assert.equal(DULCY_WS, SALES_DULCY_WS, 'one Dulcy workspace record everywhere');
  assert.match(approval2Text(PLAN(DULCY_NAME), COPY, null, undefined, 'dulcy').fix, /no client review, straight to spintax/);
  assert.match(approval2Text(PLAN('[Dulcy Free Campaigns] x'), COPY, null, undefined, 'free').fix, /draft the email to the prospect[^]*nothing is sent without it/);
  assert.match(approval2Text(PLAN('[Acme] x'), COPY, null).fix, /client portal for approval \(auto-approves after 48 business hours\)/);
});

test('The prospect: "Name <email>" from the brief or notes, Dulcy\'s own addresses skipped, none = UNKNOWN', async () => {
  assert.deepEqual(prospectIn('Free campaign for Jane Doe <jane@example.com> at Example Co. cc alex@dulcy.io', 'your brief'), { name: 'Jane Doe', email: 'jane@example.com', company: '', source: 'your brief' });
  assert.deepEqual(prospectIn('Send it to Sam (SAM@Example.org)', 'your notes'), { name: 'Sam', email: 'sam@example.org', company: '', source: 'your notes' });
  assert.equal(prospectIn('For Jane Doe <jane@example.com>', 'x')?.name, 'Jane Doe', 'a leading "For" is not the name');
  assert.equal(prospectIn('only alex@dulcy.io here', 'x'), null);
  assert.equal(prospectIn('no email at all', 'x'), null);
  assert.deepEqual(await findProspect({ brief: 'Pet stores in Texas' }), UNKNOWN_PROSPECT);
  const p = await findProspect({ saved: { name: 'Old', email: 'old@example.com', company: '', source: 'your notes' }, notes: 'Use new@example.com instead', brief: 'jane@example.com' });
  assert.equal(p.email, 'new@example.com', 'the newest notes win');
  // Close completes the name and company (read only) when connected.
  const close = (async (u: string) => ({ ok: true, status: 200, json: async () => (String(u).includes('/lead/lead_')
    ? { id: 'lead_abc', display_name: 'Example Co', contacts: [{ name: 'Jane Doe', emails: [{ email: 'jane@example.com' }] }] }
    : { data: [{ id: 'lead_abc', display_name: 'Example Co', contacts: [{ emails: [{ email: 'jane@example.com' }] }] }] }), text: async () => '' })) as unknown as typeof fetch;
  const c = await findProspect({ brief: 'for jane@example.com', closeApiKey: 'k', fetchImpl: close });
  assert.deepEqual([c.name, c.company, c.source], ['Jane Doe', 'Example Co', 'your brief + Close']);
  assert.equal(notesAskRewrite('Send to Jane Doe <jane@example.com>'), false, 'a recipient only: no rewrite');
  assert.equal(notesAskRewrite('make it shorter and mention the launch date'), true);
});

test('The prospect from Close by the campaign\'s company when no email was given (Alex 2026-12-06: "Atlas should know")', async () => {
  assert.equal(companyFromCampaign('[ChopShop] US Outdoor, Action & Lifestyle Brands - DiscoLike (Free Holiday Sample Edit)'), 'ChopShop');
  assert.equal(companyFromCampaign('[Dulcy Free Campaigns] ChopShop (Billy Allen) - Outdoor Brands'), 'ChopShop');
  assert.equal(companyFromCampaign('[Dulcy Free Campaigns] Acme Co - Pet stores'), 'Acme Co');
  assert.equal(companyFromCampaign('No brackets here'), '');
  const leads = (search: unknown[]) => (async (u: string) => ({ ok: true, status: 200, json: async () => (String(u).includes('/lead/lead_')
    ? { id: 'lead_cs', display_name: 'ChopShop', contacts: [{ name: 'Billy Allen', emails: [{ email: 'billy@chopshop.example' }] }] }
    : String(u).includes('billy%40') || String(u).includes('billy@') ? { data: [{ id: 'lead_cs', display_name: 'ChopShop', contacts: [{ emails: [{ email: 'billy@chopshop.example' }] }] }] }
    : { data: search }), text: async () => '' })) as unknown as typeof fetch;
  const one = [{ id: 'lead_cs', display_name: 'ChopShop', contacts: [{ name: 'Billy Allen', emails: [{ email: 'billy@chopshop.example' }] }] }];
  const p = await findProspect({ brief: 'Outdoor brands', company: 'ChopShop', closeApiKey: 'k', fetchImpl: leads(one) });
  assert.deepEqual([p.name, p.email, p.company], ['Billy Allen', 'billy@chopshop.example', 'ChopShop']);
  assert.match(p.source, /^Close \(lead "ChopShop"\)/);
  // Two leads with that name, or only a similar name: no guess.
  assert.deepEqual(await findProspect({ company: 'ChopShop', closeApiKey: 'k', fetchImpl: leads([...one, { ...one[0], id: 'lead_cs2' }]) }), UNKNOWN_PROSPECT);
  assert.deepEqual(await findProspect({ company: 'ChopShop', closeApiKey: 'k', fetchImpl: leads([{ ...one[0], display_name: 'ChopShop Studios West' }]) }), UNKNOWN_PROSPECT);
  // An email Alex gave still wins over Close.
  assert.equal((await findProspect({ notes: 'send to jane@example.com', company: 'ChopShop', closeApiKey: 'k', fetchImpl: leads(one) })).email, 'jane@example.com');
});

test('The email: short note, every step, the list link (view only), the one-line ask; UNKNOWN shown on the card', () => {
  const steps = copySteps([], COPY);
  assert.deepEqual(steps.map((s) => s.label), ['Email 1, version 1', 'Email 1, version 2', 'Email 2']);
  const d = prospectEmail({ name: 'Jane Doe', email: 'jane@example.com', company: 'Example Co', source: 'your brief' }, steps, { sheet: SHEET, leads: 1250 });
  assert.match(d.subject, /Your free campaign for Example Co/);
  assert.match(d.body, /^Hi Jane,\n\nAs promised, here is the free campaign we built for Example Co\./);
  assert.match(d.body, /Email 1, version 1\nSubject: quick idea\nHi \{FIRST_NAME\},/);
  assert.match(d.body, /Email 2 \(a reply in the same thread\)\nShort follow-up/);
  assert.match(d.body, /\{CURLY BRACKETS\} are filled in for each contact/);
  assert.match(d.body, new RegExp(`The lead list \\(1,250 contacts\\), view only: ${SHEET.replace(/[.?/]/g, '\\$&')}`));
  assert.match(d.body, /Just reply OK and we'll launch it, or tell me what you'd like changed\.\n\nThanks,\nAlex$/);
  const card = freeEmailCard(d, 'Free x', { planId: 3, campaignRec: 'recC', leadListRec: 'recL' });
  assert.equal(card[DF.title], 'Email the free campaign to Jane Doe <jane@example.com>');
  assert.equal(card[DF.action], FREE_EMAIL_ACTION);
  assert.match(String(card[DF.checked]), /^Subject: Your free campaign/);
  assert.match(String(card[DF.fix]), /^✅ = sends this email from your Gmail \(as a reply in your thread with Jane Doe when there is one\), with your signature added, once\./);
  const u = freeEmailCard(prospectEmail(UNKNOWN_PROSPECT, steps, { sheet: '', leads: 0 }), 'Free x', { planId: 3, campaignRec: null, leadListRec: null });
  assert.equal(u[DF.title], 'Email the free campaign to UNKNOWN prospect');
  assert.match(String(u[DF.issue]), /^To: UNKNOWN\. Who is this free campaign for\? Press Request changes/);
  assert.match(String(u[DF.checked]), /Hi there,/);
  assert.match(String(u[DF.checked]), /view only: UNKNOWN: no sheet link/);
  // The review copy (Alex's edits, Markdown escapes removed) wins over Scribe's.
  const r = copySteps([{ subject: 'Variant 1: one\nVariant 2: two', body: 'Variant 1\nHi {FIRST\\_NAME}, a\nVariant 2\nHi {FIRST\\_NAME}, b' }, { subject: '', body: 'Bump', thread: true }], COPY);
  assert.deepEqual(r.map((s) => [s.label, s.subject, s.body, s.thread]), [['Email 1, version 1', 'one', 'Hi {FIRST_NAME}, a', false], ['Email 1, version 2', 'two', 'Hi {FIRST_NAME}, b', false], ['Email 2', '', 'Bump', true]]);
});

// ---------- End to end (fake Airtable + Claude) ----------
let db: Db, server: http.Server, base = '';
let tables: Record<string, Record<string, Record<string, unknown>>> = {};
let claudeAnswers: unknown[] = []; let claudeCalls: any[] = []; let paths: string[] = [];
let gm = gmailFake();
before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const u = new URL(req.url ?? '/', 'http://x');
      paths.push(`${req.method} ${u.pathname}`);
      if (u.pathname.startsWith('/c/')) {
        claudeCalls.push(JSON.parse(raw));
        return res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: JSON.stringify(claudeAnswers.shift()) }], stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      if (u.pathname.startsWith('/a/')) {
        const table = u.pathname.split('/')[4]; const rows = (tables[table] ??= {});
        if (req.method === 'GET') {
          const id = /RECORD_ID\(\)='(rec\w+)'/.exec(u.searchParams.get('filterByFormula') ?? '')?.[1];
          const status = /\{Status\}='(\w+)'/.exec(u.searchParams.get('filterByFormula') ?? '')?.[1];
          const list = Object.entries(rows).filter(([rid, r]) => (!id || rid === id) && (!status || table !== DECISIONS || r[DF.status] === status));
          return res.end(JSON.stringify({ records: list.map(([rid, fields]) => ({ id: rid, fields })) }));
        }
        const b = JSON.parse(raw || '{}');
        return res.end(JSON.stringify({ records: (b.records ?? []).map((r: any) => {
          if (req.method === 'PATCH') { Object.assign((rows[r.id] ??= {}), r.fields); return r; }
          const rid = `recNew${String(Object.keys(rows).length).padStart(11, '0')}`; rows[rid] = { ...r.fields }; return { id: rid, fields: r.fields };
        }) }));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { _setGmailFetch(undefined); server.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  tables = {}; claudeAnswers = []; claudeCalls = []; paths = [];
  gm = gmailFake(); _setGmailFetch(gm.fetchImpl); _clearSendAsCache();
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, campaign_plans, hq_decision_feedback, hq_card_revisions, alex_email_sends, hq_gmail RESTART IDENTITY CASCADE');
});
function cfg(stage: string): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_GOOGLE_CLIENT_ID: 'gid', HQ_GOOGLE_CLIENT_SECRET: 'gsecret' } as NodeJS.ProcessEnv),
    dryRun: false, liveStages: [stage], campaignPlansMaxOpen: 0, anthropicApiKey: 'sk-test', anthropicBaseUrl: `${base}/c`, airtableApiKey: 'at', airtableBaseUrl: `${base}/a`, closeApiKey: undefined };
}
let n = 0;
async function run(kind: string, input: Record<string, unknown> = {}) {
  const c = cfg(kind);
  const q = await enqueue(db, { kind, recordId: `${kind.replace('.', '-')}-${++n}`, input, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, c); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}
const at = () => createAirtableClient({ apiKey: 'at', baseId: 'appTest00000000000', baseUrl: `${base}/a` });
const ALEX: HqUser = { id: 1, email: 'alex@example.com', name: 'Alex', role: 'owner' };
const state = async (id = 1) => (await db.query('SELECT * FROM campaign_plans WHERE id=$1', [id])).rows[0];
/** A plan waiting on approval 2 with its copy, Campaign and Lead List. */
async function planAtApproval2(ws: string, client: string, name: string, extra: { state?: string; brief?: string } = {}) {
  tables[CAMPAIGNS] = { ...(tables[CAMPAIGNS] ?? {}), recC0000000000001: { fldSsb4QjS9UyvKhj: name, [CC.workflow]: extra.state === 'client_review' ? 'Client Review' : 'Internal Review' } };
  tables[LEAD_LISTS] = { recL0000000000001: { [F.sheetLink]: SHEET, [F.leads]: 1250 } };
  tables[DECISIONS] = { recD0000000000002: { [DF.title]: `Approve copy + list: ${name}`, [DF.agent]: 'Scribe', [DF.status]: 'Approved', [DF.action]: 'Approve Campaign Copy' } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, decision2_rec, plan, copy, copy_state, brief) VALUES ($1,$2,$3,$4,'recL0000000000001','recC0000000000001','recD0000000000002',$5,$6,'ready',$7)`,
    [`hq:${ws}:${++n}`, ws, client, extra.state ?? 'approval2', JSON.stringify(PLAN(name)), JSON.stringify(COPY), extra.brief ?? null]);
}
const sendPaths = () => paths.filter((p) => !/^(GET|POST|PATCH) \/(a|c)\//.test(p));

test('Dulcy: ✅ on approval 2 skips the client review (no portal), logs it, and goes on to spintax', { skip }, async () => {
  await planAtApproval2(DULCY_WS, 'Dulcy', DULCY_NAME);
  const j = await run('campaign.copy_approved', { planId: 1 });
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.match(String(j.job.result.message), /^Client review skipped: Dulcy's own campaign/);
  const p = await state();
  assert.deepEqual([p.state, p.review_note], ['client_approved', SKIP_NOTE]);
  const C = tables[CAMPAIGNS].recC0000000000001;
  assert.notEqual(C[CC.workflow], 'Client Review', 'never into the portal (the portal email automation is not triggered)');
  assert.equal(C[CC.autoApproveAt], undefined, 'no 48-hour clock');
  assert.equal(C[CC.approvalSource], SKIP_NOTE);
  await run('campaign.pipeline');
  assert.equal((await state()).state, 'spintax', 'next step: copy in place + spintax, as if the client approved');
  assert.equal(C[CC.workflow], 'Spintax in Progress');
  assert.equal(C[CC.approvalSource], SKIP_NOTE, 'the skip stays recorded');
  assert.deepEqual(sendPaths(), [], 'nothing sent');
});

test('Dulcy: a plan already waiting in client review (the current "[Dulcy] … (Free 1,000 Leads)" plan) moves on at the next pipeline run', { skip }, async () => {
  await planAtApproval2(DULCY_WS, 'Dulcy', DULCY_NAME, { state: 'client_review' });
  const r = await run('campaign.pipeline');
  assert.match(String(r.job.result.message), /plan 1: Client review skipped: Dulcy's own campaign → spintax/);
  const p = await state();
  assert.deepEqual([p.state, p.review_note], ['client_approved', SKIP_NOTE]);
  assert.equal(tables[CAMPAIGNS].recC0000000000001[CC.approvalSource], SKIP_NOTE);
  const v = (await listPlans(at(), db, cfg('x'), { canAct: true })).plans[0];
  assert.deepEqual([v.review, v.reviewNote], ['dulcy', SKIP_NOTE], 'the plan card says so');
});

test('A normal client still goes to the portal (even with "Free" in the campaign name); a client plan in client review waits', { skip }, async () => {
  await planAtApproval2('recW0000000000001', 'Acme', '[Acme] US Roofers - DiscoLike (Free Audit)');
  const j = await run('campaign.copy_approved', { planId: 1 });
  assert.match(String(j.job.result.message), /^Sent to the client portal/);
  const C = tables[CAMPAIGNS].recC0000000000001;
  assert.equal(C[CC.workflow], 'Client Review'); assert.ok(C[CC.autoApproveAt]);
  assert.equal((await state()).state, 'client_review');
  await run('campaign.pipeline');
  assert.equal((await state()).state, 'client_review', 'waits for the client');
  assert.equal(Object.values(tables[DECISIONS]).filter((d) => d[DF.action] === FREE_EMAIL_ACTION).length, 0, 'no prospect email');
});

test('Free campaign: ✅ on approval 2 → one email card for the prospect, nothing sent before ✅; ✅ sends it from Alex\'s Gmail once; Alex marks the OK in HQ', { skip }, async () => {
  await planAtApproval2(FREE_CAMPAIGNS_WS, 'Dulcy Free Campaigns', '[Dulcy Free Campaigns] Pet Stores - DiscoLike', { brief: 'Free campaign for Jane Doe <jane@example.com> (Example Pets).' });
  const j = await run('campaign.copy_approved', { planId: 1 });
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.match(String(j.job.result.message), /Atlas drafted the email to jane@example\.com; it waits for your ✅ \(nothing sent\)/);
  const C = tables[CAMPAIGNS].recC0000000000001;
  assert.equal(C[CC.workflow], 'Internal Review', 'no portal'); assert.equal(C[CC.autoApproveAt], undefined, 'no auto-approve');
  const cards = Object.entries(tables[DECISIONS]).filter(([, d]) => d[DF.action] === FREE_EMAIL_ACTION);
  assert.equal(cards.length, 1, 'ONE card');
  const [rec, card] = cards[0];
  assert.equal(card[DF.title], 'Email the free campaign to Jane Doe <jane@example.com>');
  assert.equal(card[DF.agent], 'Atlas'); assert.equal(card[DF.status], 'New');
  assert.match(String(card[DF.checked]), /Email 1, version 2\nSubject: another idea/);
  assert.match(String(card[DF.checked]), /view only: https:\/\/docs\.google\.com\/spreadsheets\/d\/fakeSheetId000\/edit/);
  assert.match(String(card[DF.checked]), /reply OK/);
  let p = await state();
  assert.deepEqual([p.state, p.decision2_rec, p.prospect.email, p.prospect_email.status], ['prospect_email', rec, 'jane@example.com', 'draft']);
  // Waiting on Alex: the pipeline does nothing more (and sends nothing).
  await run('campaign.pipeline');
  assert.equal((await state()).state, 'prospect_email');
  assert.equal(Object.values(tables[DECISIONS]).filter((d) => d[DF.action] === FREE_EMAIL_ACTION).length, 1, 'no second card');
  assert.deepEqual(sendPaths(), [], 'nothing sent before ✅');
  const v = (await listPlans(at(), db, cfg('x'), { canAct: true })).plans[0];
  assert.deepEqual([v.waiting, v.review, v.decisionRec], ['email', 'free', rec]);
  assert.ok(v.actions.some((a) => a.key === 'approve-email' && a.enabled));
  tables[DECISIONS][rec][DF.status] = 'Waiting';
  assert.equal((await decide(at(), rec, 'approve', 'Josh', { canSeeMoney: false })).status, 403, "only Alex's ✅ (HQ)");
  assert.equal(tables[DECISIONS][rec][DF.status], 'Waiting');

  // ✅ with Gmail not connected: the stage fails clearly, nothing is sent or marked sent.
  const no = await run('campaign.free_email_approved', { planId: 1 });
  assert.equal(no.job.status, 'failed');
  assert.match(String(no.job.error), /Not sent to Jane Doe <jane@example\.com>: Gmail is not connected/);
  assert.deepEqual([(await state()).state, (await state()).prospect_email.status, gm.st.sends.length], ['prospect_email', 'draft', 0]);

  // ✅: sent from Alex's Gmail (fake), as a reply in his latest thread with Jane, the card's body + his signature.
  await connectGmail(db, 'x'.repeat(40));
  gm.add({ id: 'j1', threadId: 'tJane', from: 'Jane Doe <jane@example.com>', to: 'alex@example.com', subject: 'Free campaign?', messageId: '<j1@mail>', text: 'Sounds good, send it over.', labels: ['INBOX'] });
  gm.st.threadSearch = ['j1'];
  const draft = (await state()).prospect_email;
  const ok = await run('campaign.free_email_approved', { planId: 1 });
  assert.equal(ok.job.status, 'succeeded', ok.job.error ?? '');
  assert.match(String(ok.job.result.message), /^Email to Jane Doe <jane@example\.com>: sent from alex@example\.com as a reply in your thread "Re: Free campaign\?" \(message gm-sent-1\)/);
  assert.equal(gm.st.sends.length, 1);
  const s = gm.st.sends[0];
  assert.deepEqual([s.threadId, s.headers['in-reply-to'], s.headers.references, s.headers.to], ['tJane', '<j1@mail>', '<j1@mail>', 'jane@example.com']);
  assert.equal(s.body, `${draft.body}\n\n${ALEX_SIGNATURE}`, 'the body exactly as on the card, signature once');
  p = await state();
  assert.deepEqual([p.state, p.prospect_email.status, p.prospect_email.sentMessageId, p.prospect_email.threadId], ['prospect_review', 'sent', 'gm-sent-1', 'tJane']);
  assert.ok(p.prospect_email.sentAt);
  // A retry (or a second ✅) sends nothing again.
  const again = await run('campaign.free_email_approved', { planId: 1 });
  assert.match(String(again.job.result.message), /^Already sent to Jane Doe <jane@example\.com>.*Nothing sent again/);
  assert.equal(gm.st.sends.length, 1, 'never twice');
  assert.deepEqual(sendPaths(), [], 'no other send path was used');
  // No auto-approve: the pipeline leaves it waiting for the prospect.
  await db.query(`UPDATE campaign_plans SET updated_at = now() - interval '10 days'`);
  await run('campaign.pipeline');
  assert.equal((await state()).state, 'prospect_review');

  // Alex marks the prospect's OK in HQ → client approved → spintax next.
  assert.equal((await pressPlanAction(at(), db, cfg('x'), 1, { action: 'prospect-approved', confirm: true }, 'Alex', false)).status, 403, 'owner only');
  const m = await pressPlanAction(at(), db, cfg('x'), 1, { action: 'prospect-approved', confirm: true }, 'Alex', true);
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal((await state()).state, 'client_approved');
  assert.equal(C[CC.approvalSource], 'Prospect approved by email (marked by Alex)');
  await run('campaign.pipeline');
  assert.equal((await state()).state, 'spintax');
});

test('Free campaign, prospect UNKNOWN: the card says so; ✅ sends nothing and asks again; Request changes with the email → a new card to them', { skip }, async () => {
  await planAtApproval2(FREE_CAMPAIGNS_WS, 'Dulcy Free Campaigns', '[Dulcy Free Campaigns] Pet Stores - DiscoLike', { brief: 'Pet stores in Texas' });
  await run('campaign.copy_approved', { planId: 1 });
  const first = Object.entries(tables[DECISIONS]).filter(([, d]) => d[DF.action] === FREE_EMAIL_ACTION);
  assert.equal(first.length, 1);
  assert.equal(first[0][1][DF.title], 'Email the free campaign to UNKNOWN prospect');
  assert.match(String(first[0][1][DF.issue]), /To: UNKNOWN\. Who is this free campaign for\?/);
  assert.match(String(first[0][1][DF.fix]), /✅ does nothing until the prospect's email is known/);
  const ok = await run('campaign.free_email_approved', { planId: 1 });
  assert.match(String(ok.job.result.message), /^Not sent: the prospect's email is UNKNOWN/);
  assert.equal((await state()).state, 'prospect_draft');
  await run('campaign.pipeline');
  const cards = Object.entries(tables[DECISIONS]).filter(([, d]) => d[DF.action] === FREE_EMAIL_ACTION);
  assert.equal(cards.length, 2, 'asked again on a new card');
  const [rec2] = cards[1];
  tables[DECISIONS][rec2][DF.status] = 'Waiting';

  // Request changes with only the recipient: no AI call, a new card to that person.
  const r = await requestChanges({ at: at(), db, cfg: cfg('x'), user: ALEX, owner: true }, rec2, { text: 'Send to Sam Lee <sam@example.com>' });
  assert.equal(r.status, 200, r.error);
  assert.deepEqual([r.routed, r.closed], ['email', true]);
  assert.equal(tables[DECISIONS][rec2][DF.status], 'Rejected');
  assert.equal((await state()).state, 'prospect_draft');
  await run('campaign.pipeline');
  const last = Object.values(tables[DECISIONS]).filter((d) => d[DF.action] === FREE_EMAIL_ACTION).at(-1)!;
  assert.equal(last[DF.title], 'Email the free campaign to Sam Lee <sam@example.com>');
  assert.equal(claudeCalls.length, 0);
  const p = await state();
  assert.deepEqual([p.state, p.prospect.email, p.prospect_email.round, p.prospect_feedback], ['prospect_email', 'sam@example.com', 3, null]);
  assert.deepEqual(sendPaths(), [], 'nothing sent');
});

test('Free campaign: Request changes → Atlas rewrites the WHOLE email (one greeting, the list link kept); ❌ = nothing sent, the copy waits for notes', { skip }, async () => {
  await planAtApproval2(FREE_CAMPAIGNS_WS, 'Dulcy Free Campaigns', '[Dulcy Free Campaigns] Pet Stores - DiscoLike', { brief: 'For Jane Doe <jane@example.com>' });
  await run('campaign.copy_approved', { planId: 1 });
  const rec = (await state()).decision2_rec as string;
  tables[DECISIONS][rec][DF.status] = 'Waiting';
  const r = await requestChanges({ at: at(), db, cfg: cfg('campaign.pipeline'), user: ALEX, owner: true }, rec, { text: 'make it warmer and mention we can launch on Monday' });
  assert.equal(r.status, 200, r.error);
  // The model rewrites everything; it greets twice and drops the link: the engine fixes both.
  claudeAnswers = [{ subject: 'Your free campaign is ready', body: 'Hi Jane,\n\nHi Jane, great talking with you! We can launch on Monday.\n\nEmail 1, version 1\nSubject: quick idea\n(copy)\n\nWords in {CURLY BRACKETS} are filled in per contact (for example {CATEGORY} = their product category).\n\nReply OK and we launch Monday.\n\nThanks,\nAlex' }];
  await run('campaign.pipeline');
  assert.equal(claudeCalls.length, 1);
  assert.match(JSON.stringify(claudeCalls[0].messages), /make it warmer and mention we can launch on Monday/);
  assert.match(JSON.stringify(claudeCalls[0]), /Any part may change/, 'free-form: no fixed parts');
  const last = Object.values(tables[DECISIONS]).filter((d) => d[DF.action] === FREE_EMAIL_ACTION).at(-1)!;
  assert.match(String(last[DF.checked]), /^Subject: Your free campaign is ready\n\nHi Jane,\n\nGreat talking with you!/, 'one greeting');
  assert.doesNotMatch(String(last[DF.checked]), /Hi Jane,[\s\S]*Hi Jane/);
  assert.match(String(last[DF.checked]), /\{CATEGORY\} = their product category/, 'the brackets example changed as asked');
  assert.match(String(last[DF.checked]), /fakeSheetId000/, 'the list link is put back');
  // ❌ on the new card: nothing sent, the copy waits for notes.
  const rec2 = (await state()).decision2_rec as string;
  tables[DECISIONS][rec2][DF.status] = 'Rejected';
  await run('campaign.pipeline');
  assert.equal((await state()).state, 'copy_rejected');
  assert.deepEqual(sendPaths(), [], 'nothing sent');
});

test('Free campaign ✅: the email is already in Alex\'s Gmail sent mail (sent by hand) → not sent again, the plan marked sent with that message', { skip }, async () => {
  await planAtApproval2(FREE_CAMPAIGNS_WS, 'Dulcy Free Campaigns', '[Dulcy Free Campaigns] Pet Stores - DiscoLike', { brief: 'For Jane Doe <jane@example.com>' });
  await run('campaign.copy_approved', { planId: 1 });
  const draft = (await state()).prospect_email;
  await connectGmail(db, 'x'.repeat(40));
  gm.add({ id: 'byHand', threadId: 'tHand', from: 'alex@example.com', to: 'jane@example.com', subject: draft.subject, messageId: '<h@mail>', text: `${draft.body}\n\n${ALEX_SIGNATURE}`, labels: ['SENT'] });
  gm.st.sentSearch = ['byHand'];
  const ok = await run('campaign.free_email_approved', { planId: 1 });
  assert.equal(ok.job.status, 'succeeded', ok.job.error ?? '');
  assert.match(String(ok.job.result.message), /already in your Gmail sent mail \(message byHand\), so it was not sent again/);
  assert.equal(gm.st.sends.length, 0, 'nothing sent');
  const p = await state();
  assert.deepEqual([p.state, p.prospect_email.status, p.prospect_email.sentMessageId, p.prospect_email.threadId, p.prospect_email.foundInSent], ['prospect_review', 'sent', 'byHand', 'tHand', true]);
});

test('Free campaign ✅ as a dry run: says what it would send, sends and records nothing', { skip }, async () => {
  await planAtApproval2(FREE_CAMPAIGNS_WS, 'Dulcy Free Campaigns', '[Dulcy Free Campaigns] Pet Stores - DiscoLike', { brief: 'For Jane Doe <jane@example.com>' });
  await run('campaign.copy_approved', { planId: 1 });
  await connectGmail(db, 'x'.repeat(40));
  const q = await enqueue(db, { kind: 'campaign.free_email_approved', recordId: `dry-${++n}`, input: { planId: 1 }, dryRun: true, maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 5; i++) { await runOnce(db, cfg('none')); if ((await getJob(db, q.job.id))!.job.status === 'succeeded') break; }
  const j = (await getJob(db, q.job.id))!;
  assert.match(String(j.job.result.message), /^Would send the email to Jane Doe <jane@example\.com> from your Gmail .*\(dry run\)$/);
  assert.equal(gm.st.sends.length, 0);
  assert.deepEqual([(await state()).state, (await state()).prospect_email.status], ['prospect_email', 'draft']);
});

test('one greeting: a note or email that greets twice keeps only the first', () => {
  assert.equal(dropGreeting("Hi Billy, here's the updated campaign."), "Here's the updated campaign.");
  assert.equal(oneGreeting("Hi Billy,\n\nHi Billy, here's the update."), "Hi Billy,\n\nHere's the update.");
  assert.equal(oneGreeting('Hi Billy,\n\nHere it is.'), 'Hi Billy,\n\nHere it is.');
  const p = { name: 'Billy Allen', email: 'billy@chopshop.co', company: 'ChopShop', source: 'Close' };
  const d = prospectEmail(p, [], { sheet: 'https://x', leads: 1 }, { subject: 's', intro: "Hi Billy, here's the update.", ask: 'OK?' });
  assert.equal((d.body.match(/Hi Billy/g) ?? []).length, 1);
});
