// Stage: campaign.spintax — spintax + spam QA of the client-approved copy (Alex 2026-12-09: moved out of n8n
// "[Campaign Center - GPT] Spintax and Spam QA"). Same fields and statuses as the n8n workflow wrote, so the plan's
// spintax step, Build Campaign and the screens work unchanged:
//   start   → Processing Running, Workflow Stage "Spintax in Progress";
//   passed  → Campaign Status "Spintax Generated", Workflow Stage "Build Ready", Processing Completed, the sequence fields;
//   review  → only when the copy itself cannot be read (no approved copy, a labelled subject that cannot be split);
//   failure → Workflow Stage "Internal Review", Processing Failed (a system error, retried by pressing again).
// Flow per variant: Claude adds the spintax (then audits it), EmailGuard checks; a fail gets a Claude rewrite of the
// flagged words (plain same-meaning words, in context) and a new check, up to 6 checks. Pass = isSpam false (score ≤ 2);
// the last check passes at ≤ 3; above that the cleanest version is kept and the campaign goes on (Alex 2026-12-09).
// Nothing is sent, built or launched here. Spend: Claude tokens and one EmailGuard check per try.
import { z } from 'zod';
import type { Stage } from './index.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createEmailGuard } from '../providers/emailguard.js';
import { NeedsReviewError, PermanentError, RetryableError, WaitError } from '../errors.js';
import { CAMPAIGN_FIELDS } from '../campaign/campaignFields.js';
import { CC } from '../agents/scribe.js';
import {
  MAX_CHECKS, expectedRows, passes, prepareRow, sequenceFieldsFor, sourceEmails, spinQuality,
  type Quality, type Row, type SourceEmail, type SpamResult,
} from '../campaign/spintaxQa.js';

const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const F = {
  name: CAMPAIGN_FIELDS.Name, status: CAMPAIGN_FIELDS['Campaign Status'], stage: CAMPAIGN_FIELDS['Workflow Stage'],
  processing: CAMPAIGN_FIELDS['Processing Status'], message: CAMPAIGN_FIELDS['Workflow Message'], error: CAMPAIGN_FIELDS['Workflow Error'],
  startedAt: CAMPAIGN_FIELDS['Started At'], completedAt: CAMPAIGN_FIELDS['Completed At'], runId: CAMPAIGN_FIELDS['Run ID'],
  createSpintax: 'fldsvgKf6U5zDOygf', suggestion: 'fld4wy3OP82nps2zK',
  variants: [1, 2, 3, 4].map((n) => CAMPAIGN_FIELDS[`Number of variants - Step ${n}` as keyof typeof CAMPAIGN_FIELDS] as string),
} as const;

const SYSTEM = `You are an inline spintax editor for approved cold emails. Return only the required structured JSON. A body is ONE email, with localized {option one|option two|option three} choices INSIDE its existing sentences. NEVER concatenate separate email versions, duplicate greetings, or give multiple complete emails inside one body. Keep each requested campaign variant as its own object. Use the approved wording as the first alternative and add a modest number of small, natural, equivalent options. Preserve all facts, names, numbers, merge tags, paragraphs, sentence complexity and intent. Maximum four options per group. Do not nest spintax groups. Merge tags like {FIRST_NAME} are atomic: never alter or spin them; if a merge tag appears in one alternative, include it unchanged in every alternative of that group. Keep approved numbers, percentages and time commitments literal and OUTSIDE spintax groups. No em dashes. No new sentences, signatures, footers, claims or CTAs. Never pad a short follow-up.

LANGUAGE AUDIT: prefer small phrase substitutions. Two excellent alternatives beat four forced ones. Audit the words immediately BEFORE and AFTER every group against EVERY option (a/an, singular/plural, verb agreement, prepositions). "an {excellent|wonderful} show" is WRONG; use "{an excellent|a wonderful} show". Avoid stiff words ("do drop by", "be present at", "via", "enhance") where the source uses simple everyday words. Never use demanding wording ("please tell me", "kindly explain", "confirm how").

SPAM WORDS (Alex, 2026-12-09): when a word is a common spam trigger (or EmailGuard flags it), say the same thing with a plain everyday word or phrase a person would naturally use, at a 4th-grade reading level, chosen for THIS sentence. Keep the exact meaning: "ads on Facebook" must still mean paid ads on Facebook, never "posts". No fancy or unusual words. If no single word keeps the meaning, reword the sentence slightly around it. Avoid obvious spam phrases (free!!!, guarantee, act now, limited time, $$$) unless they are an approved fact.

SUBJECTS: one clean subject per variant. Never include review labels such as "Variant 1:" or "Variant 2:" in a subject or body.

DENSITY TARGET (approximate, never forced): 2-3 natural alternatives per group. Bodies under 50 words: about 3 meaningful body groups. 50-99 words: 4-5 groups. 100-149: 5 groups. 150+: 6 groups. Keep subjects fixed when practical.`;

const SeqSchema = z.object({ variants: z.array(z.object({ step: z.number().int(), variant: z.string(), subject: z.string(), body: z.string() })) });
const OneSchema = z.object({ subject: z.string(), body: z.string() });

export interface SpintaxBrain {
  generate(src: SourceEmail[], expected: { key: string; approvedSubject: string; approvedBody: string }[]): Promise<z.infer<typeof SeqSchema>>;
  repair(row: Row, check: SpamResult & { issue: string }): Promise<{ subject: string; body: string }>;
}
export interface SpamChecker { spamCheck(subject: string, body: string): Promise<SpamResult> }

export function defaultSpintaxBrain(cfg: { anthropicApiKey?: string; claudeModel: string; lightModel: string; anthropicBaseUrl?: string }): SpintaxBrain {
  const make = async (model: string, job: string) => {
    const { createClaude } = await import('../providers/claude.js');
    return createClaude({ tag: { agent: 'Scribe', job }, apiKey: cfg.anthropicApiKey, model, baseURL: cfg.anthropicBaseUrl });
  };
  return {
    async generate(src, expected) {
      const c = await make(cfg.claudeModel, 'spintax');
      const want = expected.map((e) => ({ step: Number(e.key.split(':')[0]), variant: e.key.split(':')[1], approvedSubject: e.approvedSubject, approvedBody: e.approvedBody }));
      const first = await c.structured(SeqSchema, [SYSTEM], '', `Add spintax to each of these approved variants. Return exactly these steps and variant letters, one object each.\n\nVARIANTS:\n${JSON.stringify(want, null, 1)}`, 'medium', 16000);
      // The audit pass (as n8n's "Validate Generated Sequence"): grammar across every combination, rules above.
      return c.structured(SeqSchema, [SYSTEM], '', `Audit this generated spintax against the approved copy and return the corrected version (same steps and variant letters). Fix any option that breaks grammar with another group, changes a fact, number or merge tag, or uses a spam word. Keep good groups.\n\nAPPROVED:\n${JSON.stringify(want, null, 1)}\n\nGENERATED:\n${JSON.stringify(first, null, 1)}\n\nAPPROVED SOURCE EMAILS:\n${JSON.stringify(src)}`, 'medium', 16000);
    },
    async repair(row, check) {
      const c = await make(cfg.lightModel, 'spintax repair');
      return c.structured(OneSchema, [SYSTEM], '', `Repair this single email variant (step ${row.step}, variant ${row.variant}).\nCURRENT: ${JSON.stringify({ subject: row.subject, body: row.body })}\nAPPROVED: ${JSON.stringify({ subject: row.approvedSubject, body: row.approvedBody })}\nCHECK: ${JSON.stringify({ spamScore: check.score, isSpam: check.isSpam, flaggedWords: check.words, spintaxIssue: check.issue || null })}\nReword every flagged word (in every option, including the first) with a plain everyday word or phrase that keeps the exact meaning in that sentence (4th-grade reading level, nothing fancy); if no word keeps the meaning, reword the sentence slightly around it. Do not add flagged words in new options. If only a spintax issue is stated, fix only that. Keep merge tags, numbers, claims, offer, CTA and paragraph structure. Keep the unaffected good groups. Return the subject/body JSON only.`, 'medium', 8000);
    },
  };
}

/** One variant through check → rewrite → check (up to MAX_CHECKS). Returns the last row, its check and whether it passed. */
// Never stops the campaign (Alex 2026-12-09: "he shouldn't have to ask me"): after the rewrites, a variant still above
// the pass line keeps its cleanest version (valid spintax, lowest score); if no version had valid spintax, the approved
// copy goes as written (no spintax). `settled` says which, for the Workflow Message.
const scoreOf = (s: SpamResult) => (s.ok && Number.isFinite(s.score) ? s.score : Number.POSITIVE_INFINITY);
export async function qaVariant(start: Row, brain: SpintaxBrain, spam: SpamChecker, maxChecks = MAX_CHECKS): Promise<{ row: Row; spam: SpamResult; quality: Quality; passed: boolean; checks: number; settled?: 'cleanest' | 'approved copy' }> {
  let row = prepareRow(start);
  let last: { spam: SpamResult; quality: Quality } | null = null;
  let best: { row: Row; spam: SpamResult; quality: Quality } | null = null;
  for (let check = 1; check <= maxChecks; check++) {
    const quality = spinQuality(row);
    const result = await spam.spamCheck(row.subject, row.body);
    last = { spam: result, quality };
    if (passes(result, quality, check, maxChecks)) return { row, spam: result, quality, passed: true, checks: check };
    if (quality.spintaxValid && (!best || scoreOf(result) < scoreOf(best.spam))) best = { row, spam: result, quality };
    if (check === maxChecks) break;
    const words = [...new Set(result.words.map((w) => w.toLowerCase()))];
    const fixed = await brain.repair(row, { ...result, words, issue: quality.spintaxIssue });
    if (typeof fixed?.subject !== 'string' || typeof fixed?.body !== 'string' || !fixed.body.trim()) continue;
    row = prepareRow({ ...row, subject: fixed.subject, body: fixed.body });
  }
  if (best) return { ...best, passed: true, checks: maxChecks, settled: 'cleanest' };
  const plain = prepareRow({ ...start, subject: start.approvedSubject, body: start.approvedBody });
  return { row: plain, spam: last!.spam, quality: spinQuality(plain), passed: true, checks: maxChecks, settled: 'approved copy' };
}

export const campaignSpintaxStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  const recordId = String(ctx.job.input.campaignRecordId ?? ctx.job.record_id);
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const rec = await at.get(CAMPAIGNS, recordId, [F.name, F.status, ...CC.review.flatMap((x) => [x.subject, x.body]), ...F.variants]);
  if (!rec) throw new PermanentError(`campaign ${recordId} was not found`);
  const name = String(rec.fields[F.name] ?? recordId);
  const write = async (fields: Record<string, unknown>) => { if (!ctx.dryRun) await at.update(CAMPAIGNS, recordId, fields); };
  const startedAt = new Date().toISOString();
  const held = async (detail: string, message: string, extra: Record<string, unknown> = {}) => {
    await write({ [F.createSpintax]: false, [F.processing]: 'Needs review', [F.stage]: 'Internal Review', [F.status]: 'Emails Generated',
      [F.message]: message, [F.error]: detail.slice(0, 90_000), [F.completedAt]: new Date().toISOString(), ...extra });
    throw new NeedsReviewError(`${message}\n${detail}`.slice(0, 5000));
  };

  try {
    const src = sourceEmails(CC.review.map((x) => ({ subject: String(rec.fields[x.subject] ?? ''), body: String(rec.fields[x.body] ?? '') })), F.variants.map((id) => rec.fields[id]));
    if (!src.length) await held('No approved Email 1-4 review copy on the campaign.', 'Spintax QA: no approved copy to work from.');
    let expected: ReturnType<typeof expectedRows>;
    try { expected = expectedRows(src); } catch (e) { return await held((e as Error).message, 'Spintax QA: the approved copy cannot be read.'); }
    const subjectErrors = [...expected.entries()].filter(([, v]) => v.subjectError).map(([k, v]) => `Step ${k.replace(':', ' Variant ')}: ${v.subjectError}`);
    if (subjectErrors.length) await held(subjectErrors.join('\n'), 'Spintax QA stopped: a subject still has "Variant N:" labels.');
    if (ctx.dryRun) return { dryRun: true, message: `Would generate spintax and run the spam QA for ${expected.size} variant(s) of "${name}" (dry run; nothing written).` };

    await write({ [F.processing]: 'Running', [F.stage]: 'Spintax in Progress', [F.message]: `Spintax QA is checking and repairing wording (engine job ${ctx.job.id}).`, [F.error]: '', [F.startedAt]: startedAt, [F.completedAt]: null, [F.runId]: `engine ${ctx.job.id}` });

    const brain = defaultSpintaxBrain(cfg);
    const spam: SpamChecker = createEmailGuard({ apiKey: cfg.emailGuardApiKey, baseUrl: cfg.emailGuardBaseUrl });
    const list = [...expected.entries()].map(([key, v]) => ({ key, ...v }));
    const generated = await ctx.step('generate', () => brain.generate(src, list), { timeoutMs: 15 * 60_000 });

    const seen = new Set<string>();
    const rows: Row[] = [];
    for (const v of generated.variants ?? []) {
      const raw = String(v.variant).trim().toUpperCase();
      const variant = /^(?:10|[1-9])$/.test(raw) ? String.fromCharCode(64 + Number(raw)) : raw;
      const key = `${Number(v.step)}:${variant}`;
      const exp = expected.get(key);
      if (!exp || seen.has(key)) continue; // unexpected or repeated: ignored; a missing one is caught below
      seen.add(key);
      rows.push({ step: Number(v.step), variant, subject: String(v.subject ?? ''), body: String(v.body ?? ''), approvedSubject: exp.approvedSubject, approvedBody: exp.approvedBody });
    }
    // A variant the model left out starts from the approved copy (no spintax yet): the rewrite adds it.
    for (const e of list) if (!seen.has(e.key)) rows.push({ step: Number(e.key.split(':')[0]), variant: e.key.split(':')[1], subject: e.approvedSubject, body: e.approvedBody, approvedSubject: e.approvedSubject, approvedBody: e.approvedBody });
    rows.sort((a, b) => a.step - b.step || a.variant.localeCompare(b.variant));

    const results = [];
    for (const r of rows) {
      const out = await ctx.step(`qa-${r.step}${r.variant}`, () => qaVariant(r, brain, spam), { timeoutMs: 20 * 60_000 });
      results.push(out);
      await ctx.progress?.(`Spintax QA: ${results.length} of ${rows.length} variant(s) checked`);
    }

    const bad = results.filter((x) => !x.passed);
    if (bad.length) {
      const detail = bad.map((x) => `Step ${x.row.step} Variant ${x.row.variant}; score ${Number.isFinite(x.spam.score) ? x.spam.score : 'unknown'}; QA ${x.quality.spintaxIssue || (x.spam.ok ? 'spam' : 'EmailGuard gave no score')}; words ${JSON.stringify(x.spam.words)}\nSubject: ${x.row.subject}\n${x.row.body}`).join('\n\n');
      return await held(detail, `Spintax QA needs review for ${bad.length} variant(s) after ${MAX_CHECKS} checks each. All variants were checked; the final sequence has not been marked ready.`,
        { [F.suggestion]: JSON.stringify({ status: 'needs_review', job: ctx.job.id, variants: results.map((x) => ({ step: x.row.step, variant: x.row.variant, score: x.spam.score, passed: x.passed })) }).slice(0, 90_000) });
    }

    const seq: Record<string, unknown> = {};
    for (const x of results) Object.assign(seq, sequenceFieldsFor(x.row.step, x.row.variant, x.row.subject, x.row.body));
    const scores = results.map((x) => `Step ${x.row.step} ${x.row.variant}=${x.spam.score} (${x.quality.spintaxGroups} groups, ${x.quality.spintaxCombinations} combinations${x.quality.spintaxDensityMet === false ? '; below variation target' : ''}${x.settled === 'cleanest' ? '; cleanest version kept after the rewrites' : x.settled === 'approved copy' ? '; approved copy sent without spintax (no valid spintax version)' : x.spam.isSpam ? '; passed at the last check' : ''})`).join(', ');
    const message = `Spintax and spam QA passed for ${results.length} variant(s) (engine job ${ctx.job.id}). Scores: ${scores}`;
    await write({ ...seq, [F.status]: 'Spintax Generated', [F.createSpintax]: false, [F.processing]: 'Completed', [F.stage]: 'Build Ready', [F.error]: '', [F.message]: message, [F.suggestion]: '', [F.completedAt]: new Date().toISOString() });
    return { message, variants: results.length, scores: results.map((x) => ({ step: x.row.step, variant: x.row.variant, score: x.spam.score, checks: x.checks })) };
  } catch (e) {
    if (e instanceof NeedsReviewError || e instanceof WaitError || e instanceof RetryableError) throw e;
    const msg = String((e as Error).message ?? e).slice(0, 2000);
    await write({ [F.createSpintax]: false, [F.processing]: 'Failed', [F.stage]: 'Internal Review', [F.status]: 'Emails Generated', [F.message]: 'Spintax QA failed. Review Workflow Error, then retry.', [F.error]: `${msg} | engine job ${ctx.job.id}`, [F.completedAt]: new Date().toISOString() }).catch(() => {});
    throw e instanceof PermanentError ? e : new PermanentError(msg);
  }
};
