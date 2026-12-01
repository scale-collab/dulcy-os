// Alex's live portal review, 2026-11-30 (night): the cross-client leak (a Twenty West Media reply in Human Marketing's
// Leads), each lead once, the client's own people out, all-time pipeline, the lead page (details + conversation),
// Interested → meeting, emails per meeting on Home, one notification dismissed, and portal-leads-cleanup.
// No database, no real services: a fake Airtable. Fake people only.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { WORKSPACES, XF } from '../src/hq/inbox.js';
import { CAMPAIGNS_T, KF } from '../src/hq/campaigns.js';
import { EMAILS, EF, RA } from '../src/agents/emailsFields.js';
import { _resetPortalCache, clientSource, dedupeLeads, emailsFormula, homeVerdict, LEAD_ID, opaque, periodPhrase, PORTAL_HIDDEN, portalRoute, slice } from '../src/hq/portal.js';
import { portalWrite } from '../src/hq/portalWrites.js';
import { cleanupRowsFor, portalLeadsCleanup } from '../src/hq/portalCleanup.js';
import { EAO, EX, NOTE, PU, T, TASK } from '../src/hq/portalFields.js';

const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const HM = rec('HumanMkt'), TW = rec('TwentyInt'), TWX = rec('TwentyExt');
const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();
let tables: Record<string, Record<string, Record<string, unknown>>>;
const writes: { table: string; id: string; fields: Record<string, unknown> }[] = [];
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, f]) => ({ id, fields: { ...f } })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create() { return rec('New'); },
  async update(table: string, id: string, fields: Record<string, unknown>) { writes.push({ table, id, fields }); Object.assign(tables[table][id], fields); },
};
const user = (clientRec: string) => ({ id: 1, email: 'pat@x.com', name: 'Pat Doe', role: 'client' as const, clientRec });
const get = async (sub: string, who = HM, query?: URLSearchParams) => (await portalRoute(at, user(who), sub, undefined, undefined, query ? { query } : {})) as { status: number; body: any };
const allLeads = (body: any) => body.columns.flatMap((c: any) => c.leads);

const TW_CAMPAIGN = '[Twenty West Media (Internal)] High-Consideration Home Brands - Direct Emails';
const HM_CAMPAIGN = '[Human Marketing] DTC Consumer Brands - Direct Emails';
const hmRow = (o: Record<string, unknown>) => ({ [EF.workspace]: '72', [RA.clients]: [HM], [RA.wsRecord]: HM, [EF.campaign]: HM_CAMPAIGN, [EX.inbox]: 'zachary.keahey@buildwithhuman.com', [EF.leadStatus]: 'Interested', [EF.stage]: 'New Interested', ...o });

beforeEach(() => {
  _resetPortalCache(); writes.length = 0;
  tables = {
    [WORKSPACES]: {
      [HM]: { Name: 'Human Marketing', Status: 'Active', ID: '72', 'Cold Email': true, 'Billing Email': 'billing@human.marketing', 'Booked Meeting Exclusion Domains': 'kiddangerous.test' },
      [TW]: { Name: 'Twenty West Media (Internal)', Status: 'Active', ID: '66', 'Cold Email': true },
      [TWX]: { Name: 'Twenty West Media', Status: 'Inactive', ID: '65', Client: [TW] },
    },
    [CAMPAIGNS_T]: {},
    [EMAILS]: {
      // THE LEAK (rec83By7Z5F8fFB2f): every client link says Human Marketing, the campaign is Twenty West's.
      [rec('Joseph')]: hmRow({ [EF.leadName]: 'Joseph LaPointe', [EF.leadEmail]: 'joseph@cedar.test', [EF.campaign]: TW_CAMPAIGN, [EF.latestReplyAt]: ago(1) }),
      // Twenty West's own copy of the same conversation.
      [rec('JosephTW')]: { [EF.workspace]: '66', [RA.clients]: [TW], [RA.wsRecord]: TW, [EF.campaign]: TW_CAMPAIGN, [EF.leadName]: 'Joseph LaPointe', [EF.leadEmail]: 'joseph@cedar.test', [EF.leadStatus]: 'Interested', [EF.stage]: 'In Conversation', [EF.latestReplyAt]: ago(4) },
      // A row linked to both clients (two Clients Table links): nobody's.
      [rec('Both')]: hmRow({ [EF.leadName]: 'Bo Both', [EF.leadEmail]: 'bo@both.test', [RA.clients]: [HM, TW], [EF.latestReplyAt]: ago(2) }),
      // Duplicates: Anne Brown twice (the newest reply is kept; the older one carries the booking).
      [rec('AnneOld')]: hmRow({ [EF.leadName]: 'Anne Brown', [EF.leadEmail]: 'Anne@brown.test', [EF.latestReplyAt]: ago(20), [EF.stage]: 'Booked Meeting', [XF.meetingBookedAt]: ago(19) }),
      [rec('AnneNew')]: hmRow({ [EF.leadName]: 'Anne Brown', [EF.leadEmail]: 'anne@brown.test', [EF.latestReplyAt]: ago(3), [EF.latestReply]: 'Newest' }),
      // The client's own people: Zack by email (his sending domain) and by portal login; a real lead under his name stays.
      [rec('ZackOwn')]: hmRow({ [EF.leadName]: ' ', [EF.leadEmail]: 'zachary.keahey@buildwithhuman.com', [EF.stage]: 'In Conversation', [EF.latestReplyAt]: ago(5) }),
      [rec('ZackSite')]: hmRow({ [EF.leadName]: 'Zack Keahey', [EF.leadEmail]: 'zack@human.marketing', [EF.latestReplyAt]: ago(6) }),
      [rec('KidDanger')]: hmRow({ [EF.leadName]: 'Zack Keahey', [EF.leadEmail]: 'steve@kiddangerous.test', [EF.company]: 'Kid Dangerous', [EF.stage]: 'Booked Meeting', [XF.meetingBookedAt]: ago(10), [EF.latestReplyAt]: ago(9) }),
      // All time: a lead from 500 days ago is still in the pipeline.
      [rec('OldLead')]: hmRow({ [EF.leadName]: 'Olive Old', [EF.leadEmail]: 'olive@old.test', [EF.latestReplyAt]: ago(500), [EF.stage]: 'In Conversation' }),
      // The lead page: details and the conversation.
      [rec('Rita')]: hmRow({
        [EF.leadName]: 'Rita Lead', [EF.leadEmail]: 'rita@shop.test', [EF.company]: 'Rita Shop', [EF.phone]: '+1 555 0100', [EX.linkedin]: 'linkedin.com/in/rita-lead',
        [EF.latestReplyAt]: '2026-11-29T15:00:00.000Z', [EF.latestReply]: 'Yes, send it over.\nThanks,\nRita',
        [EX.history]: 'Rita Lead <rita@shop.test> · Received Nov 29, 2026, 3:00 PM UTC\nYes, send it over.\nThanks,\nRita\n━━━━━━━━━━━━━━━━━━━━\nZack Keahey <zachary.keahey@buildwithhuman.com> · Sent Nov 28, 2026, 2:00 PM UTC\nHi Rita, want the free page?',
      }),
    },
    [T.portalUsers]: { [rec('PUZack')]: { [PU.name]: 'Zachary Keahey', [PU.email]: 'zack@human.marketing', [PU.client]: [HM] } },
    [T.emailOverview]: { [rec('Eao30')]: { [EAO.period]: 'Last 30 days', [EAO.client]: [HM], [EAO.sent]: 12400, [EAO.replies]: 80, [EAO.interested]: 20, [EAO.booked]: 10 } },
    [T.notifications]: {
      [rec('Note1')]: { [NOTE.title]: 'New lead', [NOTE.client]: [HM], [NOTE.created]: ago(1) },
      [rec('Note2')]: { [NOTE.title]: 'Campaign live', [NOTE.client]: [HM], [NOTE.created]: ago(2) },
      [rec('NoteTW')]: { [NOTE.title]: 'TW only', [NOTE.client]: [TW], [NOTE.created]: ago(1) },
    },
    [T.tasks]: {
      [rec('TaskHM')]: { [TASK.name]: 'HM task', [TASK.client]: [HM] },
      [rec('TaskBoth')]: { [TASK.name]: 'Shared task', [TASK.client]: [HM, TW] },
    },
  };
});

test('THE LEAK: a row whose client links all say Human Marketing but whose campaign is Twenty West\'s never reaches Human Marketing', async () => {
  const p = (await get('/pipeline')).body;
  const s = JSON.stringify(p);
  assert.ok(!s.includes('Joseph'), 'Joseph LaPointe (Twenty West Media campaign) is not in Human Marketing\'s pipeline');
  assert.ok(!s.includes('Twenty West'), 'no Twenty West campaign anywhere in Human Marketing\'s answer');
  assert.ok(!s.includes('Bo Both'), 'a row linked to two clients is nobody\'s');
  assert.equal((await get(`/lead/${opaque(rec('Joseph'))}`)).status, 404, 'its key cannot be opened either');
  for (const page of ['/home', '/session', '/feedback', '/leads', '/meetings', '/notifications', '/tasks']) {
    const b = JSON.stringify((await get(page)).body);
    assert.ok(!b.includes('Joseph') && !b.includes('TW only') && !b.includes('Shared task'), `${page}: nothing of Twenty West's`);
  }
  // Twenty West sees its own copy.
  const tw = allLeads((await get('/pipeline', TW)).body).map((l: any) => l.name);
  assert.deepEqual(tw, ['Joseph LaPointe']);
  // A write cannot reach it either (the stage menu / drag and drop).
  const w = await portalWrite(at as any, { query: async () => ({ rows: [{ n: 0 }], rowCount: 0 }) } as any, user(HM), `/lead/${opaque(rec('Joseph'))}/stage`, { stage: 'Lost' });
  assert.equal(w.status, 404);
});

test('the guard is in slice(): rows are dropped by their own links, whatever the read returned', async () => {
  const src = await clientSource(at, HM);
  const mine = slice(src!, HM)!;
  assert.ok(!mine.emails.some((e) => e.id === rec('Joseph') || e.id === rec('Both')));
  assert.ok(!mine.tasks.some((t) => t.id === rec('TaskBoth')));
  assert.ok(!mine.notifications.some((x) => x.id === rec('NoteTW')));
});

test('each lead once (newest reply kept, a booking on the older copy still counts); the client\'s own people are not leads', async () => {
  const leads = allLeads((await get('/pipeline')).body);
  const names = leads.map((l: any) => l.name).sort();
  assert.deepEqual(names, ['Anne Brown', 'Kid Dangerous', 'Olive Old', 'Rita Lead'], 'one Anne Brown; no Zack rows; Zack\'s name on a real lead shows the company');
  const anne = leads.find((l: any) => l.name === 'Anne Brown');
  assert.equal(anne.key, opaque(rec('AnneNew')), 'the newest reply is kept');
  assert.ok(anne.bookedOn, 'the older copy\'s booking still shows');
});

test('all time: a lead from 500 days ago is in the pipeline; the read has no date window; hidden rows are not read', async () => {
  assert.ok(allLeads((await get('/pipeline')).body).some((l: any) => l.name === 'Olive Old'));
  const f = emailsFormula(0);
  assert.ok(!/IS_AFTER/.test(f));
  assert.ok(f.includes(PORTAL_HIDDEN));
});

test('cards: name, campaign, last reply time; totals: Interested → meeting, all time', async () => {
  const p = (await get('/pipeline')).body;
  const rita = allLeads(p).find((l: any) => l.name === 'Rita Lead');
  assert.equal(rita.campaign, HM_CAMPAIGN);
  assert.equal(rita.date, '2026-11-29T15:00:00.000Z');
  assert.equal(p.totals.range, 'All time');
  assert.equal(p.totals.interested, 4);
  assert.equal(p.totals.meetings, 2, 'Anne (booked on the older copy) and Kid Dangerous');
  assert.equal(p.totals.toMeetingPct, 50);
});

test('the lead page: name, company, campaign, email, LinkedIn, phone (empty ones empty), and the conversation oldest first', async () => {
  const d = (await get(`/lead/${opaque(rec('Rita'))}`)).body;
  assert.equal(d.name, 'Rita Lead'); assert.equal(d.company, 'Rita Shop'); assert.equal(d.campaign, HM_CAMPAIGN);
  assert.equal(d.email, 'rita@shop.test'); assert.equal(d.linkedin, 'https://linkedin.com/in/rita-lead'); assert.equal(d.phone, '+1 555 0100'); assert.equal(d.address, '');
  assert.equal(d.date, '2026-11-29T15:00:00.000Z');
  assert.deepEqual(d.conversation.map((m: any) => m.who), ['us', 'them'], 'what we said, then what they said (newest at the bottom)');
  assert.match(d.conversation[1].body, /Yes, send it over\.\nThanks/, 'line breaks kept (readable)');
  assert.ok(!JSON.stringify(d.conversation).includes('buildwithhuman.com'), 'no inbox addresses');
});

test('Home: emails per meeting over the last 30 days ("1 meeting per 1,240 emails"); null with no meeting', async () => {
  const h = (await get('/home')).body;
  assert.equal(h.results.email.perMeeting, 1240);
  tables[T.emailOverview][rec('Eao30')][EAO.booked] = 0; _resetPortalCache();
  assert.equal((await get('/home')).body.results.email.perMeeting, null);
});

test('notifications: one dismissed by its own X (this client\'s only)', async () => {
  const db = { query: async () => ({ rows: [{ n: 0 }], rowCount: 0 }) } as any;
  const w = await portalWrite(at as any, db, user(HM), `/notification/${opaque(rec('Note2'))}/dismiss`, {});
  assert.equal(w.status, 200);
  assert.equal(tables[T.notifications][rec('Note2')][NOTE.dismissed], true);
  assert.equal(tables[T.notifications][rec('Note1')][NOTE.dismissed], undefined, 'the others stay');
  const other = await portalWrite(at as any, db, user(HM), `/notification/${opaque(rec('NoteTW'))}/dismiss`, {});
  assert.equal(other.status, 404, 'another client\'s notification cannot be dismissed');
});

test('portal-leads-cleanup: lists the wrong-client row and the duplicate; --apply only marks them (never deletes)', async () => {
  const src = await clientSource(at, HM);
  const rows = cleanupRowsFor(src!, HM);
  const kinds = (k: string) => rows.filter((r) => r.kind === k).map((r) => r.id).sort();
  assert.deepEqual(kinds('wrong-client'), [rec('Both'), rec('Joseph')].sort());
  assert.deepEqual(kinds('duplicate'), [rec('AnneOld')]);
  assert.deepEqual(kinds('own-person'), [rec('ZackOwn'), rec('ZackSite')].sort());
  const dry = await portalLeadsCleanup(at as any, { client: 'Human Marketing' });
  assert.equal(writes.length, 0, 'without --apply nothing is written');
  assert.ok(dry.rows.length >= 3);
  const r = await portalLeadsCleanup(at as any, { client: 'Human Marketing', apply: true });
  assert.deepEqual(writes.map((w) => w.id).sort(), [rec('AnneOld'), rec('Both'), rec('Joseph')].sort());
  assert.ok(writes.every((w) => Object.keys(w.fields).join() === EX.archive && String(w.fields[EX.archive]).startsWith(PORTAL_HIDDEN)));
  assert.equal(r.marked.length, 3);
});

// 2026-12-01: "Ann Brown" still twice in Human Marketing's pipeline: an "Untracked Reply" row with no EmailBison lead id
// and a campaign row with one, same email. Rows sharing a lead id OR a (non-inbox) email are one lead.
test('each lead once: an "Untracked Reply" row without a lead id and a campaign row with a lead id, same email, are one lead', async () => {
  tables[EMAILS][rec('AnnUntrack')] = hmRow({ [EF.leadName]: 'Ann Brown', [EF.leadEmail]: 'ann@brownco.test', [EF.campaign]: 'Untracked Reply', [EF.latestReplyAt]: ago(2), [EF.latestReply]: 'Newest from Ann' });
  tables[EMAILS][rec('AnnCamp')] = hmRow({ [EF.leadName]: 'Ann Brown', [EF.leadEmail]: 'Ann@BrownCo.test', [LEAD_ID]: 98765, [EF.latestReplyAt]: ago(8), [EF.stage]: 'Booked Meeting', [XF.meetingBookedAt]: ago(7) });
  // Another row of the same lead id (a third copy, email lost) joins through the lead id.
  tables[EMAILS][rec('AnnNoMail')] = hmRow({ [EF.leadName]: 'Ann Brown', [EF.leadEmail]: '', [LEAD_ID]: '98765', [EF.latestReplyAt]: ago(30) });
  const anns = allLeads((await get('/pipeline')).body).filter((l: any) => l.name === 'Ann Brown');
  assert.equal(anns.length, 1, 'one Ann Brown');
  assert.equal(anns[0].key, opaque(rec('AnnUntrack')), 'the newest reply is kept');
  assert.ok(anns[0].bookedOn, 'the booking on the older campaign row still shows');
  // portal-leads-cleanup uses the same grouping.
  const dup = cleanupRowsFor((await clientSource(at, HM))!, HM).filter((r) => r.kind === 'duplicate' && r.keep === rec('AnnUntrack')).map((r) => r.id).sort();
  assert.deepEqual(dup, [rec('AnnCamp'), rec('AnnNoMail')].sort());
});

test('dedupeLeads: with no email, same full name + company is one lead (both non-empty); our own inbox never joins leads', () => {
  const r = (id: string, f: Record<string, unknown>) => ({ id, fields: f });
  const d = dedupeLeads([
    r('a', { [EF.leadName]: 'Ann Brown', [EF.company]: 'Brown Co', [EF.latestReplyAt]: '2026-11-20T00:00:00Z' }),
    r('b', { [EF.leadName]: ' ann  brown', [EF.company]: 'brown co', [EF.latestReplyAt]: '2026-11-25T00:00:00Z' }),
    r('c', { [EF.leadName]: 'Ann Brown', [EF.company]: '', [EF.latestReplyAt]: '2026-11-26T00:00:00Z' }),
    r('d', { [EF.leadName]: 'Ann Brown', [EF.company]: 'Brown Co', [EF.leadEmail]: 'ann@other.test' }),
    r('e', { [EF.leadName]: 'X', [EF.leadEmail]: 'me@inbox.test', [EX.inbox]: 'me@inbox.test' }),
    r('f', { [EF.leadName]: 'Y', [EF.leadEmail]: 'me@inbox.test', [EX.inbox]: 'me@inbox.test' }),
  ]);
  assert.deepEqual(d.rows.map((x) => x.id).sort(), ['b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(d.ids.get('b')!.sort(), ['a', 'b']);
});

test('Home headline: the same period and numbers as the tiles (Last 30 days), never the calendar month', async () => {
  const h = (await get('/home')).body;
  assert.equal(h.results.email.label, 'Last 30 days');
  assert.equal(h.verdict, 'Yes. 10 meetings booked for you in the last 30 days.');
  tables[T.emailOverview][rec('Eao30')][EAO.booked] = 0; tables[T.emailOverview][rec('Eao30')][EAO.interested] = 17; _resetPortalCache();
  const h2 = (await get('/home')).body;
  assert.equal(h2.verdict, '17 interested replies in the last 30 days. Meetings come next.');
  assert.equal(h2.results.email.now.interested, 17, 'the tile and the headline say the same number');
  assert.equal(homeVerdict({ interested: 1, booked: 0, label: 'November so far' }, 2), '1 interested reply in November so far. Meetings come next.');
  assert.equal(periodPhrase('This month'), 'this month');
  assert.equal(periodPhrase('All time'), 'so far');
});
