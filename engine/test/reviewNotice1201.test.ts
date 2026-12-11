// "Campaign ready for your review" by the engine (Alex 2026-12-01, hq/reviewNotice.ts): the Airtable automation's
// conditions and ledger, per-login channel choices, the new portal link (never a Softr path), no backfill, the switch.
// A fake Airtable (formulas ignored; Campaigns keyed by field ID) and a real Postgres for logins, prefs and the switch.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { WORKSPACES } from '../src/hq/inbox.js';
import { _resetPortalCache, opaque } from '../src/hq/portal.js';
import { NOTE, T } from '../src/hq/portalFields.js';
import { noteKeyOf } from '../src/hq/clientNotifyPrefs.js';
import {
  CAMPAIGNS, LLF, RF, GRACE_MS, audienceBreakdown, hasSoftrPath, inReview, normalizeTime, portalNote, readLedger, reviewEmail,
  reviewLink, reviewNoticeTick, reviewSms, slackText, submissionKey, switchOnSince, WAITING_STATUS,
} from '../src/hq/reviewNotice.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;

const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const WS = rec('RevClient'), CAMP = rec('RevCamp'), LIST = rec('RevList');
const CHANNEL = 'C0123ABCDEF';
const PORTAL = 'https://portal.test.local';
const SOFTR_OLD = 'https://portal.dulcy.io/campaign-calendar?modal=%2Fcampaign-overview%3FrecordId%3D';

let tables: Record<string, Record<string, Record<string, unknown>>>;
let lists: string[];
let updates: { table: string; id: string; fields: Record<string, unknown> }[];
/** Runs after each update (to play the Airtable automation writing at the same time). */
let afterUpdate: ((table: string, id: string, fields: Record<string, unknown>) => void) | null;
const at = {
  async list(table: string) { lists.push(table); return Object.entries(tables[table] ?? {}).map(([id, f]) => ({ id, fields: { ...f } })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = rec(`Note${Object.keys(tables[table] ?? {}).length}`); (tables[table] ??= {})[id] = { ...fields }; return id; },
  async update(table: string, id: string, fields: Record<string, unknown>) {
    updates.push({ table, id, fields }); tables[table][id] = { ...tables[table][id], ...fields };
    afterUpdate?.(table, id, fields);
  },
};

function campaign(submittedAt: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [RF.submitted]: submittedAt, [RF.stage]: 'Client Review', [RF.client]: [WS], [RF.slack]: [`#client-channel ${CHANNEL}`],
    [RF.name]: 'Dental Owners Q1', [RF.launch]: '2026-12-08', [RF.type]: 'Direct Offer', [RF.why]: 'Their best market.',
    [RF.lists]: [LIST], [RF.leads]: [1200], [RF.listLink]: ['https://docs.google.com/spreadsheets/d/abc'],
    [RF.s1]: 'Quick question', [RF.b1]: 'Hi {first_name}, body one.', [RF.s2]: 'Re: quick question', [RF.b2]: 'Body two.',
    [RF.s3]: 'One more', [RF.b3]: 'Body three.', [RF.s4]: 'Closing the loop', [RF.b4]: 'Body four.',
    ...over,
  };
}
function seed(c: Record<string, unknown>) {
  tables = {
    [CAMPAIGNS]: { [CAMP]: c },
    [WORKSPACES]: { [WS]: { Name: 'Bright Dental', Status: 'Active', 'Client Type': 'Paying', ID: '31', 'Slack Channel': CHANNEL } },
    tblVOg9BkPOMmnitt: { [LIST]: { [LLF.name]: 'Dental owners US', [LLF.employeeRange]: '1,50', [LLF.includedCountries]: ['US'], [LLF.personas]: 'Owner, Practice Manager. Prioritize owners.' } },
    [T.notifications]: {},
  };
}
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', PORTAL_HOST: 'portal.test.local' } as NodeJS.ProcessEnv), airtableApiKey: undefined, reviewNoticeByEngine: true, ...over };
}
interface Sent { slack: { channel: string; text: string }[]; mail: { to: string; subject: string; text: string }[] }
function deps(sent: Sent, over: Partial<Parameters<typeof reviewNoticeTick>[0]> = {}) {
  return {
    db, cfg: cfg(), at: at as any, settleMs: 0,
    slackPost: async (channel: string, text: string) => { sent.slack.push({ channel, text }); },
    mail: async (m: { from: string; to: string; subject: string; text: string }) => { sent.mail.push(m); },
    ...over,
  };
}
const fresh = (): Sent => ({ slack: [], mail: [] });
async function login(email: string, prefs?: Record<string, unknown>) {
  const id = Number((await db.query(`INSERT INTO hq_users (email, name, role, client_rec) VALUES ($1, $2, 'client', $3) RETURNING id`, [email, email.split('@')[0], WS])).rows[0].id);
  if (prefs) await db.query(`INSERT INTO client_user_notify_prefs (user_id, client_rec, recs, prefs) VALUES ($1, $2, $3, $4::jsonb)`, [id, WS, [WS], JSON.stringify(prefs)]);
  return id;
}
/** Switch on now; a submission `sec` seconds after that, looked at GRACE + 1 minute later. */
async function onAndSubmit(sec = 1) {
  const since = (await switchOnSince(db, true))!;
  const submitted = new Date(since.getTime() + sec * 1000).toISOString();
  return { since, submitted, now: new Date(Date.parse(submitted) + GRACE_MS + 60_000) };
}
const ledgerOf = () => readLedger(tables[CAMPAIGNS][CAMP][RF.ledger])!;

before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  lists = []; updates = []; afterUpdate = null; _resetPortalCache();
  if (skip) return;
  await db.query('TRUNCATE hq_users, client_notify_prefs, client_user_notify_prefs, client_note_sends, review_notices, engine_switch_on RESTART IDENTITY CASCADE');
});

// ---------- pure ----------
test('pure: ledger format, conditions, time keys (the automation\'s)', () => {
  assert.deepEqual(readLedger(''), { version: 1, attempts: {} });
  assert.equal(readLedger('{bad'), null);
  assert.equal(readLedger('{"version":2,"attempts":{}}'), null);
  assert.equal(readLedger('{"version":1,"attempts":[]}'), null);
  assert.equal(normalizeTime('2026-12-01T15:00:00.000Z'), '2026-12-01T15:00:00.000Z');
  assert.equal(normalizeTime('2026-12-01T10:00:00-05:00'), '2026-12-01T15:00:00.000Z');
  assert.equal(normalizeTime(''), '');
  assert.equal(submissionKey(CAMP, '2026-12-01T15:00:00.000Z'), `${CAMP}:2026-12-01T15:00:00.000Z`);
  assert.equal(inReview({ [RF.stage]: 'Client Review' }), true);
  assert.equal(inReview({ [RF.stage]: 'Client Review', [RF.exception]: true }), false);
  assert.equal(inReview({ [RF.stage]: 'Approved' }), false);
  assert.equal(noteKeyOf('Campaign', portalNote('X').title), 'campaignReview', 'the portal row falls under "Campaign needs your review"');
});

test('links: every link goes to the new portal review page, never a Softr path (Slack, email, portal row, text)', () => {
  const link = reviewLink(PORTAL, CAMP);
  assert.equal(link, `${PORTAL}/#/campaign/${opaque(CAMP)}/review`);
  assert.ok(hasSoftrPath(`${SOFTR_OLD}${CAMP}&modalSize=L`), 'the check catches the old automation link');
  assert.ok(hasSoftrPath('https://portal.dulcy.io/campaign-overview?recordId=rec1'));
  const s = slackText({ clientName: 'Bright Dental', link });
  const e = reviewEmail({ f: campaign('2026-12-01T15:00:00.000Z'), clientName: 'Bright Dental', link, listNames: 'Dental owners US', audience: audienceBreakdown(null), portalUrl: PORTAL });
  const n = portalNote('Dental Owners Q1');
  const sms = reviewSms('Dental Owners Q1', link);
  for (const [what, text] of [['Slack', s], ['email', e.text], ['portal title', n.title], ['portal message', n.message], ['text', sms]] as const) {
    assert.ok(!hasSoftrPath(text), `${what} has no Softr path`);
    assert.ok(!/rec[A-Za-z0-9]{14}/.test(text), `${what} has no record ID`);
    // Every link is the new portal's (the lead list's own sheet link in the email is the one other link).
    for (const u of (text.match(/https?:\/\/\S+/g) ?? []).filter((x) => !x.startsWith('https://docs.google.com/'))) assert.ok(u.startsWith(`${PORTAL}/#/`), `${what}: ${u} is a new-portal link`);
  }
  assert.ok(s.includes(link) && e.text.includes(link));
  assert.equal(sms, `New campaign ready for your review\n\nDental Owners Q1\n\n${link}`);
});

test('texts: the automation\'s Slack text (with @channel) and email (preview, lead list, audience, Email 1 to 4), 48-hour line kept', () => {
  const link = reviewLink(PORTAL, CAMP);
  const s = slackText({ clientName: 'Bright Dental', link });
  assert.match(s, /^:rocket: New Campaign Ready for Review\n\nHi Bright Dental Team,/);
  assert.match(s, /automatically be approved after 48 hours/);
  assert.match(s, /<!channel>$/);
  const aud = audienceBreakdown({ [LLF.employeeRange]: '1,50', [LLF.includedCountries]: ['US', 'CA'], [LLF.companyJson]: '{"category":["dental_practices"],"revenue_range":"1000000,5000000","tech_stack":["Dentrix"]}', [LLF.personas]: 'Owner. Prioritize owners.' });
  assert.match(aud, /Target Industries:\*\* Dental Practices/);
  assert.match(aud, /Company Geography:\*\* US, CA/);
  assert.match(aud, /Company Size:\*\* 1 to 50 employees/);
  assert.match(aud, /Revenue Range:\*\* \$1M to \$5M/);
  assert.match(aud, /Target Titles:\*\* Owner/);
  const e = reviewEmail({ f: campaign('2026-12-01T15:00:00.000Z'), clientName: 'Bright Dental', link, listNames: 'Dental owners US', audience: aud, portalUrl: PORTAL });
  assert.equal(e.subject, 'Dulcy - New Campaign Ready for Review');
  for (const want of ['Campaign: Dental Owners Q1', 'Estimated Launch Date: 12/8/2026', 'auto-approve within 48 hours', 'Campaign Type: Direct Offer', 'Lead List Name: Dental owners US',
    'Number of Leads:  1200', 'Email 1 Subject Line', 'Quick question', 'Email 4 Copy', 'Body four.', 'Target Audience Breakdown', 'chose Email for "Campaign needs your review / created"']) {
    assert.ok(e.text.includes(want), `email has "${want}"`);
  }
  assert.ok(!/\*\*|^#/m.test(e.text), 'plain text (no markdown marks)');
});

// ---------- the look ----------
test('switch off: nothing is read or sent, and the switch moment is forgotten', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  seed(campaign(submitted));
  const sent = fresh();
  assert.deepEqual(await reviewNoticeTick(deps(sent, { cfg: cfg({ reviewNoticeByEngine: false }), now })), []);
  assert.deepEqual(lists, []);
  assert.deepEqual(sent, fresh());
  assert.equal((await db.query(`SELECT count(*)::int n FROM engine_switch_on`)).rows[0].n, 0);
});

test('conditions: not Client Review, approval exception, no submission time, too young = nothing', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  const sent = fresh();
  for (const over of [{ [RF.stage]: 'Approved' }, { [RF.exception]: true }, { [RF.submitted]: '' }]) {
    seed(campaign(submitted, over));
    assert.deepEqual(await reviewNoticeTick(deps(sent, { now })), []);
  }
  seed(campaign(submitted));
  assert.deepEqual(await reviewNoticeTick(deps(sent, { now: new Date(Date.parse(submitted) + 30_000) })), [], 'under the grace time: the automation\'s turn');
  assert.deepEqual(sent, fresh());
  assert.deepEqual(updates, []);
});

test('no backfill: a submission from before the switch was turned on is never sent', { skip }, async () => {
  const since = (await switchOnSince(db, true))!;
  const old = new Date(since.getTime() - 60_000).toISOString();
  seed(campaign(old));
  const sent = fresh();
  assert.deepEqual(await reviewNoticeTick(deps(sent, { now: new Date(since.getTime() + 3_600_000) })), []);
  assert.deepEqual(sent, fresh());
  assert.deepEqual(updates, []);
});

test('sends once: claim in the ledger, status Waiting for Approval, Slack, email to the login that chose Email, portal row', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  seed(campaign(submitted));
  const pat = await login('pat@brightdental.com', { campaignReview: { email: true, slack: true } });
  await login('sam@brightdental.com', { campaignReview: { email: false } }); // turned the review email off
  const sent = fresh();
  const r = await reviewNoticeTick(deps(sent, { now }));
  assert.equal(r.length, 1);
  assert.match(r[0].result, /^sent: Slack: posted; Email: 1 of 1; Portal: added$/);
  assert.equal(sent.slack.length, 1);
  assert.equal(sent.slack[0].channel, CHANNEL);
  assert.ok(sent.slack[0].text.includes(reviewLink(PORTAL, CAMP)));
  assert.deepEqual(sent.mail.map((m) => [m.to, m.subject]), [['pat@brightdental.com', 'Dulcy - New Campaign Ready for Review']]);
  for (const t of [sent.slack[0].text, sent.mail[0].text]) assert.ok(!hasSoftrPath(t), 'no Softr path in what was sent');
  // Status before sending, as the automation does.
  assert.deepEqual(updates.find((u) => RF.status in u.fields)?.fields, { [RF.status]: WAITING_STATUS });
  const a = ledgerOf().attempts[submissionKey(CAMP, submitted)];
  assert.equal(a.phase, 'completed');
  assert.equal(a.submittedAt, submitted);
  assert.ok(a.claimToken && a.claimedAt && a.slackSentAt && a.emailSentAt);
  assert.equal(a.by, 'engine');
  // The portal row, and the plain notification email will not send it to Pat a second time.
  const notes = Object.entries(tables[T.notifications]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0][1][NOTE.type], 'Campaign');
  assert.deepEqual(notes[0][1][NOTE.client], [WS]);
  assert.equal(notes[0][1][NOTE.title], 'New campaign ready for your review - Dental Owners Q1');
  assert.deepEqual((await db.query(`SELECT note_id, user_id, channel, ok FROM client_note_sends`)).rows, [{ note_id: notes[0][0], user_id: pat, channel: 'email', ok: true }]);
  // Once: the next look sends nothing.
  const again = fresh();
  assert.deepEqual(await reviewNoticeTick(deps(again, { now })), []);
  assert.deepEqual(again, fresh());
});

test('no double: an attempt the Airtable automation already made for this submission = nothing sent', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  for (const phase of ['claimed', 'slack_sent', 'completed']) {
    const key = submissionKey(CAMP, submitted);
    seed(campaign(submitted, { [RF.ledger]: JSON.stringify({ version: 1, attempts: { [key]: { submittedAt: submitted, phase, claimToken: 'airtable-1', claimedAt: submitted } } }) }));
    const sent = fresh(); updates = [];
    assert.deepEqual(await reviewNoticeTick(deps(sent, { now })), []);
    assert.deepEqual(sent, fresh(), phase);
    assert.deepEqual(updates, [], 'the ledger is not touched');
  }
  // An unreadable ledger is never overwritten.
  seed(campaign(submitted, { [RF.ledger]: '{not json' }));
  const sent = fresh(); updates = [];
  const r = await reviewNoticeTick(deps(sent, { now }));
  assert.match(r[0].result, /cannot be read/);
  assert.deepEqual(sent, fresh());
  assert.deepEqual(updates, []);
});

test('no double: the automation claims at the same moment (its claim wins the read-back) = the engine stops', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  seed(campaign(submitted));
  await login('pat@brightdental.com', { campaignReview: { email: true } });
  const key = submissionKey(CAMP, submitted);
  afterUpdate = (table, id, fields) => {
    if (table !== CAMPAIGNS || !(RF.ledger in fields)) return;
    afterUpdate = null; // the automation writes its own claim over the engine's
    tables[CAMPAIGNS][CAMP][RF.ledger] = JSON.stringify({ version: 1, attempts: { [key]: { submittedAt: submitted, phase: 'claimed', claimToken: 'airtable-2', claimedAt: submitted } } });
  };
  const sent = fresh();
  const r = await reviewNoticeTick(deps(sent, { now }));
  assert.match(r[0].result, /another run claimed it/);
  assert.deepEqual(sent, fresh());
  assert.ok(!updates.some((u) => RF.status in u.fields), 'no status change either');
  assert.equal(ledgerOf().attempts[key].claimToken, 'airtable-2');
});

test('prefs per channel: every login turned Slack off = no Slack post; Email only to those who chose it', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  seed(campaign(submitted));
  await login('pat@brightdental.com', { campaignReview: { email: true, slack: false } });
  await login('sam@brightdental.com', { campaignReview: { email: false, slack: false } });
  const sent = fresh();
  const r = await reviewNoticeTick(deps(sent, { now }));
  assert.match(r[0].result, /Slack: off for this client; Email: 1 of 1; Portal: added/);
  assert.deepEqual(sent.slack, []);
  assert.deepEqual(sent.mail.map((m) => m.to), ['pat@brightdental.com']);
  const a = ledgerOf().attempts[submissionKey(CAMP, submitted)];
  assert.equal(a.phase, 'completed');
  assert.ok(!a.slackSentAt);
  assert.match(String(a.slackSkipped), /turned Slack off/);
});

test('prefs per channel: a login that never chose gets the review email (on by default, Alex 2026-12-09); one that turned it off does not; never the old portal users', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  seed(campaign(submitted));
  await login('sam@brightdental.com');
  await login('pat@brightdental.com', { campaignReview: { email: false } });
  const sent = fresh();
  const r = await reviewNoticeTick(deps(sent, { now }));
  assert.match(r[0].result, /^sent: Slack: posted; Email: 1 of 1; Portal: added$/);
  assert.equal(sent.slack.length, 1);
  assert.deepEqual(sent.mail.map((m) => m.to), ['sam@brightdental.com']);
});

test('the submission changes after Slack: no email, no portal row (the automation\'s recheck)', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  seed(campaign(submitted));
  await login('pat@brightdental.com', { campaignReview: { email: true } });
  const sent = fresh();
  const r = await reviewNoticeTick(deps(sent, {
    now,
    slackPost: async (channel, text) => { sent.slack.push({ channel, text }); tables[CAMPAIGNS][CAMP][RF.stage] = 'Approved'; },
  }));
  assert.match(r[0].result, /^stopped after Slack/);
  assert.equal(sent.slack.length, 1);
  assert.deepEqual(sent.mail, []);
  assert.deepEqual(tables[T.notifications], {});
  assert.equal(ledgerOf().attempts[submissionKey(CAMP, submitted)].phase, 'slack_sent');
});

test('a new submission of the same campaign (resubmitted after changes) is a new notice', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  seed(campaign(submitted));
  const sent = fresh();
  await reviewNoticeTick(deps(sent, { now }));
  const second = new Date(Date.parse(submitted) + 3_600_000).toISOString();
  tables[CAMPAIGNS][CAMP][RF.submitted] = second;
  await reviewNoticeTick(deps(sent, { now: new Date(Date.parse(second) + GRACE_MS + 1000) }));
  assert.equal(sent.slack.length, 2);
  assert.deepEqual(Object.keys(ledgerOf().attempts).sort(), [submissionKey(CAMP, submitted), submissionKey(CAMP, second)].sort());
});

test('Airtable busy before the claim: nothing sent, tried again on the next look', { skip }, async () => {
  const { submitted, now } = await onAndSubmit();
  seed(campaign(submitted));
  const sent = fresh();
  const busy = { ...at, async get() { throw new Error('Database: HTTP 429 (too many requests)'); } };
  const r = await reviewNoticeTick(deps(sent, { now, at: busy as any }));
  assert.match(r[0].result, /tried again next look/);
  assert.deepEqual(sent, fresh());
  const r2 = await reviewNoticeTick(deps(sent, { now }));
  assert.match(r2[0].result, /^sent:/);
  assert.equal(sent.slack.length, 1);
});
