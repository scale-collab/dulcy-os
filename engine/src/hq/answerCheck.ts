// A second look at chat answers before they are saved (Alex 2026-12-10). Alex used HQ chat for the first time in 4
// weeks and both of Ledger's answers had a mistake: 3 months of numbers headed "November breakdown", then a client's
// 4 invoices listed once as a total and again as if they were 4 other clients. Each answer was written in one pass
// with nobody checking it. Now an answer that states numbers or facts from what the agent looked up is read by a
// cheap model (CHECK_MODEL, Haiku) against that same data. If it finds a real error, the agent rewrites the answer
// once before Alex sees it. Chat-only answers, voice and phone calls are not checked (no data, or already spoken).
import { z } from 'zod';
import type { Config } from '../config.js';

export interface CheckResult { ok: boolean; problems: string[] }
/** Checks an answer against the look-up results it was written from. */
export type AnswerChecker = (question: string, answer: string, evidence: string) => Promise<CheckResult>;

/** The look-up data the checker sees, newest last (each tool result is already capped in chat.ts). */
export const EVIDENCE_CAP = 80_000;

/**
 * Is this answer worth a check? It must rest on looked-up data and state numbers: money, percentages, counts or
 * dates. Pure.
 */
export function needsCheck(answer: string, lookups: number): boolean {
  if (!lookups || answer.length < 40) return false;
  const money = /\$\s?\d/.test(answer);
  const pct = /\d\s?%/.test(answer);
  const numbers = (answer.match(/\b\d[\d,.]*\b/g) ?? []).filter((n) => n.replace(/[,.]/g, '').length >= 2).length;
  return money || pct || numbers >= 3;
}

/** The evidence string: the look-up results, the latest kept when there is too much. Pure. */
export function evidenceText(results: string[], cap = EVIDENCE_CAP): string {
  const all = results.map((r, i) => `--- Look-up ${i + 1} ---\n${r}`).join('\n\n');
  return all.length <= cap ? all : `(earlier look-ups cut)\n${all.slice(all.length - cap)}`;
}

/** What the agent is told when the check found problems. Pure. */
export function rewriteAsk(problems: string[]): string {
  return `A checker compared your answer with the data you looked up and found these problems:\n${problems.map((p) => `- ${p}`).join('\n')}\n\nRewrite your whole answer with these fixed. Keep everything that was right, the same layout and length. Do not mention the checker or that you rewrote it.`;
}

const CHECK_SYSTEM = `You check an answer that an AI assistant at Dulcy wrote for Alex, the owner, against the data the assistant looked up. Your job is to catch real errors before Alex reads it.

Report ONLY these kinds of errors:
- A number that is not in the data, or is copied or added up wrong. A total that does not match its parts.
- The same thing counted or listed twice, or shown as if it were different things (e.g. a client's invoices given as one total AND again as separate lines without the client's name, so they read like other clients).
- A wrong label: a period, date, month, client, campaign or account name that does not match the data the number came from (e.g. 3 months of numbers called one month).
- A fact stated as checked that the data does not show.

Do NOT report: style, tone, wording, length, missing extra detail, advice or opinions, numbers the assistant clearly says it did not check, or anything you are not sure about. When in doubt, it is ok.
Each problem: one short sentence saying what is wrong and what the data shows. ok=true and problems=[] when there is nothing to report.`;

const CheckSchema = z.object({ ok: z.boolean(), problems: z.array(z.string()) });

/** The default checker on the cheap model. Null when the check is off or there is no Claude key. */
export function defaultAnswerChecker(cfg: Config): AnswerChecker | null {
  if (!cfg.answerCheckOn || !cfg.anthropicApiKey) return null;
  return async (question, answer, evidence) => {
    const { createClaude } = await import('../providers/claude.js');
    const c = createClaude({ tag: { agent: 'Chat', job: 'answer check' }, apiKey: cfg.anthropicApiKey, model: cfg.checkModel, baseURL: cfg.anthropicBaseUrl });
    const r = await c.structured(CheckSchema, [CHECK_SYSTEM], '', `QUESTION\n${question.slice(0, 4000)}\n\nDATA THE ASSISTANT LOOKED UP\n${evidence}\n\nTHE ANSWER\n${answer}`, 'low', 2000);
    const problems = (r.problems ?? []).map((p) => String(p).trim()).filter(Boolean).slice(0, 8);
    return { ok: !problems.length, problems };
  };
}
