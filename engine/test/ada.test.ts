// Ada's morning brief: exact counts from fixed data; one post per weekday, none at weekends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeBrief, type BriefData } from '../src/agents/ada.js';
import { adaTick } from '../src/scheduler.js';
import { loadConfig } from '../src/config.js';

const now = new Date('2026-11-25T13:00:00Z'); // Wed 8:00 AM ET
const h = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();
function data(over: Partial<BriefData> = {}): BriefData {
  return {
    now, clientName: (ws) => ({ '66': 'Twenty West', '2': 'Dulcy' } as Record<string, string>)[ws] ?? `workspace ${ws}`, purchases: 1,
    decisions: [
      { title: 'Reply to Jane at Acme', agent: 'Echo', created: h(30) },
      { title: 'Follow-up 1 to Bob at Beta', agent: 'Echo', created: h(5) },
      { title: 'Bounce 5.2% on TW Food: Spam problem: our sending domains', agent: 'Atlas', created: h(2) },
    ],
    replies: [
      { ws: '66', status: 'Interested', state: 'Needs Approval', sentAt: '', repliedAt: h(3), bookedAt: '' },
      { ws: '66', status: 'Meeting Request', state: '', sentAt: h(2), repliedAt: h(10), bookedAt: h(1) },
      { ws: '2', status: 'Not Interested', state: '', sentAt: '', repliedAt: h(4), bookedAt: '' },
      { ws: '2', status: 'Interested', state: '', sentAt: '', repliedAt: h(50), bookedAt: '' },
    ],
    campaigns: [
      { name: 'TW Food Direct', client: 'Twenty West', bounce: 5.2, progress: 0.8, status: 'Active', changed: h(100) },
      { name: 'Dulcy Robotics', client: 'Dulcy', bounce: 3.1, progress: 0.4, status: 'Active', changed: h(100) },
      { name: 'Old one', client: 'Dulcy', bounce: 6, progress: 1, status: 'Paused', changed: h(6) },
    ],
    accounts: [{ stage: 'Resting 7 Days' }, { stage: 'Resting 7 Days' }, { stage: 'Replace Domain' }],
    activity: [{ agent: 'Atlas', type: 'Fixed', event: 'Account rested' }, { agent: 'Engine', type: 'Step done', event: 'Find contacts: done' }],
    ...over,
  };
}

// Round 7 (Alex 2026-12-10): a COO's report to the CEO: a bottom line, then one line per agent. No decision list
// (the Decisions tab has them), no emoji before an agent's name (it hid the face), Ledger says what the money is doing.
test('the brief (round 7): bottom line, then one line per agent; no decision list; Ledger reports money', () => {
  const atlas = { live: 24, groups: { well: 1, pace: 3, time: 15, look: 5 }, clients: 6, underCapacity: [{ client: 'Human Marketing', text: '69%' }, { client: 'The Marketing Cartel', text: '46%' }], toDo: ['Human Marketing: Fix X', 'Cartel: Launch Y'] };
  const text = writeBrief(data({ atlas, money: '$4,200 in the bank · $18,400 on cards, 2 maxed (Amex Gold, Chase Ink)', moneyHeadline: 'Money is tight: $4,200 in the bank, $3,100 due in the next 7 days (payroll 12/14), 2 cards maxed.',
    team: [{ agent: 'Riley', ok: false, line: '⚠️ n8n flow failed twice' }], agentWork: ['• Scout: Build Twenty West list (3 days late)'] }));
  assert.match(text, /^\*Good morning, Wednesday, Nov 25\*\n\*Bottom line\*\n24 campaigns live: 1 performing well, 5 need a look, 15 too early to judge; 2 of 6 clients under full capacity\. Last 24 h: 2 new interested replies, 1 meeting booked\. Money is tight: /);
  assert.doesNotMatch(text, /Waiting on you|Decide|purchase card|Auto-approved|⚠️|Josh/);
  assert.match(text, /\*Team update\*/);
  assert.match(text, /• Atlas: 5 need a look · 3 to watch · 1 performing well · 15 too early · under full capacity: Human Marketing 69%, The Marketing Cartel 46% · 2 clients need you \(Today → Campaigns\) · 1 paused in the last 24 h/);
  assert.match(text, /• Echo: 2 new interested \(Twenty West 2\) · 1 meeting booked \(Twenty West 1\) · 1 reply sent · 1 draft waiting/);
  assert.match(text, /• Riley: 2 inboxes resting · 1 to replace · problem: n8n flow failed twice/);
  assert.match(text, /• Ledger: \$4,200 in the bank · \$18,400 on cards, 2 maxed/);
  assert.match(text, /• Scout: 1 task late/);
  assert.match(text, /• Sienna: nothing to report/);
});

test('without Atlas numbers: campaigns sending, 97%+ sent is not sending; money not read is said, never 0', () => {
  const text = writeBrief(data({ campaigns: [{ name: 'Done-ish', client: 'Dulcy', bounce: 1, progress: 0.99, status: 'Active', changed: h(100) }] }));
  assert.match(text, /• Atlas: 0 campaigns sending/);
  assert.match(text, /• Ledger: money not read/);
});

test('timer: weekdays after the brief hour only (no database needed when it is off or a weekend)', async () => {
  const cfg = { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv) };
  assert.equal(await adaTick(null as any, { ...cfg, adaBriefOn: false }, now), 0, 'off by default');
  assert.equal(await adaTick(null as any, { ...cfg, adaBriefOn: true }, new Date('2026-11-28T15:00:00Z')), 0, 'Saturday');
  assert.equal(await adaTick(null as any, { ...cfg, adaBriefOn: true, adaBriefHour: 8 }, new Date('2026-11-25T11:00:00Z')), 0, 'before 8 AM ET');
});

test('brief names are short: clients and campaigns', async () => {
  const { shortClient, shortCampaign } = await import('../src/agents/ada.js');
  assert.equal(shortClient('Brilliant Jewelers / MJJ Inc. (MJJ Brilliant)'), 'MJJ Brilliant');
  assert.equal(shortClient('Twenty West Media (Internal)'), 'Twenty West');
  assert.equal(shortClient('GLOBALMEDIAGROUP LTD'), 'GMG / Scroll Stop');
  assert.equal(shortClient('COLLABOR TECHNOLOGIES LTD'), 'Collabor Technologies');
  assert.equal(shortClient('Human Marketing'), 'Human Marketing');
  assert.equal(shortCampaign('[Twenty West Media (Internal)] Food & Beverage Generic'), 'Food & Beverage Generic');
});
