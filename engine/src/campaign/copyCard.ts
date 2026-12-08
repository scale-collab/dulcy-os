// Every card that changes campaign copy shows it like the normal campaign copy card (Alex, 2026-12-08: "any copy or
// whatever should just use the format of the normal campaign process card so I can cleanly read the script").
// A Run Change card whose Airtable step writes copy fields on a Campaign gets, in its Checked section, the copy as it
// will read after ✅: the campaign's name, then one block per email ("*Email 1 · changed*", "Variant A",
// "Subject: …", the body), in the same text format as approval 2 (agents/scribe.ts copyBlocks), so HQ draws the
// same email blocks. The Proposed line says "Save the new copy above to <campaign>" instead of raw fields and IDs.
import { CC, parseSubjects, parseVariants } from '../agents/scribe.js';
import { CAMPAIGN_FIELDS } from './campaignFields.js';

export const CAMPAIGNS_TABLE = 'tblAVAA6uBPaMj28P';
const NAME = CAMPAIGN_FIELDS['Name'];

/** The sequence fields: [step 1..4][variant 1..10] → subject / body field ids (missing ones skipped). */
const SEQ: { subject?: string; body?: string }[][] = [1, 2, 3, 4].map((step) => Array.from({ length: 10 }, (_, i) => ({
  subject: CAMPAIGN_FIELDS[`Campaign Subject ${step} Version ${i + 1}`] ?? (step === 4 && i === 0 ? CAMPAIGN_FIELDS['Campaign Email 4 Subject'] : undefined),
  body: CAMPAIGN_FIELDS[`Campaign Body ${step} Version ${i + 1}`],
})));
const REVIEW_IDS = CC.review.flatMap((r) => [r.subject, r.body]);
const SEQ_IDS = SEQ.flat().flatMap((x) => [x.subject, x.body]).filter((x): x is string => Boolean(x));
const THREAD = (step: number) => CC.thread[step] ?? CAMPAIGN_FIELDS[`Thread Reply - Step ${step}`];
/** Every field id that holds campaign copy (what the card reads to show it). */
export const COPY_FIELD_IDS = [...new Set([...REVIEW_IDS, ...SEQ_IDS])];
const READ_IDS = [...new Set([NAME, ...COPY_FIELD_IDS, ...[2, 3, 4].map(THREAD), ...CC.variants])].filter(Boolean);

/**
 * A copy value with chat markdown escapes taken out of its variables: "{FIRST\\_NAME}" → "{FIRST_NAME}" (Human card,
 * 2026-12-08: the sequence fields got "{FIRST\\_NAME}", which EmailBison would send as-is). Only inside { }. Pure.
 */
export const cleanCopyValue = (v: unknown): unknown => (typeof v === 'string' ? v.replace(/\{([^{}\n]*\\[^{}\n]*)\}/g, (_m, inner: string) => `{${inner.replace(/\\([_*~`\\])/g, '$1')}}`) : v);
/** Every copy field of a Campaigns write cleaned (other fields as they are). Pure. */
export const cleanCopyFields = (tableId: string | undefined, fields: Record<string, unknown> | undefined): Record<string, unknown> | undefined =>
  tableId !== CAMPAIGNS_TABLE || !fields ? fields : Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, COPY_FIELD_IDS.includes(k) ? cleanCopyValue(v) : v]));

type AirStep = { system: string; op?: string; tableId?: string; record_id?: string; fields?: Record<string, unknown>; label?: string };
/** An Airtable update of a Campaign that writes copy. Pure. */
export const isCopyStep = (s: AirStep): boolean =>
  s.system === 'airtable' && s.op === 'update' && s.tableId === CAMPAIGNS_TABLE && Object.keys(s.fields ?? {}).some((k) => COPY_FIELD_IDS.includes(k));

const txt = (v: unknown) => (v === null || v === undefined ? '' : Array.isArray(v) ? v.map(String).join(', ') : String(v)).replace(/\r\n?/g, '\n').trim();
const yes = (v: unknown) => v === true || /^(true|yes|1)$/i.test(txt(v));
const letter = (i: number) => String.fromCharCode(65 + i);
const part = (subject: string | null, body: string) => `${subject !== null ? `Subject: ${subject}\n\n` : ''}${body}`;

/** Which emails (1..4) the change touches with a new value. Pure. */
export function changedEmails(current: Record<string, unknown>, change: Record<string, unknown>): number[] {
  const out: number[] = [];
  for (let step = 1; step <= 4; step++) {
    const ids = [CC.review[step - 1]?.subject, CC.review[step - 1]?.body, ...SEQ[step - 1].flatMap((x) => [x.subject, x.body])].filter((x): x is string => Boolean(x));
    if (ids.some((id) => id in change && txt(change[id]) !== txt(current[id]))) out.push(step);
  }
  return out;
}

/**
 * The copy after the change, as approval 2 shows it. From the review copy (what the client approves) when the
 * campaign has any, else from the sequence fields. Emails the change touches say "· changed". Pure.
 */
export function copyBlocksAfter(current: Record<string, unknown>, change: Record<string, unknown>): string {
  const f = { ...current, ...change };
  const changed = changedEmails(current, change);
  const useReview = REVIEW_IDS.some((id) => txt(f[id]));
  const blocks: string[] = [];
  for (let step = 1; step <= 4; step++) {
    const thread = step > 1 && yes(f[THREAD(step)]);
    let variants: { subject: string; body: string }[] = [];
    if (useReview) {
      const r = CC.review[step - 1];
      const bodies = parseVariants(txt(f[r.body])); const subjects = parseSubjects(txt(f[r.subject]));
      variants = bodies.map((b, i) => ({ subject: subjects.length > 1 ? (subjects[i] ?? '') : (subjects[0] ?? ''), body: b }));
    } else {
      variants = SEQ[step - 1].map((x) => ({ subject: txt(x.subject ? f[x.subject] : ''), body: txt(x.body ? f[x.body] : '') })).filter((v) => v.body);
    }
    if (!variants.length) continue;
    const head = `*Email ${step}${thread ? ' · same thread' : ''}${changed.includes(step) ? ' · changed' : ''}*`;
    const subj = (s: string) => (thread ? null : s);
    blocks.push(variants.length === 1
      ? `${head}\n${part(subj(variants[0].subject), variants[0].body)}`
      : `${head}\n${variants.map((v, i) => `Variant ${letter(i)}\n${part(subj(v.subject), v.body)}`).join('\n\n')}`);
  }
  return blocks.join('\n\n');
}

/** One campaign's section on the card: "### <name>" then its emails. Pure. */
export const copySection = (name: string, current: Record<string, unknown>, change: Record<string, unknown>): string =>
  `### ${name || 'Campaign'}\n${copyBlocksAfter(current, change)}`;

/** "Email 1, 2 and 3". Pure. */
export const emailList = (n: number[]) => (n.length ? `Email${n.length > 1 ? 's' : ''} ${n.length > 1 ? `${n.slice(0, -1).join(', ')} and ${n.at(-1)}` : n[0]}` : 'the copy');

/**
 * For a card's steps: read each copy step's Campaign (one Airtable read per campaign), label the step with the
 * campaign's name, and build the copy sections for Checked. Steps that are not copy steps are returned unchanged.
 * A campaign that cannot be read still gets a section from the change alone.
 */
export async function copyPreview<T extends AirStep>(at: { list: (table: string, formula: string, fields: string[], max?: number) => Promise<{ id: string; fields: Record<string, unknown> }[]> }, steps: T[]): Promise<{ steps: T[]; checked: string }> {
  const sections: string[] = [];
  const out: T[] = [];
  for (const s of steps) {
    if (!isCopyStep(s) || !/^rec[A-Za-z0-9]{14}$/.test(String(s.record_id ?? ''))) { out.push(s); continue; }
    const cur = (await at.list(CAMPAIGNS_TABLE, `RECORD_ID()='${s.record_id}'`, READ_IDS, 1).catch(() => []))[0]?.fields ?? {};
    const name = txt(cur[NAME]) || txt(s.fields?.[NAME]) || 'the campaign';
    sections.push(copySection(name, cur, s.fields ?? {}));
    out.push({ ...s, label: name, changedEmails: changedEmails(cur, s.fields ?? {}) });
  }
  return { steps: out, checked: sections.join('\n\n') };
}

/** The agent's own Checked text: whatever comes before the copy sections. Pure. */
export const beforeCopy = (checked: string): string => {
  const lines = String(checked ?? '').replace(/\r\n?/g, '\n').split('\n');
  const at = lines.findIndex((l) => /^### |^\*Email \d/.test(l.trim()));
  return (at < 0 ? lines : lines.slice(0, at)).join('\n').trim();
};

/**
 * Redraw every open Run Change card that changes copy (Status New / Waiting) in the copy-card format: Checked gets the
 * agent's own text plus the emails, Proposed the plain step lines. Never changes Status, Action or Action Input (what
 * runs on ✅ stays byte for byte). Returns the titles redrawn. Run once when the engine starts (cards made before
 * 2026-12-08 look like the rest).
 */
export async function refreshCopyChangeCards(at: { list: (table: string, formula: string, fields: string[], max?: number) => Promise<{ id: string; fields: Record<string, unknown> }[]>; update: (t: string, id: string, f: Record<string, unknown>) => Promise<void> }): Promise<string[]> {
  const { DECISIONS, DF } = await import('../decisions/fields.js');
  const { stepLine } = await import('../agents/runChange.js');
  const rows = await at.list(DECISIONS, `AND(OR({Status}='New',{Status}='Waiting'),{Action}='Run Change')`, [DF.title, DF.checked, DF.fix, DF.actionInput], 100);
  const done: string[] = [];
  for (const r of rows) {
    let steps: any[] = [];
    try { steps = JSON.parse(String(r.fields[DF.actionInput] ?? '{}')).steps ?? []; } catch { continue; }
    if (!steps.some(isCopyStep)) continue;
    const pv = await copyPreview(at, steps);
    if (!pv.checked) continue;
    const fix = String(r.fields[DF.fix] ?? '');
    const head = fix.split('\n')[0].startsWith('On ✅') ? fix.split('\n')[0] : `On ✅ the engine runs exactly these ${steps.length} step${steps.length === 1 ? '' : 's'}, in order (it stops at the first failure):`;
    const checked = [beforeCopy(String(r.fields[DF.checked] ?? '')), pv.checked].filter(Boolean).join('\n\n').slice(0, 30_000);
    const newFix = `${head}\n${pv.steps.map((s, i) => stepLine(s as any, i)).join('\n')}`.slice(0, 5000);
    if (checked === String(r.fields[DF.checked] ?? '') && newFix === fix) continue;
    await at.update(DECISIONS, r.id, { [DF.checked]: checked, [DF.fix]: newFix });
    done.push(String(r.fields[DF.title] ?? ''));
  }
  return done;
}

// ---------- Back to the client on ✅ (Alex, 2026-12-08) ----------
// "When a client requests changes ... when I click approve, it should also resubmit it to him." A copy card on a campaign
// that is waiting on the client (Workflow Stage Client Review or Changes Requested, e.g. Zack's notes given in Slack, not
// the portal) saves the copy AND sends the campaign back for approval: the same fields as "Send for approval"
// (centerParity send-review / campaignPlan copyApprovedStage). The new Submitted At is a new submission, so the engine's
// review notice (hq/reviewNotice.ts) emails the client the review link once, and the 48 weekday-hour clock restarts.

/** Workflow Stages that mean the campaign is waiting on the client. */
export const WAITING_ON_CLIENT = ['Client Review', 'Changes Requested'];
/**
 * Approved but not sending yet (Human Marketing, 2026-12-08: Zack's notes came in Slack, so the 48-hour clock
 * auto-approved the OLD copy before Alex's ✅). The client never approved the new copy, so it goes back to them too;
 * Client Review also stops the engine's build and launch of the old copy (campaignPlan BACK_IN_REVIEW).
 */
export const APPROVED_NOT_LIVE = ['Approved', 'Spintax in Progress', 'Build Ready', 'Launch Ready'];
/** Campaign Status values that mean it is in EmailBison and sending (or done): never sent back by a copy card. */
export const SENDING_STATUS = ['Uploaded', 'Active', 'Paused', 'Completed', 'Inactive'];
const STATUS = CAMPAIGN_FIELDS['Campaign Status'];
/** Should ✅ on a copy card send this campaign back to the client? '' = yes, else why not. Pure. */
export function notBackWhy(stage: string, status: string): string {
  if (WAITING_ON_CLIENT.includes(stage)) return '';
  if (APPROVED_NOT_LIVE.includes(stage) && !SENDING_STATUS.includes(status)) return '';
  if (SENDING_STATUS.includes(status)) return `it is already in EmailBison (${status})`;
  return `it is not waiting on the client (${stage || 'no stage'})`;
}
/** What the card says after the copy line (also what Alex reads before ✅). */
export const RESUBMIT_NOTE = 'If the client has not approved this copy yet (waiting on them, or approved but not sending yet), it goes back to them: they get the review email and a new 48-hour clock, and nothing is built or sent until they approve';

/** Weekday hours from `start` (the Campaign Center's 48-hour clock; same as campaignPlan.addWeekdayHours). Pure. */
export function addWeekdayHours(start: Date, hours: number): Date {
  const d = new Date(start); let left = hours;
  while (left > 0) { d.setUTCHours(d.getUTCHours() + 1); const day = d.getUTCDay(); if (day !== 0 && day !== 6) left--; }
  return d;
}
/** The "Send for approval" write. Pure. */
export const resubmitFields = (now: Date): Record<string, unknown> => ({
  [CC.workflow]: 'Client Review', [CC.submittedAt]: now.toISOString(), [CC.autoApproveAt]: addWeekdayHours(now, 48).toISOString(), [CC.approvalSource]: '',
});
/** The campaigns a card's copy steps saved to (each once, in order). Pure. */
export const copyCampaigns = (steps: AirStep[]): string[] =>
  [...new Set(steps.filter(isCopyStep).map((s) => String(s.record_id ?? '')).filter((r) => /^rec[A-Za-z0-9]{14}$/.test(r)))];

/**
 * After a copy card's steps ran: each of its campaigns that is waiting on the client is sent back for approval.
 * Returns one line per campaign (sent back, or why not). Never throws for one campaign; the copy is already saved.
 */
export async function resubmitToClient(at: { get: (t: string, id: string, f: string[]) => Promise<{ fields: Record<string, unknown> } | null>; update: (t: string, id: string, f: Record<string, unknown>) => Promise<unknown> }, steps: AirStep[], now = new Date()): Promise<string[]> {
  const out: string[] = [];
  for (const rec of copyCampaigns(steps)) {
    const label = steps.find((s) => s.record_id === rec)?.label || 'the campaign';
    try {
      const c = await at.get(CAMPAIGNS_TABLE, rec, [CC.workflow, NAME, STATUS]);
      const why = notBackWhy(txt(c?.fields[CC.workflow]), txt(c?.fields[STATUS]));
      if (why) { out.push(`"${label}" not sent back to the client: ${why}`); continue; }
      await at.update(CAMPAIGNS_TABLE, rec, resubmitFields(now));
      out.push(`"${label}" sent back to the client for approval (review email goes out, auto-approves ${addWeekdayHours(now, 48).toISOString().slice(0, 16).replace('T', ' ')} UTC)`);
    } catch (e) { out.push(`"${label}" NOT sent back to the client: ${String((e as Error).message ?? e).slice(0, 200)}`); }
  }
  return out;
}
