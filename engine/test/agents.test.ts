// Atlas (client health), Cole (sales-call reviews) and Sienna (content ideas + Friday scripts).
// Pure rules with fixed data, then each stage end to end against fake Airtable / Fathom / Claude / Slack.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { grade, writeHealth, gatherHealth, type Client } from '../src/agents/atlas.js';
import { parseMeeting, type FathomMeeting } from '../src/providers/fathom.js';
import { pacing, obviouslyInternal, writeReview, type ReviewT } from '../src/agents/cole.js';
import { nextFriday, slug, prepFormula, CONTENT, CF } from '../src/agents/sienna.js';
import { agentsTick } from '../src/scheduler.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;

// ---------- Atlas ----------
const client = (over: Partial<Client> = {}): Client => ({
  id: 'rec1', name: 'Acme', type: 'Paying Client', fee: 3000, months: 4, ltv: 12000, kpi: 8, healthField: '',
  interested7: 5, interestedPrev7: 4, interested30: 20, booked7: 3, bookedPrev7: 2, booked30: 9,
  campaigns: { active: 2, over4: 0, watch: 0, past60: 0, ending: 0 }, ...over,
});

test('Atlas grades: no campaign or far under KPI = red; the Twenty West case (many interested, few meetings) = red; healthy = green', () => {
  assert.deepEqual(grade(client()), { light: '🟢', reasons: [] });
  assert.equal(grade(client({ campaigns: { active: 0, over4: 0, watch: 0, past60: 0, ending: 0 } })).light, '🔴');
  assert.match(grade(client({ booked30: 3 })).reasons[0], /booked 3 in 30 days vs KPI 8/);
  const tw = grade(client({ interested30: 282, booked30: 20, kpi: 8 }));
  assert.equal(tw.light, '🔴');
  assert.match(tw.reasons.join(' '), /only 7% of 282 interested replies became meetings \(inbox follow-up problem\)/);
  const y = grade(client({ booked30: 6, campaigns: { active: 2, over4: 1, watch: 0, past60: 1, ending: 0 }, fee: undefined }));
  assert.equal(y.light, '🟡');
  assert.match(y.reasons.join(' · '), /booked 6 in 30 days vs KPI 8 · 1 campaign over 4% bounce · 1 campaign past 60%: plan the next one · monthly fee missing/);
});

test('Atlas report: book totals, one block per paying client (worst first), top 3', () => {
  const r = writeHealth({ now: new Date('2026-11-30T14:00:00Z'), clients: [
    client({ name: 'Healthy Co' }),
    client({ id: 'r2', name: 'Twenty West', fee: 2500, interested30: 282, booked30: 20, interested7: 60, interestedPrev7: 70 }),
    client({ id: 'r3', name: 'No Fee Co', fee: undefined, campaigns: { active: 1, over4: 0, watch: 0, past60: 1, ending: 0 } }),
    client({ id: 'r4', name: 'Dulcy Free Campaigns', type: 'Free / Trial', fee: 0 }),
  ] });
  assert.match(r, /\*Atlas: client health, week of Nov 30\*/);
  assert.match(r, /\*Book:\* 3 paying clients · MRR \$5,500 \(fee missing for 1\) · avg retainer \$2,750 · avg 4\.0 months in · avg LTV \$12,000/);
  assert.ok(r.indexOf('Twenty West') < r.indexOf('Healthy Co'), 'red first');
  assert.match(r, /🔴 \*Twenty West\* · \$2,500\/mo/);
  assert.match(r, /this week: 60 interested \(↓ from 70\)/);
  assert.match(r, /_Also running \(not billed\): Dulcy Free Campaigns/);
  assert.match(r, /1\. Twenty West: only 7% of 282 interested replies became meetings/);
  assert.match(r, /Plan the next campaign for No Fee Co/);
});

test('Atlas reads Airtable: counts interested / booked per workspace by date, campaigns by client link', async () => {
  const now = new Date('2026-11-30T14:00:00Z'); const d = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const at = { async list(table: string) {
    if (table === 'tblcjRBGJEWh5KgOt') return [{ id: 'recW', fields: { Name: 'Acme', 'Client Type': 'Paying Client', 'Monthly Fee': 3000, ID: 7, 'Calls Booked KPI (Client)': 8 } }, { id: 'recD', fields: { Name: 'Dulcy', 'Client Type': 'Internal', ID: 2 } }];
    if (table === 'tblAVAA6uBPaMj28P') return [{ id: 'c1', fields: { Client: ['recW'], 'Bounced %': 5, Progress: 70 } }, { id: 'c2', fields: { Client: ['recX'], Progress: 10 } }];
    return [
      { id: 'e1', fields: { 'Workspace ID (Bison)': 7, 'Lead Status': 'Interested', 'Latest Reply Time': d(2) } },
      { id: 'e2', fields: { 'Workspace ID (Bison)': 7, 'Lead Status': 'Interested', 'Latest Reply Time': d(10), 'Meeting Booked At': d(9) } },
      { id: 'e3', fields: { 'Workspace ID (Bison)': 7, 'Lead Status': 'Not Interested', 'Latest Reply Time': d(1) } },
      { id: 'e4', fields: { 'Workspace ID (Bison)': 9, 'Lead Status': 'Interested', 'Latest Reply Time': d(1) } },
      { id: 'e5', fields: { 'Workspace ID (Bison)': 7, 'Lead Status': 'Interested', 'Latest Reply Time': d(20), 'Date of Call Booked': d(3).slice(0, 10) } },
    ];
  } } as any;
  const h = await gatherHealth(at, now);
  assert.equal(h.clients.length, 1, 'internal Dulcy left out');
  const c = h.clients[0];
  assert.deepEqual([c.interested7, c.interestedPrev7, c.interested30, c.booked7, c.bookedPrev7, c.booked30], [1, 1, 3, 1, 1, 2], 'bookings come from Date of Call Booked too');
  assert.deepEqual(c.campaigns, { active: 1, over4: 1, watch: 0, past60: 1, ending: 0 });
});

// ---------- Cole ----------
const meeting = (title: string, lines: [string, string, string][], invitees = [{ name: 'Nick', email: 'nick@protekcnc.com', is_external: true }]): FathomMeeting => parseMeeting({
  recording_id: title.length, title, share_url: `https://fathom.video/share/${title.length}`, created_at: '2026-11-19T18:00:00Z',
  recorded_by: { name: 'Alexander Woung', email: 'alex@dulcy.io' }, calendar_invitees: invitees,
  transcript: lines.map(([s, t, text]) => ({ speaker: { display_name: s, matched_calendar_invitee_email: s === 'Alexander Woung' ? 'alex@dulcy.io' : '' }, timestamp: t, text })),
});

test('Cole measures pacing from the transcript; obvious internal calls are skipped', () => {
  const m = meeting('Nick Wendt and Alexander Woung', [
    ['Alexander Woung', '00:00:05', 'Thanks for jumping on. What made you book the call?'],
    ['Nick Wendt', '00:00:12', 'We need more machine shop customers, our referrals dried up this year'],
    ['Alexander Woung', '00:00:30', 'Got it. How many new customers a month do you need'],
    ['Alexander Woung', '00:00:40', 'and what does one customer bring you in a year?'],
    ['Nick Wendt', '00:41:00', 'Maybe four. About fifty thousand each.'],
  ]);
  const p = pacing(m);
  assert.equal(p.alexWords, 10 + 11 + 10);
  assert.equal(p.otherWords, 12 + 6);
  assert.equal(p.longestRunWords, 21); assert.equal(p.longestRunAt, '00:00:30');
  assert.equal(p.alexQuestions, 2); assert.equal(p.minutes, 41);
  assert.ok(!obviouslyInternal(m));
  assert.ok(obviouslyInternal(meeting('Inbox & Reply Operations Weekly', [], [{ name: 'Josh', email: 'joshua@dulcy.io', is_external: false }])));
  assert.ok(obviouslyInternal(meeting('Sync', [], [{ name: 'Josh', email: 'joshua@dulcy.io', is_external: false }])), 'no outside invitee');
});

const REVIEW: ReviewT = {
  score: 12, verdict: 'Good discovery, rushed the close.',
  stages: [{ stage: 'Frame and opener', score: 8, note: 'clear' }, { stage: 'Close and next step', score: 4, note: 'no date set' }],
  went_well: [{ t: '00:30', quote: 'what does one customer bring you', why: 'put a number on the pain' }],
  fix: [{ t: '38:10', said: 'sure, take your time', better: 'What do you need to think about?', why: 'isolates the real objection' }],
  objections: [{ objection: 'I need to think about it', how_handled: 'let it go', better: 'ask what specifically', handled_well: false }],
  missing_beliefs: ['trust'], next_step: 'none', deal_temperature: 'warm', drill: 'Practise the think-about-it loop 5 times.',
  follow_up_email: { subject: 'Next step for Protek', body: 'Nick, ...' },
};

test('Cole review message: score clamped to 10, pacing, low stages explained, fixes with better lines, draft separate', () => {
  const m = meeting('Nick Wendt and Alexander Woung', [['Alexander Woung', '00:00:05', 'Hi?'], ['Nick Wendt', '00:10:00', 'Hello']]);
  const out = writeReview(m, { kind: 'sales', prospect: 'Nick Wendt', company: 'Protek', call_type: 'discovery', reason: '' }, pacing(m), REVIEW);
  assert.match(out.main, /\*Cole: call review\* · Nick Wendt \(Protek\) · Nov 19 · discovery/);
  assert.match(out.main, /\*Score 10\/10\* · warm/);
  assert.match(out.main, /you talked 50%/);
  assert.match(out.main, /• Close and next step: no date set/);
  assert.doesNotMatch(out.main, /• Frame and opener/, 'only stages scored 6 or less get a note');
  assert.match(out.main, /\[38:10\] You said: "sure, take your time"\n\s+Say instead: "What do you need to think about\?"/);
  assert.match(out.main, /⚠️ "I need to think about it"/);
  assert.match(out.draft, /\*Subject:\* Next step for Protek/);
});

// ---------- Sienna ----------
test('Sienna: the coming Friday (ET) and stable idea keys', () => {
  assert.equal(nextFriday(new Date('2026-11-30T15:00:00Z')), '2026-12-04'); // Mon
  assert.equal(nextFriday(new Date('2026-12-03T15:00:00Z')), '2026-12-04'); // Thu
  assert.equal(nextFriday(new Date('2026-12-04T15:00:00Z')), '2026-12-11'); // Fri → next week
  assert.equal(slug('Cold Email in 2027: What Still Works?'), 'cold-email-in-2027-what-still-works');
});

test('timers: Atlas Monday after its hour; all off by default', async () => {
  const cfg = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv);
  assert.equal(await agentsTick(null as any, cfg, new Date('2026-11-30T15:00:00Z')), 0, 'all off');
  assert.equal(await agentsTick(null as any, { ...cfg, atlasOn: true }, new Date('2026-12-01T15:00:00Z')), 0, 'Tuesday: nothing');
  assert.equal(await agentsTick(null as any, { ...cfg, coleOn: true }, new Date('2026-12-01T15:00:00Z')), 0, 'Cole needs a Fathom key');
});

/** A Claude answer as the streamed events the SDK reads (big answers and research are streamed, 2026-12-05). */
function sse(msg: any): string {
  const ev = (type: string, data: any) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return ev('message_start', { message: { ...msg, content: [], stop_reason: null } })
    + msg.content.map((b: any, index: number) => ev('content_block_start', { index, content_block: { type: 'text', text: '' } })
      + ev('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } }) + ev('content_block_stop', { index })).join('')
    + ev('message_delta', { delta: { stop_reason: msg.stop_reason, stop_details: null }, usage: { output_tokens: 1 } }) + ev('message_stop', {});
}
// ---------- End to end ----------
let db: Db, server: http.Server, base = '';
let tables: Record<string, Record<string, Record<string, unknown>>> = {};
let claudeAnswers: unknown[] = []; let claudeCalls: any[] = []; let posts: { channel: string; text: string; thread?: string }[] = [];
let fathomItems: any[] = [];
before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const u = new URL(req.url ?? '/', 'http://x');
      if (u.pathname.startsWith('/f/meetings')) return res.end(JSON.stringify({ items: fathomItems, next_cursor: null }));
      if (u.pathname.startsWith('/c/')) {
        const body = JSON.parse(raw); claudeCalls.push(body);
        const isResearch = (body.tools ?? []).some((t: any) => /web_search/.test(t.type));
        const content = isResearch ? [{ type: 'text', text: 'Agency owners keep asking about cold email deliverability in 2027. https://youtube.com/watch?v=abc 120k views.' }] : [{ type: 'text', text: JSON.stringify(claudeAnswers.shift()) }];
        const msg = { id: 'msg', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: 1, output_tokens: 1 } };
        if (body.stream) { res.setHeader('content-type', 'text/event-stream'); return res.end(sse(msg)); }
        return res.end(JSON.stringify(msg));
      }
      if (u.pathname.startsWith('/s/chat.postMessage')) { const b = JSON.parse(raw); posts.push({ channel: b.channel, text: b.text, thread: b.thread_ts }); return res.end(JSON.stringify({ ok: true, channel: 'D1', ts: `${posts.length}.0` })); }
      if (u.pathname.startsWith('/a/')) {
        const table = u.pathname.split('/')[4]; const rows = (tables[table] ??= {});
        if (req.method === 'GET') {
          const f = u.searchParams.get('filterByFormula') ?? '';
          let list = Object.entries(rows);
          if (table === CONTENT && /Record This Week/.test(f)) list = list.filter(([, r]) => r[CF.recordThisWeek] && !r[CF.script]);
          if (table === CONTENT && /Idea Source Key/.test(f)) list = list.filter(([, r]) => String(r[CF.ideaKey] ?? '').startsWith('sienna:'));
          if (table === CONTENT && /YouTube Transcript/.test(f)) list = list.filter(([, r]) => r[CF.transcript]);
          const one = f.match(/RECORD_ID\(\)='(rec[A-Za-z0-9]{14})'/); if (one) list = list.filter(([k]) => k === one[1]);
          return res.end(JSON.stringify({ records: list.map(([id, fields]) => ({ id, fields })) }));
        }
        const b = JSON.parse(raw || '{}');
        return res.end(JSON.stringify({ records: (b.records ?? []).map((r: any) => {
          if (req.method === 'PATCH') { Object.assign((rows[r.id] ??= {}), r.fields); return r; }
          const id = `recNew${String(Object.keys(rows).length).padStart(11, '0')}`; rows[id] = { ...r.fields }; return { id, fields: r.fields };
        }) }));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { server.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  tables = {}; claudeAnswers = []; claudeCalls = []; posts = []; fathomItems = [];
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, cole_reviews RESTART IDENTITY CASCADE');
});
function cfg(stage: string): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    dryRun: false, liveStages: [stage], knowledgeDir: REPO, anthropicApiKey: 'sk-test', anthropicBaseUrl: `${base}/c`, sourceFeedsBaseUrl: `${base}/feeds`, slackBotToken: 'xoxb', slackBaseUrl: `${base}/s`, slackReportsOn: true,
    airtableApiKey: 'at', airtableBaseUrl: `${base}/a`, fathomApiKey: 'fk', fathomBaseUrl: `${base}/f` };
}
async function run(kind: string, recordId = kind.replace('.', '-'), input: Record<string, unknown> = {}) {
  const c = cfg(kind);
  const q = await enqueue(db, { kind, recordId, input, dryRun: false, maxAttempts: 2, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, c); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}

test('Cole end to end: internal call skipped without Claude, sales call reviewed once, draft posted in the thread', { skip }, async () => {
  const line = (s: string, t: string, text: string) => ({ speaker: { display_name: s, matched_calendar_invitee_email: s === 'Alexander Woung' ? 'alex@dulcy.io' : '' }, timestamp: t, text });
  const lines = Array.from({ length: 12 }, (_, i) => line(i % 2 ? 'Nick Wendt' : 'Alexander Woung', `00:0${Math.floor(i / 2)}:00`, i % 2 ? 'We need more customers' : 'What is the goal?'));
  fathomItems = [
    { recording_id: 1, title: 'Inbox & Reply Operations Weekly', created_at: new Date().toISOString(), recorded_by: { name: 'Alexander Woung', email: 'alex@dulcy.io' }, calendar_invitees: [{ name: 'Josh', email: 'joshua@dulcy.io', is_external: false }], transcript: lines },
    { recording_id: 2, title: 'Nick Wendt and Alexander Woung', share_url: 'https://fathom.video/share/2', created_at: new Date().toISOString(), recorded_by: { name: 'Alexander Woung', email: 'alex@dulcy.io' }, calendar_invitees: [{ name: 'Nick', email: 'nick@protekcnc.com', is_external: true }], transcript: lines },
  ];
  claudeAnswers = [{ kind: 'sales', prospect: 'Nick Wendt', company: 'Protek', call_type: 'discovery', reason: 'prospect call' }, REVIEW];
  const j = await run('cole.review');
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.match(String(j.job.result.message), /1 sales call reviewed/);
  assert.equal(claudeCalls.length, 2, 'classify + review; the internal call never reached Claude');
  assert.equal(posts.length, 2);
  assert.match(posts[0].text, /Cole: call review/);
  assert.equal(posts[1].thread, '1.0', 'draft goes in the thread');
  assert.match(posts[1].text, /Follow-up draft \(not sent; ask Cole in HQ to send it/);
  const again = await run('cole.review');
  assert.match(String(again.job.result.message), /none new to review/);
  assert.equal(claudeCalls.length, 2);
});

test('Sienna end to end: Monday research → ideas in Content Center (Review); Thursday scripts for ticked ideas', { skip }, async () => {
  tables[CONTENT] = { recOld000000000001: { [CF.title]: 'Old idea' } };
  tables['tblbG7YbCpi84tQYM'] = { recS00000000000001: { Channel: 'Alex Woung', 'Videos Per Week': 1, Enabled: true } };
  claudeAnswers = [{ ideas: [
    { title: 'Cold Email Deliverability in 2027', angle: 'what we changed', hook: 'Half your emails land in spam.', why_now: 'Gmail rules', evidence: [{ url: 'https://youtube.com/watch?v=abc', signal: '120k views' }], pillar: 'cold outbound', type: 'Education', score: 91 },
    { title: 'Old idea', angle: '', hook: '', why_now: '', evidence: [], pillar: 'founder lessons', type: 'Value', score: 50 },
  ] }];
  const j = await run('sienna.ideas');
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.ok(claudeCalls[0].tools.some((t: any) => t.type === 'web_search_20260209'), 'research uses web search');
  assert.equal(claudeCalls[1].tools, undefined, 'the JSON answer is a separate request without tools');
  assert.equal(claudeCalls[1].output_config.effort, 'medium', 'ideas think less (Alex 2026-12-05)');
  assert.match(JSON.stringify(claudeCalls[1].messages), /Alex's past uploads/);
  assert.match(JSON.stringify(claudeCalls.at(-1).messages), /This run so far/, 'short by 2: one refill round, told what was kept and dropped (2026-12-06)');
  const added = Object.values(tables[CONTENT]).filter((r) => r[CF.source] === 'Generated Idea');
  assert.equal(added.length, 1, 'the duplicate of an existing title is skipped');
  assert.equal(added[0][CF.status], 'Review'); assert.equal(added[0][CF.ideaScore], 91); assert.match(String(added[0][CF.ideaKey]), /^sienna:\d{4}-\d{2}-\d{2}:cold-email-deliverability-in-2027$/);
  assert.match(posts[0].text, /Sienna: 1 video ideas/);
  // Alex ticks it; Thursday prep writes the script.
  const id = Object.entries(tables[CONTENT]).find(([, r]) => r[CF.source] === 'Generated Idea')![0];
  tables[CONTENT][id][CF.recordThisWeek] = true;
  claudeAnswers = [{ title_options: ['A', 'B', 'C'], hook_options: ['h1'], script: 'Line one.\nLine two.', thumbnail: 'Inbox vs spam', gamma_outline: '1. Intro', description: 'desc', facts_to_check: ['the 50% number'] }];
  const p = await run('sienna.prep');
  assert.equal(p.job.status, 'succeeded', p.job.error ?? '');
  assert.equal(tables[CONTENT][id][CF.script], 'Line one.\nLine two.');
  assert.equal(tables[CONTENT][id][CF.stage], 'Script');
  assert.match(String(tables[CONTENT][id][CF.notes]), /Check before recording\*\*\n- the 50% number/);
  assert.match(posts.at(-1)!.text, /Friday is ready/);
  // Alex 2026-12-04: HQ's Generate script = sienna.prep with the video's record id: that one video only, Script Skipped
  // cleared, no Slack post; a video that already has a script is left alone (no Claude call).
  const other = 'recVIDEO000000001';
  tables[CONTENT][other] = { [CF.title]: 'Skipped once', [CF.scriptSkipped]: true };
  const untouched = Object.keys(tables[CONTENT]).filter((k) => k !== other && !tables[CONTENT][k][CF.script]);
  claudeAnswers = [{ title_options: ['A'], hook_options: ['h'], script: 'One video.', thumbnail: 't', gamma_outline: '1.', description: 'd', facts_to_check: [] }];
  const postsBefore = posts.length;
  const one = await run('sienna.prep', other);
  assert.equal(one.job.status, 'succeeded', one.job.error ?? '');
  assert.equal(tables[CONTENT][other][CF.script], 'One video.');
  assert.equal(tables[CONTENT][other][CF.scriptSkipped], false, 'Generate after Skip clears the skip');
  assert.ok(untouched.every((k) => !tables[CONTENT][k][CF.script]), 'only the video pressed');
  assert.equal(posts.length, postsBefore, 'no Slack post per press');
  const again = await run('sienna.prep', id);
  assert.equal(again.job.status, 'succeeded');
  assert.equal(tables[CONTENT][id][CF.script], 'Line one.\nLine two.', 'an existing script is kept');
  // Regenerate script (HQ, input.regenerate): a fresh script over the old one, the stage is left as it is.
  tables[CONTENT][other][CF.stage] = 'Recorded';
  claudeAnswers = [{ title_options: ['B'], hook_options: ['h'], script: 'Fresh take.', thumbnail: 't', gamma_outline: '1.', description: 'd', facts_to_check: [] }];
  const re = await run('sienna.prep', other, { regenerate: true });
  assert.equal(re.job.status, 'succeeded', re.job.error ?? '');
  assert.equal(tables[CONTENT][other][CF.script], 'Fresh take.');
  assert.equal(tables[CONTENT][other][CF.stage], 'Recorded', 'a regenerate does not move the video back');
});

test('Sienna writes scripts for ideas approved in the Content Center with a recording date soon (not only the old tick)', () => {
  const f = prepFormula();
  assert.match(f, /\{Idea Decision\}='Approved'/);
  assert.match(f, /\{Recording Date\}/);
  assert.match(f, /LAST_MODIFIED_TIME\(\{Idea Decision\}\)/, 'only ideas approved recently');
  assert.match(f, /\{Record This Week\}/);
  assert.match(f, /\{Script\}=''/);
  assert.match(f, /SET_TIMEZONE\(NOW\(\),'America\/New_York'\)/, 'today in New York, not UTC');
  assert.doesNotMatch(f, /TODAY\(\)/);
});

test('Sienna idea quota: the week\'s videos plus a handful more (main 2 → 4, Raw 5 → 8)', async () => {
  const { ideaQuota } = await import('../src/agents/sienna.js');
  assert.equal(ideaQuota(2), 4);
  assert.equal(ideaQuota(4), 6);
  assert.equal(ideaQuota(1), 3);
  assert.equal(ideaQuota(1, 'Alex Woung'), 4, 'main: never fewer than 4');
  assert.equal(ideaQuota(2, 'Alex Woung Raw'), 6, 'Raw: never fewer than 6');
  assert.equal(ideaQuota(5, 'Alex Woung Raw'), 7, 'more videos still means more ideas');
  const { scaledQuota } = await import('../src/agents/sienna.js');
  assert.deepEqual(scaledQuota({ 'Alex Woung': 4, 'Alex Woung Raw': 8 }, 24), { 'Alex Woung': 8, 'Alex Woung Raw': 16 });
  assert.deepEqual(scaledQuota({ 'Alex Woung': 4, 'Alex Woung Raw': 8 }, 0), { 'Alex Woung': 4, 'Alex Woung Raw': 8 });
});

test('Sienna ideas (2026-12-04): creator, community, official and Dulcy sources only; vendor blogs dropped', async () => {
  const { evidenceOk, ideaReasonText, researchSystem, ideasAsk, CONTENT_CREATORS } = await import('../src/agents/sienna.js');
  for (const u of ['https://www.youtube.com/watch?v=abc', 'https://youtu.be/abc', 'https://www.reddit.com/r/coldemail/comments/x', 'https://x.com/MitchellKeller_/status/1', 'https://www.linkedin.com/posts/x', 'https://support.google.com/a/answer/81126', 'dulcy:prospect-reply', 'dulcy:sales-call']) assert.ok(evidenceOk(u), u);
  for (const u of ['https://manypi.com/blog/cold-email', 'https://www.instantly.ai/blog/x', 'https://evil.com/youtube.com', 'not a url', 'dulcy:anything']) assert.ok(!evidenceOk(u), u);
  const r = ideaReasonText('People ask it.', ['"yes, send it"'], [{ url: 'https://youtu.be/a', signal: '40k views' }]);
  assert.equal(r, 'People ask it.\n\nReal Dulcy examples:\n- "yes, send it"\n\nEvidence:\n- https://youtu.be/a: 40k views');
  assert.match(researchSystem(), /Mitchell Keller/);
  assert.match(researchSystem(), /NOT demand/);
  assert.ok(CONTENT_CREATORS.some((c) => /Nowoslawski/.test(c)) && CONTENT_CREATORS.some((c) => /GrowthFlare/.test(c)));
  const ask = ideasAsk({ 'Alex Woung': 4, 'Alex Woung Raw': 8 });
  assert.match(ask, /AI system and agency operations behind Dulcy/);
  assert.match(ask, /not cold-email-centric/i);
  assert.match(ask, /move to the main channel/);
  assert.match(ask, /Never write "\[ALEX/);
  // Alex 2026-12-06: high level. What's hot now, our own version with real resources, a title people click.
  assert.match(ask, /1\. What's hot right now/); assert.match(ask, /2\. Our own version/); assert.match(ask, /3\. A title people click/);
  assert.match(ask, /never one small tip or one setting/);
  assert.match(ask, /never an invented result/);
  assert.doesNotMatch(ask, /not "What I'd\.\.\." or "How I'd\.\.\."/, 'the old plain-title rule is gone');
  assert.doesNotMatch(ask, /make more videos like them/, 'own uploads are no longer the title style to copy');
  assert.match(ask, /3 Beginner : 2 Intermediate : 1 Expert/);
  assert.match(ask, /Inspired by, never copied/);
  assert.match(ask, /No AI slop/); assert.match(ask, /0\.02% to 0\.01%/);
  assert.match(ask, /under 1,000 views/);
  assert.doesNotMatch(ask, /Every Alex Woung \(main\) idea shows at least one real Dulcy example/);
});

test('Sienna: replies and call questions are anonymized (no name, company, email, phone, link or signature)', async () => {
  const { anonymizeReply, callQuestionsOf } = await import('../src/agents/sienna.js');
  const t = anonymizeReply('Hi Alex, yes send it over to jane@acme.com or call +1 (415) 555-0199. Acme Corp is interested.\n\nThanks,\nJane Doe\nCEO, Acme Corp', 'Jane Doe', 'Acme Corp');
  assert.equal(t, 'Hi [name], yes send it over to [email] or call [phone]. [company] is interested.');
  const qs = callQuestionsOf([{ id: '1', title: 'Call', url: '', createdAt: '', recordedBy: 'Alex Woung', recordedByEmail: 'alex@dulcy.io', summary: '',
    invitees: [{ name: 'Bob Stone', email: 'bob@client.com', external: true }],
    transcript: [{ speaker: 'Alex Woung', email: 'alex@dulcy.io', text: 'How many inboxes do you run today?', t: '' },
      { speaker: 'Bob Stone', email: 'bob@client.com', text: 'Bob here, how long until the domains are warm enough to send?', t: '' },
      { speaker: 'Bob Stone', email: 'bob@client.com', text: 'Okay?', t: '' }] }]);
  assert.deepEqual(qs, ['[name] here, how long until the domains are warm enough to send?']);
});

test('Agency Ignition (Discord): questions from the last 7 days, anonymous, bots and small talk dropped', async () => {
  const { communityQuestions } = await import('../src/providers/discord.js');
  const now = new Date('2026-11-27T12:00:00Z');
  const msgs = [
    { id: '1', content: 'How do you guys warm up new domains before the first campaign? <@123456> any tips', timestamp: '2026-11-26T10:00:00Z' },
    { id: '2', content: 'gm', timestamp: '2026-11-26T10:00:00Z' },
    { id: '3', content: 'What is the best way to price a pay per meeting deal? see https://x.com/a', timestamp: '2026-11-25T10:00:00Z' },
    { id: '4', content: 'How do I scale past 3 clients without hiring?', timestamp: '2026-11-10T10:00:00Z' },
    { id: '5', content: 'Reminder: call is at 3pm, anyone joining?', timestamp: '2026-11-26T10:00:00Z', author: { bot: true } },
  ];
  const q = communityQuestions(msgs as any, now);
  assert.equal(q.length, 2);
  assert.match(q[0], /@someone/);
  assert.match(q[1], /\[link\]/);
});

test('Sienna prep has no timer (Alex 2026-12-04: "it shouldnt be timed"): only HQ\'s Generate script starts it', { skip }, async () => {
  const cfg = { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), siennaOn: true };
  await db.query(`DELETE FROM jobs WHERE kind='sienna.prep'`);
  await agentsTick(db, cfg, new Date('2026-12-01T15:10:00Z'));
  await agentsTick(db, cfg, new Date('2026-12-01T15:40:00Z'));
  const r = await db.query(`SELECT request_id FROM jobs WHERE kind='sienna.prep' ORDER BY id`);
  assert.equal(r.rows.length, 0, 'no sienna.prep job from the scheduler');
});

test('Agency Ignition: the bot reads every text channel it can see; a channel it cannot read is skipped', async () => {
  const { createDiscordClient } = await import('../src/providers/discord.js');
  const routes: Record<string, [number, unknown]> = {
    '/users/@me/guilds': [200, [{ id: '1' }]],
    '/guilds/1/channels': [200, [{ id: '10', type: 0 }, { id: '11', type: 2 }, { id: '12', type: 5 }, { id: '13', type: 4 }, { id: '14', type: 0 }]],
    '/channels/14/messages?limit=100': [403, {}],
    '/channels/10/messages?limit=100': [200, [{ id: 'm', content: 'How do you warm up domains?', timestamp: '2026-11-26T10:00:00Z' }]],
  };
  const fetchImpl = (async (url: string) => { const p = url.replace('https://discord.com/api/v10', ''); const [st, body] = routes[p] ?? [404, {}]; return new Response(JSON.stringify(body), { status: st }); }) as unknown as typeof fetch;
  const dc = createDiscordClient({ token: 't', fetchImpl });
  assert.deepEqual(await dc.allChannels(), ['10', '12', '14'], 'text + announcement channels only');
  assert.equal((await dc.recent('14')).length, 0, 'no access = skipped, not an error');
  assert.equal((await dc.recent('10')).length, 1);
});

test('Sienna ideas get enough output room for a big run (2026-12-05: 24 ideas ran out at 16k)', async () => {
  const { ideasMaxTokens } = await import('../src/agents/sienna.js');
  assert.equal(ideasMaxTokens(4), 32000, 'medium effort on simpler inputs (Alex 2026-12-05: thinking too much)');
  assert.equal(ideasMaxTokens(24), 48000, 'room for the spares on a big run');
  const { ideasAskCount } = await import('../src/agents/sienna.js');
  assert.equal(ideasAskCount(6), 12, '2026-12-06: 6 wanted, 6 spares (job 18430 kept 2 of 10)');
  assert.equal(ideasAskCount(2), 4, 'per channel: main 2 wanted → 4 asked');
  assert.equal(ideasAskCount(4), 8, 'per channel: Raw 4 wanted → 8 asked');
  const { levelTargets, pickIdeas } = await import('../src/agents/sienna.js');
  assert.deepEqual(levelTargets(6), { Beginner: 3, Intermediate: 2, Expert: 1 });
  assert.deepEqual(levelTargets(4), { Beginner: 2, Intermediate: 1, Expert: 1 });
  assert.deepEqual(levelTargets(2), { Beginner: 1, Intermediate: 1, Expert: 0 });
  // Job 18471: all Beginner. With spares of other levels, the mix wins; without, the best fill the rest.
  const c = (t: string, level: string) => ({ title: t, level });
  assert.deepEqual(pickIdeas([c('a', 'Beginner'), c('b', 'Beginner'), c('d', 'Beginner'), c('e', 'Intermediate'), c('f', 'Expert')], 4).map((x) => x.title), ['a', 'b', 'e', 'f']);
  assert.deepEqual(pickIdeas([c('a', 'Beginner'), c('b', 'Beginner'), c('d', 'Beginner')], 2).map((x) => x.title), ['a', 'b']);
  assert.deepEqual(pickIdeas([c('a', 'Beginner'), c('b', 'Beginner'), c('d', 'Beginner'), c('e', 'Beginner')], 4).map((x) => x.title), ['a', 'b', 'd', 'e']);
  assert.equal(ideasAskCount(24), 30);
});

test('Sienna drops weak ideas (Alex 2026-12-05: "the weak ones sucks")', async () => {
  const { WEAK_IDEA_RULES, Repeats } = await import('../src/agents/sienna.js');
  assert.match(WEAK_IDEA_RULES, /under 1,000 views/); assert.match(WEAK_IDEA_RULES, /generic AI housekeeping tip/); assert.match(WEAK_IDEA_RULES, /hiring, equity/); assert.match(WEAK_IDEA_RULES, /AI slop/); assert.match(WEAK_IDEA_RULES, /too narrow: one small tip or one setting/);
  assert.deepEqual(Repeats.parse({ repeats: [1] }), { repeats: [{ n: 1, old: '' }], weak: [] }, 'an older answer without "weak" still reads');
  assert.deepEqual(Repeats.parse({ repeats: [{ n: 2, old: 'Cold Email Subject Lines That Get Opened' }], weak: [{ n: 3, rule: 'AI slop' }] }).weak, [{ n: 3, rule: 'AI slop' }], 'each mark names its reason (job 18487)');
  const { REPEAT_RULES } = await import('../src/agents/sienna.js');
  assert.match(REPEAT_RULES, /NOT a repeat when it shares a subject/); assert.match(REPEAT_RULES, /When unsure, it is not a repeat/);
});

test('Past uploads: per channel, newest first, no duplicates', async () => {
  const { pastUploadLines } = await import('../src/agents/sienna.js');
  const s = pastUploadLines([{ title: 'Keep Your Free Outreach Offer Simple', channel: 'Alex Woung' }, { title: 'keep your free outreach offer simple', channel: 'Alex Woung' }, { title: "Why 'We Serve Everyone' Loses Clients", channel: 'Alex Woung Raw' }, { title: '', channel: 'Alex Woung' }]);
  assert.equal(s, "Alex Woung (1 uploads):\n- Keep Your Free Outreach Offer Simple\n\nAlex Woung Raw (1 uploads):\n- Why 'We Serve Everyone' Loses Clients");
});

test('Sienna scripts (Alex 2026-12-07): his voice + how the space talks, Dulcy facts, no obvious questions', async () => {
  const { SCRIPT_STYLE, DULCY_FACTS, Script } = await import('../src/agents/sienna.js');
  assert.match(SCRIPT_STYLE, /Alex first/); assert.match(SCRIPT_STYLE, /Nick Abraham/); assert.match(SCRIPT_STYLE, /not a word-for-word read/);
  assert.match(SCRIPT_STYLE, /worth recording/);
  assert.match(DULCY_FACTS, /never ask Alex to confirm/); assert.match(DULCY_FACTS, /main domain/); assert.match(DULCY_FACTS, /catch-all counts only when it comes back verified/);
  assert.match(DULCY_FACTS, /over 4% = the campaign pauses/);
  const base = { title_options: ['a'], hook_options: ['b'], script: 'c', thumbnail: 'd', gamma_outline: 'e', description: 'f' };
  assert.ok(Script.safeParse({ ...base, facts_to_check: [] }).success, 'no questions is fine');
  assert.ok(!Script.safeParse({ ...base, facts_to_check: ['1', '2', '3', '4'] }).success, 'at most 3 questions');
});
