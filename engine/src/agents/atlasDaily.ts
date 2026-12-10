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
}
export interface ClientBlock { client: string; light: Light; lines: string[]; focus: string; view: ClientView }
const FINISHING = 0.95;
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
    const sum = (f: 'sent' | 'contacted' | 'replies' | 'interested' | 'booked') => g.reduce((a, x) => a + (Number(x[f]) || 0), 0);
    const worst = [...g].sort((a, b) => b.bounce - a.bounce)[0];
    const still = g.filter((x) => x.progress < FINISHING);
    const dates = g.map((x) => x.launchBy.date).filter((d): d is string => !!d).sort();
    const m: CampaignRow & { bounceHalf?: string } = {
      ...g[0], id: main?.id ?? g[0].id, name: k,
      sent: sum('sent'), contacted: sum('contacted'), replies: sum('replies'), interested: sum('interested'), booked: sum('booked'),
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

export function clientBlock(client: string, rows: CampaignRow[], how0: Map<string, HowCampaign>, agency?: number): ClientBlock {
  const skip = containerIds(rows);
  const halves = rows.filter((r) => r.group === 'live' && !skip.has(r.id) && !r.test);
  const { live, how } = mergeHalves(halves, rows, how0, agency);
  const finishing = live.filter((r) => r.progress >= FINISHING);
  const sending = live.filter((r) => r.progress < FINISHING);
  // One line per campaign (Alex 2026-12-10, "is it duplicate?"): a main record and its "- Direct" / "- Generic" parts
  // are one campaign; the part that says the most wins (failed > being built > ready), the main record on a tie.
  const rank = { failed: 0, building: 1, ready: 2 } as const;
  const byBase = new Map<string, { r: CampaignRow; s: ReturnType<typeof buildState> }>();
  // A main record whose "- Direct" / "- Generic" parts are live is that live campaign, not a next one (Alex 2026-12-10:
  // MJJ's live "US Jewelry Brands" showed again under Next up). Kept only when its build or launch failed (a half not sent).
  const liveBases = new Set(halves.filter((r) => baseName(r.name) !== r.name).map((r) => baseName(r.name)));
  const nextUp = (x: CampaignRow) => x.group === 'building' && !x.old && !x.test
    && (!liveBases.has(baseName(x.name)) || x.steps.find((st) => st.key === 'launch')?.state === 'bad');
  for (const r of rows.filter(nextUp)) {
    const b = { r, s: buildState(r.steps) };
    const k = baseName(r.name);
    const e = byBase.get(k);
    const better = !e || rank[b.s.kind] < rank[e.s.kind] || (rank[b.s.kind] === rank[e.s.kind] && r.name === k && e.r.name !== k);
    if (better) byBase.set(k, b);
  }
  // Then each winner once, plus any other record with exactly the winner's name (a real repeat, shown "×2").
  const building = rows.filter(nextUp)
    .filter((x) => { const w = byBase.get(baseName(x.name))!; return w.r.id === x.id || (x.name === w.r.name && baseName(x.name) === x.name); })
    .map((r) => ({ r: { ...r, name: baseName(r.name) }, s: byBase.get(baseName(r.name))!.r.id === r.id ? byBase.get(baseName(r.name))!.s : buildState(r.steps) }));
  const ready = building.filter((b) => b.s.kind === 'ready');
  const failed = building.filter((b) => b.s.kind === 'failed');
  // A live campaign whose other half failed is one campaign (Alex 2026-12-10: "we're launching 2 Human campaigns, why
  // are there 8"): it shows once, under Live, with the failed half's reason, not again under Next up.
  const halfFailed = new Map(failed.filter((b) => liveBases.has(baseName(b.r.name))).map((b) => [baseName(b.r.name), b.s.where]));
  const failedNext = failed.filter((b) => !halfFailed.has(baseName(b.r.name)));
  const inWork0 = building.filter((b) => b.s.kind === 'building');
  // Drafts nobody has started (no list yet) are one line, not a row each.
  const isDraft = (b: (typeof building)[number]) => /^draft$/i.test(b.r.status) && /^list: not started/.test(b.s.where);
  const drafts = inWork0.filter(isDraft);
  const inWork = inWork0.filter((b) => !isDraft(b));
  const h = (r: CampaignRow) => how.get(r.id);

  const spare = sending.filter((r) => r.launchBy.now);
  const known = sending.filter((r) => r.launchBy.date);
  const nextDay = known.filter((r) => !r.launchBy.now).map((r) => r.launchBy.date!).sort()[0];
  const fullView: ClientView['full'] = !sending.length ? { ok: false, text: 'Nothing sending new leads' }
    : spare.length ? { ok: false, text: `Inboxes have spare room since ${md(spare.map((r) => r.launchBy.date!).sort()[0])}` }
      : known.length ? { ok: true, text: nextDay ? `Full until about ${md(nextDay)}` : 'Full volume' }
        : { ok: null, text: 'Volume UNKNOWN' };
  const full = !sending.length ? '❌ nothing sending new leads'
    : spare.length ? `❌ inboxes have spare room since ${md(spare.map((r) => r.launchBy.date!).sort()[0])}`
      : known.length ? `✅${nextDay ? ` until about ${md(nextDay)}` : ''}`
        : 'UNKNOWN';

  // Over 4% bounce (Alex 2026-12-10: "don't pause those, they will pause themselves if they don't have the skip bounce
  // on"): only a campaign with Skip Bounce Pause on is a to-do (red); the rest pause themselves (shown, amber, no to-do).
  const bounce = live.filter((r) => r.bounce > 4).sort((a, b) => b.bounce - a.bounce);
  const noPause = bounce.filter((r) => r.skipBouncePause);
  const autoPause = bounce.filter((r) => !r.skipBouncePause);
  const finishingOk = finishing.filter((r) => r.bounce <= 4);
  const fin = (r: CampaignRow & { bounceHalf?: string }) => { const t = [r.bounceHalf ? `${r.bounceHalf} half` : '', r.progress >= FINISHING ? 'finishing' : ''].filter(Boolean).join(', '); return t ? ` (${t})` : ''; };
  const look = sending.filter((r) => h(r)?.how === 'look' && r.bounce <= 4);
  const well = sending.filter((r) => h(r)?.how === 'well' && r.bounce <= 4);
  const pace = sending.filter((r) => (h(r)?.how === 'pace' || !h(r)) && r.bounce <= 4); // no verdict = shown as on pace, never dropped
  const early = sending.filter((r) => h(r)?.how === 'time' && r.bounce <= 4);
  const planNext = sending.filter((r) => r.progress >= 0.6 && !r.planned);
  const rate = (r: CampaignRow) => (r.interested ? `1 interested per ${num(Math.round(r.sent / r.interested))} sent` : `0 interested in ${num(r.sent)} sent`);

  const focus = noPause.length ? `Check ${nm(noPause[0])}: ${pct(noPause[0].bounce)} bounce${fin(noPause[0])} and Skip Bounce Pause is on, so it won't pause itself${noPause.length > 1 ? ` (+${noPause.length - 1} more)` : ''}`
    : !sending.length && ready.length ? `Launch ${nm(ready[0].r)}: approved, ${ready[0].s.where}`
      : !sending.length && failed.length ? (failed[0].s.where.startsWith("build or") ? `Fix the failed launch of ${nm(failed[0].r)}` : `Fix ${nm(failed[0].r)}: ${failed[0].s.where}`)
        : !sending.length && inWork.length ? `Nothing sending: finish ${nm(inWork[0].r)} (${inWork[0].s.where})`
          : !sending.length ? 'Nothing sending and nothing being built: plan the next campaign'
            : failed.length ? (failed[0].s.where.startsWith("build or") ? `Fix the failed launch of ${nm(failed[0].r)}` : `Fix ${nm(failed[0].r)}: ${failed[0].s.where}`)
              : spare.length && ready.length ? `Inboxes have room: launch ${nm(ready[0].r)} (approved)`
                : spare.length && inWork.length ? `Inboxes have room: finish ${nm(inWork[0].r)} (${inWork[0].s.where})`
                  : spare.length ? 'Inboxes have room: plan the next campaign'
                    : look.length ? `Look at ${nm(look[0])}: ${rate(look[0])}`
                      : planNext.length && !building.length ? `${nm(planNext[0])} is ${Math.round(planNext[0].progress * 100)}% sent: plan the next one`
                        : '';
  const light: Light = !sending.length || noPause.length || failed.length ? '🔴' : autoPause.length || spare.length || look.length || (planNext.length && !building.length) ? '🟡' : '🟢';

  const thoughts = clientThoughts({ live, sending, focus, autoPause, look, planNext, building: building.length, agency });
  const lines: string[] = [];
  lines.push(`Sending: ${sending.length} · Finishing: ${finishing.length} · Full volume: ${full}`);
  if (focus) lines.push(`👉 ${focus}`);
  const section = (title: string, items: string[]) => { if (items.length) lines.push('', `_${title}_`, ...items.map((x) => `• ${x}`)); };
  if (thoughts.length) lines.push('', '_Atlas thinks_', ...thoughts.map((x) => `💡 ${x}`));
  section('Live', [
    ...noPause.map((r) => `🛑 ${nm(r)}: ${pct(r.bounce)} bounce${fin(r)}, Skip Bounce Pause on (won't pause itself)`),
    ...autoPause.map((r) => `⏸ ${nm(r)}: ${pct(r.bounce)} bounce${fin(r)}, pauses itself`),
    ...look.map((r) => `⚠️ ${nm(r)}: ${rate(r)}`),
    ...well.map((r) => `✅ ${nm(r)}: ${rate(r)}`),
    ...pace.map((r) => `➖ ${nm(r)}: ${rate(r)}`),
    ...(early.length > 3 ? [`⏳ ${early.length} too early to judge (under 500 sent each)`] : early.map((r) => `⏳ ${nm(r)}: ${num(r.sent)} sent, too early`)),
    ...finishingOk.map((r) => `🏁 ${nm(r)}: finishing, ${r.interested} interested, ${r.booked} booked`),
    ...live.filter((r) => halfFailed.has(baseName(r.name))).map((r) => `❌ ${nm(r)}: ${halfFailed.get(baseName(r.name))}`),
  ]);
  section('Approved, ready to launch', once(ready.map((b) => ({ name: nm(b.r), note: '' }))));
  section('Failed', once(failedNext.map((b) => ({ name: nm(b.r), note: b.s.where }))));
  section('Being built', once(inWork.map((b) => ({ name: nm(b.r), note: b.s.where }))));
  if (drafts.length) section('Drafts', [`${drafts.length} not started: ${drafts.map((b) => nm(b.r)).join(' · ')}`]);
  const item = (tone: ViewItem['tone'], tag: string, r: CampaignRow | null, name: string, detail: string): ViewItem => {
    const p = r ? nameParts(r.name) : null;
    return { tone, tag, name: p?.title ?? name, detail, n: 1, ...(p?.sub ? { sub: p.sub } : {}), ...(r ? { id: r.id } : {}) };
  };
  const live1 = (tone: ViewItem['tone'], tag: string, r: CampaignRow, pre = '') => {
    const half = halfFailed.get(baseName(r.name));
    return item(tone, tag, r, '', `${half ? `${half} · ` : ''}${pre}${statsLine(r)}`);
  };
  const group = (tone: ViewItem['tone'], tag: string, items: { r: CampaignRow; note: string }[]) => {
    const m = new Map<string, ViewItem>();
    for (const x of items) { const k = `${x.r.name}|${x.note}`; const e = m.get(k); if (e) e.n++; else m.set(k, item(tone, tag, x.r, '', x.note)); }
    return [...m.values()];
  };
  const view: ClientView = {
    client, light: light === '🔴' ? 'red' : light === '🟡' ? 'amber' : 'green', focus, sending: sending.length, finishing: finishing.length, full: fullView, thoughts,
    live: [
      ...noPause.map((r) => live1('bad', 'No auto-pause', r, `${pct(r.bounce)} bounce${fin(r)}, Skip Bounce Pause on · `)),
      ...autoPause.map((r) => live1('warn', 'Pauses itself', r, `${pct(r.bounce)} bounce${fin(r)} · `)),
      ...look.map((r) => live1('warn', 'Needs a look', r)),
      ...well.map((r) => live1('good', 'Doing well', r)),
      ...pace.map((r) => live1('plain', 'On pace', r)),
      ...(early.length > 3 ? [item('early', 'Too early', null, `${early.length} campaigns`, 'under 500 sent each')] : early.map((r) => live1('early', 'Too early', r))),
      ...finishingOk.map((r) => live1('done', 'Finishing', r)),
    ],
    next: [
      ...(['list', 'copy', 'client OK'] as const).flatMap((k) => group('failed', `${k === 'client OK' ? 'Review' : k[0].toUpperCase() + k.slice(1)} failed`, failedNext.filter((b) => b.s.where.startsWith(k)).map((b) => ({ r: b.r, note: b.s.where })))),
      ...group('failed', 'Launch failed', failedNext.filter((b) => !/^(list|copy|client OK) /.test(b.s.where)).map((b) => ({ r: b.r, note: b.s.where }))),
      ...group('ready', 'Ready', ready.map((b) => ({ r: b.r, note: 'approved, ready to build and launch' }))),
      ...group('building', 'Being built', inWork.map((b) => ({ r: b.r, note: b.s.where }))),
      ...(drafts.length ? [item('plain', 'Draft', null, `${drafts.length} draft${drafts.length === 1 ? '' : 's'}, not started`, drafts.map((b) => nm(b.r)).join(' · '))] : []),
    ],
  };
  // The targeting line only where two campaigns would read the same (Alex 2026-12-10: 3 lines per row was too much).
  const plain = (t: string) => t; // "(Direct)" and "(Generic)" already tell two halves apart
  const seen = new Map<string, number>();
  for (const it of [...view.live, ...view.next]) seen.set(plain(it.name), (seen.get(plain(it.name)) ?? 0) + 1);
  for (const it of [...view.live, ...view.next]) if ((seen.get(plain(it.name)) ?? 0) < 2) delete it.sub;
  return { client, light, lines, focus, view };
}

/**
 * "Atlas thinks" for one client (Alex 2026-12-10: "improvements or stats or what Atlas thinks, basically as a client
 * success manager"). Plain code from the live numbers, most useful first, at most 3, never the same as the to-do. Pure.
 */
export function clientThoughts(x: {
  live: (CampaignRow & { bounceHalf?: string })[]; sending: CampaignRow[]; focus: string; autoPause: CampaignRow[];
  look: CampaignRow[]; planNext: CampaignRow[]; building: number; agency?: number;
}): string[] {
  const out: string[] = [];
  const per = (sent: number, int: number) => num(Math.max(1, Math.round(sent / int)));
  const inFocus = (r: CampaignRow) => !!x.focus && x.focus.includes(nm(r));
  // 1. Bounce that will pause itself: say why it matters, not "pause it".
  if (x.autoPause.length) {
    const r = x.autoPause[0];
    out.push(`${nm(r)} is at ${pct(r.bounce)} bounce and will pause itself${x.autoPause.length > 1 ? ` (+${x.autoPause.length - 1} more)` : ''}: check that list's verification before any top-up (Scout).`);
  }
  // 2. Interested that do not turn into calls.
  const sum = (f: 'sent' | 'interested' | 'booked' | 'replies' | 'contacted') => x.live.reduce((a, r) => a + (Number(r[f]) || 0), 0);
  const unknown = x.live.filter((r) => r.bookedKnown === false).length;
  const int = sum('interested'), booked = sum('booked'), sent = sum('sent');
  if (unknown) out.push(`Meetings booked is empty in Airtable for ${unknown} live campaign${unknown === 1 ? '' : 's'}: log them so we can see what turns into calls.`);
  else if (int >= 5 && booked === 0) out.push(`${int} interested but 0 booked: check Josh's follow-ups (Echo) and that bookings are logged.`);
  else if (int >= 5 && booked / int < 0.1) out.push(`Only ${booked} of ${int} interested booked (${Math.round((booked / int) * 100)}%): tighten the reply-to-call follow-up (Echo).`);
  // 3. A campaign with nothing to show after real volume (the to-do already names the first one).
  const weak = x.sending.filter((r) => !r.interested && r.sent >= 1500 && r.bounce <= 4 && !inFocus(r));
  if (weak.length) out.push(`${nm(weak[0])}: 0 interested in ${num(weak[0].sent)} sent${weak.length > 1 ? ` (+${weak.length - 1} more)` : ''}. Try new copy or a new offer (Scribe).`);
  // 4. The best campaign, to copy.
  const judged = x.live.filter((r) => r.sent >= 500 && r.interested > 0).sort((a, b) => a.sent / a.interested - b.sent / b.interested);
  if (judged.length >= 2) {
    const b = judged[0];
    const avg = x.agency ? ` (agency average 1 per ${num(Math.max(1, Math.round(1 / x.agency)))})` : '';
    out.push(`Best: ${nm(b)}, 1 interested per ${per(b.sent, b.interested)} sent${avg}. Use its audience or offer for the next campaign.`);
  }
  // 5. The client against the agency average.
  if (x.agency && sent >= 2000) {
    const mine = int / sent;
    if (mine >= x.agency * 1.3) out.push(`Above the agency average: 1 interested per ${per(sent, int || 1)} sent vs 1 per ${num(Math.round(1 / x.agency))}.`);
    else if (mine <= x.agency * 0.7) out.push(`Below the agency average: ${int ? `1 interested per ${per(sent, int)}` : `0 interested in ${num(sent)}`} sent vs 1 per ${num(Math.round(1 / x.agency))}. The offer may need a change (Scribe).`);
  }
  // 6. Nothing coming next while a campaign runs out.
  if (x.planNext.length && !x.building && !/plan the next/.test(x.focus)) {
    const r = x.planNext[0];
    out.push(`Nothing is being built and ${nm(r)} is ${Math.round(r.progress * 100)}% sent: start the next list now (Scout).`);
  }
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
export function clientBlocks(rows: CampaignRow[], activeClients: string[]): { blocks: ClientBlock[]; extra: string[] } {
  const rate = agencyRate(rows);
  const how = new Map(rows.filter((r) => r.group === 'live').map((r) => [r.id, campaignHow(r, rate)]));
  const blocks = activeClients.map((c) => clientBlock(shortClient(c), rows.filter((r) => r.client === c && r.clientActive !== false), how, rate));
  const lost = rows.filter((r) => r.group === 'live' && (r.clientActive === false || (!!r.client && !activeClients.includes(r.client))) && !containerIds(rows).has(r.id));
  // FYI only (Alex 2026-12-10: "don't mark inactive"): no "pause it" or "mark it" advice here.
  const extra = lost.map((r) => `${nm(r)} is still sending for ${shortClient(r.client) || 'an inactive client'} (client marked inactive)`);
  return { blocks, extra };
}

/**
 * The clients the report covers: active ones (Dulcy included). A client whose own workspace is Inactive is left out
 * even when its "(Internal)" workspace is still Active (Alex 2026-12-10: Twenty West, lost 12/1, showed as a client).
 * Pure.
 */
export function reportClients(ws: { id: string; fields: Record<string, unknown> }[], index: Map<string, { key: string; name: string; active: boolean }>): string[] {
  const out = new Map<string, string>();
  for (const [id, c] of index) {
    if (!c.active) continue;
    const mine = ws.filter((w) => index.get(w.id)?.key === c.key);
    const main = mine.filter((w) => !/\(internal\)\s*$/i.test(String(w.fields.Name ?? '')));
    if (main.length && !main.some((w) => String(w.fields.Status ?? '') === 'Active')) continue;
    void id; out.set(c.key, c.name);
  }
  return [...out.values()];
}

/** Read, write and save the report (HQ; Slack is the caller's choice). Returns the text. */
export async function atlasClientReport(db: Db, at: Pick<AirtableClient, 'list'>, now: Date, opts: { dryRun?: boolean; jobId?: number } = {}): Promise<string> {
  const src = await readCampaignsSource(at as any, db);
  const rows = buildRows(src, now.getTime());
  const refs = reportClients(src.ws, clientIndex(src.ws));
  const { blocks, extra } = clientBlocks(rows, refs);
  const text = writeClientReport(blocks, now, extra);
  const lines = text.split('\n');
  await saveReport(db, {
    agent: 'Atlas', kind: 'client_report', title: lines[0].replace(/\*/g, ''), body: lines.slice(1).join('\n'),
    summary: lines.slice(1, 4).join(' ').replace(/\*/g, '').slice(0, 180), data: clientReportData(blocks, extra), dryRun: opts.dryRun, jobId: opts.jobId,
    dedupeKey: `atlas-clients:${opts.jobId ?? now.toISOString().slice(0, 10)}`,
  });
  return text;
}
