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

test('the brief (round 6): every waiting decision listed, replies on the inbox pile, then a team update by agent', () => {
  const text = writeBrief(data({ team: [{ agent: 'Riley', ok: false, line: '⚠️ n8n flow failed twice' }], agentWork: ['• Scout: Build Twenty West list (3 days late)'] }));
  assert.match(text, /^\*Good morning, Wednesday, Nov 25\*/);
  assert.match(text, /\*Waiting on you:\* 1 decision \(1 bounce, 1 purchase card\)/);
  assert.match(text, /• Atlas: Bounce 5\.2% on TW Food/);
  assert.match(text, /• 2 replies and follow-ups on Echo's pile/);
  assert.doesNotMatch(text, /Not counted|Josh|more in Decisions|Top \d|\*Overnight|\*Campaigns:|\*Accounts:/);
  assert.match(text, /\*Team update\*/);
  assert.match(text, /• Atlas: 2 campaigns sending · 1 over 4% bounce · 1 past 60% \(next campaign due\) · 1 paused in the last 24 h · did: /);
  assert.match(text, /• Echo: 2 new interested \(Twenty West 2\) · 1 meeting booked \(Twenty West 1\) · 1 reply sent · 1 draft waiting/);
  assert.match(text, /• ⚠️ Riley: 2 inboxes resting · 1 to replace · problem: n8n flow failed twice/);
  assert.match(text, /• Ledger: 1 purchase card waiting for you/);
  assert.match(text, /• Scout: 1 task late/);
  assert.match(text, /• Sienna: nothing to report/);
});

test('every waiting decision is listed (no "13 more"); 97%+ sent is not sending', () => {
  const decisions = Array.from({ length: 12 }, (_, i) => ({ title: `Decide thing ${i + 1}`, agent: 'Atlas', created: h(i + 1) }));
  const text = writeBrief(data({ decisions, campaigns: [{ name: 'Done-ish', client: 'Dulcy', bounce: 1, progress: 0.99, status: 'Active', changed: h(100) }] }));
  for (let i = 1; i <= 12; i++) assert.match(text, new RegExp(`Decide thing ${i}\\b`));
  assert.match(text, /• Atlas: 0 campaigns sending/);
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
