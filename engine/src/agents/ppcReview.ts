// Cole reviews a call a pay-per-call client marked "unqualified" (Alex 2026-12-01), for Ledger's billing.
//   • "Unqualified" = NOT A GOOD FIT for the client's stated ICP (wrong size or industry, no service offer, truly no budget
//     shown). "Can't afford it", "didn't close", "not interested now" are NOT unqualified: the call is billable.
//   • Cole reads the recording's transcript and judges it against that client's ICP (client file: snapshot, targeting,
//     known bad fits). Verdict Qualified / Unqualified with a 2-3 line reason and a quote from the call. The quote must be
//     in the transcript word for word, or the verdict does not count.
//   • Cole can open a Fathom recording that is in Dulcy's Fathom (same API as his sales-call reviews). Anything else
//     (the client's own recorder, Zoom, Drive) → "Unreadable": Ledger flags it on the card and bills it by default.
//   • One review per call and link, ever (ppc_call_reviews); "Unreadable" is not kept, so it is tried again next run.
// Read only: never writes to Fathom, the records or Xero. Claude is called at most PPC_MAX_REVIEWS times a run.
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { createFathomClient, type FathomMeeting } from '../providers/fathom.js';
import { createClaude } from '../providers/claude.js';
import { clientFileFor, readKnowledge } from './knowledge.js';
import { transcriptText } from './cole.js';

export type Verdict = 'Qualified' | 'Unqualified' | 'Unreadable';
export interface CallReview { verdict: Verdict; reason: string; quote: string; cached?: boolean }
export interface ReviewInput {
  client: { name: string; wsId: number | null };
  call: { emailRec: string; lead: string; email: string; company: string; day: string; notes: string };
  link: string;
}
export interface CallReviewer { review(x: ReviewInput): Promise<CallReview> }

/** Alex's definition, word for word in spirit; given to Cole every time. */
export const UNQUALIFIED_RULE = `"Unqualified" means NOT A GOOD FIT for the client's stated ICP: wrong company size, wrong industry, they don't offer the service the client sells, or truly no budget shown at all. "Can't afford it", "didn't close", "not interested right now", "bad timing", "went quiet" are NOT unqualified: a prospect who fits the ICP is a qualified call even if they did not buy.`;

const Answer = z.object({
  verdict: z.enum(['Qualified', 'Unqualified']).describe('Qualified = the prospect fits the client\'s ICP (whatever the outcome). Unqualified = clearly outside the ICP.'),
  reason: z.string().describe('2-3 short plain lines why, naming the ICP point'),
  quote: z.string().describe('Exact words from the transcript (copied word for word) that show it'),
});

/** The parts of a client file Cole needs to judge fit. Pure. */
export function icpFromClientFile(text: string, maxChars = 6000): string {
  if (!text) return '';
  const sec = (re: RegExp) => { const m = re.exec(text); if (!m) return ''; const rest = text.slice(m.index); const end = rest.slice(3).search(/\n## /); return end > 0 ? rest.slice(0, end + 3) : rest; };
  const out = [sec(/^## 1\. Snapshot/m).slice(0, 2500), sec(/^## 5\. Targeting/m)].filter(Boolean).join('\n\n');
  return (out || text).slice(0, maxChars);
}

const norm = (s: string) => s.toLowerCase().replace(/[“”"']/g, '').replace(/\s+/g, ' ').trim();
/** Is the quote really in the transcript (case, quotes and spacing ignored)? Pure. */
export function quoteFound(quote: string, transcript: string): boolean {
  const q = norm(quote);
  return q.length >= 8 && norm(transcript).includes(q);
}

/** The Fathom id in a share or call link (fathom.video/share/<id>, /calls/<id>), or ''. Pure. */
export function fathomKey(link: string): string {
  const m = /fathom\.video\/(?:share|calls)\/(?:[a-z]\/)?([A-Za-z0-9_-]+)/i.exec(link);
  return m ? m[1] : '';
}

export interface ReviewerDeps {
  /** Transcript of a recording link (tests pass a fake). null = Cole can't open it (the string says why). */
  transcript?: (link: string, call: ReviewInput['call']) => Promise<{ text: string } | { why: string }>;
  judge?: (system: string[], user: string) => Promise<z.infer<typeof Answer>>;
  icp?: (client: ReviewInput['client']) => string;
}

/** The default way to read a recording: Dulcy's Fathom, matched by link or by the prospect's email near the call day. */
export function fathomTranscript(cfg: Pick<Config, 'fathomApiKey' | 'fathomBaseUrl'>) {
  return async (link: string, call: ReviewInput['call']): Promise<{ text: string } | { why: string }> => {
    if (!/fathom\.video/i.test(link)) {
      let host = 'that'; try { host = new URL(link).hostname.replace(/^www\./, ''); } catch { /* not a link */ }
      return { why: `Cole can't open ${host} recordings yet (only Fathom recordings in Dulcy's Fathom)` };
    }
    if (!cfg.fathomApiKey) return { why: 'no Fathom key on the server' };
    const fathom = createFathomClient({ apiKey: cfg.fathomApiKey, baseUrl: cfg.fathomBaseUrl });
    const day = Date.parse(`${call.day}T12:00:00Z`);
    const from = new Date((Number.isFinite(day) ? day : Date.now()) - 3 * 86_400_000).toISOString();
    const to = new Date((Number.isFinite(day) ? day : Date.now()) + 3 * 86_400_000).toISOString();
    const key = fathomKey(link);
    let meetings: FathomMeeting[] = [];
    try { meetings = await fathom.meetings(from, 3, { createdBefore: to }); } catch (e) { return { why: `Fathom didn't answer (${String((e as Error).message ?? e).slice(0, 120)})` }; }
    const m = meetings.find((x) => x.url === link || (key && x.url.includes(key)))
      ?? (call.email ? meetings.find((x) => x.invitees.some((i) => i.email.toLowerCase() === call.email.toLowerCase())) : undefined);
    if (!m) return { why: 'the recording is not in Dulcy\'s Fathom (likely the client\'s own recorder)' };
    if (m.transcript.length < 5) return { why: 'the recording has no transcript' };
    return { text: transcriptText(m, 100_000) };
  };
}

/** Cole as Ledger's call reviewer. Cached per call and link; bounded per run. */
export function coleReviewer(db: Db, cfg: Config, deps: ReviewerDeps = {}): CallReviewer {
  let used = 0;
  const transcript = deps.transcript ?? fathomTranscript(cfg);
  const icp = deps.icp ?? ((c: ReviewInput['client']) => (c.wsId !== null ? icpFromClientFile(clientFileFor(cfg.knowledgeDir, c.wsId)?.text ?? '') : ''));
  const judge = deps.judge ?? (cfg.anthropicApiKey ? (system: string[], user: string) => createClaude({ tag: { agent: 'Cole', job: 'unqualified-call reviews' }, apiKey: cfg.anthropicApiKey, model: cfg.claudeModel, baseURL: cfg.anthropicBaseUrl }).structured(Answer, system, '', user, 'high') : null);
  return {
    async review(x) {
      const kept = (await db.query(`SELECT verdict, reason, quote FROM ppc_call_reviews WHERE email_rec=$1 AND link=$2`, [x.call.emailRec, x.link])).rows[0];
      if (kept) return { verdict: kept.verdict, reason: kept.reason, quote: kept.quote, cached: true };
      if (!/^https?:\/\//i.test(x.link.trim())) return { verdict: 'Unreadable', reason: 'the call link is not a web link', quote: '' };
      const t = await transcript(x.link.trim(), x.call);
      if ('why' in t) return { verdict: 'Unreadable', reason: t.why, quote: '' };
      if (!judge) return { verdict: 'Unreadable', reason: 'no Claude key on the server, so Cole can\'t review it', quote: '' };
      if (used >= cfg.ppcMaxReviews) return { verdict: 'Unreadable', reason: `Cole's review limit for this run (${cfg.ppcMaxReviews}) is reached; run again to review it`, quote: '' };
      used++;
      const fit = icp(x.client);
      const method = readKnowledge(cfg.knowledgeDir, 'skills/cole-sales-closing/SKILL.md').slice(0, 6000);
      const system = [
        `You are Cole, Dulcy's Head of Sales. A client who pays Dulcy per qualified call marked this call "unqualified". Decide from the recording whether the prospect fits the client's ICP. ${UNQUALIFIED_RULE} Quote the transcript word for word; never invent anything. If the transcript does not show a clear ICP miss, the call is Qualified.`,
        method,
      ];
      const user = `Client: ${x.client.name}\nClient's ICP and known bad fits (from the client file):\n${fit || 'UNKNOWN (no client file found): judge only obvious misses'}\n\nCall: ${x.call.day}, ${x.call.lead}${x.call.company ? ` (${x.call.company})` : ''}\nThe client's note: ${x.call.notes || '(none)'}\n\nTranscript:\n${t.text}`;
      let a: z.infer<typeof Answer>;
      try { a = await judge(system, user); } catch (e) { return { verdict: 'Unreadable', reason: `Cole's review failed (${String((e as Error).message ?? e).slice(0, 120)})`, quote: '' }; }
      if (!quoteFound(a.quote, t.text)) return { verdict: 'Unreadable', reason: 'Cole\'s quote is not in the transcript, so his verdict does not count', quote: '' };
      const r: CallReview = { verdict: a.verdict, reason: a.reason.replace(/\s+/g, ' ').trim().slice(0, 400), quote: a.quote.replace(/\s+/g, ' ').trim().slice(0, 300) };
      await db.query(`INSERT INTO ppc_call_reviews (email_rec, link, verdict, reason, quote) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [x.call.emailRec, x.link, r.verdict, r.reason, r.quote]);
      return r;
    },
  };
}
