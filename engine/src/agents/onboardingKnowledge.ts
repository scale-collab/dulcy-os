// The client's onboarding form answers as a read-only knowledge source for the replier (Alex 2026-12-01: "connect the
// client's knowledge to their onboarding form data, so the agents read it"). The same sections and questions the
// Airtable Dulcy Reply Agent page inherits ("Inherited from onboarding", read 2026-12-01): Workspace IDs → its linked
// Onboarding record. Read only: nothing here writes Airtable. Two differences from Airtable, on purpose:
//   - PRICING ("How does your pricing work?") is left out: Echo never quotes a price that the client's own replier
//     instructions (Company Context Override) do not give (RULES: never invent prices; replierSetup.ts leaves it out too).
//   - Logins, passwords, 2FA and revenue questions are never read.
// The Company Context Override (HQ: "Instructions and FAQ") wins where the two differ.
import type { AirtableClient } from '../providers/airtable.js';
import { val } from './emailsFields.js';

export const ONBOARDING_TABLE = 'tbljhM1JmUwr99tu4';
const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const WS_ONBOARDING = 'fldbwnPMVNU24k7Dq';

/** Heading → [question, field ID] (Onboarding table, field IDs checked 2026-12-01). */
export const ONBOARDING_SECTIONS: [string, [string, string][]][] = [
  ['Objective', [['How many sales appointments would you like to book per month?', 'flds20AzmmjGKmU22']]],
  ['What the company sells', [['What EXACTLY do you sell?', 'fld1AjmO7gSRAZTnw'], ['Walk us through your fulfillment process from beginning to end.', 'fldBdGrbpf3ukfG8F']]],
  ['Problem it solves', [
    ['What problems typically cause someone to start looking for a solution like yours?', 'fldi996B3unyxPEhw'],
    ['Before working with you, what were your clients doing to solve the problem your offer now solves?', 'fldfvkDNaW5QMzH5o'],
    ['How much time or energy were they spending on that approach?', 'fldOMpPTJNmJ37zPi'],
  ]],
  ['Who it is for', [
    ['Who EXACTLY is your Target Market?', 'fldt14pabzQ15V55U'], ['Industry of your ideal clients:', 'fld75VfkhG2sJLtj2'],
    ['Additional Industry(s) of your ideal clients:', 'fldq8qhOJAZo8jNxj'], ['Company size of your ideal clients:', 'fldtq9oNmDpGQJBS6'],
    ['Estimated Annual Revenue of your ideal clients:', 'fld3yHDaw8GR6fE6r'], ['Job Title(s) of your ideal clients:', 'fldW9QJs393tLxwxh'],
    ['Location(s) of your ideal clients?', 'fldoM5rgmkctQWxmS'], ['Is there anything else we should know about your ideal client?', 'fld3CiMT5oshGMyHj'],
  ]],
  ['Offer and differentiation', [
    ['Why do clients choose you instead of competitors?', 'fldje1pp7U1qllFd1'], ['What is your risk reversal/guarantee?', 'fldwswWg39Y34CcnG'],
    ['How long does it typically take clients to see results?', 'fldTSO9lkDq3wTnMX'], ['Any other information you want to add about your offer?', 'fldZya6OzjjwUz5Pr'],
  ]],
  ['Proof', [
    ['What are some notable case studies/client success stories that you can share?', 'fldw2xB6XiZLowwHI'], ["Please type out any RESULTS you've gotten for your clients.", 'fldB3XJKm7TqnEEiC'],
    ['What is your most recent CASE STUDY and what positive results did you achieve?', 'fld4oUa5FBDvxpPmU'], ['Client Interviews/Testimonials/Case Studies', 'fldZ8GmunvMUaaIvU'],
  ]],
  ['Sales and response context', [
    ['Do you have a sales framework for cold leads?', 'fldHyHU4poFBH5DxD'], ['Have you successfully closed clients from outbound before?', 'fldgLV2zWRIfBsmVa'],
    ['What did they find most appealing or different about your approach?', 'fldTA3G38rSZMvp4t'], ['What other tools, freelancers, or solutions did they try before choosing you?', 'fldAdBmWK2J5ruX9y'],
  ]],
  ['Additional notes', [['Last question - Is there anything else that you would like to mention before we get started?', 'fldquRdtHtWSRLRqL']]],
];
const FIELDS = [...new Set(ONBOARDING_SECTIONS.flatMap(([, qs]) => qs.map(([, id]) => id)))];

export interface OnboardingKnowledge { found: boolean; recordId: string; sections: { heading: string; rows: { q: string; a: string }[] }[]; text: string }
const NONE: OnboardingKnowledge = { found: false, recordId: '', sections: [], text: '' };
const answer = (v: unknown) => (Array.isArray(v) ? v.map((x) => val(x)).filter(Boolean).join(', ') : val(v));

/** Onboarding record fields (by field ID) → the sections and one text block (max 8,500 characters, as in Airtable). Pure. */
export function onboardingKnowledgeOf(recordId: string, f: Record<string, unknown> | null): OnboardingKnowledge {
  if (!f) return NONE;
  const sections = ONBOARDING_SECTIONS.map(([heading, qs]) => ({ heading, rows: qs.map(([q, id]) => ({ q, a: answer(f[id]) })).filter((r) => r.a) })).filter((s) => s.rows.length);
  const text = sections.map((s) => `${s.heading.toUpperCase()}\n${s.rows.map((r) => `${r.q} ${r.a}`).join('\n')}`).join('\n\n').slice(0, 8500);
  return { found: true, recordId, sections, text };
}

/** The Onboarding record linked to this Workspace IDs record (read only; any failure = none). */
export async function loadOnboardingKnowledge(at: Pick<AirtableClient, 'get'>, wsRec: string): Promise<OnboardingKnowledge> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(wsRec)) return NONE;
  try {
    const ws = await at.get(WORKSPACES, wsRec, [WS_ONBOARDING]);
    const link = ws?.fields[WS_ONBOARDING];
    const id = Array.isArray(link) ? link.map((x) => (typeof x === 'string' ? x : (x as any)?.id)).find((x) => /^rec[A-Za-z0-9]{14}$/.test(String(x))) : '';
    if (!id) return NONE;
    const rec = await at.get(ONBOARDING_TABLE, id, FIELDS);
    return onboardingKnowledgeOf(id, rec?.fields ?? null);
  } catch { return NONE; }
}

/** The onboarding sections the AI company fit check reads: what the client sells, the problem, who it is for, the offer. */
const FIT_SECTIONS = ['What the company sells', 'Problem it solves', 'Who it is for', 'Offer and differentiation'];
const FIT_SKIP = new Set(['fldBdGrbpf3ukfG8F', 'fldOMpPTJNmJ37zPi', 'fldwswWg39Y34CcnG', 'fldTSO9lkDq3wTnMX']); // fulfilment steps, time spent, guarantee, time to results
/**
 * The client's onboarding answers for the AI company fit check (Alex 2026-12-09: the client context is the onboarding
 * form, not a one-liner): what they sell, the problem, who they sell to / the ideal customer, the offer. Each answer
 * trimmed to 350 characters, the whole block to `max` (2,500) to keep each call's tokens bounded. '' = none. Pure.
 */
export function onboardingForFit(f: Record<string, unknown> | null, max = 2500): string {
  if (!f) return '';
  const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  const lines: string[] = [];
  for (const [heading, qs] of ONBOARDING_SECTIONS) {
    if (!FIT_SECTIONS.includes(heading)) continue;
    const rows = qs.filter(([, id]) => !FIT_SKIP.has(id)).map(([q, id]) => [q, answer(f[id]).replace(/\s+/g, ' ').trim()] as const).filter(([, a]) => a);
    if (rows.length) lines.push(`${heading}: ${rows.map(([q, a]) => `${q} ${clip(a, 350)}`).join(' ')}`);
  }
  return clip(lines.join('\n'), max);
}

/** The Onboarding record linked to a Workspace IDs record, as the fit-check block (read only; any failure = ''). */
export async function loadOnboardingForFit(at: Pick<AirtableClient, 'get'>, wsRec: string): Promise<string> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(wsRec)) return '';
  try {
    const ws = await at.get(WORKSPACES, wsRec, [WS_ONBOARDING]);
    const link = ws?.fields[WS_ONBOARDING];
    const id = Array.isArray(link) ? link.map((x) => (typeof x === 'string' ? x : (x as any)?.id)).find((x) => /^rec[A-Za-z0-9]{14}$/.test(String(x))) : '';
    if (!id) return '';
    const rec = await at.get(ONBOARDING_TABLE, id, FIELDS);
    return onboardingForFit(rec?.fields ?? null);
  } catch { return ''; }
}

/** The block Echo reads (reply drafts and follow-ups), after the client's own settings. '' when there is none. Pure. */
export function onboardingBlock(k: OnboardingKnowledge): string {
  if (!k.found || !k.text) return '';
  return `# This client's onboarding form answers (read only; the client's own words. Use them as facts about the client; the Inbox manager instructions above win where they differ; never quote a price from here)\n${k.text}`;
}
