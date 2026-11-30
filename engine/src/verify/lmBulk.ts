// LeadMagic bulk, fast path (2026-11-30; Alex after LeadMagic support: "the bulk update is live, verifier-only,
// later batches could keep moving while those rows wait").
//
//  1. Split: people with an email → Email Validation jobs (verifier-only), the rest → Email Finder jobs
//     (verify/leadmagic.ts decides). Each product is cut into batches (LEADMAGIC_BULK_BATCH, default 250 people),
//     keys sorted, so the same people always make the same batch (same hash, same receipt, same submit key).
//  2. Submit the batches a few at a time (LEADMAGIC_BULK_PARALLEL, default 4). Each submit is one paid call with a
//     record-scoped receipt and its own idempotency key (header + body), named after the lead list. A 429 (rate
//     limited = not accepted, nothing charged) is waited out (Retry-After) inside the client; a submit whose answer
//     was lost is matched to LeadMagic's job list by its file name, never sent again blindly.
//     Every person submitted is recorded with its job (lead_lm_jobs), so a later Verify never submits them again,
//     even while their row is still pending.
//  3. Collect (free), every LEADMAGIC_POLL_MS: each open job's finished rows are read page by page while it runs
//     and saved at once (lead_lm_results). A fast job (validation) is done and saved without waiting on a slow one.
//  4. Never wait forever: a job at LEADMAGIC_STALL_PCT (95) % or more with no new row for LEADMAGIC_STALL_MIN (15)
//     minutes, or any job still running LEADMAGIC_MAX_WAIT_MIN (120) minutes after the first submit, is no longer
//     waited on: its pending people are left OUT unverified (they stay Risky, never in Final, never sent), the same
//     way as the MillionVerifier stall rule. The job is not cancelled (rows it still finishes are already paid for):
//     the next Verify of the list reads it once more (free) and uses what finished late.
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { BulkRow, LeadMagicClient, LmProduct } from '../providers/leadmagic.js';
import { LM_COST, mapLmRow, productOf, type LmCandidate, type LmResult } from './leadmagic.js';

export const TERMINAL_ROW = ['success', 'completed', 'succeeded', 'failed', 'skipped', 'error'];
export const FINAL_JOB = ['completed', 'complete', 'finished', 'done', 'failed', 'canceled', 'cancelled'];
/** Close reasons that mean "stopped waiting, rows may still finish later". */
export const LATE_REASONS = ['stalled', 'time_cap'];

const low = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim().toLowerCase());

export interface LmBatch { product: LmProduct; keys: string[]; hash: string }

const hashKeys = (product: LmProduct, keys: string[]) => createHash('sha256').update(`${product}\n${keys.join('\n')}`).digest('hex').slice(0, 16);

/** Validation batches first (fastest, cheapest), then finder; keys sorted so a retry makes the same batches. */
export function planBatches(todo: LmCandidate[], size: number): LmBatch[] {
  const out: LmBatch[] = [];
  const n = Math.max(1, Math.floor(size));
  for (const product of ['email_validation', 'email_finder'] as const) {
    const keys = [...new Set(todo.filter((c) => productOf(c) === product).map((c) => c.key))].sort();
    for (let i = 0; i < keys.length; i += n) {
      const part = keys.slice(i, i + n);
      out.push({ product, keys: part, hash: hashKeys(product, part) });
    }
  }
  return out;
}

export const bulkRow = (product: LmProduct, c: LmCandidate): BulkRow =>
  product === 'email_validation' ? { email: String(c.email ?? c.originalEmail).toLowerCase() } : c.body;
/** LeadMagic idempotency key: 1–200 visible characters, no spaces. */
export const idemKey = (recordId: string, b: LmBatch) => `dulcy-${recordId}-${b.product === 'email_validation' ? 'val' : 'find'}-${b.hash}`;
export const batchUnits = (b: LmBatch) => b.keys.length * LM_COST[b.product];

/** Run fn over items, at most n at once. After the first error no new item starts; the ones running finish. */
export async function runPool<T, R>(items: T[], n: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0, err: unknown = null;
  const worker = async () => {
    while (next < items.length && !err) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { err ??= e; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  if (err) throw err;
  return out;
}

// ---------- the jobs table ----------
export interface LmJobRow {
  jobId: string; product: LmProduct; keys: string[]; processed: number; done: number; status: string;
  createdAt: number; changedAt: number; closedAt: number | null; closeReason: string | null;
}
const toJob = (r: Record<string, any>): LmJobRow => ({
  jobId: String(r.job_id), product: r.product === 'email_validation' ? 'email_validation' : 'email_finder', keys: (r.keys ?? []) as string[],
  processed: Number(r.processed) || 0, done: Number(r.done) || 0, status: String(r.status ?? ''),
  createdAt: new Date(r.created_at).getTime(), changedAt: new Date(r.changed_at).getTime(),
  closedAt: r.closed_at ? new Date(r.closed_at).getTime() : null, closeReason: r.close_reason ? String(r.close_reason) : null,
});

export async function saveJob(db: Db, listId: string, jobId: string, product: LmProduct, keys: string[]): Promise<void> {
  await db.query(`INSERT INTO lead_lm_jobs (list_id, job_id, product, keys) VALUES ($1, $2, $3, $4) ON CONFLICT (list_id, job_id) DO NOTHING`, [listId, jobId, product, keys]);
}
export async function listLmJobs(db: Db, listId: string): Promise<LmJobRow[]> {
  return (await db.query(`SELECT * FROM lead_lm_jobs WHERE list_id = $1 ORDER BY created_at, job_id`, [listId])).rows.map(toJob);
}
export async function closeJob(db: Db, listId: string, jobId: string, reason: string): Promise<void> {
  await db.query(`UPDATE lead_lm_jobs SET closed_at = COALESCE(closed_at, now()), close_reason = $3 WHERE list_id = $1 AND job_id = $2`, [listId, jobId, reason]);
}
export async function saveResults(db: Db, listId: string, jobId: string, list: LmResult[]): Promise<void> {
  if (!list.length) return;
  await db.query(
    `INSERT INTO lead_lm_results (list_id, key, verdict, email, detail, job_id)
     SELECT $1, k, v, e, d, $2 FROM unnest($3::text[], $4::text[], $5::text[], $6::text[]) AS u(k, v, e, d) ON CONFLICT DO NOTHING`,
    [listId, jobId, list.map((x) => x.key), list.map((x) => x.verdict), list.map((x) => x.email), list.map((x) => x.detail)]);
}
async function savedKeys(db: Db, listId: string, keys: string[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  return new Set((await db.query(`SELECT key FROM lead_lm_results WHERE list_id = $1 AND key = ANY($2::text[])`, [listId, keys])).rows.map((x) => String(x.key)));
}

// ---------- reading one job ----------
/** Which person a result row is: by what was asked (name + domain, or the email), else by its row position. */
function keyOfRow(job: LmJobRow, r: any, byEmail: Map<string, string>, inJob: Set<string>): string | null {
  const i = r?.lm_input && typeof r.lm_input === 'object' ? r.lm_input : null;
  if (i) {
    if (job.product === 'email_validation') {
      const k = byEmail.get(low(i.email)) ?? `email:${low(i.email)}`;
      if (inJob.has(k)) return k;
    } else {
      const k = [i.first_name, i.last_name, i.domain].map(low).join('|');
      if (inJob.has(k)) return k;
    }
  }
  const idx = Number(r?.row_index);
  return Number.isInteger(idx) && idx >= 0 && idx < job.keys.length ? job.keys[idx] : null;
}

/** A person who is not a candidate of this run any more: rebuilt from the key, so its paid answer is still saved. */
function stub(key: string, job: LmJobRow, r: any): LmCandidate {
  const i = r?.lm_input ?? {};
  const [first = '', last = '', domain = ''] = key.startsWith('email:') ? [] : key.split('|');
  const email = low(i.email) || (key.startsWith('email:') ? key.slice(6) : '');
  return { key, row: {}, originalEmail: email, body: { first_name: low(i.first_name) || first, last_name: low(i.last_name) || last, domain: low(i.domain) || domain }, product: job.product, email };
}

export interface Collected {
  jobId: string; product: LmProduct; total: number; processed: number; done: number; status: string;
  final: boolean; newRows: number; changedAt: number;
}

/**
 * One free look at one job: its counters, then (when it moved, or it ended) every finished row, saved at once.
 * An ended job's people with no answer are saved Risky (never retried automatically, as before).
 */
export async function collectJob(lm: LeadMagicClient, db: Db, listId: string, job: LmJobRow, byKey: Map<string, LmCandidate>, o: { pageSize?: number } = {}): Promise<Collected> {
  const pageSize = o.pageSize ?? 1000;
  const st = await lm.job(job.jobId);
  const total = st.total || job.keys.length;
  const final = FINAL_JOB.includes(st.status);
  const saved = await savedKeys(db, listId, job.keys);
  const inJob = new Set(job.keys);
  const byEmail = new Map<string, string>();
  for (const k of job.keys) { const c = byKey.get(k); if (c?.email) byEmail.set(low(c.email), k); }
  const got = new Map<string, LmResult>();
  if (saved.size < job.keys.length && (final || st.processed > job.done || st.processed === 0)) {
    for (let offset = 0, pages = 0; pages <= Math.ceil(total / pageSize) + 1; pages++) {
      const page = await lm.results(job.jobId, offset, pageSize);
      for (const r of page) {
        const s = low(r?.status);
        if (s ? !TERMINAL_ROW.includes(s) : !final) continue; // still pending: next time
        const k = keyOfRow(job, r, byEmail, inJob);
        if (!k || saved.has(k) || got.has(k)) continue;
        got.set(k, mapLmRow(job.product, byKey.get(k) ?? stub(k, job, r), r));
      }
      if (page.length < pageSize) break;
      offset += page.length;
    }
    if (final) {
      for (const k of job.keys) {
        if (saved.has(k) || got.has(k)) continue;
        const c = byKey.get(k);
        got.set(k, { key: k, verdict: 'Risky', email: job.product === 'email_validation' ? low(c?.email ?? '') : '', detail: st.status === 'completed' ? 'provider_outcome_unknown' : `provider_job_${st.status}` });
      }
    }
    await saveResults(db, listId, job.jobId, [...got.values()]);
  }
  const done = saved.size + got.size;
  const processed = Math.max(st.processed, done);
  const r = await db.query(
    `UPDATE lead_lm_jobs SET status = $3, processed = GREATEST(processed, $4), done = $5,
       changed_at = CASE WHEN $4 > processed OR $5 > done THEN now() ELSE changed_at END
     WHERE list_id = $1 AND job_id = $2 RETURNING changed_at`,
    [listId, job.jobId, st.status, processed, done]);
  return { jobId: job.jobId, product: job.product, total, processed, done, status: st.status, final, newRows: got.size, changedAt: r.rows[0] ? new Date(r.rows[0].changed_at).getTime() : Date.now() };
}

/** Stop waiting on a job? 'time_cap' after the cap since the first submit; 'stalled' at the percent with no new row. Pure. */
export function waitDecision(j: { processed: number; total: number; changedAt: number }, o: { stallPct: number; stallMin: number; maxWaitMin: number; startedAt: number }, now = Date.now()): 'stalled' | 'time_cap' | null {
  if (now - o.startedAt >= o.maxWaitMin * 60_000) return 'time_cap';
  if (j.total > 0 && (j.processed / j.total) * 100 >= o.stallPct && now - j.changedAt >= o.stallMin * 60_000) return 'stalled';
  return null;
}

/** A submit whose answer was lost: find its job by the unique file name (free). Null = no such job yet. */
export async function findJobByName(lm: LeadMagicClient, product: LmProduct, fileName: string): Promise<string | null> {
  for (let offset = 0; offset < 300; offset += 100) {
    const jobs = await lm.listJobs(product, offset, 100);
    const hit = jobs.find((j) => j.fileName === fileName && j.jobId);
    if (hit) return hit.jobId;
    if (jobs.length < 100) break;
  }
  return null;
}

/** The plain line for the Engine Message. */
export function lmLeftOutLine(n: number, minutes: number): string {
  return `LeadMagic: ${n.toLocaleString('en-US')} still pending after ${minutes} min, left out unverified (not sent; read again on the next Verify)`;
}
