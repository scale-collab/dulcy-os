// Alex 2026-12-06: 113 one-per-inbox "Replace <domain>?" cards → ONE card in Money, worst first, "25" = the 25 worst.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replaceBatch, countFromNotes, batchInput, syncReplaceCard, type ReplaceItem } from '../src/stages/replaceBatch.js';
import { QUEUE, SQ, DOMAINS, DM, ACCOUNTS, EA, syncCancelledInboxes } from '../src/stages/accountHealth.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { WS_T, WSF } from '../src/agents/ppcBilling.js';

const it = (domain: string, score: number, n = 1): ReplaceItem[] => Array.from({ length: n }, (_, k) => ({ queueId: `rec${domain.slice(0, 4).padEnd(4, 'x')}${String(k).padStart(10, '0')}`, accountId: '', domain, email: `a${k}@${domain}`, score, created: `2026-12-05T0${k}:00:00Z` }));

test('replaceBatch: one line per domain, worst first; ✅ covers all, or the N worst', () => {
  const items = [...it('b.info', 50, 2), ...it('a.info', 0, 2), ...it('c.info', 37.5, 1)];
  const all = replaceBatch(items)!;
  assert.equal(all.domains, 3); assert.equal(all.inboxes, 5); assert.equal(all.take, 3);
  assert.match(all.title, /^Replace 3 domains\? \(5 inboxes failed the spam retest\)$/);
  assert.deepEqual(all.issue.split('\n').slice(1, 4), ['✓ a.info: 0%', '✓ c.info: 37.5%', '✓ b.info: 50%']);
  assert.match(all.fix, /3 new \.com domains × \$9\.99 = \$29\.97, plus 6 Google inboxes/);
  assert.equal(all.input.queueRecordIds.length, 3, 'one queue record per domain, not per inbox');
  const two = replaceBatch(items, 2)!;
  assert.match(two.title, /^Replace 2 of 3 domains\?/);
  assert.equal(two.input.count, 2);
  assert.deepEqual(two.issue.split('\n').slice(1, 4), ['✓ a.info: 0%', '✓ c.info: 37.5%', '· b.info: 50%']);
  assert.match(two.fix, /The other 1 come back on a new card/);
  assert.equal(replaceBatch(items, 99)!.take, 3, 'never more than are waiting');
  assert.equal(replaceBatch([]), null);
});

test('countFromNotes and batchInput', () => {
  assert.equal(countFromNotes('25'), 25);
  assert.equal(countFromNotes('just replace the worst 25 please'), 25);
  assert.equal(countFromNotes('fewer'), 0);
  assert.deepEqual(batchInput('{"queueRecordIds":["recA"],"count":1}'), { queueRecordIds: ['recA'], count: 1 });
  assert.equal(batchInput('{"queueRecordId":"recA"}'), null);
  assert.equal(batchInput('not json'), null);
});

test('syncReplaceCard: merges per-inbox cards into one Ledger card; an approved domain is left out; a number narrows it', async () => {
  const rec = (i: number) => `recQ${String(i).padStart(13, '0')}`;
  const queue = [
    { id: rec(1), fields: { [SQ.name]: 'Replace Domain — a@x.info', [SQ.action]: 'Replace Domain', [SQ.status]: 'Pending Review', [SQ.score]: 0, [SQ.account]: ['recACC0000000001'] } },
    { id: rec(2), fields: { [SQ.name]: 'Replace Domain — b@x.info', [SQ.action]: 'Replace Domain', [SQ.status]: 'Pending Review', [SQ.score]: 50, [SQ.account]: ['recACC0000000002'] } },
    { id: rec(3), fields: { [SQ.name]: 'Replace Domain — a@y.info', [SQ.action]: 'Replace Domain', [SQ.status]: 'Pending Review', [SQ.score]: 37.5 } },
    { id: rec(4), fields: { [SQ.name]: 'Replace Domain — a@z.info', [SQ.action]: 'Replace Domain', [SQ.status]: 'Pending Review', [SQ.score]: 0 } },
    { id: rec(5), fields: { [SQ.name]: 'Replace Domain — b@z.info', [SQ.action]: 'Replace Domain', [SQ.status]: 'Approved', [SQ.approve]: true, [SQ.score]: 0 } },
  ];
  const decisions: { id: string; fields: Record<string, unknown> }[] = [
    { id: 'recD000000000001', fields: { [DF.title]: 'Replace x.info? (a@x.info failed its retest at 0%)', [DF.status]: 'Waiting', [DF.action]: 'Approve Purchase', [DF.actionInput]: JSON.stringify({ queueRecordId: rec(1) }) } },
    { id: 'recD000000000002', fields: { [DF.title]: 'Replace x.info? (b@x.info failed its retest at 50%)', [DF.status]: 'New', [DF.action]: 'Approve Purchase', [DF.actionInput]: JSON.stringify({ queueRecordId: rec(2) }) } },
    { id: 'recD000000000003', fields: { [DF.title]: 'Approve copy + list: Hair', [DF.status]: 'Waiting', [DF.action]: 'Approve Campaign Copy', [DF.actionInput]: '{"planId":36}' } },
  ];
  let made = 0;
  const at: any = {
    list: async (t: string) => t === QUEUE ? queue : decisions.filter((d) => ['Waiting', 'New'].includes(String(d.fields[DF.status])) && d.fields[DF.action] === 'Approve Purchase'),
    create: async (t: string, f: Record<string, unknown>) => { assert.equal(t, DECISIONS); const id = `recNEW${String(++made).padStart(11, '0')}`; decisions.push({ id, fields: f }); return id; },
    update: async (_t: string, id: string, f: Record<string, unknown>) => { Object.assign(decisions.find((d) => d.id === id)!.fields, f); },
  };
  const x = await syncReplaceCard(at, null);
  assert.equal(x.domains, 2, 'x.info and y.info; z.info already has an approved replacement');
  assert.equal(x.merged, 2);
  const card = decisions.find((d) => d.id === x.decision)!;
  assert.equal(card.fields[DF.agent], 'Ledger');
  assert.equal(card.fields[DF.action], 'Approve Purchase');
  assert.deepEqual(JSON.parse(String(card.fields[DF.actionInput])), { queueRecordIds: [rec(1), rec(3)], count: 2 });
  assert.equal(decisions[0].fields[DF.status], 'Done'); assert.equal(decisions[1].fields[DF.status], 'Done');
  assert.equal(decisions[2].fields[DF.status], 'Waiting', 'copy cards untouched');
  // "1" → the same card, now the 1 worst.
  const y = await syncReplaceCard(at, null, { count: 1 });
  assert.equal(y.decision, x.decision); assert.equal(made, 1);
  assert.match(String(card.fields[DF.title]), /^Replace 1 of 2 domains\?/);
  // A later run keeps Alex's number.
  await syncReplaceCard(at, null);
  assert.equal(JSON.parse(String(card.fields[DF.actionInput])).count, 1);
});

// Alex 2026-12-06: the 113 cards were for .info domains he had already cancelled. A cancelled domain is never re-bought.
test('syncReplaceCard: a domain with Purchase Status Cancelled is left off; all cancelled → no card, old cards closed', async () => {
  const rec = (n: number) => `recQ${String(n).padStart(13, '0')}`;
  const queue = [
    { id: rec(1), fields: { [SQ.name]: 'Replace Domain — a@gone.info', [SQ.action]: 'Replace Domain', [SQ.status]: 'Pending Review', [SQ.score]: 0 } },
    { id: rec(2), fields: { [SQ.name]: 'Replace Domain — b@gone.info', [SQ.action]: 'Replace Domain', [SQ.status]: 'Pending Review', [SQ.score]: 0 } },
  ];
  const domains = [{ id: 'recDOM0000000001', fields: { [DM.name]: 'gone.info', [DM.purchaseStatus]: 'Cancelled' } }, { id: 'recDOM0000000002', fields: { [DM.name]: 'live.com', [DM.purchaseStatus]: 'Provisioned' } }];
  const decisions: { id: string; fields: Record<string, unknown> }[] = [
    { id: 'recD000000000001', fields: { [DF.title]: 'Replace gone.info? (a@gone.info failed its retest at 0%)', [DF.status]: 'Waiting', [DF.action]: 'Approve Purchase', [DF.actionInput]: JSON.stringify({ queueRecordId: rec(1) }) } },
  ];
  let made = 0;
  const at: any = {
    list: async (t: string) => t === QUEUE ? queue : t === DOMAINS ? domains : decisions.filter((d) => ['Waiting', 'New'].includes(String(d.fields[DF.status])) && d.fields[DF.action] === 'Approve Purchase'),
    create: async () => { made++; return 'recX'; },
    update: async (_t: string, id: string, f: Record<string, unknown>) => { Object.assign(decisions.find((d) => d.id === id)!.fields, f); },
  };
  const x = await syncReplaceCard(at, null);
  assert.equal(x.domains, 0); assert.equal(x.notOwned, 1); assert.equal(made, 0, 'no purchase card');
  assert.equal(decisions[0].fields[DF.status], 'Done');
  assert.match(String(decisions[0].fields[DF.result]), /nothing to buy/);
  // A live domain still gets its card.
  queue.push({ id: rec(3), fields: { [SQ.name]: 'Replace Domain — c@live.com', [SQ.action]: 'Replace Domain', [SQ.status]: 'Pending Review', [SQ.score]: 10 } });
  const y = await syncReplaceCard(at, null);
  assert.equal(y.domains, 1); assert.equal(made, 1);
});

test('syncCancelledInboxes: inboxes on a cancelled domain become Status Cancelled; ones in a campaign are listed', async () => {
  const accounts = [
    { id: 'recA1', fields: { [EA.email]: 'a@gone.info', [EA.status]: 'Spam', [EA.campaigns]: ['recC1'] } },
    { id: 'recA2', fields: { [EA.email]: 'b@gone.info', [EA.status]: 'At Risk' } },
    { id: 'recA3', fields: { [EA.email]: 'c@live.com', [EA.status]: 'Healthy' } },
  ];
  const domains = [{ id: 'recD1', fields: { [DM.name]: 'gone.info', [DM.purchaseStatus]: 'Cancelled' } }];
  const queue = [
    { id: 'recQ1', fields: { [SQ.name]: 'Replace Domain — a@gone.info', [SQ.status]: 'Pending Review' } },
    { id: 'recQ2', fields: { [SQ.name]: 'Replace Domain — c@live.com', [SQ.status]: 'Pending Review' } },
  ];
  const at: any = { list: async (t: string) => t === DOMAINS ? domains : t === ACCOUNTS ? accounts : t === QUEUE ? queue : [], update: async (t: string, id: string, f: Record<string, unknown>) => { Object.assign((t === QUEUE ? queue : accounts).find((a) => a.id === id)!.fields, f); } };
  const dry = await syncCancelledInboxes(at, { dryRun: true });
  assert.deepEqual(dry.queueClosed, ['Replace Domain — a@gone.info']); assert.equal(queue[0].fields[SQ.status], 'Pending Review');
  assert.equal(dry.marked.length, 2); assert.equal(accounts[0].fields[EA.status], 'Spam', 'dry run writes nothing');
  const r = await syncCancelledInboxes(at);
  assert.deepEqual(r.marked, ['a@gone.info', 'b@gone.info']); assert.deepEqual(r.inCampaigns, ['a@gone.info']);
  assert.equal(accounts[0].fields[EA.status], 'Cancelled'); assert.equal(accounts[2].fields[EA.status], 'Healthy');
  assert.equal(queue[0].fields[SQ.status], 'Rejected', 'the replace row of a cancelled domain is closed');
  assert.equal(queue[1].fields[SQ.status], 'Pending Review', 'a domain we own is left alone');
});

// Alex 2026-12-06: lines name the client workspace; a domain in a workspace not sending is marked (not hidden), listed last; Alex decides.
test('syncReplaceCard: names the workspace; a not-sending workspace is marked and listed last', async () => {
  const rec = (n: number) => `recQ${String(n).padStart(13, '0')}`;
  const queue = [
    { id: rec(1), fields: { [SQ.name]: 'Replace Domain — a@free.com', [SQ.action]: 'Replace Domain', [SQ.status]: 'Pending Review', [SQ.score]: 10, [SQ.account]: ['recACCFREE000001'] } },
    { id: rec(2), fields: { [SQ.name]: 'Replace Domain — b@client.com', [SQ.action]: 'Replace Domain', [SQ.status]: 'Pending Review', [SQ.score]: 20, [SQ.account]: ['recACCCLNT000001'] } },
  ];
  const accounts = [{ id: 'recACCFREE000001', fields: { [EA.workspaceId]: 41 } }, { id: 'recACCCLNT000001', fields: { [EA.workspaceId]: 7 } }];
  const wsRows = [{ id: 'recW41', fields: { [WSF.name]: 'Dulcy Free Campaigns', [WSF.wsId]: 41 } }, { id: 'recW7', fields: { [WSF.name]: 'Acme Client', [WSF.wsId]: 7 } }];
  const decisions: { id: string; fields: Record<string, unknown> }[] = [];
  const at: any = {
    list: async (t: string) => t === QUEUE ? queue : t === DOMAINS ? [] : t === ACCOUNTS ? accounts : t === WS_T ? wsRows : decisions.filter((d) => d.fields[DF.action] === 'Approve Purchase'),
    create: async (_t: string, f: Record<string, unknown>) => { decisions.push({ id: 'recNEW0000000001', fields: f }); return 'recNEW0000000001'; },
    update: async (_t: string, id: string, f: Record<string, unknown>) => { Object.assign(decisions.find((d) => d.id === id)!.fields, f); },
  };
  const x = await syncReplaceCard(at, null, { sending: async () => new Set([7]) });
  assert.equal(x.domains, 2, 'nothing is hidden');
  assert.deepEqual(x.held, [{ domain: 'free.com', workspace: 'Dulcy Free Campaigns' }]);
  const issue = String(decisions[0].fields[DF.issue]).split('\n');
  assert.equal(issue[1], '✓ client.com: 20% (Acme Client)', 'sending workspace first');
  assert.equal(issue[2], '✓ free.com: 10% (Dulcy Free Campaigns, not sending now)', 'not-sending last, marked');
  assert.match(String(decisions[0].fields[DF.fix]), /1 domain is in a workspace not sending now/);
  // "1" = the sending one only.
  await syncReplaceCard(at, null, { count: 1, sending: async () => new Set([7]) });
  assert.match(String(decisions[0].fields[DF.issue]), /· free\.com/);
});
