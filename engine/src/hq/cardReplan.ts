// Request changes re-plans what approving RUNS, for every card (Alex 2026-12-07: "why does it block? I asked for changes,
// why can't it just update the card" … "make sure the card change is universal. i dont want to run into these again").
//
// Before: most cards went to a reviser that rewrote the text and copied the Action Input byte for byte, then said
// "Can't do: approving runs the same input" (real case: "MJJ (ws 80): warmup daily limit 20 → 30", Alex: "it can be all
// 100", the text said 100 and ✅ would still have run 86 inboxes). Now every card action has a revise path that can
// change its input (ACTION_REVISE below; a test fails when a new card action has none):
//   change     Run Change: Claude re-plans the steps from the notes and the client's inbox list (the same Email Accounts
//              data the inbox limits edit uses); the steps go through checkSteps (the same check as propose_change) and
//              an id guard (inbox ids only from that data; other ids only as on the card or in the notes). SAME card.
//   bounce     Resume Campaign / Remove Inboxes and Resume: which inboxes are removed, from the workspace's inbox list
//              (ids from that data only); no inbox = resume only. SAME card.
//   ladder     Approve List Size: the companies asked (the plan's ladder, same bounds as the ladder). SAME card.
//   purchase   Approve Purchase: how many domains (the replace card's own builder, syncReplaceCard). SAME card.
//   onboard    Approve Onboarding Purchase: the package (Atlas re-quotes on the same card).
//   list / contract   rebuilt by the function that made them (createListCard / createContractCard), on the SAME card.
//   generic    every other card (No-show, None, any new action): the text AND the Action Input JSON; ids, new numbers
//              and new emails must come from the card or the notes; the same keys and types. SAME card.
//   plan / copy / email / settings   the plan's (or replier's) own pipeline re-plans; its new card replaces the old one.
//   routine    Riley's n8n fixes and Ledger's billing: the owner re-plans from live data (n8n / Xero) and posts the card.
//   reply      Echo's replies: the reply text is edited on the card itself.
// Only when the check refuses the new input does the old one stay; the card says exactly why ("Can't do: …").
import { z } from 'zod';
import { DECISIONS, DF } from '../decisions/fields.js';
import type { DecisionCard } from './decisions.js';
import { defaultAsk, inputOf, type ReviseDeps, type RevisionRow } from './cardRevise.js';
import type { ReadyStep, CheckDeps } from '../agents/runChange.js';

export type ReviseWay = 'change' | 'bounce' | 'ladder' | 'purchase' | 'onboard' | 'list' | 'contract' | 'generic' | 'plan' | 'copy' | 'email' | 'settings' | 'routine' | 'reply';
/**
 * Every card action → how Request changes re-plans what approving runs. `inPlace` = the same Decisions record is updated.
 * Keys: every action in decisions/loop.ts ACTIONS, plus Approve Reply and None (a guard test checks it).
 */
export const ACTION_REVISE: Record<string, { way: ReviseWay; inPlace: boolean; how: string }> = {
  'Run Change': { way: 'change', inPlace: true, how: 'Claude re-plans the steps (client inbox list from Email Accounts); checkSteps + id guard' },
  'Resume Campaign': { way: 'bounce', inPlace: true, how: 'which inboxes to remove (workspace inbox list), then resume' },
  'Remove Inboxes and Resume': { way: 'bounce', inPlace: true, how: 'which inboxes to remove (workspace inbox list), then resume' },
  'Approve List Size': { way: 'ladder', inPlace: true, how: 'the companies asked on the plan ladder (ladder bounds)' },
  'Approve Purchase': { way: 'purchase', inPlace: true, how: 'how many domains (syncReplaceCard)' },
  'Approve Onboarding Purchase': { way: 'onboard', inPlace: true, how: 'the package (Atlas re-quotes the same card)' },
  'Start List Only': { way: 'list', inPlace: true, how: 'createListCard on the same record' },
  'Resend Contract': { way: 'contract', inPlace: true, how: 'createContractCard on the same record' },
  'Void Contract': { way: 'contract', inPlace: true, how: 'createContractCard on the same record' },
  'Change and Resend Contract': { way: 'contract', inPlace: true, how: 'createContractCard on the same record' },
  'Start No Show Sequence': { way: 'generic', inPlace: true, how: 'Action Input JSON (ids fixed; email / name / date from the card or notes)' },
  'None': { way: 'generic', inPlace: true, how: 'text (and the pointer input, ids fixed)' },
  'Approve Campaign Plan': { way: 'plan', inPlace: false, how: 'Atlas re-plans the campaign; the new plan card replaces it' },
  'Approve Contact Sample': { way: 'plan', inPlace: false, how: 'Atlas re-plans the campaign; the new plan card replaces it' },
  'Approve Campaign Copy': { way: 'copy', inPlace: false, how: 'Scribe rewrites the copy; approval 2 comes back as a new card' },
  'Email Free Campaign': { way: 'email', inPlace: false, how: 'Atlas redrafts the prospect email; a new card' },
  'Apply Reply Settings': { way: 'settings', inPlace: false, how: 'the replier settings round with the notes; a new card' },
  'Apply Riley Fix': { way: 'routine', inPlace: false, how: 'Riley re-plans the n8n patch from live n8n and posts the card' },
  'Switch Off n8n Workflows': { way: 'routine', inPlace: false, how: 'Riley re-plans the workflow list from live n8n' },
  'Apply Make Change': { way: 'routine', inPlace: false, how: 'Riley re-reads the Make scenario and proposes a new card (propose_make_change)' },
  'Send PPC Invoice': { way: 'routine', inPlace: false, how: 'Ledger redoes the billing run (a new Xero draft: money)' },
  'Mark PPC Invoice Paid': { way: 'routine', inPlace: false, how: 'Ledger redoes the billing run (money)' },
  'Send Reply': { way: 'reply', inPlace: true, how: 'the reply text is edited on the card' },
  'Approve Reply': { way: 'reply', inPlace: true, how: 'the reply text is edited on the card' },
  'Approve Story Week': { way: 'generic', inPlace: true, how: 'Sienna rewrites only the days the notes name (decisionFeedback → storyWeek.reviseWeek); the same card updates' },
};
/** The revise path of a card action; unknown actions get the generic one (text + input, same card). Pure. */
export const reviseWayFor = (action: string): ReviseWay => ACTION_REVISE[action || 'None']?.way ?? 'generic';

// ---------- shared ----------
const clip = (x: unknown, n: number) => { const t = String(x ?? '').trim(); return t.length <= n ? t : `${t.slice(0, n - 1)}…`; };
const oneLine = (x: unknown, n: number) => clip(String(x ?? '').replace(/\s+/g, ' '), n);
const textOf = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();
const askOf = (d: ReviseDeps) => { const a = d.ask !== undefined ? d.ask : defaultAsk(d.cfg); if (!a) throw new Error('no ANTHROPIC_API_KEY on the server'); return a; };
const REC_RE = /\brec[A-Za-z0-9]{14}\b/g;
const REC_ONE = /\brec[A-Za-z0-9]{14}\b/;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** An Issue without the "Changed: / Can't do:" lines an earlier revision put on top. Pure. */
export function baseIssue(issue: string): string {
  return String(issue ?? '').split('\n').filter((l) => !/^(Changed|Can't do):\s/.test(l.trim())).join('\n').trim();
}
/** Details without an earlier revision's "Revised with your notes" / "Revises" lines, plus this one's. Pure. */
export function revisedDetails(details: string, notes: string): string {
  const keep = String(details ?? '').split('\n').filter((l) => !/^(Revised with your notes|Revises):\s/.test(l.trim()) && !/^On approve: runs ".*" with the same input/.test(l.trim()));
  return [...keep, `Revised with your notes: ${oneLine(notes, 300)}`].join('\n').trim().slice(0, 6_000);
}
/** Update the card in place: the fields given, a fresh Slack post (the old message would show the old card). */
export async function writeInPlace(d: Pick<ReviseDeps, 'at'>, rec: string, fields: Record<string, unknown>): Promise<string> {
  await d.at.update(DECISIONS, rec, { ...fields, [DF.status]: 'New', [DF.slackTs]: '', [DF.slackChannel]: '' });
  return rec;
}
/** An Airtable client whose first Decisions create updates `rec` instead (the card's own builder, on the same card). */
export function inPlaceAt<A extends { create: (t: string, f: Record<string, unknown>) => Promise<string>; update: (t: string, id: string, f: Record<string, unknown>) => Promise<unknown> }>(at: A, rec: string): A {
  let used = false;
  const create = async (t: string, f: Record<string, unknown>) => {
    if (t !== DECISIONS) return at.create(t, f);
    if (used) throw new Error('the card builder made a second card');
    used = true;
    const blank = { [DF.issue]: '', [DF.checked]: '', [DF.fix]: '', [DF.details]: '' };
    await at.update(DECISIONS, rec, { ...blank, ...f, [DF.slackTs]: '', [DF.slackChannel]: '' });
    return rec;
  };
  return new Proxy(at, { get: (o, k) => (k === 'create' ? create : (o as any)[k]) }) as A;
}
const topLines = async (changed: string, cant: string) => (await import('./chatPlan.js')).revisedLines({ changed, cant });

// ---------- the client's inboxes (the same source as the inbox limits edit) ----------
export interface InboxLite { id: number; email: string; stage: string; cold: number | null; warmup: number | null }
export type InboxLoader = (teamId: number) => Promise<InboxLite[]>;
const RESTING = (i: InboxLite) => i.stage === 'Resting 7 Days';
const REPLACING = (i: InboxLite) => /^Replace/.test(i.stage);
/** Email Accounts (deliverability source, cached) for one EmailBison workspace: what inboxLimits.planLimitChange reads. */
export function defaultInboxes(d: Pick<ReviseDeps, 'at' | 'db' | 'cfg'>): InboxLoader {
  let model: Promise<{ inboxes: { emailId: number | null; teamId: number | null; email: string; stage: string; dailyLimit: number | null; warmupLimit: number | null }[] }> | null = null;
  return async (teamId) => {
    model ??= (async () => { const D = await import('./deliverability.js'); return D.buildDeliverability(await D.cachedDeliv(d.at, d.db), d.cfg); })();
    return (await model).inboxes.filter((i) => Number(i.teamId) === teamId && Number(i.emailId) > 0)
      .map((i) => ({ id: Number(i.emailId), email: i.email, stage: i.stage, cold: i.dailyLimit, warmup: i.warmupLimit }));
  };
}
/** The inbox list as the model reads it: counts, then one line per inbox. Pure. */
export function inboxBlock(teamId: number, client: string, list: InboxLite[] | null): string[] {
  if (!list) return [`Inboxes of workspace ${teamId}: could not be read (do not add inbox ids).`];
  const resting = list.filter(RESTING).length, replacing = list.filter(REPLACING).length;
  return [`Inboxes of ${client || 'the client'} in EmailBison workspace ${teamId} (Email Accounts records): ${list.length} in all: ${list.length - resting - replacing} sending, ${resting} resting, ${replacing} waiting for a replacement.`,
    ...list.slice(0, 400).map((i) => `${i.id} · ${i.email} · ${i.stage || 'sending'} · cold ${i.cold ?? '?'}/day · warm-up ${i.warmup ?? '?'}/day`)];
}
/** {"inboxes": "all" | "sending" | "resting" | [emails or ids]} → the inbox ids from the list; throws when it cannot. Pure. */
export function inboxIds(sel: unknown, list: InboxLite[] | null, teamId: number): number[] {
  if (!list) throw new Error(`the inbox list of workspace ${teamId} could not be read, so no inbox can be added`);
  const s = sel && typeof sel === 'object' && !Array.isArray(sel) && 'inboxes' in (sel as object) ? (sel as any).inboxes : sel;
  if (s === 'all') return list.map((i) => i.id);
  if (s === 'sending') return list.filter((i) => !RESTING(i) && !REPLACING(i)).map((i) => i.id);
  if (s === 'resting') return list.filter(RESTING).map((i) => i.id);
  if (Array.isArray(s)) {
    return s.map((x) => {
      const hit = list.find((i) => (typeof x === 'number' || /^\d+$/.test(String(x)) ? i.id === Number(x) : i.email.toLowerCase() === String(x).trim().toLowerCase()));
      if (!hit) throw new Error(`${oneLine(x, 80)} is not an inbox of workspace ${teamId}`);
      return hit.id;
    });
  }
  throw new Error('inboxes must be "all", "sending", "resting" or a list of inbox emails');
}

// ---------- Run Change (Alex 2026-12-07) ----------
/** A stored step back in propose_change's format (what the model reads and writes). Pure. */
export function proposedOf(s: ReadyStep): Record<string, unknown> {
  if (s.system === 'airtable') {
    const fields = s.fields ? Object.fromEntries(Object.entries(s.fields).map(([id, v]) => [s.names?.[id] ?? id, v])) : undefined;
    return { system: 'airtable', op: s.op, table: s.table, ...(s.record_id ? { record_id: s.record_id } : {}), ...(fields ? { fields } : {}) };
  }
  if (s.system === 'emailbison') return { system: 'emailbison', workspace: s.teamId, method: s.method, path: s.path, ...(s.body !== undefined ? { body: s.body } : {}) };
  if (s.system === 'engine') return { system: 'engine', job: s.job, input: s.input, ...(s.record_id ? { record_id: s.record_id } : {}) };
  return { ...s };
}
const ID_KEY = /(^|_)(ids?|recs?)$|[a-z](Id|Ids|Rec|Recs)$/;
const SENDER_KEY = /^sender_?email_?ids?$|^sender_?ids?$|^removeSenderIds$/i;
/** Every number and rec id written anywhere in a value (strings included). Pure. */
function tokens(v: unknown, nums = new Set<number>(), recs = new Set<string>()): { nums: Set<number>; recs: Set<string> } {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
  for (const m of s.matchAll(/\d+/g)) nums.add(Number(m[0]));
  for (const m of s.matchAll(REC_RE)) recs.add(m[0]);
  return { nums, recs };
}
/** The sender ids under inbox keys in a body, by key. */
/** A body stored as JSON text (Run Change), as an object; anything else as it is. Pure. */
const asObj = (b: unknown): unknown => { if (typeof b !== 'string') return b; try { return JSON.parse(b); } catch { return b; } };
function senderIds(body: unknown, out: number[] = []): number[] {
  body = asObj(body);
  if (Array.isArray(body)) body.forEach((x) => senderIds(x, out));
  else if (body && typeof body === 'object') for (const [k, v] of Object.entries(body)) {
    if (SENDER_KEY.test(k)) (Array.isArray(v) ? v : [v]).forEach((x) => out.push(Number(x)));
    else senderIds(v, out);
  }
  return out;
}
/** Replace {"inboxes": …} with real ids from the workspace's list. Throws a plain reason. Pure. */
export function expandInboxRefs(body: unknown, list: InboxLite[] | null, teamId: number): unknown {
  // Run Change stores an EmailBison body as JSON text: expand inside it and keep it as text (MJJ warmup card, 2026-12-07).
  if (typeof body === 'string') {
    if (!body.includes('"inboxes"')) return body;
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { return body; }
    return JSON.stringify(expandInboxRefs(parsed, list, teamId));
  }
  if (Array.isArray(body)) return body.map((x) => expandInboxRefs(x, list, teamId));
  if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>;
    if (Object.keys(o).length === 1 && 'inboxes' in o) return inboxIds(o, list, teamId);
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, expandInboxRefs(v, list, teamId)]));
  }
  return body;
}
/**
 * Ids are never invented (Alex 2026-12-07): inbox ids only from the workspace's inbox list (or as on the card); the
 * workspace, record ids, path numbers and other ids only as on the card or in Alex's notes. null = fine. Pure.
 */
export function idProblem(neu: ReadyStep[], old: ReadyStep[], inboxes: Map<number, InboxLite[] | null>, notes: string): string | null {
  const known = tokens(old); tokens(notes, known.nums, known.recs);
  const oldTeams = new Set(old.filter((s) => s.system === 'emailbison').map((s) => Number((s as any).teamId)));
  const oldSenders = new Set(senderIds(old.map((s) => (s as any).body)));
  const idKeysOk = (v: unknown, where: string): string | null => {
    if (Array.isArray(v)) { for (const x of v) { const p = idKeysOk(x, where); if (p) return p; } return null; }
    if (!v || typeof v !== 'object') return null;
    for (const [k, x] of Object.entries(v)) {
      if (SENDER_KEY.test(k)) continue;
      if (ID_KEY.test(k)) {
        const t = tokens(x);
        const bad = [...t.nums].find((n) => !known.nums.has(n)) ?? [...t.recs].find((r) => !known.recs.has(r));
        if (bad !== undefined) return `${where}: ${k} ${bad} is not on the card or in your notes`;
      } else { const p = idKeysOk(x, where); if (p) return p; }
    }
    return null;
  };
  for (const [i, s] of neu.entries()) {
    const at = `step ${i + 1}`;
    if (s.system === 'emailbison') {
      if (!oldTeams.has(Number(s.teamId))) return `${at}: workspace ${s.teamId} is not the card's workspace (ask for a card in that workspace)`;
      const list = inboxes.get(Number(s.teamId)) ?? null;
      const ok = new Set((list ?? []).map((x) => x.id));
      const badSender = senderIds(s.body).find((n) => !ok.has(n) && !oldSenders.has(n));
      if (badSender !== undefined) return `${at}: inbox id ${badSender} is not one of the client's inboxes${list ? '' : ' (the inbox list could not be read)'}`;
      const badPath = (s.path.match(/\d+/g) ?? []).map(Number).find((n) => !known.nums.has(n) && !ok.has(n));
      if (badPath !== undefined) return `${at}: ${badPath} in ${s.path} is not on the card or in your notes`;
      const p = idKeysOk(asObj(s.body), at); if (p) return p;
    } else if (s.system === 'airtable') {
      if (s.record_id && !known.recs.has(s.record_id)) return `${at}: record ${s.record_id} is not on the card or in your notes`;
      const bad = [...tokens(s.fields ?? {}).recs].find((r) => !known.recs.has(r));
      if (bad) return `${at}: record ${bad} is not on the card or in your notes`;
    } else if (s.system === 'engine') {
      if (s.record_id && !known.recs.has(s.record_id)) return `${at}: record ${s.record_id} is not on the card or in your notes`;
      const p = idKeysOk(s.input, at); if (p) return p;
    }
  }
  return null;
}
/** What changed in the steps, as the engine sees it ("step 1: 86 → 100 inboxes"). Pure. */
export function stepsDelta(old: ReadyStep[], neu: ReadyStep[]): string[] {
  const out: string[] = [];
  if (old.length !== neu.length) out.push(`steps ${old.length} → ${neu.length}`);
  neu.forEach((s, i) => {
    const o = old[i];
    if (!o || JSON.stringify(o) === JSON.stringify(s)) return;
    const a = senderIds((o as any).body).length, b = senderIds((s as any).body).length;
    out.push(a !== b ? `step ${i + 1}: ${a} → ${b} inboxes` : `step ${i + 1} changed`);
  });
  return out;
}

export const ChangeOut = z.object({
  title: z.string().describe('One line, numbers as digits, matching what the steps now do'),
  issue: z.string().describe('Why, short (the card\'s Issue)'),
  checked: z.string().describe('What was checked'),
  steps: z.string().describe('The FULL new steps as a JSON array, in the same format as the current steps; "" when the notes change only the card text'),
  changed: z.string().describe('One short line: what you changed, e.g. "warm-up limit on all 100 inboxes, not 86"'),
  cant: z.string().describe('Empty when every requested change was made. Else one short line: what could not be done and why'),
});
export const CHANGE_SYSTEM = `You revise a "Run Change" Decision card for Alex (Dulcy, a cold email agency). Approving the card runs its steps (shown as JSON) in order. Alex sent it back with notes. Apply his notes to the STEPS and to the card text, so what approving runs matches the card.
Rules: change only what the notes ask; keep every other step, system, workspace, method, path and value exactly as it is. Never invent ids. Inbox (sender email) ids come only from the inbox list given: to use inboxes, write {"inboxes":"all"} (every inbox listed), {"inboxes":"sending"} (all but resting and waiting for a replacement), {"inboxes":"resting"} or {"inboxes":["a@x.com", …]} in place of the id list, and the engine fills in the real ids. Every other id (workspace, campaign, record) only as it is on the card or in his notes. steps = the FULL new list as JSON (same format), or "" when only the text changes. If a note asks for something these steps cannot do (another client's workspace, a purchase, money), keep the steps, put it in cant (one line: what, and why) and say what to do instead. Short lines, numbers as digits, never invent results, prices or dates. Do not repeat changed or cant in issue: the engine puts them on top.`;

export async function reviseRunChange(d: ReviseDeps, row: RevisionRow, card: DecisionCard, fields: Record<string, unknown>): Promise<string> {
  const ask = askOf(d);
  const R = await import('../agents/runChange.js');
  const input = inputOf(fields);
  const old = (Array.isArray(input.steps) ? input.steps : []) as ReadyStep[];
  const load = d.inboxes ?? defaultInboxes(d);
  const lists = new Map<number, InboxLite[] | null>();
  const listOf = async (t: number) => { if (!lists.has(t)) lists.set(t, await load(t).catch(() => null)); return lists.get(t)!; };
  const teams = [...new Set(old.filter((s) => s.system === 'emailbison').map((s) => Number((s as any).teamId)))];
  const blocks: string[] = [];
  for (const t of teams) blocks.push(...inboxBlock(t, String((old.find((s) => (s as any).teamId === t) as any)?.client ?? card.client), await listOf(t)), '');
  const user = [
    `Agent: ${card.agent || 'Ada'}${card.client ? ` · Client: ${card.client}` : ''}`,
    '', 'The card as it stands:',
    `Title: ${card.title}`, `Issue: ${clip(baseIssue(card.issue), 1_500)}`, `Checked: ${clip(card.checked, 1_500)}`, `Proposed: ${clip(card.fix, 2_000)}`,
    '', 'The steps approving runs now (JSON):', JSON.stringify(old.map(proposedOf)),
    '', ...blocks, 'Alex\'s notes:', row.notes,
  ].join('\n');
  const out = await ask(ChangeOut, CHANGE_SYSTEM, user);
  const raw = String(out.steps ?? '').trim();
  let steps = old, problem = '';
  if (raw && raw !== '[]') {
    try {
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw new Error('the new steps were not valid JSON'); }
      const { STAGES } = await import('../stages/index.js');
      const deps: CheckDeps = { at: d.at as any, knowledgeDir: d.cfg.knowledgeDir, workspace: async (w) => (await import('./chatBison.js')).bisonWorkspace(d.at, w), jobKinds: Object.keys(STAGES), ...(d.checkDeps ?? {}) };
      const ready = await R.checkSteps(parsed, deps);
      for (const s of ready) if (s.system === 'emailbison' && s.body !== undefined) s.body = expandInboxRefs(s.body, await listOf(s.teamId), s.teamId);
      const why = idProblem(ready, old, lists, row.notes);
      if (why) throw new Error(why);
      steps = ready;
    } catch (e) { problem = String((e as Error)?.message ?? e).slice(0, 400); steps = old; }
  }
  // An inbox selector already on the card (left by an earlier revision) is filled in too, even when the notes change
  // no step ("no change needed: the step already targets all 100", MJJ warmup card 2026-12-07).
  if (!problem && steps.some((st) => st.system === 'emailbison' && /"inboxes"\s*:/.test(typeof (st as any).body === 'string' ? (st as any).body : JSON.stringify((st as any).body ?? null)))) {
    try {
      steps = await Promise.all(steps.map(async (st) => (st.system === 'emailbison' && (st as any).body !== undefined
        ? { ...st, body: expandInboxRefs((st as any).body, await listOf(Number((st as any).teamId)), Number((st as any).teamId)) } as ReadyStep : st)));
    } catch (e) { problem = String((e as Error)?.message ?? e).slice(0, 400); steps = old; }
  }
  const same = JSON.stringify(steps) === JSON.stringify(old);
  if (problem) {
    const top = await topLines('nothing: approving runs the same steps as before', [String(out.cant ?? '').trim(), `the new steps were refused (${problem})`].filter(Boolean).join('; '));
    return writeInPlace(d, row.decision_rec, { [DF.issue]: [...top, baseIssue(card.issue)].join('\n').slice(0, 5_000), [DF.details]: revisedDetails(card.details, row.notes) });
  }
  const said = String(out.changed ?? '').trim();
  const changed = [said, ...stepsDelta(old, steps).filter((l) => !said.includes(l.replace(/^step \d+: /, '')))].filter(Boolean).join('; ') || 'the card text, from your notes';
  const top = await topLines(changed, String(out.cant ?? ''));
  const title = oneLine(out.title, 200) || card.title;
  // Copy changes: the emails as the copy card shows them, from the campaign now (Alex 2026-12-08).
  const { copyPreview, beforeCopy } = await import('../campaign/copyCard.js');
  const pv = await copyPreview(d.at as any, steps).catch(() => ({ steps, checked: '' }));
  steps = pv.steps as ReadyStep[];
  const f = R.changeCardFields({ agent: card.agent || 'Ada', title, why: '', steps, by: typeof input.by === 'string' ? input.by : undefined, follows: typeof input.follows === 'string' ? input.follows : undefined });
  const ownChecked = pv.checked ? clip(beforeCopy(String(out.checked ?? '')), 2_000) : '';
  return writeInPlace(d, row.decision_rec, {
    [DF.title]: title, [DF.issue]: [...top, clip(baseIssue(out.issue), 3_000) || baseIssue(card.issue)].join('\n').slice(0, 5_000), [DF.checked]: pv.checked ? [ownChecked, pv.checked].filter(Boolean).join('\n\n').slice(0, 30_000) : clip(out.checked, 2_000) || card.checked,
    [DF.fix]: f[DF.fix], [DF.details]: revisedDetails(card.details, row.notes),
    // Unchanged steps keep the stored input byte for byte.
    [DF.actionInput]: same ? textOf(fields[DF.actionInput]) : f[DF.actionInput],
  });
}

// ---------- bounce cards: which inboxes are removed before the resume ----------
export const BounceOut = z.object({
  title: z.string(), issue: z.string(), checked: z.string(),
  remove: z.string().describe('The inboxes to remove before resuming, as JSON: a list of inbox emails, {"inboxes":"all"|"sending"|"resting"}, [] to resume only, or "" to keep them as they are'),
  changed: z.string(), cant: z.string(),
});
export const BOUNCE_SYSTEM = `You revise a bounce Decision card for Alex (Dulcy). Approving it removes the listed inboxes from ONE EmailBison campaign (if any) and resumes it. Alex sent it back with notes. Apply them to the inboxes removed and to the card text. Inboxes only from the list given (never invent one); the campaign and workspace stay. remove = JSON list of inbox emails ([] = resume only), or "" to keep. Anything approving cannot do = cant (one line, what and why). Short lines, numbers as digits. Do not repeat changed or cant in issue.`;
export async function reviseBounce(d: ReviseDeps, row: RevisionRow, card: DecisionCard, fields: Record<string, unknown>): Promise<string> {
  const ask = askOf(d);
  const i = inputOf(fields);
  const teamId = Number(i.teamId) || 0, campaignId = Number(i.campaignId) || 0;
  const list = teamId ? await (d.inboxes ?? defaultInboxes(d))(teamId).catch(() => null) : null;
  const was = (Array.isArray(i.removeSenderIds) ? i.removeSenderIds : []).map(String);
  const emailOf = (id: string) => list?.find((x) => String(x.id) === id)?.email ?? id;
  const user = [`Campaign ${campaignId} (${String(i.name ?? '')}), workspace ${teamId}.`, `Title: ${card.title}`, `Issue: ${clip(baseIssue(card.issue), 1_500)}`, `Checked: ${clip(card.checked, 1_500)}`, `Proposed: ${clip(card.fix, 1_500)}`,
    `Removed on approve now: ${was.length ? was.map(emailOf).join(', ') : 'none (resume only)'}`, '', ...inboxBlock(teamId, card.client, list), '', 'Alex\'s notes:', row.notes].join('\n');
  const out = await ask(BounceOut, BOUNCE_SYSTEM, user);
  let remove = was, problem = '';
  const raw = String(out.remove ?? '').trim();
  if (raw) {
    try {
      let sel: unknown; try { sel = JSON.parse(raw); } catch { throw new Error('the inbox list was not valid JSON'); }
      const ids = (Array.isArray(sel) && !sel.length ? [] : inboxIds(sel, list, teamId)).map(String);
      remove = [...new Set(ids)];
    } catch (e) { problem = String((e as Error)?.message ?? e); remove = was; }
  }
  if (!teamId || !campaignId) problem ||= 'the card has no campaign / workspace';
  const action = remove.length ? 'Remove Inboxes and Resume' : 'Resume Campaign';
  const line = remove.length ? `On ✅: remove ${remove.length} inbox${remove.length === 1 ? '' : 'es'} (${remove.map(emailOf).join(', ')}) from campaign ${campaignId}, then resume it.` : `On ✅: resume campaign ${campaignId} (no inbox removed).`;
  const top = await topLines(problem ? 'nothing: approving does the same as before' : String(out.changed ?? '') || 'the card, from your notes', [String(out.cant ?? '').trim(), problem ? `the new inboxes were refused (${problem})` : ''].filter(Boolean).join('; '));
  if (problem) return writeInPlace(d, row.decision_rec, { [DF.issue]: [...top, baseIssue(card.issue)].join('\n'), [DF.details]: revisedDetails(card.details, row.notes) });
  return writeInPlace(d, row.decision_rec, {
    [DF.title]: oneLine(out.title, 200) || card.title, [DF.issue]: [...top, clip(baseIssue(out.issue), 3_000) || baseIssue(card.issue)].join('\n'), [DF.checked]: clip(out.checked, 3_000) || card.checked,
    [DF.fix]: line, [DF.details]: revisedDetails(card.details, row.notes), [DF.action]: action,
    [DF.actionInput]: JSON.stringify({ ...i, removeSenderIds: remove }),
  });
}

// ---------- Approve List Size: the companies asked ----------
export const LadderOut = z.object({ companies: z.number().int().describe('The new number of COMPANIES to expand to (0 = keep). If Alex gives verified leads, convert with the measured yield shown'), changed: z.string(), cant: z.string() });
export async function reviseLadder(d: ReviseDeps, row: RevisionRow, card: DecisionCard, fields: Record<string, unknown>): Promise<string> {
  const ask = askOf(d);
  const planId = Number(inputOf(fields).planId) || 0;
  const p = (await d.db.query(`SELECT ladder FROM campaign_plans WHERE id=$1 AND state='approval_ladder' AND decision_rec=$2`, [planId, row.decision_rec])).rows[0];
  const lad = p?.ladder as { asked?: number; target: number; tam: number | null; rungs?: { companies: number; leads: number; yield: number | null }[] } | undefined;
  const asked = Number(lad?.asked) || 0;
  const out = await ask(LadderOut, 'You revise an "Approve List Size" card: approving expands a campaign\'s lead list to N companies (only new companies are searched and paid for). Alex sent it back with notes. Return the new N (companies), or 0 to keep it; anything else he asks that this card cannot do = cant (one line, why). Never invent numbers.',
    [`Asked now: ${asked} companies (current target ${lad?.target ?? 'UNKNOWN'}, market size ${lad?.tam ?? 'UNKNOWN'}).`, ...(lad?.rungs ?? []).map((g) => `Measured: ${g.companies} companies → ${g.leads} verified leads${g.yield !== null ? ` (${g.yield} per company)` : ''}`), '', 'Alex\'s notes:', row.notes].join('\n'));
  const { LADDER_MAX_COMPANIES } = await import('../leadlist/ladder.js');
  const to = Math.round(Number(out.companies) || 0);
  const cap = Math.min(LADDER_MAX_COMPANIES, lad?.tam && lad.tam > 0 ? Math.round(lad.tam) : LADDER_MAX_COMPANIES);
  const problem = !lad || !asked ? 'the plan is no longer waiting on this size' : to && to <= lad.target ? `${to} companies is not more than the list already has (${lad.target})` : to > cap ? `${to} companies is past the cap (${cap})` : '';
  const n = (x: number) => x.toLocaleString('en-US');
  if (problem || !to || to === asked) {
    const top = await topLines(problem || !to ? 'nothing: approving asks for the same size' : String(out.changed ?? ''), [String(out.cant ?? '').trim(), problem ? `the new size was refused (${problem})` : ''].filter(Boolean).join('; '));
    return writeInPlace(d, row.decision_rec, { [DF.issue]: [...top, baseIssue(card.issue)].join('\n'), [DF.details]: revisedDetails(card.details, row.notes) });
  }
  await d.db.query(`UPDATE campaign_plans SET ladder=jsonb_set(ladder, '{asked}', to_jsonb($2::int)), updated_at=now() WHERE id=$1 AND state='approval_ladder'`, [planId, to]);
  const swap = (s: string) => s.split(n(asked)).join(n(to));
  const top = await topLines(String(out.changed ?? '').trim() || `companies ${n(asked)} → ${n(to)}`, String(out.cant ?? ''));
  return writeInPlace(d, row.decision_rec, { [DF.title]: swap(card.title), [DF.fix]: swap(card.fix), [DF.issue]: [...top, baseIssue(card.issue)].join('\n'), [DF.details]: revisedDetails(card.details, row.notes) });
}

// ---------- Approve Purchase (replace domains) and Approve Onboarding Purchase ----------
const CountOut = z.object({ count: z.number().int().describe('The new number (0 = keep)'), changed: z.string(), cant: z.string() });
export async function revisePurchase(d: ReviseDeps, row: RevisionRow, card: DecisionCard): Promise<string> {
  const ask = askOf(d);
  const out = await ask(CountOut, 'You revise the "Replace N domains?" card: approving buys replacements for the N worst domains listed. Alex sent it back with notes. Return how many domains (count; 0 = keep). Anything else = cant (one line, why: this card only sets how many). Never invent numbers.', `The card:\n${card.title}\n${clip(card.fix, 3_000)}\n\nAlex's notes:\n${row.notes}`);
  const k = Math.round(Number(out.count) || 0);
  if (k > 0) {
    const { createAirtableClient } = await import('../providers/airtable.js');
    const at = d.cfg.airtableApiKey ? createAirtableClient({ apiKey: d.cfg.airtableApiKey, baseId: d.cfg.airtableBaseId, baseUrl: d.cfg.airtableBaseUrl }) : (d.at as any);
    const x = await (await import('../stages/replaceBatch.js')).syncReplaceCard(at, d.db, { count: k, cfg: d.cfg });
    if (x.decision && x.decision !== row.decision_rec) return x.decision;
    return row.decision_rec;
  }
  const top = await topLines('nothing: approving buys the same domains', String(out.cant ?? '').trim() || 'no number of domains in the notes');
  return writeInPlace(d, row.decision_rec, { [DF.issue]: [...top, baseIssue(card.issue)].join('\n'), [DF.details]: revisedDetails(card.details, row.notes) });
}
/** Onboarding: the package from the notes; Atlas re-quotes the same card (the revision then waits for it: in place). null = handed over. */
export async function reviseOnboard(d: ReviseDeps, row: RevisionRow, card: DecisionCard, fields: Record<string, unknown>): Promise<string | null> {
  const ask = askOf(d);
  const oid = Number(inputOf(fields).onboardingId) || 0;
  const out = await ask(CountOut, 'You revise an "Onboard <client>" purchase card: approving buys the package of N domains Atlas quoted. Alex sent it back with notes. Return the number of domains (count; 0 = keep). Anything else = cant (one line, why). Never invent numbers.', `The card:\n${card.title}\n${clip(card.fix, 3_000)}\n\nAlex's notes:\n${row.notes}`);
  const k = Math.round(Number(out.count) || 0);
  const ws = oid && k > 0 ? (await d.db.query(`SELECT ws_rec FROM client_onboarding WHERE id=$1`, [oid])).rows[0] : null;
  if (ws) {
    const a = await (await import('../agents/onboarding.js')).onboardingAction(d.db, d.cfg, String(ws.ws_rec), { action: 'package', domains: k }, row.by_name || 'Alex');
    if (a.status === 200) { await d.db.query(`UPDATE hq_card_revisions SET kind='inplace' WHERE id=$1 AND state='working'`, [row.id]); return null; }
    out.cant = [String(out.cant ?? '').trim(), `the package was refused (${a.error ?? a.status})`].filter(Boolean).join('; ');
  }
  const top = await topLines('nothing: approving buys the same package', String(out.cant ?? '').trim() || 'no number of domains in the notes');
  return writeInPlace(d, row.decision_rec, { [DF.issue]: [...top, baseIssue(card.issue)].join('\n'), [DF.details]: revisedDetails(card.details, row.notes) });
}

// ---------- every other card: text AND Action Input ----------
/**
 * The generic input check: a JSON object with the same keys and types; ids unchanged; a new number or email only when
 * it is on the card or in Alex's notes. null = fine. Pure.
 */
export function genericInputProblem(old: Record<string, unknown>, neu: unknown, sources: string): string | null {
  if (!neu || typeof neu !== 'object' || Array.isArray(neu)) return 'the new input is not a JSON object';
  const n = neu as Record<string, unknown>;
  const ok = tokens(sources); const emails = new Set((sources.match(EMAIL_RE) ?? []).map((e) => e.toLowerCase()));
  const a = Object.keys(old).sort().join(','), b = Object.keys(n).sort().join(',');
  if (a !== b) return `the input keys changed (${a || 'none'} → ${b || 'none'})`;
  for (const k of Object.keys(old)) {
    const o = old[k], v = n[k];
    if (JSON.stringify(o) === JSON.stringify(v)) continue;
    if (ID_KEY.test(k) || REC_ONE.test(JSON.stringify(o ?? ''))) return `${k} is an id and stays as it is`;
    if (typeof o !== typeof v || Array.isArray(o) !== Array.isArray(v)) return `${k} changed type`;
    const t = tokens(v);
    const num = [...t.nums].find((x) => !ok.nums.has(x));
    if (num !== undefined) return `${k}: ${num} is not on the card or in your notes`;
    const mail = (JSON.stringify(v).match(EMAIL_RE) ?? []).find((e) => !emails.has(e.toLowerCase()));
    if (mail) return `${k}: ${mail} is not on the card or in your notes`;
  }
  return null;
}
