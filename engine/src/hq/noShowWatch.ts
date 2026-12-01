// Cole's no-show watch (Alex 2026-12-01: "Cole tracks show / no-show without me ticking anything"). Every 15 minutes
// (agentWatch.ts), from data HQ already reads: the HQ Sales deals (hq/sales.ts allDeals: its cached Sales Data read,
// agreements and contracts). Only FIRST calls count (outbound audits and consultations; never a follow-up call), and
// only rows that are past and unresolved:
//   • first call, its date passed, Call Held? unticked, no Held date, no contract sent (a contract = it happened), not
//     canceled (canceled = unqualified, never a no-show), not already settled here (cole_noshows), and no open Cole
//     Decision card or HQ task that names the person, company or email;
//   • from the next morning (8 AM New York) after the call date: ONE Fathom read (invitees and dates only, no
//     transcripts) for those few rows. A recording with the prospect's email as an invitee within a day of the call →
//     Call Held? + Call Held Date on the Sales Data row (the same fields Make 4376963 writes; read again first, never
//     written twice);
//   • otherwise Close for that one lead: a contract sent / won opportunity = held (nothing written); already in the No
//     Show sequence = skipped; else Cole tells Alex in HQ chat and posts ONE Decision card "No-show: <name>, <date>"
//     (✅ = cole.noshow: the Close opportunity to No Show + the contact into the No Show sequence).
// Every row is settled once (cole_noshows): Fathom and Close are never read again for it. Alex's rulings for old rows are
// below (RULINGS). COLE_NOSHOW=off stops the watch.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import type { CloseClient } from '../providers/close.js';
import type { FathomMeeting } from '../providers/fathom.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { agentMessageSafe } from './agentMessages.js';
import { nyDate } from './tasks.js';
import type { Deal } from './sales.js';

export const NOSHOW = {
  everyMs: 15 * 60_000, sequenceId: 'seq_4mQuPNZFYoTR9otsBtTWy9', action: 'Start No Show Sequence', stage: 'cole.noshow',
  lookbackDays: 60, cardsPerRun: 5, fathomPages: 5, checkFromHour: 8,
} as const;
/** First calls only (Alex 2026-12-01: outbound audits and outbound consultations; never a follow-up call). */
export const FIRST_CALL = /\b(audit|consultation)\b.*\bscheduled\b/i;
/**
 * Alex's rulings on old rows (2026-12-01). Plumbers Pro 11/24: Alex canceled it, the lead was unqualified → canceled
 * (counts as unqualified, never a no-show; Cole says it once in chat, Alex sets Canceled in Close). BigPxl 11/12 and
 * Chavda 10/19 need no ruling here: BigPxl's contract was sent (= held) and Chavda is on an open Cole card.
 */
export const RULINGS: { match: RegExp; date: string; state: 'canceled'; line: string }[] = [
  { match: /plumbers\s*pro/i, date: '2026-11-24', state: 'canceled', line: 'You canceled it (the lead was unqualified), so it counts as unqualified, not a no-show. Set Canceled in Close when you can, so Sales Data follows.' },
];

const DAY = 86_400_000;
const addDay = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const nyHour = (now: Date) => Number(now.toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false })) % 24;

export type NoShowDeal = Pick<Deal, 'salesRec' | 'name' | 'company' | 'email' | 'airtableStage' | 'callDate' | 'stages' | 'canceled'>;
/** First calls past and unresolved (no held tick or date, no contract, not canceled), in the lookback. Pure. */
export function noShowCandidates(deals: NoShowDeal[], now = new Date()): NoShowDeal[] {
  const today = nyDate(now);
  const from = addDay(today, -NOSHOW.lookbackDays);
  return deals.filter((d) => d.salesRec && d.email && d.callDate && d.callDate < today && d.callDate >= from && FIRST_CALL.test(d.airtableStage)
    && !d.stages.showed && !d.stages.sent && !d.canceled && d.airtableStage !== 'Canceled');
}
/** Checked from the next morning (8 AM New York) after the call date: Sales Data has only the date. Pure. */
export const dueForCheck = (callDate: string, now = new Date()): boolean => {
  const today = nyDate(now);
  return today > callDate && (today >= addDay(callDate, 2) || nyHour(now) >= NOSHOW.checkFromHour);
};
/** A Fathom recording with this email as an invitee within a day of the call date: its New York day, else ''. Pure. */
export function fathomHeldDay(meetings: Pick<FathomMeeting, 'createdAt' | 'invitees'>[], email: string, callDate: string): string {
  const e = email.trim().toLowerCase();
  for (const m of meetings) {
    if (!m.createdAt || !m.invitees.some((i) => i.email.trim().toLowerCase() === e)) continue;
    const day = nyDate(new Date(m.createdAt));
    if (day >= addDay(callDate, -1) && day <= addDay(callDate, 1)) return day;
  }
  return '';
}
/** An open card or task text names this person, company or email. Pure. */
export function mentions(text: string, d: Pick<NoShowDeal, 'name' | 'company' | 'email'>): boolean {
  const t = text.toLowerCase();
  const words = [d.email, d.company, d.name].map((x) => String(x ?? '').trim().toLowerCase()).filter((x) => x.length >= 4);
  return words.some((w) => t.includes(w));
}

/** The No-show card (Action "Start No Show Sequence" → cole.noshow). Pure. */
export function noShowCardFields(d: NoShowDeal, x: { leadId: string; contactId: string; checked: string }): Record<string, unknown> {
  const who = d.name || d.email;
  return {
    [DF.title]: `No-show: ${who}${d.company && d.company !== who ? ` (${d.company})` : ''}, ${md(d.callDate)}`.slice(0, 200), [DF.agent]: 'Cole', [DF.status]: 'New', [DF.client]: 'Dulcy (sales)',
    [DF.issue]: `First call on ${md(d.callDate)}: Sales Data still says "${d.airtableStage}", Call Held? is unticked and no contract was sent.`.slice(0, 1000),
    [DF.checked]: x.checked.slice(0, 1500),
    [DF.fix]: `✅ = start the No Show sequence: the Close opportunity goes to No Show and ${d.email} is enrolled in the No Show sequence.`,
    [DF.details]: `✅ = start the No Show sequence (Close: opportunity → No Show, ${d.email} → sequence ${NOSHOW.sequenceId}). ❌ = nothing changes. Sales Data record ${d.salesRec}.`,
    [DF.action]: NOSHOW.action,
    [DF.actionInput]: JSON.stringify({ salesRec: d.salesRec, email: d.email, name: who, callDate: d.callDate, leadId: x.leadId, contactId: x.contactId }),
  };
}

export interface NoShowDeps {
  at: Pick<HqAirtable, 'list' | 'get' | 'create' | 'update'>;
  deals?: () => Promise<NoShowDeal[]>;
  fathom?: { meetings(after: string, maxPages?: number, opts?: { light?: boolean; createdBefore?: string }): Promise<FathomMeeting[]> } | null;
  close?: CloseClient | null;
}
export interface NoShowResult { candidates: number; held: number; cards: number; skipped: number; ruled: number; waiting: number; note: string }

/** One look. Settles each row once; never sends anything (the card's ✅ runs cole.noshow). */
export async function noShowWatch(db: Db, cfg: Config, deps: NoShowDeps, now = new Date()): Promise<NoShowResult> {
  const out: NoShowResult = { candidates: 0, held: 0, cards: 0, skipped: 0, ruled: 0, waiting: 0, note: '' };
  const deals = deps.deals ? await deps.deals() : (await (await import('./sales.js')).allDeals(deps.at, db, false, now.getTime())).deals;
  const settled = new Set((await db.query(`SELECT sales_rec FROM cole_noshows`)).rows.map((r) => String(r.sales_rec)));
  let list = noShowCandidates(deals, now).filter((d) => !settled.has(d.salesRec));
  out.candidates = list.length;
  if (!list.length) return out;
  const save = (d: NoShowDeal, state: string, note: string, extra: { decision?: string; leadId?: string } = {}) =>
    db.query(`INSERT INTO cole_noshows (sales_rec, name, email, call_date, state, decision_rec, lead_id, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (sales_rec) DO NOTHING RETURNING sales_rec`,
      [d.salesRec, d.name.slice(0, 200), d.email.slice(0, 200), d.callDate, state, extra.decision ?? null, extra.leadId ?? null, note.slice(0, 500)]).then((r) => r.rows.length > 0);

  // Alex's rulings (old rows): settled once, one chat line.
  for (const d of [...list]) {
    const r = RULINGS.find((x) => x.date === d.callDate && (x.match.test(d.company) || x.match.test(d.name)));
    if (!r) continue;
    list = list.filter((x) => x !== d);
    if (await save(d, r.state, `Alex 2026-12-01: ${r.line}`)) {
      out.ruled++;
      await agentMessageSafe(db, 'Cole', `**${d.name || d.company}** (${d.company || d.email}), call ${md(d.callDate)}: ${r.line}`, { kind: 'update', link: 'sales', dedupeKey: `noshow-ruling:${d.salesRec}` }, now);
    }
  }
  // Rows an open Cole card or task already covers: left to it (never a second card).
  const cards = await (await import('./decisions.js')).cachedPendingDecisions(deps.at).catch(() => []);
  const texts = [
    ...cards.filter((c) => c.agent === 'Cole').map((c) => `${c.title} ${c.issue} ${c.checked} ${c.fix} ${c.details}`),
    ...(await db.query(`SELECT title, COALESCE(notes,'') AS notes, COALESCE(progress_note,'') AS note FROM hq_agent_tasks WHERE status<>'done' AND agent='Cole'`)).rows.map((t) => `${t.title} ${t.notes} ${t.note}`),
  ];
  list = list.filter((d) => { const covered = texts.some((t) => mentions(t, d)); if (covered) out.skipped++; return !covered; });
  const due = list.filter((d) => dueForCheck(d.callDate, now));
  out.waiting = list.length - due.length;
  if (!due.length) return out;

  // Fathom, once for these few rows: invitees and dates only.
  let meetings: FathomMeeting[] | null = null;
  const fathom = deps.fathom !== undefined ? deps.fathom : cfg.fathomApiKey ? (await import('../providers/fathom.js')).createFathomClient({ apiKey: cfg.fathomApiKey, baseUrl: cfg.fathomBaseUrl }) : null;
  if (fathom) {
    const first = due.map((d) => d.callDate).sort()[0];
    try { meetings = await fathom.meetings(`${addDay(first, -1)}T00:00:00Z`, NOSHOW.fathomPages, { light: true }); }
    catch (e) { out.note = `Fathom could not be read (${String((e as Error).message ?? e).slice(0, 100)}): checked again next time`; return out; }
  }
  const close = deps.close !== undefined ? deps.close : (await import('../providers/close.js')).createCloseClient(cfg.closeApiKey);
  for (const d of due) {
    const heldDay = meetings ? fathomHeldDay(meetings, d.email, d.callDate) : '';
    if (heldDay) {
      // Make 4376963 writes the same fields: read the row again first and never write twice.
      const { SALES_T, SF } = await import('./sales.js');
      const row = await deps.at.get(SALES_T, d.salesRec, [SF.held, SF.heldDate]);
      const already = row && (row.fields[SF.held] === true || String(row.fields[SF.heldDate] ?? '').trim() !== '');
      if (row && !already) await deps.at.update(SALES_T, d.salesRec, { [SF.held]: true, [SF.heldDate]: heldDay });
      await save(d, 'held', already ? 'Fathom recording found; Make had already ticked Call Held?' : `Fathom recording ${md(heldDay)}: Call Held? + Held date written`);
      out.held++;
      continue;
    }
    if (out.cards >= NOSHOW.cardsPerRun) continue;
    // Close, for this one lead only.
    let leadId = '', contactId = '', closeLine = 'Close: not connected (checked when the card is approved).';
    if (close?.findContact) {
      const c = await close.findContact(d.email).catch(() => null);
      if (c) {
        leadId = c.leadId; contactId = c.contactId;
        const opps = await close.leadOpportunities(c.leadId).catch(() => []);
        if (opps.some((o) => /contract sent|won/i.test(o.status) || o.statusType === 'won')) { await save(d, 'held', 'Close: contract sent / won after the call', { leadId }); out.held++; continue; }
        const subs = close.sequenceSubscriptions ? await close.sequenceSubscriptions({ leadId: c.leadId }).catch(() => []) : [];
        if (subs.some((s) => s.sequenceId === NOSHOW.sequenceId)) { await save(d, 'skipped', 'Already in the Close No Show sequence', { leadId }); out.skipped++; continue; }
        closeLine = `Close: lead ${c.leadId}, not in the No Show sequence, no contract sent.`;
      } else closeLine = `Close: no contact with ${d.email} (the card's job stops if it is still missing).`;
    }
    const checked = [`Fathom: ${meetings ? `no recording with ${d.email} between ${md(addDay(d.callDate, -1))} and ${md(addDay(d.callDate, 1))}` : 'not connected (FATHOM_API_KEY), not checked'}.`, closeLine, 'Sales Data: Call Held? unticked, no Held date, no contract.'].join(' ');
    // Claim the row first: a crash after this never makes a second card.
    if (!(await save(d, 'asking', 'making the card', { leadId }))) continue;
    try {
      const rec = await deps.at.create(DECISIONS, noShowCardFields(d, { leadId, contactId, checked }));
      await db.query(`UPDATE cole_noshows SET state='asked', decision_rec=$2, note=$3, updated_at=now() WHERE sales_rec=$1`, [d.salesRec, rec, checked.slice(0, 500)]);
      out.cards++;
      await agentMessageSafe(db, 'Cole', `**${d.name || d.email}**${d.company ? ` (${d.company})` : ''} had a first call on ${md(d.callDate)} and it looks like a no-show: ${checked}\n\nNo-show: ${d.name || d.email}, ${md(d.callDate)}. ✅ = start the No Show sequence.`,
        { kind: 'needs_you', card: rec, link: 'sales', dedupeKey: `noshow:${d.salesRec}` }, now);
    } catch (e) {
      await db.query(`DELETE FROM cole_noshows WHERE sales_rec=$1 AND state='asking'`, [d.salesRec]);
      out.note = `card not made: ${String((e as Error).message ?? e).slice(0, 120)}`;
    }
  }
  return out;
}

// ---------- cole.noshow (the card's ✅) ----------
/** The engine stage: dry run until cole.noshow is in LIVE_STAGES; a stop (no contact, no sender) fails the card with the reason. */
export async function coleNoShowStage(ctx: import('../context.js').JobContext): Promise<Record<string, unknown>> {
  const { PermanentError } = await import('../errors.js');
  const close = (await import('../providers/close.js')).createCloseClient(ctx.cfg.closeApiKey);
  const r = await runNoShow(ctx.db, ctx.cfg, close, ctx.job.input as Record<string, unknown>, { dryRun: ctx.dryRun, jobId: Number(ctx.job.id), step: (k, fn) => ctx.step(k, fn) });
  if (r.status === 'stopped') throw new PermanentError(r.message);
  return { message: r.message, status: r.status, dryRun: ctx.dryRun };
}
export interface NoShowRun { message: string; status: 'done' | 'dry_run' | 'already' | 'stopped' }
/**
 * Set the Close opportunity to "No Show" and enroll the contact in the No Show sequence, once per Sales Data row (the
 * cole_noshows receipt: asked → started → done). Dry run reads only and changes nothing. Each write is checked first
 * (status already No Show, contact already in the sequence), so a retry never does it twice.
 */
export async function runNoShow(db: Db, cfg: Pick<Config, 'closeNoShowSender'>, close: CloseClient | null, input: Record<string, unknown>, opts: { dryRun: boolean; jobId?: number; step?: <T>(k: string, fn: () => Promise<T>) => Promise<T> }): Promise<NoShowRun> {
  const step = opts.step ?? (<T>(_k: string, fn: () => Promise<T>) => fn());
  const salesRec = String(input.salesRec ?? ''); const email = String(input.email ?? '').trim().toLowerCase(); const name = String(input.name ?? email);
  if (!/^rec[A-Za-z0-9]{14}$/.test(salesRec) || !email) return { status: 'stopped', message: 'The card has no Sales Data record or email: nothing done.' };
  if (!close?.findContact || !close.setOpportunityStatus || !close.createSequenceSubscription || !close.sequenceSubscriptions) return { status: 'stopped', message: 'Close is not connected on the server (CLOSE_API_KEY): nothing done.' };
  const row = (await db.query(`SELECT state, job_id FROM cole_noshows WHERE sales_rec=$1`, [salesRec])).rows[0];
  if (row && row.state === 'done') return { status: 'already', message: `${name}: the No Show sequence was already started. Nothing done twice.` };
  if (row && row.state === 'started' && opts.jobId && Number(row.job_id) !== opts.jobId) return { status: 'already', message: `${name}: another run is starting it. Nothing done twice.` };
  // Read: the contact, its open opportunity and the No Show status of that pipeline, and the sequence.
  const c = await close.findContact(email);
  if (!c) return { status: 'stopped', message: `${name}: no Close contact with ${email}. Nothing done.` };
  const opps = await close.leadOpportunities(c.leadId);
  const opp = [...opps].sort((a, b) => Number(b.statusType === 'active') - Number(a.statusType === 'active') || b.updated.localeCompare(a.updated))[0] ?? null;
  const pipes = opp ? await close.pipelines() : [];
  const noShow = opp ? pipes.find((p) => p.id === opp.pipelineId)?.statuses.find((s) => /^no[\s-]?show$/i.test(s.label.trim())) ?? null : null;
  const subs = await close.sequenceSubscriptions({ leadId: c.leadId });
  const inSeq = subs.some((s) => s.sequenceId === NOSHOW.sequenceId && (!s.contactId || s.contactId === c.contactId));
  // The sender: the server's CLOSE_NOSHOW_SENDER_*, else the same sender as the sequence's newest enrollment.
  const own = cfg.closeNoShowSender;
  const last = own?.accountId ? null : (await close.sequenceSubscriptions({ sequenceId: NOSHOW.sequenceId, limit: 1 }))[0] ?? null;
  const acct = own?.accountId || last?.senderAccountId || '';
  const senderEmail = own?.email || last?.senderEmail || '';
  const senderName = own?.name || last?.senderName || '';
  const plan = [
    !opp ? 'no opportunity on the lead (status not changed)' : opp.status.toLowerCase().replace(/[\s-]/g, '') === 'noshow' ? 'opportunity already No Show' : noShow ? `opportunity "${opp.status}" → No Show` : `no "No Show" status in its pipeline (status not changed)`,
    inSeq ? 'already in the No Show sequence' : acct && senderEmail ? `enroll ${email} in the No Show sequence (sender ${senderEmail})` : 'no sender known for the sequence (set CLOSE_NOSHOW_SENDER_ACCOUNT_ID / _EMAIL / _NAME)',
  ];
  if (opts.dryRun) return { status: 'dry_run', message: `Dry run (cole.noshow not in LIVE_STAGES): would ${plan.join('; ')}. Nothing changed.` };
  await db.query(`INSERT INTO cole_noshows (sales_rec, name, email, state, job_id) VALUES ($1,$2,$3,'started',$4) ON CONFLICT (sales_rec) DO UPDATE SET state='started', job_id=$4, updated_at=now()`, [salesRec, name.slice(0, 200), email, opts.jobId ?? null]);
  if (opp && noShow && opp.statusId !== noShow.id) await step('close-status', () => close.setOpportunityStatus!(opp.id, noShow.id).then((o) => ({ status: o.status })));
  let enrolled = inSeq;
  if (!inSeq && acct && senderEmail) {
    await step('close-sequence', async () => {
      // Checked again right before the write: a retry after an unclear answer never enrolls twice.
      const again = await close.sequenceSubscriptions!({ leadId: c.leadId });
      if (again.some((s) => s.sequenceId === NOSHOW.sequenceId)) return { id: 'existing' };
      const s = await close.createSequenceSubscription!({ sequenceId: NOSHOW.sequenceId, contactId: c.contactId, contactEmail: email, senderAccountId: acct, senderName, senderEmail });
      return { id: s.id };
    });
    enrolled = true;
  }
  await db.query(`UPDATE cole_noshows SET state=$2, lead_id=$3, note=$4, updated_at=now() WHERE sales_rec=$1`, [salesRec, enrolled ? 'done' : 'asked', c.leadId, plan.join('; ').slice(0, 500)]);
  return enrolled ? { status: 'done', message: `${name}: ${plan.join('; ')}. Done.` } : { status: 'stopped', message: `${name}: ${plan.join('; ')}. The sequence was NOT started.` };
}
