// "Run Change": ONE Decision card type that lets any agent do any change in the systems it is connected to, on Alex's
// Approve (Alex 2026-12-02: "agents work like real employees with full access, and my approval is the only gate. No
// more one-off tools per command"). An agent proposes the exact steps (propose_change in HQ chat, or a routine writing a
// Decisions row with Action "Run Change" and this Action Input); the card shows every step in plain words; Alex
// approves; the engine runs the steps in order, stops at the first failure and writes what was done on the card.
// Steps:
//   airtable   create / update / delete one record in a known table (names → IDs from the base schema)
//   emailbison any POST / PUT / PATCH / DELETE of the EmailBison API in one client workspace, with its own key
//   engine     start any engine job (verify a list, resume a campaign, re-run a step…) with its input
// Never: secret fields, workspace switching / users / API tokens, purchases and money jobs (they have their own cards),
// another Run Change. Auto-approve rules are unchanged: a card with a delete or a money word waits for Alex's own tap
// (autoApprove.holdReason reads the card's Proposed text, which lists every step).
import { DECISIONS, DF } from '../decisions/fields.js';
import { createAirtableClient } from '../providers/airtable.js';
import { bisonForTeam } from '../providers/emailbison.js';
import { PermanentError } from '../errors.js';
import { enqueue } from '../queue.js';
import type { Config } from '../config.js';
import type { Stage } from '../stages/index.js';
import { allowedField, fieldByName, findLookupTable, loadSchema, type LookupAirtable, type SchemaTable } from '../hq/chatLookup.js';
// Contracts (Alex 2026-12-03): Action / Review Status only through Cole's approved contract cards; Status, Contract ID, PDF never.
import { CONTRACTS_TABLE, contractWriteProblem } from '../hq/contractGuard.js';
import { SERVICES, SERVICE_NAMES, callService, cleanPath } from '../hq/connected.js';
import { COPY_FIELD_IDS, RESUBMIT_NOTE, cleanCopyFields, emailList, isCopyStep, resubmitToClient } from '../campaign/copyCard.js';

export const RUN_CHANGE_ACTION = 'Run Change';
export const RUN_CHANGE_KIND = 'agent.run_change';
/** Riley's System Issues table (agents/riley.ts ISSUES). */
export const SYSTEM_ISSUES_TABLE = 'tblZvXQongRlV0vsl';
const MAX_STEPS = 20;
/** Engine jobs a Run Change never starts: purchases and money have their own cards; no recursion. */
export const BLOCKED_JOBS = /^(account\.approve_purchase|atlas\.onboard_approve|ledger\.|decision\.|agent\.run_change)$|purchase|payroll|\.pay$/;
const BLOCKED_BISON_PATH = /switch-workspace|\/api\/users\b|api-tokens|\/tokens?\b|\/api\/workspaces\b(?!\/v1\.1\/stats)/i;

export type AirtableStep = { system: 'airtable'; op: 'create' | 'update' | 'delete'; table: string; record_id?: string; fields?: Record<string, unknown> };
/** Cards keep an EmailBison body as JSON text; EmailBison needs the object (MJJ warmup card, 2026-12-07: a text body came back 422 "field is required"). */
export function bisonBody(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  const t = body.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return body;
  try { return JSON.parse(t); } catch { return body; }
}

export type BisonStep = { system: 'emailbison'; workspace: string | number; method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: unknown };
export type EngineStep = { system: 'engine'; job: string; input?: Record<string, unknown>; record_id?: string };
export type GoogleChatStep = { system: 'googlechat'; space: string; text: string; thread?: string };
export type ApiStep = { system: 'api'; service: string; method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: unknown };
export type ChangeStep = AirtableStep | BisonStep | EngineStep | GoogleChatStep | ApiStep;
/** A step checked and resolved to IDs, as stored on the card (Action Input). */
export type ReadyStep =
  | { system: 'airtable'; op: 'create' | 'update' | 'delete'; table: string; tableId: string; record_id?: string; fields?: Record<string, unknown>; names?: Record<string, string>; label?: string; changedEmails?: number[] }
  | { system: 'emailbison'; teamId: number; client: string; method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: unknown }
  | { system: 'engine'; job: string; input: Record<string, unknown>; record_id?: string }
  | { system: 'googlechat'; space: string; text: string; thread?: string }
  | { system: 'api'; service: string; method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: unknown };

const isRec = (x: unknown) => /^rec[A-Za-z0-9]{14}$/.test(String(x ?? ''));
const short = (v: unknown) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > 160 ? `${s.slice(0, 157)}…` : s; };

/** The step in plain words, as the card shows it (and auto-approve reads it). Pure. */
export function stepLine(s: ReadyStep, i: number): string {
  if (s.system === 'airtable') {
    // Copy on a Campaign (Alex 2026-12-08): the card shows the emails above, like the copy card; this line just says where.
    if (isCopyStep(s)) {
      const rest = Object.entries(s.names ?? {}).filter(([id]) => !COPY_FIELD_IDS.includes(id)).map(([id, name]) => `${name} = ${short(s.fields![id])}`).join('; ');
      return `${i + 1}. Save the new copy shown above to "${s.label || 'the campaign'}" (${emailList(s.changedEmails ?? [])})${rest ? `; also ${rest}` : ''}. ${RESUBMIT_NOTE}`;
    }
    const what = s.op === 'delete' ? `DELETE record ${s.record_id} from ${s.table}` : s.op === 'create' ? `Create a record in ${s.table}` : `Update record ${s.record_id} in ${s.table}`;
    const fields = s.fields ? Object.entries(s.names ?? {}).map(([id, name]) => `${name} = ${short(s.fields![id])}`).join('; ') : '';
    return `${i + 1}. Airtable: ${what}${fields ? `: ${fields}` : ''}`;
  }
  if (s.system === 'emailbison') return `${i + 1}. EmailBison (${s.client || `workspace ${s.teamId}`}): ${s.method === 'DELETE' ? 'DELETE' : s.method} ${s.path}${s.body !== undefined ? ` with ${short(s.body)}` : ''}`;
  if (s.system === 'googlechat') return `${i + 1}. Google Chat (${s.space}), as Alex: "${short(s.text)}"`;
  if (s.system === 'api') return `${i + 1}. ${SERVICES[s.service]?.label ?? s.service}: ${s.method} ${s.path}${s.body !== undefined ? ` with ${short(s.body)}` : ''}`;
  return `${i + 1}. Engine: run ${s.job}${s.record_id ? ` on ${s.record_id}` : ''}${Object.keys(s.input).length ? ` with ${short(s.input)}` : ''}`;
}

export interface CheckDeps { at: LookupAirtable; knowledgeDir: string; workspace: (want: string) => Promise<{ teamId: number; client: string }>; jobKinds: string[] }

/** Check every step and resolve names to IDs. Throws a plain message (shown to the agent) when one may not run. */
export async function checkSteps(steps: unknown, d: CheckDeps): Promise<ReadyStep[]> {
  if (!Array.isArray(steps) || !steps.length) throw new Error('steps: at least one change');
  if (steps.length > MAX_STEPS) throw new Error(`at most ${MAX_STEPS} steps per card: split the work`);
  let tables: SchemaTable[] | null = null;
  const out: ReadyStep[] = [];
  for (const [i, raw] of steps.entries()) {
    const s = raw as ChangeStep;
    const at = `step ${i + 1}`;
    if (s?.system === 'airtable') {
      if (!['create', 'update', 'delete'].includes(s.op)) throw new Error(`${at}: op must be create, update or delete`);
      const reg = findLookupTable(String(s.table ?? ''));
      if (!reg) throw new Error(`${at}: unknown table "${s.table}"`);
      tables ??= (await loadSchema(d.at, d.knowledgeDir)).tables;
      const t = tables.find((x) => x.id === reg.id);
      if (!t) throw new Error(`${at}: the schema of ${reg.key} is not available right now`);
      if (s.op !== 'create' && !isRec(s.record_id)) throw new Error(`${at}: record_id (rec…) is needed to ${s.op}`);
      const fields: Record<string, unknown> = {}; const names: Record<string, string> = {};
      if (s.op !== 'delete') {
        const entries = Object.entries(s.fields ?? {});
        if (!entries.length) throw new Error(`${at}: fields to ${s.op}`);
        for (const [name, value] of entries.slice(0, 40)) {
          const f = fieldByName(t, name);
          if (!f) throw new Error(`${at}: no field "${name}" in ${t.name}`);
          if (allowedField(f, { owner: true }) === 'secret') throw new Error(`${at}: ${f.name} is a secret field: never written by an agent`);
          if (['formula', 'rollup', 'count', 'lookup', 'multipleLookupValues', 'createdTime', 'lastModifiedTime', 'autoNumber', 'button'].includes(f.type)) throw new Error(`${at}: ${f.name} is computed (${f.type}) and cannot be written`);
          fields[f.id] = value; names[f.id] = f.name;
        }
        const guard = t.id === CONTRACTS_TABLE ? contractWriteProblem(fields) : null;
        if (guard) throw new Error(`${at}: ${guard}`);
      }
      out.push({ system: 'airtable', op: s.op, table: t.name, tableId: t.id, ...(s.record_id ? { record_id: String(s.record_id) } : {}), ...(s.op !== 'delete' ? { fields: cleanCopyFields(t.id, fields), names } : {}) });
    } else if (s?.system === 'emailbison') {
      const method = String(s.method ?? '').toUpperCase() as BisonStep['method'];
      if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error(`${at}: method must be POST, PUT, PATCH or DELETE (reads use emailbison_get)`);
      const path = String(s.path ?? '');
      if (!path.startsWith('/api/') || path.includes('..') || BLOCKED_BISON_PATH.test(path)) throw new Error(`${at}: path must be an /api/ path; workspace switching, users and API tokens are never changed`);
      const w = await d.workspace(String(s.workspace ?? ''));
      out.push({ system: 'emailbison', teamId: w.teamId, client: w.client, method, path, ...(s.body !== undefined ? { body: s.body } : {}) });
    } else if (s?.system === 'engine') {
      const job = String(s.job ?? '');
      if (!d.jobKinds.includes(job)) throw new Error(`${at}: unknown engine job "${job}"`);
      if (BLOCKED_JOBS.test(job)) throw new Error(`${at}: ${job} has its own card (purchases and money always do)`);
      out.push({ system: 'engine', job, input: (s.input && typeof s.input === 'object' ? s.input : {}) as Record<string, unknown>, ...(isRec(s.record_id) ? { record_id: String(s.record_id) } : {}) });
    } else if (s?.system === 'googlechat') {
      const text = String(s.text ?? '').trim();
      if (!String(s.space ?? '').trim() || !text) throw new Error(`${at}: space (e.g. "Dulcy Outbound" or the client) and text are needed`);
      if (text.length > 4000) throw new Error(`${at}: keep the message under 4,000 characters`);
      out.push({ system: 'googlechat', space: String(s.space).trim(), text, ...(s.thread ? { thread: String(s.thread) } : {}) });
    } else if (s?.system === 'api') {
      // Any other connected system (hq/connected.ts), Alex 2026-12-09. Money systems are never written from a card.
      const svc = SERVICES[String(s.service ?? '').toLowerCase()];
      if (!svc) throw new Error(`${at}: service must be one of ${SERVICE_NAMES.join(', ')}`);
      if (!svc.writes) throw new Error(`${at}: ${svc.label} is never changed from a card (money, purchases or read-only)`);
      const method = String(s.method ?? '').toUpperCase() as ApiStep['method'];
      if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error(`${at}: method must be POST, PUT, PATCH or DELETE (reads use api_read)`);
      const path = cleanPath(s.path);
      if (/token|api[-_]?key|password|users?\b|billing|payment|purchase|order/i.test(path)) throw new Error(`${at}: ${path} touches logins, billing or orders: never from a card`);
      out.push({ system: 'api', service: String(s.service).toLowerCase(), method, path, ...(s.body !== undefined ? { body: bisonBody(s.body) } : {}) });
    } else throw new Error(`${at}: system must be airtable, emailbison, engine, googlechat or api`);
  }
  return out;
}

/** The Decisions row for a Run Change card. Pure. */
export function changeCardFields(p: { agent: string; client?: string; title: string; why: string; checked?: string; steps: ReadyStep[]; by?: string; follows?: string }): Record<string, unknown> {
  return {
    [DF.title]: p.title.slice(0, 200), [DF.agent]: p.agent, [DF.status]: 'New', ...(p.client ? { [DF.client]: p.client } : {}),
    [DF.issue]: p.why.slice(0, 2000),
    // Copy cards hold the whole copy in Checked (Alex 2026-12-08), so it is not cut at 2,000 characters.
    ...(p.checked ? { [DF.checked]: p.checked.slice(0, p.checked.includes('\n*Email ') ? 30_000 : 2000) } : {}),
    [DF.fix]: `On ✅ the engine runs exactly these ${p.steps.length} step${p.steps.length === 1 ? '' : 's'}, in order (it stops at the first failure):\n${p.steps.map(stepLine).join('\n')}`.slice(0, 5000),
    [DF.action]: RUN_CHANGE_ACTION,
    [DF.actionInput]: JSON.stringify({ steps: p.steps, ...(p.by ? { by: p.by } : {}), ...(p.follows && isRec(p.follows) ? { follows: p.follows } : {}) }),
  };
}

/** The stage: runs the approved steps in order. One attempt: a write whose outcome is unknown is never repeated. */
export const runChangeStage: Stage = async (ctx) => {
  const input = ctx.job.input as { steps?: ReadyStep[] };
  const steps = Array.isArray(input.steps) ? input.steps : [];
  if (!steps.length) throw new PermanentError('Run Change: no steps on the card');
  if (ctx.dryRun) return { message: `Would run ${steps.length} step(s) (dry run: add ${RUN_CHANGE_KIND} to LIVE_STAGES):\n${steps.map(stepLine).join('\n')}` };
  const cfg: Config = ctx.cfg;
  const done: string[] = [];
  const created: (string | undefined)[] = [];
  for (const [i, s] of steps.entries()) {
    const line = stepLine(s, i);
    try {
      const r = await ctx.step(`change:${i}`, async () => {
        if (s.system === 'airtable') {
          if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
          const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
          const guard = s.tableId === CONTRACTS_TABLE && s.op !== 'delete' ? contractWriteProblem(s.fields ?? {}) : null;
          if (guard) throw new PermanentError(guard);
          // Copy goes in clean: "{FIRST\\_NAME}" never reaches a campaign (cards made before 2026-12-08 too).
          const fields = cleanCopyFields(s.tableId, s.fields) ?? {};
          if (s.op === 'create') return { id: await at.create(s.tableId, fields) };
          if (s.op === 'update') { await at.update(s.tableId, s.record_id!, fields); return { id: s.record_id }; }
          await at.remove(s.tableId, s.record_id!); return { id: s.record_id, deleted: true };
        }
        if (s.system === 'emailbison') {
          // An inbox selector the reviser did not fill in is never sent to EmailBison (MJJ warmup card, 2026-12-07).
          if (/"inboxes"\s*:/.test(typeof s.body === 'string' ? s.body : JSON.stringify(s.body ?? null))) throw new PermanentError('step has {"inboxes": …} instead of real inbox ids: press Request changes on the card again so the engine fills them in');
          const r = await bisonForTeam(cfg, cfg.bounceCheckKey, s.teamId).raw(s.method, s.path, bisonBody(s.body));
          return { ok: true, id: r?.data?.id ?? null };
        }
        if (s.system === 'api') {
          const r: any = await callService(ctx.db, cfg, s.service, s.method, s.path, { body: s.body });
          return { ok: true, id: r?.id ?? r?.data?.id ?? null };
        }
        if (s.system === 'googlechat') {
          const { googleChatPost } = await import('../hq/googleChat.js');
          const r = await googleChatPost(ctx.db, cfg as any, s.space, s.text, s.thread);
          return { ok: true, id: r.id };
        }
        const def = (await import('../stages/index.js')).STAGES[s.job];
        if (!def) throw new PermanentError(`unknown engine job ${s.job}`);
        const q = await enqueue(ctx.db, { kind: s.job, recordId: s.record_id ?? `run-change-${ctx.job.record_id}-${i}`, input: s.input, requestId: `run-change:${ctx.job.id}:${i}`, dryRun: cfg.dryRun && !cfg.liveStages.includes(s.job), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
        return { job: q.job.id, status: q.status };
      });
      created[i] = s.system === 'airtable' ? (r as any)?.id : undefined;
      done.push(`✓ ${line}${(r as any)?.job ? ` (engine job ${(r as any).job})` : (r as any)?.id && s.system === 'airtable' && s.op === 'create' ? ` → ${(r as any).id}` : ''}`);
    } catch (e) {
      const msg = String((e as Error).message ?? e).slice(0, 400);
      throw new PermanentError(`${done.length ? `Done:\n${done.join('\n')}\n` : ''}Stopped at ${line}\nWhy: ${msg}${steps.length > i + 1 ? `\nNot run: ${steps.length - i - 1} step(s) after it` : ''}`);
    }
  }
  // Copy saved on a campaign waiting on the client = it goes back to them for approval (Alex 2026-12-08).
  let resubmit = '';
  if (steps.some((s) => s.system === 'airtable' && isCopyStep(s)) && cfg.airtableApiKey) {
    const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
    const lines = await ctx.step('resubmit', async () => ({ lines: await resubmitToClient(at, steps.filter((s) => s.system === 'airtable') as any) }));
    if ((lines as any)?.lines?.length) resubmit = `\n${(lines as any).lines.join('\n')}`;
  }
  // A step that creates or updates a System Issue: Alex's ✅ on this card approves it and starts Riley now (Alex 2026-12-04).
  const issueIds = issueIdsFromSteps(steps, created);
  let riley = '';
  if (issueIds.length) {
    try {
      const { approveIssuesFromCard } = await import('./riley.js');
      const a = await approveIssuesFromCard(ctx, issueIds);
      if (a.length) riley = `\nApproved for Riley and started him: ${a.join(' | ')}`;
    } catch (e) { riley = `\nRiley NOT started: ${String((e as Error).message ?? e).slice(0, 300)}`; }
  }
  return { message: `Done, ${done.length} step${done.length === 1 ? '' : 's'}:\n${done.join('\n')}${resubmit}${riley}` };
};

/** System Issue records this card created or updated (their ids), in step order. Pure. */
export function issueIdsFromSteps(steps: ReadyStep[], created: (string | undefined)[]): string[] {
  const out: string[] = [];
  steps.forEach((s, i) => {
    if (s.system !== 'airtable' || s.tableId !== SYSTEM_ISSUES_TABLE || s.op === 'delete') return;
    const id = s.op === 'create' ? created[i] : s.record_id;
    if (id && isRec(id) && !out.includes(id)) out.push(id);
  });
  return out;
}

/** Make the card (propose_change in chat, or any agent code). Returns the Decisions record id. */
export async function createChangeCard(at: Pick<LookupAirtable, 'list'> & { create: (t: string, f: Record<string, unknown>) => Promise<string> }, p: Parameters<typeof changeCardFields>[0]): Promise<string> {
  return at.create(DECISIONS, changeCardFields(p));
}

/** The chat tool: every agent, every chat (not on a phone call). */
// ---------- "do it now": Alex's own exact ask, no card (Alex 2026-12-10) ----------
// "if its a lead list or campaign or a decision that needs me to review the agents work then it should be a card but
// if its something straight forward like can you do this specific task then no need for a card."
export const QUICK_MAX_STEPS = 5;
/** Fields that start engine work, move a stage or approve something: these always go on a card. */
const QUICK_FIELD_BLOCK = /engine action|automation action|enrichment action|qa action|\baction\b|status|stage|approv|runs on engine|launch|send|pause|resume|budget|price|amount|invoice/i;
/** The only EmailBison writes that run without a card: block-list adds (EmailBison API: blacklisted emails/domains, lead blacklist). */
const QUICK_BISON_OK = /^\/api\/(blacklisted-(emails|domains)(\/bulk)?|leads\/\d+\/blacklist)\/?$/;
/** Most rows a bulk block-list add may carry without a card. */
export const QUICK_MAX_ROWS = 50;
const bulkRows = (body: unknown): number => {
  const b = body as Record<string, unknown> | undefined;
  const arr = Array.isArray(body) ? body : Object.values(b ?? {}).find(Array.isArray);
  return Array.isArray(arr) ? arr.length : 0;
};

/**
 * Why these steps still need a card even though Alex asked for them himself; null = they run now with no card. Pure.
 * Only small, plain, undoable changes pass: Airtable create / update (no copy, no stage, status or action field),
 * an EmailBison block-list add, a Close write. Never: deletes, engine jobs, Google Chat posts, sends, launches,
 * pauses, money, copy, or more than QUICK_MAX_STEPS steps.
 */
export function quickRunProblem(steps: ReadyStep[]): string | null {
  if (!steps.length) return 'nothing to run';
  if (steps.length > QUICK_MAX_STEPS) return `more than ${QUICK_MAX_STEPS} changes: a batch goes on a card`;
  for (const [i, s] of steps.entries()) {
    const at = `step ${i + 1}`;
    if (s.system === 'airtable') {
      if (s.op === 'delete') return `${at} deletes a record: deletes go on a card`;
      if (isCopyStep(s)) return `${at} changes campaign copy: copy goes on a card for review`;
      const bad = Object.values(s.names ?? {}).find((n) => QUICK_FIELD_BLOCK.test(n));
      if (bad) return `${at} writes "${bad}", which starts work or moves a stage: that goes on a card`;
    } else if (s.system === 'emailbison') {
      if (s.method === 'DELETE') return `${at} deletes in EmailBison: deletes go on a card`;
      if (s.method !== 'POST' || !QUICK_BISON_OK.test(s.path)) return `${at} (${s.method} ${s.path}) is not a plain block-list add: it goes on a card`;
      if (bulkRows(s.body) > QUICK_MAX_ROWS) return `${at} blocks more than ${QUICK_MAX_ROWS} at once: a batch goes on a card`;
    } else if (s.system === 'api') {
      if (s.service !== 'close') return `${at} writes in ${s.service}: only Close notes and fields run without a card`;
      if (s.method === 'DELETE') return `${at} deletes in Close: deletes go on a card`;
      if (/send|email|sms|call|sequence|subscription|workflow/i.test(s.path)) return `${at} sends or starts something in Close: that goes on a card`;
    } else if (s.system === 'engine') return `${at} starts an engine job: jobs go on a card`;
    else return `${at} posts as Alex in Google Chat: messages go on a card`;
  }
  return null;
}

export const PROPOSE_CHANGE_TOOL = {
  name: 'propose_change',
  description: "Make ONE Decision card that, on Alex's ✅, runs exact changes in Dulcy's systems: create / update / delete Airtable records (any known table, fields by name), any EmailBison write in one client workspace (e.g. PATCH /api/campaigns/{id}/resume or /pause, POST leads, update a sequence step), start an engine job (e.g. leadlist.verify with its input), any write in another connected system (api step: Close, DiscoLike, LeadMagic, MillionVerifier, OpusClip, Frame.io, Typefully), or post in Google Chat as Alex (The Marketing Cartel's \"Dulcy Outbound\"). Nothing runs until Alex approves. Use it whenever the work needs a change: never say you cannot, never ask Alex to do it by hand. Field and path names must be real: look them up first (airtable_lookup list_fields, emailbison_get).",
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'What the card does, one line, e.g. "MJJ 604: verify the last 192 leads and resume"' },
      why: { type: 'string', description: 'Why, with the numbers you found (one short paragraph)' },
      checked: { type: 'string', description: 'What you checked (optional)' },
      client: { type: 'string', description: 'Client name (optional)' },
      do_now: { type: 'boolean', description: 'true ONLY when the owner\'s own message in this chat asked for exactly this specific, simple change (e.g. "add x.com to MJJ\'s do-not-contact list", "set this lead\'s phone to …"). It then runs right away with no card (a record is kept in Decisions). Never for lead lists, campaigns, copy, offers, plans, anything you suggested yourself, sends, launches, pauses, deletes, money or batches: those stay a card. If the change is not simple enough, HQ makes the card anyway and says why.' },
      follows: { type: 'string', description: 'The rec… of a card Alex ALREADY approved that had nothing to run (e.g. "verify and resume?" approved with no action): this card then runs on that approval, no second tap (deletes and money still wait)' },
      steps: {
        type: 'array', description: 'In order; the engine stops at the first failure. Up to 20.',
        items: {
          type: 'object',
          properties: {
            system: { type: 'string', enum: ['airtable', 'emailbison', 'engine', 'googlechat', 'api'] },
            service: { type: 'string', description: 'api: the connected system (close, discolike, leadmagic, millionverifier, opusclip, frameio, typefully)' },
            space: { type: 'string', description: 'googlechat: the space ("Dulcy Outbound") or the client' },
            text: { type: 'string', description: 'googlechat: the message, posted as Alex' },
            thread: { type: 'string', description: 'googlechat: reply in this thread (spaces/…/threads/…)' },
            op: { type: 'string', enum: ['create', 'update', 'delete'], description: 'airtable' },
            table: { type: 'string', description: 'airtable: table name' },
            record_id: { type: 'string', description: 'airtable update/delete: rec…; engine: the record the job is about (optional)' },
            fields: { type: 'object', description: 'airtable create/update: field name → value' },
            workspace: { type: ['string', 'number'], description: 'emailbison: client name or workspace id' },
            method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'], description: 'emailbison / api' },
            path: { type: 'string', description: 'emailbison: /api/…; api: the path on that system' },
            body: { description: 'emailbison / api: JSON body' },
            job: { type: 'string', description: 'engine: job kind, e.g. leadlist.verify, bounce.fix' },
            input: { type: 'object', description: 'engine: the job input' },
          },
          required: ['system'], additionalProperties: false,
        },
      },
    },
    required: ['title', 'why', 'steps'], additionalProperties: false,
  },
} as const;

/**
 * A Run Change card that carries out a card Alex ALREADY approved (Action None, e.g. Atlas's "MJJ 604: verify the last
 * 192 leads and resume?", approved 2026-12-01 with nothing to run) is approved by that approval: no second tap (Alex
 * 2026-12-02: no double approvals). Only when: its Action Input has follows = that card's id; that card is the same
 * agent's, approved (Done, "no automatic action") in the last 7 days; and the new card holds nothing that always waits
 * for Alex (a delete or money: holdReason). Returns the decided-by text, or null. Pure.
 */
export function followsApproval(card: { agent: string; actionInput: string; holdReason: string | null }, prior: { id: string; agent: string; status: string; result: string; decidedAt: string; decidedBy: string } | null, now = Date.now()): string | null {
  if (!prior || card.holdReason) return null;
  let follows = '';
  try { follows = String(JSON.parse(card.actionInput || '{}')?.follows ?? ''); } catch { return null; }
  if (follows !== prior.id || prior.agent !== card.agent) return null;
  if (!['Done', 'Approved'].includes(prior.status) || !/no automatic action/i.test(prior.result)) return null;
  const at = Date.parse(prior.decidedAt);
  if (!Number.isFinite(at) || now - at > 7 * 86_400_000) return null;
  return `${prior.decidedBy || 'Alex'} (approved card ${prior.id})`;
}
