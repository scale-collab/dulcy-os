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

test('the brief: waiting decisions, overnight replies and meetings, campaign and account health, agents, top 3', () => {
  const b = writeBrief(data());
  assert.match(b, /\*Good morning, Wednesday, Nov 25\*/);
  assert.match(b, /\*Waiting on you:\* 1 decision \(1 bounce, 1 purchase card\)/, 'replies are not counted');
  assert.match(b, /Not counted: 2 replies \/ follow-ups on Echo's pile \(Josh works these\)/);
  assert.match(b, /2 new interested replies \(Twenty West 2\) · 1 meeting booked \(Twenty West 1\) · 1 reply sent · 1 draft waiting/);
  assert.match(b, /\*Campaigns:\* 2 sending new leads · 0 finishing/);
  assert.match(b, /• ⚠️ Over 4% bounce: Twenty West: TW Food Direct 5\.2%/);
  assert.match(b, /\*Accounts:\* 2 resting · 1 to replace · 1 purchase card waiting for your ✅ in Decisions/);
  for (const a of ['Atlas', 'Scout', 'Scribe', 'Echo', 'Riley', 'Cole', 'Ledger', 'Sienna']) assert.match(b, new RegExp(`• ${a}: `), `${a} listed`);
  assert.doesNotMatch(b, /more\b/, 'no "+N more" anywhere');
  assert.doesNotMatch(b, /Top \d for you:\*[^\n]*[Rr]epl/, 'Top list has no replies');
  assert.doesNotMatch(b, /@/, 'no email addresses');
});

// Round 6 (Alex 2026-11-28: "the brief got short"): the detail under each status line is back, and the
// later fixes at the bottom (agent work, Top 3 in Decisions, plain agent words, the scorecard) stay.
test('the brief keeps the detail: decisions by agent and oldest titles, which campaigns, accounts at zero, team check, what each agent did', () => {
  const b = writeBrief(data({
    team: [{ agent: 'Atlas', ok: true, line: '✓ ran fine (2 h ago)' }, { agent: 'Riley', ok: false, line: '⚠️ riley.collect failed 1 h ago: timeout' }],
    activity: [
      { agent: 'Atlas', type: 'Fixed', event: 'Account rested 7 days: a.io' }, { agent: 'Atlas', type: 'Step done', event: 'Account rested 7 days: b.io' },
      { agent: 'Atlas', type: 'Step done', event: 'Launch: done' }, { agent: 'Echo', type: 'Step failed', event: 'Draft reply: failed' },
    ],
    agentWork: ['Atlas: New campaign for Twenty West (2 d late)'],
    todo: ['Approve: Bounce fix on TW Food', 'Build: Cartel next campaign'],
  }));
  assert.ok(lines0(b).includes('1️⃣ Approve: Bounce fix on TW Food') && lines0(b).includes('2️⃣ Build: Cartel next campaign'), 'Top list comes from the to-do, one per line');
  const lines = b.split('\n');
  assert.ok(lines.includes('• By agent: Atlas 1'));
  assert.ok(lines.includes('• Atlas: Bounce 5.2% on TW Food: Spam problem: our sending domains (2 h)'));
  assert.match(b, /• 👀 Watch \(2\.5-4%\): Dulcy: Dulcy Robotics 3\.1%/);
  assert.match(b, /• ⏸ Paused in the last 24 h: Dulcy: Old one \(6% bounce\)/);
  assert.match(b, /• 📈 Past 60%, plan the next one: Twenty West: TW Food Direct 80%/);
  assert.match(b, /\*Team check:\* 1 agent with a problem/);
  assert.ok(lines.includes('• Riley: riley.collect failed 1 h ago: timeout'));
  assert.ok(lines.includes('• Atlas: ran fine (2 h ago)'));
  assert.match(b, /\*What the agents did \(last 24 h\):\* 4 things logged/);
  assert.ok(lines.includes('• Atlas: 2× Account rested 7 days · Launch: done'));
  assert.ok(lines.includes('• Echo: 1 reply and follow-up step (1 failed)'), 'Echo is one count line');
  assert.ok(lines.includes('• Scout: nothing logged'));
  // The bottom part from the later rounds is unchanged and still last.
  const work = lines.findIndex((l) => l.startsWith('*Agent work (late or stuck):*'));
  const top = lines.findIndex((l) => l.startsWith('*Top '));
  assert.ok(work > lines.findIndex((l) => l.startsWith('*What the agents did')) && top > work, 'agent work, then Top 3 at the bottom');
  const quiet = writeBrief(data({ accounts: [], purchases: 0 }));
  assert.match(quiet, /\*Accounts:\* none resting, none to replace/, 'accounts say so at zero');
});

const lines0 = (b: string) => b.split('\n');

test('a quiet morning says so; Friday adds the weekly scorecard', () => {
  const quiet = writeBrief(data({ decisions: [], replies: [], campaigns: [], accounts: [], activity: [], purchases: 0 }));
  assert.match(quiet, /\*Waiting on you:\* nothing/);
  assert.match(quiet, /bounce fine on all/);
  assert.match(quiet, /Nothing blocking/);
  const fri = writeBrief(data({ week: [{ client: 'Twenty West', interested: [12, 9], booked: [3, 1], sent: [20, 14] }] }));
  assert.match(fri, /Weekly scorecard \(last 7 days, last week = the 7 days before\)/);
  assert.match(fri, /Twenty West: 12 interested \(last week 9\), 3 booked \(last week 1\), 20 replies sent \(last week 14\)/);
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
