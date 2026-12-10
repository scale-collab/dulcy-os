// Atlas's daily client report (Alex 2026-12-10: "what I need Atlas to do is to break it down by client, including
// Dulcy … are we sending at full volume? yes, no. How are the campaigns doing? … imagine what a real client success
// manager would give the owner"). Written every morning with Ada's brief, saved in HQ (Today shows it under
// Campaigns), Slack only while SLACK_REPORTS=on. Read only, plain code from the Campaigns data HQ already reads
// (no AI guesses). Like Alex's notepad: one block per client, its live campaigns, how each is doing, the next
// campaigns with "list done? copy done?", and the one thing to focus on today.
import type { Db } from '../db/pool.js';
import type { AirtableClient } from '../providers/airtable.js';
import { buildRows, clientIndex, containerIds, readCampaignsSource, type CampaignRow, type Step } from '../hq/campaigns.js';
import { agencyRate, campaignHow, type HowCampaign } from '../hq/today.js';
import { saveReport } from '../hq/reports.js';
import { shortCampaign, shortClient } from './ada.js';

export type Light = '🔴' | '🟡' | '🟢';
export interface ClientBlock { client: string; light: Light; lines: string[]; focus: string }
const FINISHING = 0.95;
const pct = (x: number) => `${Number.isInteger(x) ? x : x.toFixed(1)}%`;
const md = (d: string) => (/^\d{4}-\d{2}-\d{2}/.test(d) ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : d);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const nm = (r: { name: string }) => shortCampaign(r.name, 70);

/** "List ✓ · Copy: client review" for a campaign being built. Pure. */
export function buildLine(steps: Step[]): string {
  const one = (key: string, label: string) => {
    const s = steps.find((x) => x.key === key);
    if (!s) return `${label} ?`;
    return s.state === 'done' ? `${label} ✓` : s.state === 'bad' ? `${label} ✗ ${s.note || 'failed'}` : s.state === 'now' ? `${label}: ${s.note || 'in progress'}` : `${label}: not started`;
  };
  const launch = steps.find((x) => x.key === 'launch');
  return [one('list', 'List'), one('copy', 'Copy'), one('review', 'Client OK'), launch && launch.state !== 'todo' ? one('launch', 'Launch') : ''].filter(Boolean).join(' · ');
}

/** One client's block. Pure. */
export function clientBlock(client: string, rows: CampaignRow[], how: Map<string, HowCampaign>): ClientBlock {
  const skip = containerIds(rows);
  const live = rows.filter((r) => r.group === 'live' && !skip.has(r.id) && !r.test);
  const finishing = live.filter((r) => r.progress >= FINISHING);
  const sending = live.filter((r) => r.progress < FINISHING);
  const building = rows.filter((r) => r.group === 'building' && !r.old && !r.test);
  const h = (r: CampaignRow) => how.get(r.id);
  const lines: string[] = [];

  // Full volume: a sending campaign whose inboxes already have spare room (launch-next-by day reached) = not full.
  const spare = sending.filter((r) => r.launchBy.now);
  const known = sending.filter((r) => r.launchBy.date);
  const nextDay = known.filter((r) => !r.launchBy.now).map((r) => r.launchBy.date!).sort()[0];
  const full = !sending.length ? 'No: nothing sending new leads'
    : spare.length ? `No: inboxes have spare room since ${md(spare.map((r) => r.launchBy.date!).sort()[0])} (${nm(spare[0])}); launch the next campaign`
      : known.length ? `Yes${nextDay ? ` (until about ${md(nextDay)}: have the next campaign ready by then)` : ''}`
        : 'UNKNOWN (no daily limits or sequence length to judge from)';
  lines.push(`Live: ${plural(sending.length, 'campaign')} sending${finishing.length ? `, ${finishing.length} finishing (95%+, follow-ups only)` : ''} · Full volume: ${full}`);

  const bounce = sending.filter((r) => r.bounce > 4).sort((a, b) => b.bounce - a.bounce);
  const look = sending.filter((r) => h(r)?.how === 'look' && r.bounce <= 4);
  const well = sending.filter((r) => h(r)?.how === 'well');
  const pace = sending.filter((r) => h(r)?.how === 'pace');
  const early = sending.filter((r) => h(r)?.how === 'time');
  for (const r of bounce) lines.push(`🛑 ${nm(r)}: bounce ${pct(r.bounce)}, over 4%: pause and check`);
  for (const r of look) lines.push(`⚠️ ${nm(r)}: ${h(r)!.why}`);
  for (const r of well) lines.push(`✅ ${nm(r)}: ${h(r)!.why}`);
  for (const r of pace) lines.push(`➖ ${nm(r)}: on pace${h(r)!.why ? ` (${h(r)!.why})` : ''}`);
  if (early.length) lines.push(`⏳ Too early to judge (under 500 sent): ${early.map((r) => `${nm(r)} ${r.sent.toLocaleString('en-US')} sent`).join('; ')}`);
  if (finishing.length) lines.push(`🏁 Finishing: ${finishing.map((r) => `${nm(r)} (${r.interested} interested, ${r.booked} booked${r.bounce > 4 ? `, ${pct(r.bounce)} bounce` : ''})`).join('; ')}`);
  for (const r of building) lines.push(`🔨 Next up: ${nm(r)}: ${buildLine(r.steps)}`);
  const planNext = sending.filter((r) => r.progress >= 0.6 && !r.planned);

  // The one thing for today, most urgent first.
  const focus = !sending.length && !building.length ? 'No campaign sending and none being built: plan the next one now'
    : !sending.length ? `Nothing sending new leads: get ${nm(building[0])} launched`
      : bounce.length ? `Pause and check ${nm(bounce[0])} (${pct(bounce[0].bounce)} bounce)`
        : spare.length ? (building.length ? `Inboxes have spare room: finish and launch ${nm(building[0])}` : 'Inboxes have spare room: plan and launch the next campaign')
          : look.length ? `Look at ${nm(look[0])}: ${h(look[0])!.why}`
            : planNext.length && !building.length ? `${nm(planNext[0])} is ${Math.round(planNext[0].progress * 100)}% sent: plan the next campaign`
              : '';
  const light: Light = !sending.length || bounce.length ? '🔴' : spare.length || look.length || (planNext.length && !building.length) ? '🟡' : '🟢';
  return { client, light, lines, focus };
}

/** The whole report (Slack mrkdwn). Pure. */
export function writeClientReport(blocks: ClientBlock[], now: Date, extra: string[] = []): string {
  const day = now.toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'short', day: 'numeric' });
  const order: Record<Light, number> = { '🔴': 0, '🟡': 1, '🟢': 2 };
  const sorted = [...blocks].sort((a, b) => order[a.light] - order[b.light] || a.client.localeCompare(b.client));
  const out = [`*Atlas: client report, ${day}*`];
  const todo = sorted.filter((b) => b.focus);
  out.push(`*Focus today:* ${todo.length ? '' : 'nothing urgent: every client is sending at full volume and on pace'}`);
  todo.forEach((b, i) => out.push(`${i + 1}. ${b.light} ${b.client}: ${b.focus}`));
  for (const b of sorted) {
    out.push('', `*${b.light} ${b.client}*`);
    for (const l of b.lines) out.push(`• ${l}`);
  }
  if (extra.length) out.push('', '*Check in Airtable*', ...extra.map((x) => `• ${x}`));
  return out.join('\n');
}

/** Blocks for every active client (Dulcy included), from the Campaigns rows. Pure. */
export function clientBlocks(rows: CampaignRow[], activeClients: string[]): { blocks: ClientBlock[]; extra: string[] } {
  const rate = agencyRate(rows);
  const how = new Map(rows.filter((r) => r.group === 'live').map((r) => [r.id, campaignHow(r, rate)]));
  const blocks = activeClients.map((c) => clientBlock(shortClient(c), rows.filter((r) => r.client === c && r.clientActive !== false), how));
  const lost = rows.filter((r) => r.group === 'live' && r.clientActive === false && !containerIds(rows).has(r.id));
  const extra = lost.map((r) => `${nm(r)} is still Active for ${shortClient(r.client) || 'an inactive client'}: pause it or mark it Completed`);
  return { blocks, extra };
}

/** Read, write and save the report (HQ; Slack is the caller's choice). Returns the text. */
export async function atlasClientReport(db: Db, at: Pick<AirtableClient, 'list'>, now: Date, opts: { dryRun?: boolean; jobId?: number } = {}): Promise<string> {
  const src = await readCampaignsSource(at as any, db);
  const rows = buildRows(src, now.getTime());
  const refs = [...new Map([...clientIndex(src.ws).values()].filter((c) => c.active).map((c) => [c.key, c.name])).values()];
  const { blocks, extra } = clientBlocks(rows, refs);
  const text = writeClientReport(blocks, now, extra);
  const lines = text.split('\n');
  await saveReport(db, {
    agent: 'Atlas', kind: 'client_report', title: lines[0].replace(/\*/g, ''), body: lines.slice(1).join('\n'),
    summary: lines.slice(1, 4).join(' ').replace(/\*/g, '').slice(0, 180), dryRun: opts.dryRun, jobId: opts.jobId,
    dedupeKey: `atlas-clients:${opts.jobId ?? now.toISOString().slice(0, 10)}`,
  });
  return text;
}
