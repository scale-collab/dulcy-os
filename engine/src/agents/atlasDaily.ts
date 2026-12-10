// Atlas's daily client report (Alex 2026-12-10: "what I need Atlas to do is to break it down by client, including
// Dulcy … are we sending at full volume? yes, no. How are the campaigns doing? … imagine what a real client success
// manager would give the owner"). Written every morning with Ada's brief, saved in HQ (Today shows it under
// Campaigns), Slack only while SLACK_REPORTS=on. Read only, plain code from the Campaigns data HQ already reads
// (no AI guesses). Like Alex's notepad: one block per client, its live campaigns, how each is doing, the next
// campaigns with "list done? copy done?", and the one thing to focus on today.
import type { Db } from '../db/pool.js';
import type { AirtableClient } from '../providers/airtable.js';
import { buildRows, CAMPAIGN_LIMITS, clientIndex, containerIds, readCampaignsSource, type CampaignRow, type Step } from '../hq/campaigns.js';
import { agencyRate, campaignGroups, campaignHow, type HowCampaign } from '../hq/today.js';
import { saveReport } from '../hq/reports.js';
import { sendingAccountsView } from '../hq/sendingAccounts.js';
import { numberEmoji, shortClient } from './ada.js';

export type Light = '🔴' | '🟡' | '🟢';
/** One campaign line for HQ's colored view (Alex 2026-12-10: "visually pleasing … like Campaigns … look at it and know what I need to do"). */
export interface ViewItem {
  tone: 'bad' | 'warn' | 'good' | 'plain' | 'early' | 'done' | 'ready' | 'failed' | 'building'; tag: string; name: string; detail: string; n: number;
  /** The targeting details under the name ("$5M-$30M Rev, 1,000+ Reviews, DiscoLike"); the record HQ opens on a tap. */
  sub?: string; id?: string;
}
export interface ClientView {
  client: string; light: 'red' | 'amber' | 'green'; focus: string; sending: number; finishing: number;
  full: { ok: boolean | null; text: string }; live: ViewItem[]; next: ViewItem[];
  /** "Atlas thinks" (Alex 2026-12-10: "what Atlas thinks, basically as a client success manager"): up to 3 plain-code notes. */
  thoughts?: string[];
  /** Round 6: sending capacity (used vs what the inboxes can send), why not full, when the next campaign is due; the client's live totals. */
  capacity?: { ok: boolean | null; text: string; why: string; due: string }; stats?: string;
}
export interface ClientBlock { client: string; light: Light; lines: string[]; focus: string; view: ClientView }
const FINISHING = 0.95;
/** Full capacity = 90%+ of the inboxes' daily volume in use; Dulcy's own campaigns are never "not at full capacity" (Alex 2026-12-10). */
export const FULL_AT = 0.9;
export const CAPACITY_EXEMPT = /^dulcy\b/i;
const pct = (x: number) => `${Number.isInteger(x) ? x : x.toFixed(1)}%`;
const md = (d: string) => (/^\d{4}-\d{2}-\d{2}/.test(d) ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : d);
const num = (x: number) => x.toLocaleString('en-US');

/**
 * A campaign's short name (Alex 2026-12-10: the report was "too hard to read"): no [CLIENT] prefix, only the part
 * before the first " - ", " — " or ", " (the targeting details stay in Campaign Center), and which half it is when
 * the campaign sends as Direct + Generic. "US Fine Jewelry Brands excl. FL/GA, 14K/18K Gold … - Direct Emails" →
 * "US Fine Jewelry Brands excl. FL/GA (Direct)". Pure.
 */
export function shortName(name: string): string { return nameParts(name).title; }
/**
 * A campaign name in two parts (Alex 2026-12-10: "they all just say US Shopify DTC Brands", can't tell which):
 * title = the audience + the offer in brackets + the half: "US Shopify DTC Brands · Product Page Video (Direct)";
 * sub = the targeting details in between: "$5M-$30M Rev, 1,000+ Reviews, Active Meta Ads, DiscoLike". Pure.
 */
export function nameParts(name: string): { title: string; sub: string } {
  let raw = String(name ?? '').replace(/^\[[^\]]+\]\s*/, '').trim();
  const half = /\bdirect emails?\b/i.test(raw) ? ' (Direct)' : /\bgeneric emails?\b/i.test(raw) ? ' (Generic)' : '';
  raw = raw.replace(/\s+[-–—]\s+(?:direct|generic) emails?\s*$/i, '').trim();
  const offerM = /\(([^()]+)\)\s*$/.exec(raw);
  // The offer whole (no "Provisi…"), up to its first comma: "Lead Magnet - Free Sample Edit, Provisional …" → "Lead Magnet - Free Sample Edit".
  const offer = offerM ? offerM[1].split(/,\s+/)[0].trim() : '';
  const rest = offerM ? raw.slice(0, offerM.index).trim() : raw;
  const segs = splitTop(rest);
  const core = segs[0] || rest || raw;
  const cut = (x: string, n: number) => (x.length > n ? `${x.slice(0, n - 1)}…` : x);
  return { title: `${cut(core, 70)}${offer ? ` · ${offer}` : ''}${half}`, sub: segs.slice(1).join(', ') };
}
/** Split at " - " / " — " / ", " outside brackets: "Private-Pay Medical (Plastic Surgeons, Med Spas) - USA" → 2 parts. Pure. */
function splitTop(x: string): string[] {
  const out: string[] = []; let depth = 0; let cur = '';
  for (let i = 0; i < x.length; i++) {
    const c = x[i];
    if (c === '(') depth++; else if (c === ')') depth = Math.max(0, depth - 1);
    if (depth === 0) {
      const sep = /^(\s+[-–—]\s+|,\s+)/.exec(x.slice(i));
      if (sep) { out.push(cur); cur = ''; i += sep[0].length - 1; continue; }
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}
/** The base campaign of a "- Direct Emails" / "- Generic Emails" part. Pure. */
const baseName = (name: string) => String(name ?? '').replace(/\s+[-–—]\s+(?:direct|generic) emails?\s*$/i, '').trim();
const ratio = (a: number, b: number) => {
  if (!(b > 0)) return '';
  const x = (a / b) * 100;
  return ` (${x >= 10 || Number.isInteger(x) ? Math.round(x) : x.toFixed(1)}%)`;
};
/** "1 booked (14%) · 7 interested (15%) · 47 replies (4.7%) · 1,000 contacted · 10,000 sent" (the Campaign Center's rates: booked of interested, interested of replies, replies of contacted). Pure. */
export function statsLine(r: Pick<CampaignRow, 'booked' | 'interested' | 'replies' | 'contacted' | 'sent'> & { bookedKnown?: boolean }): string {
  const booked = r.bookedKnown === false ? 'booked UNKNOWN' : `${num(r.booked)} booked${ratio(r.booked, r.interested)}`;
  return [booked, `${num(r.interested)} interested${ratio(r.interested, r.replies)}`, `${num(r.replies)} repl${r.replies === 1 ? 'y' : 'ies'}${ratio(r.replies, r.contacted)}`, `${num(r.contacted || 0)} contacted`, `${num(r.sent)} sent`].join(' · ');
}
const nm = (r: { name: string }) => shortName(r.name);

/** Where a campaign being built is. ready = list, copy and client OK done (approved, waiting to be built and launched). Pure. */
export function buildState(steps: Step[]): { kind: 'ready' | 'failed' | 'building'; where: string } {
  const get = (k: string) => steps.find((x) => x.key === k);
  const launch = get('launch');
  if (launch?.state === 'bad') return { kind: 'failed', where: launch.note || 'build or launch failed' };
  const order: [string, string][] = [['list', 'list'], ['copy', 'copy'], ['review', 'client OK']];
  for (const [k, label] of order) {
    const st = get(k);
    if (!st || st.state === 'done') continue;
    // A failed list or copy step is a failure too (Alex 2026-12-10: "list failed" showed under "Being built").
    if (st.state === 'bad') return { kind: 'failed', where: `${label} failed${st.note ? ` (${st.note})` : ''}` };
    return { kind: 'building', where: `${label}: ${st.state === 'now' ? (st.note || 'in progress') : 'not started'}` };
  }
  return { kind: 'ready', where: launch?.note || 'ready to build' };
}
/** "List ✓ · Copy: client review · Client OK: not started" (kept for the Campaign Center wording). Pure. */
export function buildLine(steps: Step[]): string {
  const one = (key: string, label: string) => {
    const s = steps.find((x) => x.key === key);
    if (!s) return `${label} ?`;
    return s.state === 'done' ? `${label} ✓` : s.state === 'bad' ? `${label} ✗ ${s.note || 'failed'}` : s.state === 'now' ? `${label}: ${s.note || 'in progress'}` : `${label}: not started`;
  };
  return [one('list', 'List'), one('copy', 'Copy'), one('review', 'Client OK')].join(' · ');
}
/** The same short name once, with "(×3)" when it repeats. Pure. */
function once(items: { name: string; note: string }[]): string[] {
  const m = new Map<string, { note: string; n: number }>();
  for (const x of items) { const k = `${x.name}|${x.note}`; const e = m.get(k); if (e) e.n++; else m.set(k, { note: x.note, n: 1 }); }
  return [...m.entries()].map(([k, v]) => `${k.split('|')[0]}${v.n > 1 ? ` (×${v.n})` : ''}${v.note ? `: ${v.note}` : ''}`);
}

/** One client's block: a status line, the one thing to do, then short sections with one campaign per line. Pure. */
/**
 * One row per live campaign (Alex 2026-12-10: "for MJJ why are there 9 campaigns, we aren't running 9"): the
 * "- Direct Emails" and "- Generic Emails" halves of a campaign become one row with their numbers added up, the worst
 * half's bounce, "sending" while either half still sends, and the earliest "launch next by" date. A half alone stays
 * as it is. Its "how" is worked out again on the totals (rate given) or else the worst half's. Pure.
 */
export function mergeHalves(halves: CampaignRow[], all: CampaignRow[], how: Map<string, HowCampaign>, rate?: number): { live: (CampaignRow & { bounceHalf?: string })[]; how: Map<string, HowCampaign> } {
  const groups = new Map<string, CampaignRow[]>();
  for (const r of halves) { const k = baseName(r.name); groups.set(k, [...(groups.get(k) ?? []), r]); }
  const out: (CampaignRow & { bounceHalf?: string })[] = [];
  const h2 = new Map(how);
  const WORST = ['look', 'pace', 'time', 'well'];
  for (const [k, g] of groups) {
    if (g.length === 1) { out.push(g[0]); continue; }
    const main = all.find((x) => x.name === k && x.client === g[0].client);
    const sum = (f: 'sent' | 'contacted' | 'replies' | 'interested' | 'booked' | 'totalLeads') => g.reduce((a, x) => a + (Number(x[f]) || 0), 0);
    const worst = [...g].sort((a, b) => b.bounce - a.bounce)[0];
    const still = g.filter((x) => x.progress < FINISHING);
    const dates = g.map((x) => x.launchBy.date).filter((d): d is string => !!d).sort();
    const m: CampaignRow & { bounceHalf?: string } = {
      ...g[0], id: main?.id ?? g[0].id, name: k,
      sent: sum('sent'), contacted: sum('contacted'), replies: sum('replies'), interested: sum('interested'), booked: sum('booked'), totalLeads: sum('totalLeads'),
      bookedKnown: g.some((x) => x.bookedKnown === false) ? false : g[0].bookedKnown,
      bounce: worst.bounce, bounceHalf: /generic/i.test(worst.name) ? 'Generic' : /direct/i.test(worst.name) ? 'Direct' : undefined,
      progress: still.length ? Math.max(...still.map((x) => x.progress)) : Math.min(...g.map((x) => x.progress)),
      launchBy: { ...g[0].launchBy, date: dates[0] ?? null, now: g.some((x) => x.launchBy.now) },
      planned: g.some((x) => x.planned),
      skipBouncePause: g.some((x) => x.skipBouncePause),
    };
    const hs = g.map((x) => how.get(x.id)).filter((x): x is HowCampaign => !!x);
    const mh = rate !== undefined ? campaignHow(m, rate) : hs.sort((a, b) => WORST.indexOf(a.how) - WORST.indexOf(b.how))[0];
    if (mh) h2.set(m.id, mh);
    out.push(m);
  }
  return { live: out, how: h2 };
}

/** A client's sending capacity: the daily limits of its usable inboxes and how much of it campaigns use now (sendingAccounts). */
export interface Capacity { total: number; used: number; free: number; ready: number }
const STALE_DAYS = 7;
const DAY_MS = 86_400_000;

/**
 * One client (Alex 2026-12-10, round 6: "are we sending at the full capability? … if not, why … what is being worked
 * on, when is it due … the stats of what just launched or is sending … no old slop"). Pure.
 * - capacity: emails a day used vs what the client's inboxes can send, and why not full;
 * - focus: only what needs Alex (a failed launch, an approved campaign to launch, bounce with no auto-pause, nothing
 *   planned while inboxes sit free); work an agent or the client is doing is shown, not put on his list;
 * - live: one row per sending campaign with its plain numbers; next: what is being worked on (touched in the last 7
 *   days), with the date the next campaign is due.
 */
export function clientBlock(client: string, rows: CampaignRow[], how0: Map<string, HowCampaign>, agency?: number, cap?: Capacity, nowMs = Date.now()): ClientBlock {
  const skip = containerIds(rows);
  const halves = rows.filter((r) => r.group === 'live' && !skip.has(r.id) && !r.test);
  const { live, how } = mergeHalves(halves, rows, how0, agency);
  const finishing = live.filter((r) => r.progress >= FINISHING);
  const sending = live.filter((r) => r.progress < FINISHING);
  const fresh = (r: CampaignRow) => !r.lastChange || nowMs - Date.parse(r.lastChange) < STALE_DAYS * DAY_MS;
  // One line per campaign: a main record and its "- Direct" / "- Generic" parts are one campaign (failed > being built > ready).
  const rank = { failed: 0, building: 1, ready: 2 } as const;
  const byBase = new Map<string, { r: CampaignRow; s: ReturnType<typeof buildState> }>();
  const liveBases = new Set(halves.filter((r) => baseName(r.name) !== r.name).map((r) => baseName(r.name)));
  const nextUp = (x: CampaignRow) => x.group === 'building' && !x.old && !x.test && fresh(x)
    && (!liveBases.has(baseName(x.name)) || x.steps.find((st) => st.key === 'launch')?.state === 'bad');
  for (const r of rows.filter(nextUp)) {
    const b = { r, s: buildState(r.steps) };
    const k = baseName(r.name);
    const e = byBase.get(k);
    const better = !e || rank[b.s.kind] < rank[e.s.kind] || (rank[b.s.kind] === rank[e.s.kind] && r.name === k && e.r.name !== k);
    if (better) byBase.set(k, b);
  }
  const building = rows.filter(nextUp)
    .filter((x) => { const w = byBase.get(baseName(x.name))!; return w.r.id === x.id || (x.name === w.r.name && baseName(x.name) === x.name); })
    .map((r) => ({ r: { ...r, name: baseName(r.name) }, s: byBase.get(baseName(r.name))!.r.id === r.id ? byBase.get(baseName(r.name))!.s : buildState(r.steps) }));
  const ready = building.filter((b) => b.s.kind === 'ready');
  const failed = building.filter((b) => b.s.kind === 'failed');
  const halfFailed = failed.filter((b) => liveBases.has(baseName(b.r.name)));
  const failedNext = failed.filter((b) => !liveBases.has(baseName(b.r.name)));
  const inWork = building.filter((b) => b.s.kind === 'building');
  const withClient = inWork.filter((b) => b.s.where.startsWith('client OK'));
  const h = (r: CampaignRow) => how.get(r.id);

  // When the next campaign is due: the first "launch next by" of what is sending (60% rule / inboxes free).
  // Round 7 (Alex 2026-12-10: MJJ "sending 1,290 of 1,290, 100%" said "not at full capacity" at 25% sent): the next
  // campaign is due at 60% sent (RULES), or once every lead of the list has had its first email. "Launch next by" alone
  // was wrong: it gives each campaign all its inboxes, but a client's campaigns share them.
  const outOfLeads = (r: CampaignRow) => r.totalLeads > 0 && r.contacted >= r.totalLeads;
  const spare = sending.filter((r) => r.progress >= CAMPAIGN_LIMITS.next || (r.launchBy.now && outOfLeads(r)));
  const known = sending.filter((r) => r.launchBy.date);
  // Due now once a campaign is past 60% (or out of new leads); a forecast date is not shown (it assumed unshared inboxes).
  const due = spare.length ? new Date(nowMs).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) : '';
  const nextDay = known.filter((r) => !r.launchBy.now).map((r) => r.launchBy.date!).sort()[0];
  const fullView: ClientView['full'] = !sending.length ? { ok: false, text: 'Nothing sending new leads' }
    : spare.length ? { ok: false, text: `${nm(spare[0])} is ${Math.round(spare[0].progress * 100)}% sent: next campaign due` }
      : known.length ? { ok: true, text: nextDay ? `Full until about ${md(nextDay)}` : 'Full volume' }
        : { ok: null, text: 'Volume UNKNOWN' };

  // Capacity (Alex: "100 accounts × 15 a day = 1,500 a day. If that is not being hit, why?").
  const pctUsed = cap && cap.total > 0 ? cap.used / cap.total : null;
  // Full = 90%+ of the inboxes' daily volume in use (Alex 2026-12-10). Dulcy's own (free) campaigns need not run full.
  const exempt = CAPACITY_EXEMPT.test(client);
  const capOk = exempt ? true : pctUsed === null ? fullView.ok : pctUsed >= FULL_AT;
  const why = capOk ? '' : !live.length ? 'nothing is sending'
    : cap && cap.free > 0 ? `${num(cap.free)} a day sits on free inboxes` : '';
  const plan = ready.length ? `${nm(ready[0].r)} is approved and ready to launch`
    : inWork.length ? `next up: ${nm(inWork[0].r)} (${inWork[0].s.where})`
      : failedNext.length ? `${nm(failedNext[0].r)} failed: ${failedNext[0].s.where}` : 'nothing is being built';
  const capacity = {
    ok: capOk,
    text: cap && cap.total > 0 ? `Sending ${num(cap.used)} of ${num(cap.total)} a day (${Math.round(pctUsed! * 100)}%)` : fullView.text,
    why: capOk ? '' : [why, plan].filter(Boolean).join('; '),
    due: due ? md(due) : '',
  };

  const bounce = live.filter((r) => r.bounce > 4).sort((a, b) => b.bounce - a.bounce);
  const noPause = bounce.filter((r) => r.skipBouncePause);
  const autoPause = bounce.filter((r) => !r.skipBouncePause);
  const look = sending.filter((r) => h(r)?.how === 'look' && r.bounce <= 4);
  const fix = (b: (typeof failed)[number]) => (b.s.where.startsWith('build or') ? `Fix the failed launch of ${nm(b.r)}` : `Fix ${nm(b.r)}: ${b.s.where}`);

  // Do first: only what needs Alex. An agent's or the client's step is shown on the card, not put on his list.
  const focus = noPause.length ? `Check ${nm(noPause[0])}: ${pct(noPause[0].bounce)} bounce and Skip Bounce Pause is on, so it won't pause itself`
    : failed.length ? fix(failed[0])
      : !capOk && ready.length ? `Launch ${nm(ready[0].r)}: approved, ${capacity.text.toLowerCase()}`
        : !capOk && !building.length ? `Plan the next campaign: ${capacity.text.toLowerCase()}, nothing is being built`
          : spare.length && !building.length ? `Plan the next campaign: ${nm(spare[0])} is ${Math.round(spare[0].progress * 100)}% sent, nothing is being built`
            : '';
  const light: Light = focus ? '🔴' : !capOk || autoPause.length || look.length ? '🟡' : '🟢';

  // History for "Atlas thinks": the client's own rate, not only the agency's (Alex: "Human Marketing's niche is harder").
  const hist = rows.filter((r) => (r.group === 'live' || r.group === 'done') && !skip.has(r.id) && !r.test && r.sent >= 500);
  const histSent = hist.reduce((a, r) => a + r.sent, 0);
  const own = histSent >= 2000 ? hist.reduce((a, r) => a + r.interested, 0) / histSent : undefined;
  const thoughts = clientThoughts({ live, sending, focus, autoPause, own, agency });

  const recent = (r: CampaignRow) => !!r.started && nowMs - Date.parse(r.started) < STALE_DAYS * DAY_MS;
  const item = (tone: ViewItem['tone'], tag: string, r: CampaignRow | null, name: string, detail: string): ViewItem => {
    const p = r ? nameParts(r.name) : null;
    return { tone, tag, name: p?.title ?? name, detail, n: 1, ...(p?.sub ? { sub: p.sub } : {}), ...(r ? { id: r.id } : {}) };
  };
  const liveTag = (r: CampaignRow & { bounceHalf?: string }): [ViewItem['tone'], string] =>
    noPause.includes(r) ? ['bad', 'No auto-pause'] : autoPause.includes(r) ? ['warn', 'Pauses itself']
      : recent(r) ? ['good', `Launched ${md(r.started)}`] : r.progress >= FINISHING ? ['done', 'Finishing'] : ['plain', `${Math.round(r.progress * 100)}% sent`];
  const dueNote = capacity.due ? ` · due ${capacity.due}` : '';
  const group = (tone: ViewItem['tone'], tag: string, items: { r: CampaignRow; note: string }[]) => {
    const m = new Map<string, ViewItem>();
    for (const x of items) { const k = `${x.r.name}|${x.note}`; const e = m.get(k); if (e) e.n++; else m.set(k, item(tone, tag, x.r, '', x.note)); }
    return [...m.values()];
  };
  const view: ClientView = {
    client, light: light === '🔴' ? 'red' : light === '🟡' ? 'amber' : 'green', focus, sending: sending.length, finishing: finishing.length, full: fullView, capacity, thoughts,
    stats: live.length ? statsLine(sumRows(live)) : '',
    live: [...live].sort((a, b) => Number(b === noPause[0]) - Number(a === noPause[0]) || (b.started || '').localeCompare(a.started || ''))
      .map((r) => { const [tone, tag] = liveTag(r); return item(tone, tag, r, '', statsLine(r)); }),
    next: [
      ...group('failed', 'Half failed', halfFailed.map((b) => ({ r: b.r, note: b.s.where }))),
      ...(['list', 'copy'] as const).flatMap((k) => group('failed', `${k[0].toUpperCase() + k.slice(1)} failed`, failedNext.filter((b) => b.s.where.startsWith(k)).map((b) => ({ r: b.r, note: b.s.where })))),
      ...group('failed', 'Launch failed', failedNext.filter((b) => !/^(list|copy) /.test(b.s.where)).map((b) => ({ r: b.r, note: b.s.where }))),
      ...group('ready', 'Ready', ready.map((b) => ({ r: b.r, note: `approved, ready to launch${dueNote}` }))),
      ...group('building', 'Being built', inWork.filter((b) => !withClient.includes(b)).map((b) => ({ r: b.r, note: `${b.s.where}${dueNote}` }))),
      ...group('plain', 'With client', withClient.map((b) => ({ r: b.r, note: `waiting on the client's OK${dueNote}` }))),
    ],
  };
  const seen = new Map<string, number>();
  for (const it of [...view.live, ...view.next]) seen.set(it.name, (seen.get(it.name) ?? 0) + 1);
  for (const it of [...view.live, ...view.next]) if ((seen.get(it.name) ?? 0) < 2) delete it.sub;

  // Slack text: the same, short.
  const lines: string[] = [];
  lines.push(`${capacity.ok ? '✅' : '❌'} ${capacity.text}${capacity.why ? `: ${capacity.why}` : ''}`);
  if (focus) lines.push(`👉 ${focus}`);
  if (view.stats) lines.push(`📊 ${view.stats}`);
  if (thoughts.length) lines.push('', '_Atlas thinks_', ...thoughts.map((x) => `💡 ${x}`));
  const section = (title: string, items: string[]) => { if (items.length) lines.push('', `_${title}_`, ...items.map((x) => `• ${x}`)); };
  section('Sending', view.live.map((x) => `${x.tag}: ${x.name}: ${x.detail}`));
  section('Being worked on', view.next.map((x) => `${x.tag}: ${x.name}${x.n > 1 ? ` (×${x.n})` : ''}: ${x.detail}`));
  return { client, light, lines, focus, view };
}
const sumRows = (rs: CampaignRow[]) => {
  const s = (f: 'sent' | 'contacted' | 'replies' | 'interested' | 'booked') => rs.reduce((a, r) => a + (Number(r[f]) || 0), 0);
  return { sent: s('sent'), contacted: s('contacted'), replies: s('replies'), interested: s('interested'), booked: s('booked'), bookedKnown: rs.some((r) => r.bookedKnown === false) ? false : true };
};

/**
 * "Atlas thinks" for one client: what a client success manager would say about the client as a whole (Alex
 * 2026-12-10: no agent names, compare with the client's OWN average, not only the agency's). Up to 3. Pure.
 */
export function clientThoughts(x: { live: (CampaignRow & { bounceHalf?: string })[]; sending: CampaignRow[]; focus: string; autoPause: CampaignRow[]; own?: number; agency?: number }): string[] {
  const out: string[] = [];
  const per = (sent: number, int: number) => num(Math.max(1, Math.round(sent / Math.max(1, int))));
  const t = sumRows(x.live);
  const judged = x.live.filter((r) => r.sent >= 500);
  // 1. How the live campaigns compare with what this client usually gets.
  if (!judged.length && x.live.length) out.push(`Just launched: too early to judge (under 500 sent on each campaign).`);
  else if (judged.length && x.own) {
    const js = judged.reduce((a, r) => a + r.sent, 0); const ji = judged.reduce((a, r) => a + r.interested, 0);
    const mine = ji / js; const usual = `this client's usual 1 per ${num(Math.max(1, Math.round(1 / x.own)))}`;
    if (!ji) out.push(`No interested replies yet on ${num(js)} sent, against ${usual}.`);
    else if (mine >= x.own * 1.2) out.push(`Better than usual: 1 interested per ${per(js, ji)} sent, against ${usual}.`);
    else if (mine <= x.own * 0.8) out.push(`Below usual: 1 interested per ${per(js, ji)} sent, against ${usual}. The offer or the list may need a change.`);
    else out.push(`In line with usual: 1 interested per ${per(js, ji)} sent (${usual}).`);
  }
  // 2. Interested that do not turn into calls.
  if (t.bookedKnown === false) out.push(`Meetings booked are not logged for some live campaigns, so calls can't be judged yet.`);
  else if (t.interested >= 5 && t.booked === 0) out.push(`${t.interested} interested but 0 booked: replies are not turning into calls yet.`);
  else if (t.interested >= 5 && t.booked / t.interested < 0.1) out.push(`Only ${t.booked} of ${t.interested} interested booked (${Math.round((t.booked / t.interested) * 100)}%): the reply-to-call step is the weak spot.`);
  // 3. The campaign to copy, or the one to change.
  const best = judged.filter((r) => r.interested > 0).sort((a, b) => a.sent / a.interested - b.sent / b.interested);
  const weak = x.sending.filter((r) => !r.interested && r.sent >= 1500 && r.bounce <= 4 && !x.focus.includes(nm(r)));
  if (best.length >= 2) out.push(`Best right now: ${nm(best[0])}, 1 interested per ${per(best[0].sent, best[0].interested)} sent. Worth building the next one from its audience or offer.`);
  else if (weak.length) out.push(`${nm(weak[0])}: 0 interested in ${num(weak[0].sent)} sent. Worth new copy or a new offer.`);
  // 4. Bounce that will pause itself.
  if (x.autoPause.length) out.push(`${nm(x.autoPause[0])} is at ${pct(x.autoPause[0].bounce)} bounce and will pause itself; its list needs checking before any top-up.`);
  return out.slice(0, 3);
}

/** The whole report (Slack mrkdwn): the to-do first (1️⃣ 2️⃣ …), then one short block per client, red first. Pure. */
const ORDER: Record<Light, number> = { '🔴': 0, '🟡': 1, '🟢': 2 };
/** Red first, then amber, then green; by name inside. Pure. */
export const sortBlocks = (blocks: ClientBlock[]) => [...blocks].sort((a, b) => ORDER[a.light] - ORDER[b.light] || a.client.localeCompare(b.client));
/** What HQ draws (hq_reports.data): the to-do, one card per client (red first) and the Airtable checks. Pure. */
export function clientReportData(blocks: ClientBlock[], extra: string[] = []) {
  const clients = sortBlocks(blocks).map((b) => b.view);
  return { v: 1, todo: clients.filter((c) => c.focus).map((c) => ({ client: c.client, light: c.light, focus: c.focus })), clients, extra };
}
export function writeClientReport(blocks: ClientBlock[], now: Date, extra: string[] = []): string {
  const day = now.toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'short', day: 'numeric' });
  const sorted = sortBlocks(blocks);
  const out = [`*Atlas: client report, ${day}*`, ''];
  const todo = sorted.filter((b) => b.focus);
  out.push('*Do first*');
  if (!todo.length) out.push('Nothing urgent: every client is sending at full volume and on pace.');
  todo.forEach((b, i) => out.push(`${numberEmoji(i + 1)} ${b.client}: ${b.focus}`));
  for (const b of sorted) {
    out.push('', '────────', `*${b.light} ${b.client}*`);
    for (const l of b.lines) out.push(l);
  }
  if (extra.length) out.push('', '────────', '*Check in Airtable*', ...extra.map((x) => `• ${x}`));
  return out.join('\n');
}
/** Blocks for every active client (Dulcy included), from the Campaigns rows. Pure. */
export function clientBlocks(rows: CampaignRow[], activeClients: string[], caps?: Map<string, Capacity>, nowMs = Date.now()): { blocks: ClientBlock[]; extra: string[] } {
  const rate = agencyRate(rows);
  const how = new Map(rows.filter((r) => r.group === 'live').map((r) => [r.id, campaignHow(r, rate)]));
  const blocks = activeClients.map((c) => clientBlock(shortClient(c), rows.filter((r) => r.client === c && r.clientActive !== false), how, rate, caps?.get(c), nowMs));
  const lost = rows.filter((r) => r.group === 'live' && (r.clientActive === false || (!!r.client && !activeClients.includes(r.client))) && !containerIds(rows).has(r.id));
  // FYI only (Alex 2026-12-10: "don't mark inactive"): no "pause it" or "mark it" advice here.
  const extra = lost.map((r) => `${nm(r)} is still sending for ${shortClient(r.client) || 'an inactive client'} (client marked inactive)`);
  return { blocks, extra };
}

/**
 * The clients the report covers: every active client (Dulcy included). A client that gave notice stays in until its
 * last day (Alex 2026-12-10: "Twenty West is not inactive … they're good until the 19th"). Pure.
 */
export function reportClients(_ws: { id: string; fields: Record<string, unknown> }[], index: Map<string, { key: string; name: string; active: boolean }>): string[] {
  const out = new Map<string, string>();
  for (const c of index.values()) if (c.active) out.set(c.key, c.name);
  return [...out.values()];
}

/** Read, write and save the report (HQ; Slack is the caller's choice). Returns the text. */
/** What Ada's report takes from Atlas (Alex 2026-12-10, round 7): how campaigns are doing and which clients are under full capacity. */
export interface AtlasSummary { live: number; groups: Record<'well' | 'pace' | 'time' | 'look', number>; clients: number; underCapacity: { client: string; text: string }[]; toDo: string[] }
export function atlasSummary(rows: CampaignRow[], blocks: ClientBlock[]): AtlasSummary {
  const g = campaignGroups(rows);
  const groups = Object.fromEntries(g.groups.map((x) => [x.key, x.count])) as AtlasSummary['groups'];
  const under = blocks.filter((b) => b.view.capacity?.ok === false).map((b) => ({ client: b.client, text: /\((\d+%)\)/.exec(b.view.capacity!.text)?.[1] ?? b.view.capacity!.text }));
  return { live: g.live, groups, clients: blocks.length, underCapacity: under, toDo: blocks.filter((b) => b.focus).map((b) => `${b.client}: ${b.focus}`) };
}
export async function atlasClientReport(db: Db, at: Pick<AirtableClient, 'list'>, now: Date, opts: { dryRun?: boolean; jobId?: number; cfg?: Parameters<typeof sendingAccountsView>[2] } = {}): Promise<{ text: string; summary: AtlasSummary }> {
  const src = await readCampaignsSource(at as any, db);
  const rows = buildRows(src, now.getTime());
  const refs = reportClients(src.ws, clientIndex(src.ws));
  // Sending capacity per client (the same numbers as Campaigns → Sending accounts); none when it can't be read.
  const caps = new Map<string, Capacity>();
  if (opts.cfg) {
    const v = await sendingAccountsView(at as any, db, opts.cfg).catch(() => null) as { byClient?: { name: string; capacity: number; used: number; free?: number; ready?: number }[] } | null;
    for (const l of v?.byClient ?? []) caps.set(l.name, { total: l.capacity, used: l.used, free: l.free ?? 0, ready: l.ready ?? 0 });
  }
  const { blocks, extra } = clientBlocks(rows, refs, caps, now.getTime());
  const text = writeClientReport(blocks, now, extra);
  const lines = text.split('\n');
  await saveReport(db, {
    agent: 'Atlas', kind: 'client_report', title: lines[0].replace(/\*/g, ''), body: lines.slice(1).join('\n'),
    summary: lines.slice(1, 4).join(' ').replace(/\*/g, '').slice(0, 180), data: clientReportData(blocks, extra), dryRun: opts.dryRun, jobId: opts.jobId,
    dedupeKey: `atlas-clients:${opts.jobId ?? now.toISOString().slice(0, 10)}`,
  });
  return { text, summary: atlasSummary(rows, blocks) };
}
