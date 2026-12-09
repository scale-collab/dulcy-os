// Stage: leadlist.verify — MillionVerifier first (PLAN step 2).
//
// Flow (each numbered item is a checkpoint unless noted):
//  1. build-candidates: dedupe, identity holds, footprint filter, syntax check (free).
//  2. submit: upload ONCE through a record-scoped receipt, so a retry or a new job for the
//     same list and the same emails reuses the saved MillionVerifier job and never pays twice.
//     Skipped when the Airtable record already has a MillionVerifier Job ID.
//  3. check (not a checkpoint; free): ask MillionVerifier for status. While it is still
//     working the job waits and checks again later (no button press needed); the job's
//     time limit stops it from waiting forever.
//     Stall watch (2026-11-30, verify/stall.ts): a file at MV_STALL_PCT (95) % or more with no progress for
//     MV_STALL_MIN (30) minutes is stopped in MillionVerifier (free), what it checked is downloaded, and every email
//     it did not check is left out of Final (counted; its contact moves to Contacts (Cut), "not verified:
//     MillionVerifier stalled"). Never paid twice; a failed stop or download is tried again. A stopped file whose
//     download cannot be read (verify/mvFile.ts, after filter=all and no filter) is uploaded again ONCE (its emails
//     only); that re-upload is never uploaded again (unreadable again = all its emails left out unverified).
//  4. download-results (free) → strict parse against this list's emails.
//  5. outputs: Good/Risky/Bad/Pending counts, Final Direct / Final Generic (Good only).
//
// Shadow mode: nothing is written to Airtable or Sheets yet. The result shows what would be
// written, plus an optional side-by-side comparison with the old workflow's counts.
import { createHash } from 'node:crypto';
import type { Stage } from './index.js';
import { NeedsReviewError, PermanentError, RetryableError, WaitError } from '../errors.js';
import { n, statusBlock, timing } from '../leadlist/timing.js';
import { createMvClient, type MvClient } from '../providers/millionverifier.js';
import { createLeadMagicClient } from '../providers/leadmagic.js';
import { leadMagicCandidates, findAllSingle, productOf, LM_COST, type LmCandidate, type LmResult } from '../verify/leadmagic.js';
import { LATE_REASONS, batchUnits, bulkRow, closeJob as closeLmJob, collectJob, findJobByName, idemKey, listLmJobs, lmLeftOutLine, planBatches, runPool, saveJob as saveLmJob, saveResults as saveLmResults, waitDecision } from '../verify/lmBulk.js';
import { createSheetsClient } from '../providers/google.js';
import { sheetIdFrom, loadSheetRows, type SheetSource } from '../sources/sheet.js';
import {
  buildCandidates, buildOutputs, compare, normalizeEmail, parseResults, parseResultsLoose, toCsv, type ResultDiff,
  type CandidateSet, type Expected, type InputRow, type VerifiedEmail,
} from '../verify/rules.js';
import { applySegFilter, cutContactRows, segCutRows, segPlan, storeSegResult, type SegReport, type SegResult } from '../leadlist/segFilter.js';
import { STALL_MAX_FAILURES, getWatch, isStalled, markRetry, markStopped, minutesSince, noteFailure, retryLine, stallLine, stoppedFiles, storeVerifyCut, watchProgress } from '../verify/stall.js';
import { readMvFile } from '../verify/mvFile.js';
import { lookupMx } from '../campaign/mailSystem.js';
import { rewriteContactTabs } from '../leadlist/contactStore.js';

interface VerifyInput {
  /** Lead rows given directly, or ... */
  rows?: InputRow[];
  /** ... read from the lead list's Google Sheet (Contacts / Expanded Companies tabs). */
  source?: SheetSource;
  includeDirect?: boolean;
  includeGeneric?: boolean;
  genericFootprintMax200?: boolean;
  /** The record's saved MillionVerifier Job ID: check and download only, never upload. */
  existingJobId?: string;
  /** The old workflow's counts for the same list, for the side-by-side check. */
  expected?: Expected;
  /**
   * Shadow tests only, with existingJobId: don't stop on a file/list mismatch; count the
   * difference and explain it. Never allowed when the engine would write or pay.
   */
  diagnose?: boolean;
  /** Write the "Final Direct" / "Final Generic" tabs into the source sheet (the tabs the
   *  campaign build reads). Each tab is replaced in one write. Never in dry-run or diagnose. */
  writeFinalTabs?: boolean;
  /** The lead list's name: MillionVerifier and LeadMagic jobs are named after it (Alex, 2026-11-23). */
  name?: string;
  /** "Use LeadMagic Fallback": direct contacts not Good after MillionVerifier go to the
   *  LeadMagic email finder (old n8n rules, see verify/leadmagic.ts). */
  leadMagic?: boolean;
  /** The list's SEG Rule + SEG Providers (leadlist/segFilter.ts): applied to the rows before anything is paid for. */
  seg?: { rule?: unknown; providers?: unknown };
}

const LM_MAX_WAIT_MS = 3 * 60 * 60_000;

function readInput(raw: Record<string, unknown>): VerifyInput {
  const rows = raw.rows;
  const source = raw.source as SheetSource | undefined;
  if (!Array.isArray(rows) && !(source && typeof source.sheetId === 'string')) {
    throw new PermanentError('give input.rows (a list of lead rows) or input.source.sheetId (the lead list sheet)');
  }
  const existing = raw.existingJobId === undefined || raw.existingJobId === null ? '' : String(raw.existingJobId).trim();
  return {
    rows: Array.isArray(rows) ? (rows as InputRow[]) : undefined,
    source: Array.isArray(rows) ? undefined : source,
    includeDirect: raw.includeDirect !== false,
    includeGeneric: raw.includeGeneric !== false,
    genericFootprintMax200: raw.genericFootprintMax200 === true,
    existingJobId: existing || undefined,
    expected: (raw.expected ?? undefined) as Expected | undefined,
    diagnose: raw.diagnose === true,
    writeFinalTabs: raw.writeFinalTabs === true,
    name: typeof raw.name === 'string' ? raw.name : undefined,
    leadMagic: raw.leadMagic === true,
    seg: raw.seg && typeof raw.seg === 'object' ? raw.seg as VerifyInput['seg'] : undefined,
  };
}

const RUNNING = ['in_progress', 'in_queue_to_start', 'queued', 'waiting', 'processing'];
const FINISHED = ['finished', 'completed', 'complete', 'done'];
/** A file only re-checking a few emails waits this long without progress before it counts as stalled. */
export const MV_REVERIFY_STALL_MIN = 120;
/** A stopped file that MillionVerifier keeps finishing is waited on this long before its emails go up again. */
export const MV_STOPPED_FINISH_WAIT_MIN = 90;

function summary(set: CandidateSet) {
  return {
    toVerify: set.send.length, held: set.holds.length, missingEmail: set.missingEmail.length,
    invalidSyntax: set.invalidSyntax.length, droppedFootprint: set.droppedFootprint,
    droppedByType: set.droppedByType, duplicatesRemoved: set.duplicates,
  };
}

export const verifyStage: Stage = async (ctx) => {
  const input = readInput(ctx.job.input);
  const opts = {
    includeDirect: input.includeDirect !== false,
    includeGeneric: input.includeGeneric !== false,
    genericFootprintMax200: input.genericFootprintMax200 === true,
  };
  // Reading the sheet is free; it happens once, inside this checkpoint. The SEG filter (MX lookups: free) runs here
  // too, BEFORE the candidates, so a cut contact never reaches MillionVerifier or LeadMagic.
  const set: CandidateSet & { seg?: { report: SegReport; emails: [string, string, string][] } } = await ctx.step('build-candidates', async () => {
    let rows = input.rows ?? await loadSheetRows(
      createSheetsClient({ keyFile: ctx.cfg.googleKeyFile, impersonate: ctx.cfg.googleImpersonateUser, scope: ctx.cfg.googleScope, sheetsBaseUrl: ctx.cfg.googleSheetsBaseUrl }),
      input.source!, opts,
    );
    // Contacts an earlier Verify left out unverified (a stalled MillionVerifier file, Contacts (Cut)) come back to be checked.
    if (opts.includeDirect && !input.diagnose && !input.rows) {
      const have = new Set(rows.map((r) => normalizeEmail(r.email)).filter(Boolean));
      rows = [...rows, ...await cutContactRows(ctx.db, ctx.job.record_id, have, 'verify_cut IS NOT NULL')];
    }
    if (!input.seg) return buildCandidates(rows, opts);
    // Contacts an earlier Verify cut for SEG are no longer on the Contacts tab: today's rule decides about them again.
    if (opts.includeDirect) rows = [...rows, ...await segCutRows(ctx.db, ctx.job.record_id, new Set(rows.map((r) => normalizeEmail(r.email)).filter(Boolean)))];
    const res = await applySegFilter(rows, segPlan(input.seg.rule, input.seg.providers), async (d) => (await lookupMx(d, { db: ctx.db })).answers);
    const cut = new Map(res.cut.map((c) => [normalizeEmail(c.row.email), c.provider]));
    return { ...buildCandidates(res.kept, opts), seg: { report: res.report, emails: [...res.providerOf.entries()].map(([e, p]) => [e, p, cut.get(e) ?? ''] as [string, string, string]) } };
  }, { timeoutMs: 30 * 60_000 });
  const seg = set.seg?.report;
  // The provider of each contact and its SEG cut go on the list's own contacts; SEG-cut ones move to Contacts (Cut)
  // ("SEG excluded: <provider>"). Real runs only (a dry run reports what it would cut).
  if (set.seg && !ctx.dryRun && !input.diagnose) {
    await ctx.step('seg-store', async () => {
      const emails = set.seg!.emails;
      const res: SegResult = { kept: [], cut: emails.filter((e) => e[2]).map(([email, , p]) => ({ row: { email }, provider: p })), providerOf: new Map(emails.map(([e, p]) => [e, p])), report: set.seg!.report };
      const { changed } = await storeSegResult(ctx.db, ctx.job.record_id, res);
      if (!changed || !input.source) return { changed, tabs: null };
      const sheets = createSheetsClient({ keyFile: ctx.cfg.googleKeyFile, impersonate: ctx.cfg.googleImpersonateUser, scope: ctx.cfg.googleScope, sheetsBaseUrl: ctx.cfg.googleSheetsBaseUrl });
      return { changed, tabs: await rewriteContactTabs(ctx.db, sheets, ctx.job.record_id) };
    }, { timeoutMs: 30 * 60_000 });
  }
  const segNote = seg?.line ? `${seg.line}\n` : '';
  const mv = createMvClient({ apiKey: ctx.cfg.millionVerifierApiKey, baseUrl: ctx.cfg.millionVerifierBaseUrl, stopPath: ctx.cfg.mvStopPath });
  const emails = set.send.map((c) => c.email);

  let fileId = input.existingJobId;
  let results: VerifiedEmail[] = [];
  let diff: ResultDiff | undefined;

  let reused = false;
  let known: VerifiedEmail[] = [];
  let reusedFrom: string[] = [];
  let stall: Stalled | undefined;
  let reupload: Reupload | undefined;
  const baseLimits = { pct: ctx.cfg.mvStallPct, min: ctx.cfg.mvStallMin };

  /**
   * Wait on one MillionVerifier file (free). A stalled file is stopped and what it checked is read. A stopped file
   * whose download cannot be read (live 2026-11-30, file 32694659) is uploaded again ONCE, its emails only, and the
   * new file is waited on instead; the new file is never uploaded again (unreadable again = all its emails unverified).
   */
  const collect = async (id: string, files: string[], retry?: Reupload): Promise<{ id: string; stall?: Stalled; retry?: Reupload }> => {
    const prev = await getWatch(ctx.db, id);
    if (prev?.retryFile) {
      // Live 2026-12-04 (GMG Home 32742509, Sports 32742405): the "stalled" file was only re-checking a few emails at
      // 99% and finished after all. A finished first file is used whole; the re-upload is no longer waited on.
      const first = await mv.fileInfo(id).catch(() => null);
      if (first && FINISHED.includes(first.status)) {
        await ctx.log('millionverifier stalled file finished after all: its results are used, the re-upload is not waited on', { fileId: id, reupload: prev.retryFile });
        return { id };
      }
      return collect(prev.retryFile, files, { from: id, reason: prev.unreadable ?? 'unreadable download', percent: prev.percent, minutes: prev.stalledMin ?? 0, to: prev.retryFile, emails: files.length });
    }
    if (!retry && prev?.retryOf) {
      const o = await getWatch(ctx.db, prev.retryOf);
      retry = { from: prev.retryOf, reason: o?.unreadable ?? 'unreadable download', percent: o?.percent ?? 0, minutes: o?.stalledMin ?? 0, to: id, emails: files.length };
    }
    const mvStarted = await ctx.step(`mv-started:${id}`, async () => Date.now());
    const info = await mv.fileInfo(id);
    const watch = await watchProgress(ctx.db, id, Number(info.percent) || 0, info.status);
    // MillionVerifier holds a file near 100% while it re-checks a few emails ("in queue for re-verification"): that is
    // slow, not stuck, so it gets a longer limit before the engine stops it.
    const limits = Number(info.reverify) > 0 ? { ...baseLimits, min: Math.max(baseLimits.min, MV_REVERIFY_STALL_MIN) } : baseLimits;
    let stopped = watch.stoppedAt !== null;
    let stopNote = '';
    // A stop that timed out may still have worked: a stalled file seen afterwards as canceled/stopped is ours.
    const stoppedAfterFailedTry = !stopped && watch.failures > 0 && isStalled(watch, limits) && ['canceled', 'cancelled', 'stopped'].includes(info.status);
    if (!stopped && (RUNNING.includes(info.status) || stoppedAfterFailedTry)) {
      if (!stoppedAfterFailedTry && !isStalled(watch, limits)) {
        const still = minutesSince(watch.changedAt);
        throw new WaitError(statusBlock('Verifying emails (MillionVerifier)', [
          ['Status', String(info.status)],
          ['Progress', `${info.percent}% of ${files.length.toLocaleString('en-US')} emails`],
          ['Time', timing(mvStarted, Number(info.percent) || 0, 100)],
          ...(watch.percent >= limits.pct && still > 0 ? [['Stall watch', `no progress for ${still} min (stops waiting at ${limits.min} min)`] as [string, string]] : []),
          ...(retry ? [['Re-upload', `once: file ${retry.from} stalled and its results could not be read`] as [string, string]] : []),
          ['Job', String(id)],
        ]), ctx.cfg.verifyPollMs);
      }
      // Stalled: stop the file in MillionVerifier (free). A failed stop is tried again next poll.
      const minutes = minutesSince(watch.changedAt);
      if (ctx.dryRun) throw new NeedsReviewError(`${stallLine({ percent: watch.percent, minutes, checked: 0, unverified: 0 }).split(':')[0]}; dry run: not stopped. Stop it in MillionVerifier or run Verify live`);
      if (stoppedAfterFailedTry) stopNote = `stopped (MillionVerifier shows "${info.status}")`;
      else try {
        const r = await mv.stop(id);
        stopNote = r.ok ? `stopped (${r.endpoint}: ${r.answer})` : `not stopped: ${r.answer}; checked results downloaded as they are`;
      } catch (e) {
        await stallFailure(ctx.db, id, e, 'stop', ctx.cfg.verifyPollMs);
      }
      await markStopped(ctx.db, id, minutes, stopNote);
      await ctx.log('millionverifier stalled: stopped the file', { fileId: id, percent: watch.percent, minutes, note: stopNote });
      stopped = true;
    }
    if (stopped) {
      const w = (await getWatch(ctx.db, id))!;
      const minutes = w.stalledMin ?? minutesSince(w.changedAt);
      let dl: Downloaded;
      try {
        // (-v2: a job from before 2026-11-30 saved the raw text under the old key; read it afresh with both filters.)
        dl = await ctx.step(`download-stalled-v2:${id}`, () => downloadReadable(mv, id));
      } catch (e) {
        await stallFailure(ctx.db, id, e, 'download', ctx.cfg.verifyPollMs);
        throw e;
      }
      const base = { fileId: id, percent: w.percent, minutes, stop: stopNote || 'stopped earlier' };
      if (!dl.unreadable) {
        const got = parseResultsLoose(dl.csv, files).results.filter((r) => r.verdict !== 'Pending');
        const have = new Set(got.map((r) => r.email));
        return { id, retry, stall: { ...base, checked: got.length, got, unverified: files.filter((e) => !have.has(e)) } };
      }
      await ctx.log('millionverifier stopped file could not be read', { fileId: id, reason: dl.unreadable });
      // MillionVerifier gives no results until a file is done. Look again before paying for anything: a file that
      // finished after all is read normally; one still finishing (the stop did not take) is waited on, not re-uploaded.
      const nowInfo = await mv.fileInfo(id).catch(() => null);
      if (nowInfo && FINISHED.includes(nowInfo.status)) {
        await ctx.log('millionverifier stopped file finished after all: read normally', { fileId: id });
        return { id, retry };
      }
      const sinceStop = w.stoppedAt ? minutesSince(w.stoppedAt) : 0;
      if (nowInfo && RUNNING.includes(nowInfo.status) && sinceStop < MV_STOPPED_FINISH_WAIT_MIN) {
        throw new WaitError(statusBlock('Verifying emails (MillionVerifier)', [
          ['Status', `stopped ${sinceStop} min ago, but MillionVerifier is still finishing it (${nowInfo.percent}%)`],
          ['Next', `results are read when it finishes; nothing is uploaded again for ${MV_STOPPED_FINISH_WAIT_MIN} min`],
          ['Job', String(id)],
        ]), ctx.cfg.verifyPollMs);
      }
      // Never a second re-upload: this file already is the one re-upload. Its first file, if it finished, is used.
      if (retry) {
        const first = await mv.fileInfo(retry.from).catch(() => null);
        if (first && FINISHED.includes(first.status)) {
          await ctx.log('millionverifier first file finished after all: its results are used', { fileId: retry.from, reupload: id });
          return { id: retry.from };
        }
        return { id, retry, stall: { ...base, checked: 0, got: [], unverified: files, unreadable: dl.unreadable } };
      }
      if (ctx.dryRun) throw new NeedsReviewError(`MillionVerifier file ${id} stalled and its results could not be read (${dl.unreadable}); dry run: would upload its ${files.length} emails again once`);
      // Every email of the unreadable file is not verified: upload ONLY those again, once (record-scoped receipt).
      const key = createHash('sha256').update([...files].sort().join('\n')).digest('hex').slice(0, 16);
      const up = await ctx.step(`stall-reupload:${id}`, () => ctx.paid({
        scope: 'record',
        callKey: `upload:reupload-${id}`,
        provider: 'millionverifier',
        units: files.length,
        run: () => mv.upload(toCsv(files), `${jobName(input.name, ctx.job.record_id, key)} re-upload.csv`),
        dryRunResult: () => ({ file_id: '', status: 'dry_run' }),
      }));
      const to = String(up.file_id ?? '');
      if (!to) throw new NeedsReviewError(`MillionVerifier file ${id} stalled and its results could not be read (${dl.unreadable}); the one re-upload gave no file id. Check MillionVerifier before anything else`);
      await markRetry(ctx.db, id, to, dl.unreadable);
      await ctx.log('millionverifier stalled file uploaded again once', { from: id, to, emails: files.length });
      return collect(to, files, { from: id, reason: dl.unreadable, percent: w.percent, minutes, to, emails: files.length });
    }
    if (info.status === 'wait_starting') {
      // Right after an upload MillionVerifier often shows "waiting to start" for a short while
      // and then starts by itself (seen live 2026-11-19, job 32622427). Keep checking for up to
      // 30 minutes; only then ask a person to start it.
      const firstSeen = await ctx.step(`wait-start:${id}`, async () => Date.now());
      if (Date.now() - firstSeen < 30 * 60_000) throw new WaitError(`MillionVerifier job ${id}: waiting to start`, ctx.cfg.verifyPollMs);
      throw new NeedsReviewError(`MillionVerifier job ${id} has been waiting to start for 30 minutes; start it in MillionVerifier (check credits), then run Verify again (it will reuse this job)`);
    }
    if (!FINISHED.includes(info.status)) {
      throw new NeedsReviewError(`MillionVerifier job ${id} is "${info.status || 'unknown'}"; check it in MillionVerifier before doing anything else`);
    }
    return { id, retry };
  };

  if (emails.length > 0) {
    // Emails of this list already verified in an earlier MillionVerifier job are never paid
    // again (Alex, 2026-11-20): downloads are free, so collect every earlier result first and
    // upload ONLY the emails never verified (e.g. new ContraGen contacts or a top-up).
    let toSend = emails;
    if (!fileId && !input.diagnose) {
      const earlier = await ctx.step('reuse-check', async () => {
        const prior = await ctx.db.query(
          `SELECT response->>'file_id' AS file_id FROM receipts WHERE receipt_key LIKE $1 AND status='done' AND response->>'file_id' <> '' ORDER BY finished_at DESC LIMIT 20`,
          [`rec:${ctx.job.kind}:${ctx.job.record_id}:millionverifier:upload:%`]);
        let missing = emails;
        const found: VerifiedEmail[] = [];
        const from: string[] = [];
        // A file the engine stopped after a stall counts too: what it checked is final, only the rest is sent again.
        const stopped = await stoppedFiles(ctx.db, prior.rows.map((r) => String(r.file_id)));
        for (const row of prior.rows) {
          if (!missing.length) break;
          const id = String(row.file_id);
          const info = await mv.fileInfo(id);
          if (!FINISHED.includes(info.status) && !stopped.has(id)) continue;
          // Newest job first; an unprocessed (Pending) email is not a result and is sent again.
          // A stopped file: filter=all, then no filter; still unreadable = nothing to reuse from it (its own
          // check below uploads its emails again once, never twice).
          let csv: string;
          if (stopped.has(id)) {
            const dl = await downloadReadable(mv, id);
            if (dl.unreadable) continue;
            csv = dl.csv;
          } else csv = await mv.download(id);
          const got = parseResultsLoose(csv, missing).results.filter((r) => r.verdict !== 'Pending');
          if (!got.length) continue;
          found.push(...got);
          from.push(id);
          const have = new Set(got.map((r) => r.email));
          missing = missing.filter((e) => !have.has(e));
        }
        return { known: found, missing, from };
      });
      known = earlier.known;
      reusedFrom = earlier.from;
      toSend = earlier.missing;
      reused = known.length > 0;
      if (!toSend.length) fileId = earlier.from[0];
    }
    if (!fileId) {
      const csv = toCsv(toSend);
      // Only the new emails: their own receipt, so a retry never pays twice.
      const key = toSend.length === emails.length ? set.hash : createHash('sha256').update([...toSend].sort().join('\n')).digest('hex').slice(0, 16);
      const started = await ctx.step('submit', () => ctx.paid({
        scope: 'record',
        callKey: `upload:${key}`,
        provider: 'millionverifier',
        units: toSend.length,
        run: () => mv.upload(csv, `${jobName(input.name, ctx.job.record_id, key)}.csv`),
        dryRunResult: () => ({ file_id: '', status: 'dry_run' }),
      }));
      if (!started.file_id) {
        // Dry run with no saved job: report the plan, spend nothing.
        return { dryRun: true, plan: { ...summary(set), alreadyVerified: known.length, newToVerify: toSend.length }, wouldSpendCredits: toSend.length, seg, note: 'dry run: nothing was uploaded to MillionVerifier', ...(seg?.line ? { message: `${seg.line}\nWould verify ${toSend.length} emails (nothing uploaded)` } : {}) };
      }
      fileId = started.file_id;
      await ctx.log('millionverifier job', { fileId, emails: toSend.length, alreadyVerified: known.length });
    }

    let id = fileId!;
    // Nothing new to send: every result came from earlier checks, no job to wait on.
    if (toSend.length) {
      const got = await collect(id, toSend);
      id = got.id;
      fileId = got.id;
      reupload = got.retry;
      if (got.stall) {
        stall = got.stall;
        results = [...known, ...got.stall.got, ...got.stall.unverified.map((email) => ({ email, verdict: 'Pending' as const, detail: 'not_verified_millionverifier_stalled' }))];
      }
    }

    if (stall) {
      // Results already taken from the stopped file above.
    } else if (input.diagnose) {
      if (!input.existingJobId) throw new PermanentError('diagnose mode only works with a saved MillionVerifier job (existingJobId)');
      const loose = await ctx.step('download-results', async () => parseResultsLoose(await mv.download(id), emails));
      results = loose.results;
      diff = loose.diff;
    } else if (!toSend.length) {
      results = known;
    } else {
      // The new job holds only the new emails: strict check on those, plus the earlier results.
      const fresh = await ctx.step('download-results', async () => parseResults(await mv.download(id), toSend));
      results = [...known, ...fresh];
    }
  }

  // LeadMagic fallback (after MillionVerifier; direct contacts only; each person once). People with an email go to
  // Email Validation (verifier-only), the rest to the Email Finder (verify/leadmagic.ts). Bulk mode: verify/lmBulk.ts.
  let lmCands: LmCandidate[] = [];
  let lmKnown: (LmResult & { product?: string | null })[] = [];
  let lmInfo: {
    candidates: number; alreadyLookedUp: number; sent: number; recovered: number; jobId?: string; wouldSpend?: number; mode?: string;
    validate?: number; find?: number; jobs?: number; leftOut?: number; waitedMin?: number;
  } | undefined;
  if (input.leadMagic && opts.includeDirect && !input.diagnose) {
    lmCands = await ctx.step('lm-candidates', async () => leadMagicCandidates(set, results, { validateExisting: ctx.cfg.leadMagicValidateExisting }));
    const keys = lmCands.map((c) => c.key);
    const keySet = new Set(keys);
    // Who already has an answer, and who was already submitted to a LeadMagic job that has not answered yet (never
    // submitted again). A bulk job an older engine started inside this same Verify job is adopted first.
    const pre = await ctx.step('lm-known2', async () => {
      const legacy = (await ctx.db.query(`SELECT step_key, output FROM steps WHERE job_id=$1 AND step_key IN ('lm-submit','lm-known') AND status='done'`, [ctx.job.id])).rows;
      const oldJob = String(legacy.find((x) => x.step_key === 'lm-submit')?.output ?? '').trim();
      if (oldJob) {
        const oldKnown = new Set(((legacy.find((x) => x.step_key === 'lm-known')?.output ?? []) as string[]));
        await saveLmJob(ctx.db, ctx.job.record_id, oldJob, 'email_finder', lmCands.filter((c) => !oldKnown.has(c.key)).map((c) => c.key));
      }
      const known = (await ctx.db.query(`SELECT key FROM lead_lm_results WHERE list_id=$1 AND key = ANY($2::text[])`, [ctx.job.record_id, keys])).rows.map((x) => x.key as string);
      const knownSet = new Set(known);
      const submitted = [...new Set((await listLmJobs(ctx.db, ctx.job.record_id)).flatMap((j) => j.keys))].filter((k) => keySet.has(k) && !knownSet.has(k));
      return { known, submitted };
    });
    const skip = new Set([...pre.known, ...pre.submitted]);
    const todo = lmCands.filter((c) => !skip.has(c.key));
    const nVal = todo.filter((c) => productOf(c) === 'email_validation').length;
    lmInfo = { candidates: lmCands.length, alreadyLookedUp: pre.known.length, sent: 0, recovered: 0, validate: nVal, find: todo.length - nVal };
    const byKey = new Map(lmCands.map((c) => [c.key, c]));
    const lm = createLeadMagicClient({ apiKey: ctx.cfg.leadMagicApiKey, baseUrl: ctx.cfg.leadMagicBaseUrl, perMin: ctx.cfg.leadMagicPerMin, timeoutMs: ctx.cfg.leadMagicMode === 'single' ? 60_000 : undefined });
    if (todo.length && ctx.dryRun) lmInfo.wouldSpend = todo.length;
    else if (todo.length && ctx.cfg.leadMagicMode === 'single') {
      // One call per person, many at once, near the per-minute limit (bulk ran at ~19 rows/min, ticket T-1619).
      const save = (list: LmResult[]) => saveLmResults(ctx.db, ctx.job.record_id, 'single', list);
      const CHUNK = 500;
      for (let i = 0; i < todo.length; i += CHUNK) {
        const part = todo.slice(i, i + CHUNK);
        const ck = createHash('sha256').update(part.map((c) => c.key).sort().join('\n')).digest('hex').slice(0, 16);
        await ctx.step(`lm-single:${ck}`, () => ctx.paid({
          scope: 'record', provider: 'leadmagic', callKey: `finder1:${ck}`, units: part.reduce((s, c) => s + LM_COST[productOf(c)], 0),
          run: async () => {
            // After a restart, people already answered are not paid for again.
            const saved = new Set((await ctx.db.query(`SELECT key FROM lead_lm_results WHERE list_id=$1 AND key = ANY($2::text[])`, [ctx.job.record_id, part.map((c) => c.key)])).rows.map((x) => x.key as string));
            const rest = part.filter((c) => !saved.has(c.key));
            try {
              const got = await findAllSingle(rest, (c) => (productOf(c) === 'email_validation' ? lm.validateOne(String(c.email)) : lm.findOne(c.body)), { concurrency: ctx.cfg.leadMagicConcurrency, perMin: ctx.cfg.leadMagicPerMin, isFatal: (e) => e instanceof PermanentError || e instanceof NeedsReviewError });
              await save(got);
              return { looked: got.length, good: got.filter((x) => x.verdict === 'Good').length };
            } catch (e) { await save(((e as any)?.partial ?? []) as LmResult[]); throw e; }
          },
          dryRunResult: () => ({ looked: 0, good: 0 }),
        }), { timeoutMs: 20 * 60_000 });
        lmInfo.sent += part.length;
      }
      lmInfo.mode = 'single';
    }
    // Bulk: this run's people (bulk mode), plus anyone an earlier run submitted that has not answered yet (any mode).
    const bulkTodo = ctx.dryRun || ctx.cfg.leadMagicMode !== 'bulk' ? [] : todo;
    if (!ctx.dryRun && (bulkTodo.length || pre.submitted.length)) {
      lmInfo.mode = ctx.cfg.leadMagicMode === 'bulk' ? 'bulk' : lmInfo.mode;
      const rec = ctx.job.record_id;
      const startedAt = await ctx.step('lm-bulk-started', async () => Date.now());
      // Jobs an earlier Verify stopped waiting on (stalled / time cap): read once more, free, for rows that finished late.
      await ctx.step('lm-late', async () => {
        let late = 0;
        for (const j of (await listLmJobs(ctx.db, rec)).filter((x) => x.closedAt && LATE_REASONS.includes(String(x.closeReason)) && x.keys.some((k) => keySet.has(k)))) {
          try {
            const c = await collectJob(lm, ctx.db, rec, j, byKey);
            late += c.newRows;
            if (c.final) await closeLmJob(ctx.db, rec, j.jobId, c.status === 'completed' ? 'completed' : `job_${c.status}`);
          } catch (e) { if (!(e instanceof RetryableError)) throw e; }
        }
        return late;
      });
      const batches = planBatches(bulkTodo, ctx.cfg.leadMagicBulkBatch);
      if (batches.length) {
        // All the batches' credits are checked against the caps before the first submit (they go out in parallel).
        await ctx.step('lm-caps', async () => { await ctx.checkCredits('leadmagic', batches.reduce((s, b) => s + batchUnits(b), 0)); return true; });
        await runPool(batches, ctx.cfg.leadMagicBulkParallel, (b) => ctx.step(`lm-submit:${b.hash}`, async () => {
          const fileName = jobName(input.name, rec, b.hash);
          const id = await ctx.paid({
            scope: 'record', provider: 'leadmagic', callKey: `bulk:${b.product}:${b.hash}`, units: batchUnits(b),
            run: () => lm.submitBulk(b.product, b.keys.map((k) => bulkRow(b.product, byKey.get(k)!)), { idempotencyKey: idemKey(rec, b), fileName }),
            // The answer of an earlier submit was lost: use the job LeadMagic made, if it made one; never send it blindly again.
            reconcile: async () => {
              const found = await findJobByName(lm, b.product, fileName);
              if (!found) throw new NeedsReviewError(`LeadMagic: the submit of "${fileName}" (${b.keys.length} people) had an unclear outcome and LeadMagic lists no job with that name; check LeadMagic before running Verify again (it is never submitted twice)`);
              return found;
            },
            dryRunResult: () => '',
          });
          if (!id) throw new NeedsReviewError(`LeadMagic: no job ID for "${fileName}"`);
          await saveLmJob(ctx.db, rec, id, b.product, b.keys);
          return id;
        }));
        lmInfo.sent += bulkTodo.length;
      }
      // Read every running job (free): finished rows are saved as they come; a job that stalls or passes the time cap
      // is no longer waited on (its pending people are left out unverified).
      await ctx.step('lm-collect', async () => {
        const open = (await listLmJobs(ctx.db, rec)).filter((j) => !j.closedAt);
        const seen = await runPool(open, ctx.cfg.leadMagicBulkParallel, async (j) => {
          let c;
          try { c = await collectJob(lm, ctx.db, rec, j, byKey); } catch (e) {
            if (e instanceof RetryableError) return { j, open: true, total: j.keys.length, done: j.done };
            throw e;
          }
          if (c.final) { await closeLmJob(ctx.db, rec, j.jobId, c.status === 'completed' ? 'completed' : `job_${c.status}`); return { j, open: false, total: c.total, done: c.total }; }
          const why = waitDecision({ processed: c.processed, total: c.total, changedAt: c.changedAt }, { stallPct: ctx.cfg.leadMagicStallPct, stallMin: ctx.cfg.leadMagicStallMin, maxWaitMin: ctx.cfg.leadMagicMaxWaitMin, startedAt });
          if (why) { await closeLmJob(ctx.db, rec, j.jobId, why); return { j, open: false, total: c.total, done: c.done }; }
          return { j, open: true, total: c.total, done: c.done };
        });
        const running = seen.filter((x) => x.open);
        if (running.length) {
          const all = (await listLmJobs(ctx.db, rec)).filter((j) => j.keys.some((k) => keySet.has(k)));
          const total = all.reduce((s, j) => s + j.keys.length, 0), done = all.reduce((s, j) => s + j.done, 0);
          const by = (p: string) => { const js = all.filter((j) => j.product === p); return js.length ? `${n(js.reduce((s, j) => s + j.done, 0))} of ${n(js.reduce((s, j) => s + j.keys.length, 0))}` : ''; };
          throw new WaitError(statusBlock('Checking emails with LeadMagic', [
            ['Progress', `${n(done)} of ${n(total)} people answered (answers saved as they come)`],
            by('email_validation') ? ['Validate existing emails', by('email_validation')] : null,
            by('email_finder') ? ['Find missing emails', by('email_finder')] : null,
            ['Jobs', `${running.length} of ${all.length} still running`],
            ['Time', timing(startedAt, done, total)],
            ['Limit', `rows still pending after ${ctx.cfg.leadMagicMaxWaitMin} min (or ${ctx.cfg.leadMagicStallMin} min without progress at ${ctx.cfg.leadMagicStallPct}%+) are left out unverified`],
          ]), ctx.cfg.leadMagicPollMs);
        }
        return seen.length;
      }, { timeoutMs: 15 * 60_000 });
      lmInfo.waitedMin = Math.round((Date.now() - startedAt) / 60_000);
    }
    lmKnown = await ctx.step('lm-load', async () => (await ctx.db.query(
      `SELECT r.key, r.verdict, r.email, r.detail, j.product FROM lead_lm_results r
         LEFT JOIN lead_lm_jobs j ON j.list_id = r.list_id AND j.job_id = r.job_id
        WHERE r.list_id=$1 AND r.key = ANY($2::text[])`, [ctx.job.record_id, keys])).rows as (LmResult & { product: string | null })[]);
    if (!ctx.dryRun) {
      const jobs = (await listLmJobs(ctx.db, ctx.job.record_id)).filter((j) => j.keys.some((k) => keySet.has(k)));
      const answered = new Set(lmKnown.map((r) => r.key));
      lmInfo.leftOut = [...new Set(jobs.flatMap((j) => j.keys))].filter((k) => keySet.has(k) && !answered.has(k)).length;
      if (jobs.length) { lmInfo.jobs = jobs.length; lmInfo.jobId = jobs.map((j) => j.jobId).join(', ').slice(0, 500); }
    }
  }

  const out = await ctx.step('outputs', async () => {
    const o = buildOutputs(set, results);
    if (!lmCands.length) return o;
    // A LeadMagic Good replaces the contact's earlier verdict and email (old n8n merge).
    const verdict = new Map(results.map((r) => [r.email, r.verdict]));
    const invalid = new Set(set.invalidSyntax.map((c) => c.email));
    const taken = new Set([...o.finalDirect, ...o.finalGeneric].map((r) => String(r.email)));
    const byKey = new Map(lmKnown.map((r) => [r.key, r]));
    for (const c of lmCands) {
      const r = byKey.get(c.key);
      if (!r || r.verdict !== 'Good' || taken.has(r.email)) continue;
      taken.add(r.email);
      // Which LeadMagic product answered: the job's product, else (single mode) the candidate's.
      const viaValidation = (r.product ?? productOf(c)) === 'email_validation';
      o.finalDirect.push({ ...c.row, email: r.email, originalEmail: c.originalEmail, verificationStatus: 'Good', verificationDetail: r.detail, verificationProvider: viaValidation ? 'LeadMagic Email Validation' : 'LeadMagic Email Finder', verificationPath: viaValidation ? 'LeadMagic verify' : 'LeadMagic recovery' });
      o.counts.good++;
      const was = !c.originalEmail ? 'Risky' : invalid.has(c.originalEmail) ? 'Bad' : verdict.get(c.originalEmail) ?? 'Pending';
      if (was === 'Risky') o.counts.risky--;
      else if (was === 'Bad') o.counts.bad--;
      else { o.counts.pending--; o.pendingEmails = o.pendingEmails.filter((e) => e !== c.originalEmail); }
    }
    return o;
  });
  if (lmInfo) lmInfo.recovered = out.finalDirect.filter((r) => String(r.verificationProvider ?? '').startsWith('LeadMagic')).length;
  // Emails MillionVerifier never checked (stalled file): out of Final, and their contacts go to Contacts (Cut). One a
  // LeadMagic recovery replaced is not cut (its person is in Final with a LeadMagic-verified email). A later run that
  // checks them takes the cut away again. Real runs only.
  const recoveredFrom = new Set(out.finalDirect.map((r) => String(r.originalEmail ?? '')).filter(Boolean));
  const notVerified = (stall?.unverified ?? []).filter((e) => !recoveredFrom.has(e));
  let verifyCut: { changed: number; tabs: unknown } | undefined;
  if (!ctx.dryRun && !input.diagnose && emails.length) {
    verifyCut = await ctx.step('verify-cut-store', async () => {
      const { changed } = await storeVerifyCut(ctx.db, ctx.job.record_id, notVerified, emails);
      if (!changed || !input.source) return { changed, tabs: null };
      const sheets = createSheetsClient({ keyFile: ctx.cfg.googleKeyFile, impersonate: ctx.cfg.googleImpersonateUser, scope: ctx.cfg.googleScope, sheetsBaseUrl: ctx.cfg.googleSheetsBaseUrl });
      return { changed, tabs: await rewriteContactTabs(ctx.db, sheets, ctx.job.record_id) };
    }, { timeoutMs: 30 * 60_000 });
  }
  const leads = out.finalDirect.length + out.finalGeneric.length;
  let finalTabs: { direct: number; generic: number; enrichmentGaps?: Record<string, number> } | undefined;
  if (input.writeFinalTabs && input.source && !ctx.dryRun && !input.diagnose) {
    finalTabs = await ctx.step('write-final-tabs', async () => {
      const sheets = createSheetsClient({ keyFile: ctx.cfg.googleKeyFile, impersonate: ctx.cfg.googleImpersonateUser, scope: ctx.cfg.googleScope, sheetsBaseUrl: ctx.cfg.googleSheetsBaseUrl });
      const id = sheetIdFrom(input.source!.sheetId);
      const header = ['Email', 'First Name', 'Last Name', 'Title', 'Company', 'Domain', 'LinkedIn URL', 'Country', 'State', 'Email Type', 'Verification Status', 'Verification Provider', 'Verification Path', 'Original Email'];
      const toRow = (r: InputRow, type: string) => [r.email, r.firstName, r.lastName, r.title, r.company, r.domain, r.linkedin, r.country, r.state, type, 'Good', r.verificationProvider ?? 'MillionVerifier', r.verificationPath ?? 'MillionVerifier valid', r.originalEmail ?? ''].map((v) => String(v ?? ''));
      const old: Record<string, string[][]> = {};
      for (const tab of ['Final Direct', 'Final Generic']) { try { old[tab] = await sheets.tab(id, tab); } catch { old[tab] = []; } }
      const kept = carryEnrichment(old, header, [['Final Direct', out.finalDirect.map((r) => toRow(r, 'Direct'))], ['Final Generic', out.finalGeneric.map((r) => toRow(r, 'Generic'))]]);
      for (const [tab, rows] of kept.tabs) {
        await sheets.ensureTab(id, tab);
        await sheets.clearTab(id, tab);
        await sheets.writeRows(id, tab, 1, rows);
      }
      return { direct: out.finalDirect.length, generic: out.finalGeneric.length, ...(Object.keys(kept.gaps).length ? { enrichmentGaps: kept.gaps } : {}) };
    });
  }
  return {
    dryRun: ctx.dryRun,
    shadow: true,
    millionVerifierJobId: fileId ?? null,
    reusedEarlierJob: reused,
    alreadyVerified: known.length,
    reusedFrom,
    leadMagic: lmInfo,
    plan: summary(set),
    counts: out.counts,
    finalDirectCount: out.finalDirect.length,
    finalGenericCount: out.finalGeneric.length,
    finalTabs,
    pendingRemainder: out.pendingEmails.length - (stall?.unverified.length ?? 0),
    millionVerifierStall: stall ? { fileId: stall.fileId, percent: stall.percent, minutes: stall.minutes, checked: stall.checked, notVerified: notVerified.length, stop: stall.stop, reason: 'not verified: MillionVerifier stalled', ...(stall.unreadable ? { unreadable: stall.unreadable } : {}) } : undefined,
    millionVerifierReupload: reupload,
    verifyCut,
    seg,
    message: segNote + (reupload ? `${retryLine(reupload)}\n` : '') + (stall
      ? `${stallLine({ percent: stall.percent, minutes: stall.minutes, checked: stall.checked, unverified: notVerified.length })}${stall.unreadable ? ` (the re-upload's results could not be read either: ${stall.unreadable}; nothing uploaded again, check the file with mv-file-peek ${stall.fileId})` : ''}; verified: ${out.counts.good} good, ${out.counts.risky} risky, ${out.counts.bad} bad; ${leads} final leads${lmInfo ? `; ${lmNote(lmInfo)}` : ''}`
      : out.pendingEmails.length
      ? `${out.pendingEmails.length} emails were not processed (usually no MillionVerifier credits); run the remainder only after credits are available`
      : `verified: ${out.counts.good} good, ${out.counts.risky} risky, ${out.counts.bad} bad; ${leads} final leads${reused ? (known.length === results.length ? ` (results reused from MillionVerifier job ${reusedFrom.join(', ')}; nothing uploaded)` : ` (${known.length} reused from earlier checks; only ${results.length - known.length} new emails verified)`) : ''}${lmInfo ? `; ${lmNote(lmInfo)}` : ''}`) + gapLine(finalTabs?.enrichmentGaps),
    // What step 2b will write to the Lead Lists record (not written in shadow mode).
    airtablePreview: {
      'Verification Good Count': out.counts.good,
      'Verification Risky Count': out.counts.risky,
      'Verification Bad Count': out.counts.bad,
      'Final Direct Count': out.finalDirect.length,
      'Final Generic Count': out.finalGeneric.length,
      'Number of leads': leads,
      'MillionVerifier Job ID': fileId ?? '',
    },
    comparison: input.expected ? compare(out, input.expected) : undefined,
    // Diagnose mode: how the saved job differs from today's sheet (counts + why; no emails).
    diagnosis: diff ? explainDiff(diff, set) : undefined,
    finalDirect: out.finalDirect,
    finalGeneric: out.finalGeneric,
    held: out.held,
    pendingEmails: out.pendingEmails,
  };
};

/** A stopped (stalled) file: what it checked and the emails it did not. `unreadable` = its download could not be read. */
interface Stalled { fileId: string; percent: number; minutes: number; checked: number; got: VerifiedEmail[]; unverified: string[]; stop: string; unreadable?: string }
/** The one re-upload of a stopped file whose download could not be read. */
interface Reupload { from: string; reason: string; percent: number; minutes: number; to: string; emails: number }
interface Downloaded { csv: string; unreadable: string | null; filter: string }

/** Download a stopped file's results (free) in a form the reader understands: filter=all first, then no filter
 *  (MillionVerifier's default). Neither readable = `unreadable` quotes what filter=all sent back. */
export async function downloadReadable(mv: Pick<MvClient, 'download'>, id: string): Promise<Downloaded> {
  const first = await mv.download(id, 'all');
  const a = readMvFile(first);
  if (a.ok) return { csv: first, unreadable: null, filter: 'all' };
  let second = '';
  try { second = await mv.download(id, ''); } catch (e) { if (!(e instanceof PermanentError)) throw e; }
  if (second && readMvFile(second).ok) return { csv: second, unreadable: null, filter: '' };
  return { csv: first.slice(0, 2000), unreadable: a.reason, filter: 'all' };
}

/** A stop or download of a stalled file failed: wait a poll and try again (never re-upload); after
 *  STALL_MAX_FAILURES tries in a row a person looks. A missing or refused API key stops at once. */
async function stallFailure(db: Parameters<typeof noteFailure>[0], id: string, e: unknown, what: 'stop' | 'download', pollMs: number): Promise<never> {
  if (e instanceof WaitError || e instanceof NeedsReviewError) throw e;
  const msg = String((e as Error)?.message ?? e);
  if (e instanceof PermanentError && /API_KEY|HTTP 40[13]/.test(msg)) throw e;
  const n = await noteFailure(db, id, `${what}: ${msg}`);
  if (n >= STALL_MAX_FAILURES) throw new NeedsReviewError(`MillionVerifier job ${id} stalled and the ${what} failed ${n} times (${msg}); nothing was uploaded again. Check the file in MillionVerifier, then run Verify again (it reuses this job)`);
  throw new WaitError(`MillionVerifier job ${id} stalled; the ${what} failed (${msg}); trying again (${n} of ${STALL_MAX_FAILURES}), nothing uploaded again`, pollMs);
}

/** Why a saved MillionVerifier job no longer matches the sheet, in counts only. */
function explainDiff(diff: ResultDiff, set: CandidateSet) {
  const domainOf = (e: string) => e.split('@')[1] ?? '';
  const listDomains = new Set([...set.send, ...set.holds, ...set.invalidSyntax].map((c) => domainOf(c.email)));
  for (const r of set.missingEmail) if (r.domain) listDomains.add(String(r.domain).toLowerCase());
  const excluded = new Set(set.excludedPersonal ?? []);
  const held = new Set(set.holds.map((h) => h.email));
  let inExcludedPersonal = 0, heldByEngine = 0, companyStillInList = 0, companyGone = 0;
  for (const e of diff.inFileNotInList) {
    if (held.has(e)) heldByEngine++;
    else if (excluded.has(e)) inExcludedPersonal++;
    else if (listDomains.has(domainOf(e))) companyStillInList++;
    else companyGone++;
  }
  return {
    inFileNotInList: diff.inFileNotInList.length,
    inListNotInFile: diff.inListNotInFile.length,
    duplicatesInFile: diff.duplicatesInFile,
    whyNotInList: { heldByEngineForReview: heldByEngine, movedToExcludedPersonalEmails: inExcludedPersonal, companyStillInListButEmailGone: companyStillInList, companyNoLongerInList: companyGone },
    note: 'counts compare the saved MillionVerifier job with the sheet as it is today',
  };
}

/** Provider job name: the lead list's name (as in Airtable) plus a short code that keeps each
 *  upload unique; the old record-ID name when the list has no name. */
/** The LeadMagic part of the Engine Message. */
export function lmNote(i: { recovered: number; candidates: number; wouldSpend?: number; validate?: number; find?: number; leftOut?: number; waitedMin?: number }): string {
  const how = (i.validate ?? 0) || (i.find ?? 0) ? ` (sent now: ${i.validate ?? 0} existing emails validated, ${i.find ?? 0} looked up by name)` : '';
  return `LeadMagic: ${i.recovered} recovered of ${i.candidates} direct contacts not Good${i.wouldSpend ? ` (dry run: would look up ${i.wouldSpend})` : how}`
    + (i.leftOut ? `; ${lmLeftOutLine(i.leftOut, i.waitedMin ?? 0)}` : '');
}

export function jobName(listName: string | undefined, recordId: string, key: string): string {
  const name = String(listName ?? '').replace(/[^\w\s()\[\].,&+'-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return name ? `${name} - ${key.slice(0, 8)}` : `dulcy-${recordId}-${key}`;
}

/** Re-running Verify rewrites Final Direct / Final Generic. Columns added after Verify (enrichment
 *  variables) are carried over by email, or by domain when that company had one value, reading BOTH tabs.
 *  A lead new since Enrichment has no value: it was never researched. `gaps` counts those per column, so
 *  the list says "run Enrichment again" now instead of Build Campaign failing later on an empty {VARIABLE}
 *  (Riley, 2026-12-08; approved by Alex 2026-12-08). */
export function carryEnrichment(old: Record<string, string[][]>, header: string[], fresh: [string, string[][]][]): { extra: string[]; tabs: [string, string[][]][]; gaps: Record<string, number> } {
  const extra: string[] = [], byEmail = new Map<string, Record<string, string>>(), byDomain = new Map<string, Record<string, Set<string>>>();
  const ei0 = header.findIndex((h) => h.toLowerCase() === 'email'), di0 = header.findIndex((h) => h.toLowerCase() === 'domain');
  for (const rows of Object.values(old)) {
    const head = (rows[0] ?? []).map((h) => String(h ?? '').trim());
    const ei = head.findIndex((h) => h.toLowerCase() === 'email'), di = head.findIndex((h) => h.toLowerCase() === 'domain');
    head.forEach((h, i) => {
      if (!h || header.some((x) => x.toLowerCase() === h.toLowerCase())) return;
      if (!extra.includes(h)) extra.push(h);
      for (const row of rows.slice(1)) {
        const v = String(row[i] ?? '').trim(); if (!v) continue;
        const e = String(row[ei] ?? '').trim().toLowerCase(), d = String(row[di] ?? '').trim().toLowerCase();
        if (e) (byEmail.get(e) ?? byEmail.set(e, {}).get(e)!)[h] = v;
        if (d) { const m = byDomain.get(d) ?? byDomain.set(d, {}).get(d)!; (m[h] ??= new Set()).add(v); }
      }
    });
  }
  const gaps: Record<string, number> = {};
  const tabs = fresh.map(([tab, rows]) => [tab, [[...header, ...extra], ...rows.map((row) => [...row, ...extra.map((h) => {
    const e = byEmail.get(String(row[ei0] ?? '').toLowerCase())?.[h];
    if (e) return e;
    const d = byDomain.get(String(row[di0] ?? '').toLowerCase())?.[h];
    if (d && d.size === 1) return [...d][0];
    gaps[h] = (gaps[h] ?? 0) + 1;
    return '';
  })])]] as [string, string[][]]);
  return { extra, tabs, gaps };
}

/** The message line for leads that are missing an enrichment value after Verify rewrote the Final tabs. */
export function gapLine(gaps: Record<string, number> | undefined): string {
  const list = Object.entries(gaps ?? {}).filter(([, k]) => k > 0);
  if (!list.length) return '';
  return `; ${list.map(([h, k]) => `{${h}} empty for ${k} lead${k === 1 ? '' : 's'}`).join(', ')} (new since Enrichment): run Enrichment again, then QA, before Build Campaign`;
}
