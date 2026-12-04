// Stage: leadlist.phones — "Get phone numbers" (Alex 2026-11-30; the rules are in leadlist/phones.ts).
//  1. read-final (checkpoint, free): the people in the Final tabs.
//  2. LinkedIn first (2026-11-30; paid, not a checkpoint: each search has its own receipt and is saved at once): people
//     with no LinkedIn URL are searched with Serper (SERPER_API_KEY); no key = skipped and counted.
//  3. look up (paid, same way): the Mobile Finder for everyone with a LinkedIn URL the contact store has never looked up;
//     caps checked for all of them first.
//  4. write-sheet: LinkedIn URL (+ "LinkedIn Source" = found by search), Phone + Phone Verified into both Final tabs;
//     the list's own contacts.
// Dry run (leadlist.phones not in LIVE_STAGES): nothing is called, saved or written; the message says what would run.
import type { Stage } from './index.js';
import { NeedsReviewError, PermanentError, RetryableError } from '../errors.js';
import { createLeadMagicClient } from '../providers/leadmagic.js';
import { createSerperClient } from '../providers/serper.js';
import { createSheetsClient } from '../providers/google.js';
import { sheetIdFrom } from '../sources/sheet.js';
import {
  candidatesFromTabs, linkedinQuery, mapMobile, markListContacts, mobileBody, mobileCallKey, phonesLine, pickLinkedin, planPhones, readFinalTabs,
  saveLinkedin, savePhone, savedLinkedins, savedPhones, searchCallKey, usd, writePhoneColumns,
  type PhoneAnswer, type PhoneCandidate,
} from '../leadlist/phones.js';

/** Stop everything: the key is refused, no credits, or the provider keeps rate limiting. Anything else is one person's problem. */
const fatal = (e: unknown) => e instanceof PermanentError || e instanceof RetryableError || (e instanceof NeedsReviewError && !/unclear outcome/.test(e.message));

/** Run `fn` for each item, `n` at a time, `gap` ms apart; stops at the first fatal error (thrown after). */
async function pool<T>(items: T[], n: number, gapMs: number, fn: (x: T) => Promise<void>, onEach?: (done: number) => Promise<void>): Promise<string[]> {
  let next = 0, slot = 0, done = 0, stop: unknown = null;
  const unclear: string[] = [];
  const worker = async () => {
    while (next < items.length && !stop) {
      const x = items[next++];
      const now = Date.now(); slot = Math.max(now, slot + gapMs);
      if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
      if (stop) break;
      try { await fn(x); } catch (e) { if (fatal(e)) { stop = e; break; } unclear.push(String((x as any)?.key ?? '')); }
      if (onEach) await onEach(++done);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  if (stop) throw stop;
  return unclear;
}

export const phonesStage: Stage = async (ctx) => {
  const sheetId = sheetIdFrom(String(ctx.job.input.sheetId ?? ''));
  const listId = ctx.job.record_id;
  const sheets = createSheetsClient({ keyFile: ctx.cfg.googleKeyFile, impersonate: ctx.cfg.googleImpersonateUser, scope: ctx.cfg.googleScope, sheetsBaseUrl: ctx.cfg.googleSheetsBaseUrl });
  const cands: PhoneCandidate[] = await ctx.step('read-final', async () => candidatesFromTabs(await readFinalTabs(sheets, sheetId)), { timeoutMs: 10 * 60_000 });
  if (!cands.length) return { dryRun: ctx.dryRun, found: 0, total: 0, message: `${phonesLine(0, 0)}: no people in the Final tabs (run Verify first)` };

  const per = ctx.cfg.leadMagicMobileCredits;
  const serper = createSerperClient({ apiKey: ctx.cfg.serperApiKey, baseUrl: ctx.cfg.serperBaseUrl });
  const known = await savedPhones(ctx.db, cands.map((c) => c.key));
  const liStore = await savedLinkedins(ctx.db, cands.filter((c) => !c.linkedin).map((c) => c.key));
  const plan = planPhones(cands, known, liStore, serper.configured);
  const skipped = [
    plan.noKey ? `${plan.noKey} without LinkedIn skipped (SERPER_API_KEY not set)` : '',
    plan.noName ? `${plan.noName} without LinkedIn and no full name skipped` : '',
    plan.searchedNone ? `${plan.searchedNone} searched before, no profile` : '',
  ].filter(Boolean);
  if (ctx.dryRun) {
    const have = [...known.values()].filter((a) => a.status === 'found').length;
    const most = plan.lookUp.length + plan.toSearch.length;
    return { dryRun: true, total: cands.length, toSearch: plan.toSearch.length, toLookUp: most, reused: known.size, maxCredits: most * per,
      message: `would search ${plan.toSearch.length} people for a LinkedIn profile (about ${usd(plan.toSearch.length * ctx.cfg.serperCostPerSearch)}), then look up at most ${most} of ${cands.length} people with LeadMagic (at most ${most * per} credits); ${plan.haveLinkedIn} already have LinkedIn; ${known.size} already looked up (${have} with a number)`
        + (skipped.length ? `; ${skipped.join('; ')}` : '') };
  }
  const lm = createLeadMagicClient({ apiKey: ctx.cfg.leadMagicApiKey, baseUrl: ctx.cfg.leadMagicBaseUrl, perMin: ctx.cfg.leadMagicPerMin });
  if ((plan.lookUp.length || plan.toSearch.length) && !lm.configured) throw new PermanentError('no LeadMagic API key on the server (LEADMAGIC_API_KEY)');

  // 2. LinkedIn first: one Serper search per person with no LinkedIn URL; the first linkedin.com/in/ result that names them.
  const byKey = new Map(plan.all.map((c) => [c.key, c]));
  const foundLi = new Map<string, string>(plan.all.filter((c) => c.liFound).map((c) => [c.key, c.linkedin]));
  let searched = 0, searchFound = 0;
  if (plan.toSearch.length) await ctx.checkCredits('serper', plan.toSearch.length);
  const searchUnclear = await pool(plan.toSearch, ctx.cfg.serperConcurrency, 0, async (c) => {
    const q = linkedinQuery(c);
    const results = await ctx.paid({ callKey: searchCallKey(c.key), provider: 'serper', units: 1, scope: 'record', run: () => serper.search(q), dryRunResult: () => [] });
    const url = pickLinkedin(Array.isArray(results) ? results : [], c.first ?? '', c.last ?? '');
    await saveLinkedin(ctx.db, listId, c, q, { status: url ? 'found' : 'none', linkedin: url });
    searched++;
    if (url) { searchFound++; foundLi.set(c.key, url); byKey.set(c.key, { ...c, linkedin: url, liFound: true }); }
  }, async (n) => { if (n % 25 === 0) await ctx.progress(`LinkedIn: ${n} of ${plan.toSearch.length} searched`); });

  // 3. Phones: everyone with a LinkedIn URL not looked up before.
  const todo = [...byKey.values()].filter((c) => c.linkedin && !known.has(c.key));
  const noLinkedIn = [...byKey.values()].filter((c) => !c.linkedin && !known.has(c.key)).length;
  if (todo.length) await ctx.checkCredits('leadmagic', todo.length * per);
  const got = new Map<string, PhoneAnswer>();
  const unclear = await pool(todo, ctx.cfg.leadMagicMobileConcurrency, 60_000 / Math.max(1, ctx.cfg.leadMagicPerMin), async (c) => {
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
  }, async (n) => { if (n % 25 === 0) await ctx.progress(`Phones: ${n} of ${todo.length} looked up`); });

  const all = new Map<string, PhoneAnswer>([...known, ...got]);
  const tabs = await ctx.step('write-sheet', async () => {
    const t = await writePhoneColumns(sheets, sheetId, all, foundLi);
    const contacts = await markListContacts(ctx.db, listId, all);
    return { tabs: t, contacts };
  }, { timeoutMs: 15 * 60_000 });
  const found = cands.filter((c) => all.get(c.key)?.status === 'found').length;
  const verified = cands.filter((c) => all.get(c.key)?.verified).length;
  const credits = [...got.values()].reduce((s, a) => s + a.credits, 0);
  const liLine = `LinkedIn: ${plan.haveLinkedIn} had it, ${searched} searched (${searchFound} found, about ${usd(searched * ctx.cfg.serperCostPerSearch)})`
    + (noLinkedIn ? `, ${noLinkedIn} still without LinkedIn (no phone lookup)` : '')
    + (plan.noKey ? ' (SERPER_API_KEY not set: no search)' : '');
  const allUnclear = unclear.length + searchUnclear.length;
  return {
    dryRun: false, total: cands.length, found, verified, lookedUp: got.size, reused: known.size, credits, unclear: allUnclear, tabs,
    searched, searchFound, haveLinkedIn: plan.haveLinkedIn, noLinkedIn,
    message: `${phonesLine(found, cands.length)}; ${verified} verified; ${got.size} looked up now (${credits} LeadMagic credits), ${known.size} reused free. ${liLine}`
      + (allUnclear ? `; ${allUnclear} call(s) had an unclear outcome (not retried, so never paid twice: check the provider before pressing again)` : ''),
  };
};
