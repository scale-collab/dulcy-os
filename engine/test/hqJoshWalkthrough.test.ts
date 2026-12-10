// Alex's 2026-12-01 walkthrough with Josh (member): inbox sync, Echo's reply rules, Josh's view, CC / BCC, new version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actOnThread, answeredOutside, copyList, replyBrief, tabOf, toRow, type InboxRow } from '../src/hq/inbox.js';
import { EMAILS, EF, RA } from '../src/agents/emailsFields.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { inboxSyncEvent, routeEvent } from '../src/instant/hooks.js';
import { draftProblems, timesInDraft, bookingLinks } from '../src/agents/draftRules.js';
import { aggregateNeeds, memberInbox } from '../src/hq/needs.js';
import { decideRefusal, groupByPile, type DecisionCard } from '../src/hq/decisions.js';
import { pilesFor } from '../src/hq/agents.js';
import { viewAs, viewAsId, type HqUser } from '../src/hq/auth.js';
import { webEntry } from '../src/hq/server.js';
import { MEMBER_TEAM } from '../src/hq/todayView.js';
import { loadConfig } from '../src/config.js';

const NAMES = { rec: new Map([['recWS0000000000001', 'Acme Co']]), bison: new Map<string, string>() };
const row = (fields: Record<string, unknown>, id = 'recTHREAD00000001') => toRow({ id, fields, createdTime: '' } as never, NAMES, true)!;
const draftRow = (over: Record<string, unknown> = {}) => ({
  [RA.state]: 'Needs Approval', [RA.humanAction]: 'None', [RA.draft]: 'Hi Jane, would Tue 12/2 at 11am PT or Wed 12/3 at 2pm PT work?',
  [EF.lastSent]: 'Last Email Sent By Prospect', [EF.leadName]: 'Jane Doe', [EF.latestReplyAt]: '2026-12-01T14:00:00.000Z', [RA.wsRecord]: 'recWS0000000000001',
  [RA.intent]: 'Interested', [RA.policy]: JSON.stringify({ agent: 'sean', action: 'reply' }), ...over,
});

// ---------- Item 4: a reply sent by hand in EmailBison ----------
test('answered in EmailBison: Echo\'s reply draft leaves "needs reply" (waiting on the prospect), Send is refused, a follow-up draft is not affected', async () => {
  const byHand = draftRow({ [EF.lastSent]: 'Last Email Sent By Dulcy' });
  assert.equal(answeredOutside(byHand), true);
  assert.equal(tabOf(byHand), 'waiting');
  const r = row(byHand);
  assert.equal(r.answeredOutside, true);
  assert.equal(r.category, 'followups');
  assert.match(r.summary.next, /Answered in EmailBison/);
  // Not by hand: still a draft to send.
  assert.equal(tabOf(draftRow()), 'approve');
  // A pending follow-up always has "Last Email Sent By Dulcy": that is not an answer.
  const followup = draftRow({ [EF.lastSent]: 'Last Email Sent By Dulcy', [RA.policy]: JSON.stringify({ kind: 'followup' }) });
  assert.equal(answeredOutside(followup), false);
  assert.equal(tabOf(followup), 'approve');
  // Booked still wins.
  assert.equal(tabOf({ ...byHand, [EF.stage]: 'Booked Meeting' }), 'booked');
  // Send refused (it would answer twice); nothing pressed.
  const updates: string[] = [];
  const at = { async get() { return { id: 'recTHREAD00000001', fields: byHand }; }, async list() { return []; }, async update(_t: string, id: string) { updates.push(id); return { id, fields: {} }; } };
  const res = await actOnThread(at as never, 'recTHREAD00000001', 'approve', 'Josh', false);
  assert.equal(res.status, 409);
  assert.match(res.error ?? '', /EmailBison/);
  assert.equal(updates.length, 0);
});

test('inbox sync: a manual send in EmailBison (and n8n "sent") makes HQ re-read the Inbox; other events do not', () => {
  assert.equal(inboxSyncEvent('emailbison', 'manual_email_sent'), true);
  assert.equal(inboxSyncEvent('n8n', 'sent'), true);
  assert.equal(inboxSyncEvent('emailbison', 'lead_replied'), true);
  assert.equal(inboxSyncEvent('emailbison', 'email_bounced'), false);
  assert.equal(inboxSyncEvent('slack', 'message'), false);
  // The event itself is still routed as before (follow-ups only when Echo is on).
  const r = routeEvent('emailbison', { event: { type: 'MANUAL_EMAIL_SENT', workspace_id: 2 } }, {}, loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv));
  assert.equal(r.event, 'manual_email_sent');
});

// ---------- Item 8: Echo's reply rules (two times, no link unless the client allows it; no hard word count) ----------
test('Echo draft rules: two specific times, no booking link unless the client settings allow one; length is not a hard rule', () => {
  const times = ['Tue 12/2 at 11am PT', 'Wed 12/3 at 2pm PT'];
  const base = { intent: 'Interested', times, link: 'https://calendly.com/client/intro', prospect: 'Sounds interesting, tell me more.' };
  // Two times, no link: fine.
  assert.deepEqual(draftProblems({ ...base, draft: 'Hi Jane, happy to walk you through it on a quick call. Would Tue 12/2 at 11am PT or Wed 12/3 at 2pm PT work?' }), []);
  // A booking link while two times are open (Josh's draft): flagged.
  const linkDraft = 'Hi Jane, happy to walk you through it on a quick call. Grab a time here: https://calendly.com/client/intro';
  const p = draftProblems({ ...base, draft: linkDraft });
  assert.ok(p.some((x) => /booking link while two times are open/.test(x)), p.join('; '));
  assert.ok(p.some((x) => /not the two specific times/.test(x)), p.join('; '));
  // The prospect asked for a link: allowed.
  assert.deepEqual(draftProblems({ ...base, prospect: 'Can you send me your calendar link?', draft: linkDraft }), []);
  // Links switched off for this client (no link in its settings): a link is never right.
  assert.ok(draftProblems({ ...base, link: '', times: [], draft: 'Book here: https://calendly.com/someone/30min' }).some((x) => /does not allow/.test(x)));
  // No calendar times and the client allows its link: the link is the last resort (fine).
  assert.deepEqual(draftProblems({ ...base, times: [], draft: linkDraft }), []);
  // A long draft is NOT a rule break (Alex 2026-12-01: short, but no hard word count).
  const long = `Hi Jane, ${'thanks for the note and the detail on how your team handles this today. '.repeat(6)}Would Tue 12/2 at 11am PT or Wed 12/3 at 2pm PT work for a call?`;
  assert.ok(long.split(/\s+/).length > 60);
  assert.deepEqual(draftProblems({ ...base, draft: long }), []);
  // Shared detection with the Inbox.
  assert.equal(timesInDraft('Would Tue 12/2 at 11am PT or Wed 12/3 at 2pm PT work?', times), 2);
  assert.deepEqual(bookingLinks(linkDraft), ['https://calendly.com/client/intro']);
});

// ---------- Item 6 + Alex's corrections: Josh's to-do, Decisions, team panel, view-as ----------
const card = (id: string, agent: string, pile: DecisionCard['pile']): DecisionCard => ({ id, title: `${agent} card`, agent, client: '', pile, status: 'Waiting', isReply: pile === 'Replies', issue: '', checked: '', fix: '', details: '', action: 'None', created: '2026-12-01T10:00:00.000Z' } as DecisionCard);
const CARDS = [card('recA0000000000001', 'Echo', 'Replies'), card('recA0000000000002', 'Echo', 'Replies'), card('recA0000000000003', 'Atlas', 'Campaigns'), card('recA0000000000004', 'Riley', 'Fixes'), card('recA0000000000005', 'Cole', 'Sales'), card('recA0000000000006', 'Ada', 'Orchestrator')];

test('member Decisions: only Ada\'s and Echo\'s cards; a member cannot decide a Campaigns card', async () => {
  const piles = groupByPile(CARDS, false);
  assert.deepEqual(Object.keys(piles).sort(), ['Orchestrator', 'Replies']);
  assert.equal(piles.Orchestrator.length, 1);
  assert.deepEqual(pilesFor(false), ['Orchestrator', 'Replies']);
  const at = { async get(_t: string, id: string) { const c = CARDS.find((x) => x.id === id)!; return { id, fields: { [DF.agent]: c.agent, [DF.status]: 'Waiting', [DF.action]: 'None', [DF.title]: c.title } }; } };
  assert.equal((await decideRefusal(at as never, 'recA0000000000003', false))?.status, 403);
  assert.equal(await decideRefusal(at as never, 'recA0000000000006', false), null);
  assert.equal(await decideRefusal(at as never, 'recA0000000000003', true), null);
});

test('to-do: reply cards become ONE "replies waiting in the Inbox" line (the inbox manager only, Alex 2026-12-10); a member gets no agent check-ins and no other piles', () => {
  const now = Date.parse('2026-12-01T16:00:00.000Z');
  const inbox = { waiting: 4, followups: 1, oldest: '2026-12-01T12:00:00.000Z' };
  const failed = [{ agent: 'Echo', fails: [{ kind: 'sean.draft', at: '2026-12-01T15:00:00.000Z', error: 'boom' }] }];
  const member = aggregateNeeds({ owner: false, decisions: CARDS, issues: [], signups: 0, asks: [], inbox, failed, now });
  assert.deepEqual(member.map((i) => i.kind).sort(), ['decisions', 'inbox']);
  const line = member.find((i) => i.kind === 'inbox')!;
  assert.equal(line.count, 5);
  assert.equal(line.action?.href, 'inbox');
  assert.match(line.title, /5 replies waiting in the Inbox \(oldest waiting 4 h\)/);
  assert.equal(member.find((i) => i.kind === 'decisions')!.count, 1, 'only Ada\'s card');
  const owner = aggregateNeeds({ owner: true, decisions: CARDS, issues: [], signups: 0, asks: [], inbox, failed, now });
  assert.equal(owner.find((i) => i.kind === 'decisions')!.count, 4, 'Campaigns, Fixes, Sales, Ada: no reply cards');
  assert.ok(!owner.some((i) => i.kind === 'inbox'), 'Alex 2026-12-10: the Inbox line is the inbox manager list, not the owner list');
  assert.ok(owner.some((i) => i.kind === 'checkin'), 'the owner still gets check-ins');
  // memberInbox from Inbox rows: pressed drafts are not waiting; follow-up drafts are follow-ups.
  const rows = [{ tab: 'approve', pressed: '', kind: 'reply', at: 'b' }, { tab: 'approve', pressed: 'Approve Draft', kind: 'reply', at: 'a' }, { tab: 'nodraft', pressed: '', kind: 'reply', at: 'c' }, { tab: 'approve', pressed: '', kind: 'followup', at: 'd' }] as never;
  assert.deepEqual(memberInbox(rows), { waiting: 2, followups: 1, oldest: 'b', later: [] });
});

test('Josh\'s Today: the team panel is Ada and Echo (no Riley); his brief is Atlas\'s, about replies only', () => {
  assert.deepEqual([...MEMBER_TEAM], ['Ada', 'Echo']);
  const now = Date.parse('2026-12-01T17:00:00.000Z');
  const r = (over: Partial<InboxRow>) => ({ id: 'x', tab: 'approve', pressed: '', kind: 'reply', at: '2026-12-01T12:00:00.000Z', prospect: 'Jane', client: 'Acme', nextFollowUp: null, bookedAt: '', ...over }) as InboxRow;
  const b = replyBrief([r({}), r({ tab: 'nodraft', prospect: 'Bob', at: '2026-12-01T15:00:00.000Z' }), r({ kind: 'followup' }), r({ tab: 'waiting', nextFollowUp: '2026-12-01T13:00:00.000Z' }), r({ tab: 'booked', bookedAt: '2026-12-01T14:00:00.000Z' })], now);
  assert.equal(b.agent, 'Atlas');
  assert.match(b.body, /\*\*Replies waiting:\*\* 2 \(1 with Echo's draft ready, 1 waiting for a draft\)/);
  assert.match(b.body, /\*\*Follow-ups due:\*\* 2/);
  assert.match(b.body, /Jane \(Acme\) 5 h · Bob \(Acme\) 2 h/);
  assert.match(b.body, /\*\*Meetings booked from replies:\*\* 1 today · 1 in the last 7 days/);
  assert.doesNotMatch(b.body, /Riley|inbox health|resting/i);
});

test('view as a member shows that member\'s own things (their tasks by Assignee), not the owner\'s', () => {
  const alex = { id: 1, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } as HqUser;
  assert.equal(viewAsId('member:7'), 7);
  assert.equal(viewAsId('member'), 0);
  const v = viewAs(alex, 'member:7', { email: 'joshua@dulcy.io', name: 'Joshua Soriano' });
  assert.equal(v.viewing, true);
  assert.equal(v.user.role, 'member');
  assert.equal(v.user.email, 'joshua@dulcy.io');
  assert.equal(v.user.id, 1, 'the session stays the owner\'s');
  // A member can never use it.
  assert.equal(viewAs({ ...alex, role: 'member' }, 'member:7', { email: 'x@y.z', name: 'X' }).viewing, false);
});

// ---------- CC / BCC on one reply ----------
test('CC / BCC on a reply: valid addresses only (5 each), stored on the row for the sender; a bad one is refused', async () => {
  assert.deepEqual(copyList('A@x.com, b@y.org; a@x.com'), ['a@x.com', 'b@y.org']);
  assert.deepEqual(copyList(''), []);
  assert.equal(copyList('not-an-email'), null);
  assert.equal(copyList('a@x.co,b@x.co,c@x.co,d@x.co,e@x.co,f@x.co'), null);
  const writes: Record<string, unknown>[] = [];
  const fields = draftRow();
  const at = {
    async get(table: string) { return table === EMAILS ? { id: 'recTHREAD00000001', fields } : null; },
    async list() { return []; },
    async update(_t: string, _id: string, f: Record<string, unknown>) { writes.push(f); return { id: _id, fields: f }; },
  };
  const bad = await actOnThread(at as never, 'recTHREAD00000001', 'approve', 'Josh', false, undefined, { cc: 'nope' });
  assert.equal(bad.status, 400);
  assert.equal(writes.length, 0);
  const ok = await actOnThread(at as never, 'recTHREAD00000001', 'approve', 'Josh', false, undefined, { cc: 'boss@client.com', bcc: 'crm@client.com' });
  assert.equal(ok.status, 200);
  const policy = JSON.parse(String(writes.find((w) => w[RA.policy])?.[RA.policy]));
  assert.deepEqual(policy.extraCc, ['boss@client.com']);
  assert.deepEqual(policy.extraBcc, ['crm@client.com']);
  assert.ok(writes.some((w) => w[RA.humanAction] === 'Approve Draft'));
  void DECISIONS;
});

// ---------- Item 5: the build the server serves ----------
test('new version: the served entry script is read from dist/index.html (and re-read when it changes)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqweb-'));
  assert.equal(webEntry(dir), null);
  fs.writeFileSync(path.join(dir, 'index.html'), '<script type="module" crossorigin src="/hq/assets/index-AbC123.js"></script>');
  assert.equal(webEntry(dir), 'assets/index-AbC123.js');
  const later = new Date(Date.now() + 5_000);
  fs.writeFileSync(path.join(dir, 'index.html'), '<script type="module" crossorigin src="/hq/assets/index-Zz9.js"></script>');
  fs.utimesSync(path.join(dir, 'index.html'), later, later);
  assert.equal(webEntry(dir), 'assets/index-Zz9.js');
});
