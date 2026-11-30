// Stage: leadlist.phones — "Get phone numbers" (Alex 2026-11-30; the rules are in leadlist/phones.ts).
//  1. read-final (checkpoint, free): the people in the Final tabs.
//  2. look up (paid, not a checkpoint: each call has its own receipt, each answer is saved at once): only people the
//     contact store has never looked up; caps checked for all of them first.
//  3. write-sheet: Phone + Phone Verified into both Final tabs; the list's own contacts.
// Dry run (leadlist.phones not in LIVE_STAGES): nothing is called, saved or written; the message says what would run.
import type { Stage } from './index.js';
import { NeedsReviewError, PermanentError, RetryableError } from '../errors.js';
import { createLeadMagicClient } from '../providers/leadmagic.js';
import { createSheetsClient } from '../providers/google.js';
import { sheetIdFrom } from '../sources/sheet.js';
import {
  candidatesFromTabs, mapMobile, markListContacts, mobileBody, mobileCallKey, phonesLine, readFinalTabs, savePhone, savedPhones, writePhoneColumns,
  type PhoneAnswer, type PhoneCandidate,
} from '../leadlist/phones.js';

/** Stop everything: the key is refused, no credits, or LeadMagic keeps rate limiting. Anything else is one person's problem. */
const fatal = (e: unknown) => e instanceof PermanentError || e instanceof RetryableError || (e instanceof NeedsReviewError && !/unclear outcome/.test(e.message));

export const phonesStage: Stage = async (ctx) => {
  const sheetId = sheetIdFrom(String(ctx.job.input.sheetId ?? ''));
  const listId = ctx.job.record_id;
  const sheets = createSheetsClient({ keyFile: ctx.cfg.googleKeyFile, impersonate: ctx.cfg.googleImpersonateUser, scope: ctx.cfg.googleScope, sheetsBaseUrl: ctx.cfg.googleSheetsBaseUrl });
  const cands: PhoneCandidate[] = await ctx.step('read-final', async () => candidatesFromTabs(await readFinalTabs(sheets, sheetId)), { timeoutMs: 10 * 60_000 });
  if (!cands.length) return { dryRun: ctx.dryRun, found: 0, total: 0, message: `${phonesLine(0, 0)}: no people in the Final tabs (run Verify first)` };

  const per = ctx.cfg.leadMagicMobileCredits;
  const known = await savedPhones(ctx.db, cands.map((c) => c.key));
  const todo = cands.filter((c) => !known.has(c.key));
  if (ctx.dryRun) {
    const have = [...known.values()].filter((a) => a.status === 'found').length;
    return { dryRun: true, total: cands.length, toLookUp: todo.length, reused: known.size, maxCredits: todo.length * per,
      message: `would look up ${todo.length} of ${cands.length} people with LeadMagic (at most ${todo.length * per} credits); ${known.size} already looked up (${have} with a number)` };
  }
  const lm = createLeadMagicClient({ apiKey: ctx.cfg.leadMagicApiKey, baseUrl: ctx.cfg.leadMagicBaseUrl });
  if (todo.length && !lm.configured) throw new PermanentError('no LeadMagic API key on the server (LEADMAGIC_API_KEY)');
  if (todo.length) await ctx.checkCredits('leadmagic', todo.length * per);

  // Parallel, paced under the per-minute limit; a 429 is waited out inside the client (not accepted = not charged).
  const gap = 60_000 / Math.max(1, ctx.cfg.leadMagicPerMin);
  let next = 0, slot = 0, done = 0, stop: unknown = null;
  const unclear: string[] = [];
  const got = new Map<string, PhoneAnswer>();
  const worker = async () => {
    while (next < todo.length && !stop) {
      const c = todo[next++];
      const now = Date.now(); slot = Math.max(now, slot + gap);
      if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
      if (stop) break;
      try {
        const ans = await ctx.paid({
          callKey: mobileCallKey(c.key), provider: 'leadmagic', units: per, scope: 'record',
          run: async () => {
            try { return await lm.findMobile(mobileBody(c)); } catch (e) {
              // "Not found" / a bad input answered with a 4xx: nothing was charged; the person has no number.
              if (e instanceof PermanentError && /HTTP (400|404|422)\b/.test(e.message)) return { mobile_number: null, credits_consumed: 0, message: e.message.slice(0, 200) };
              throw e;
            }
          },
          dryRunResult: () => ({ dryRun: true }),
        });
        const a = mapMobile(ans);
        await savePhone(ctx.db, listId, c, a);
        got.set(c.key, a);
      } catch (e) {
        if (fatal(e)) { stop = e; break; }
        unclear.push(c.key);
      }
      if (++done % 25 === 0) await ctx.progress(`Phones: ${done} of ${todo.length} looked up`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(ctx.cfg.leadMagicMobileConcurrency, todo.length)) }, worker));
  if (stop) throw stop;

  const all = new Map<string, PhoneAnswer>([...known, ...got]);
  const tabs = await ctx.step('write-sheet', async () => {
    const t = await writePhoneColumns(sheets, sheetId, all);
    const contacts = await markListContacts(ctx.db, listId, all);
    return { tabs: t, contacts };
  }, { timeoutMs: 15 * 60_000 });
  const found = cands.filter((c) => all.get(c.key)?.status === 'found').length;
  const verified = cands.filter((c) => all.get(c.key)?.verified).length;
  const credits = [...got.values()].reduce((s, a) => s + a.credits, 0);
  return {
    dryRun: false, total: cands.length, found, verified, lookedUp: got.size, reused: known.size, credits, unclear: unclear.length, tabs,
    message: `${phonesLine(found, cands.length)}; ${verified} verified; ${got.size} looked up now (${credits} LeadMagic credits), ${known.size} reused free`
      + (unclear.length ? `; ${unclear.length} call(s) had an unclear outcome (not retried, so never paid twice: check LeadMagic before pressing again)` : ''),
  };
};
