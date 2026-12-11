// Scribe writes a campaign's cold email copy (campaign creation part 2, Alex 2026-11-25:
// "copy writing is the most important thing").
//   1. Draft: Claude (Opus, high effort) with Scribe's full playbook (every SOP, the Source of
//      Truth, the copy reviews, real winning/losing copy with numbers), the client file, the
//      approved plan (thesis + 2 angles) and the client's real replies.
//   2. Check: hard rules in code (length, subject, links, banned phrases, variables, call ask) plus
//      a second Claude pass as Alex's copy reviewer, which fixes what it finds.
//   3. Write: the Campaign's (Review) copy fields (what Alex and the client read; Email 1 as
//      "Variant 1 / Variant 2", the Campaign Center's own split format) and the sequence fields
//      (so the Lead List QA can check every {VARIABLE}). Workflow Stage = Internal Review.
// Nothing is sent. Spintax is added after the client approves (existing spintax step).
import { z } from 'zod';
import type { Stage } from '../stages/index.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createClaude } from '../providers/claude.js';
import fs from 'node:fs';
import path from 'node:path';
import { readKnowledge, clientFileFor } from './knowledge.js';
import { clientDocsFor } from '../hq/clientDocsAgent.js';
import { EMAILS, EF, val } from './emailsFields.js';
import { FILTER_CLIENT_FIELDS } from '../airtable/bridge.js';
import { CAMPAIGN_FIELDS } from '../campaign/campaignFields.js';
import { logActivity } from '../activity.js';
import type { PlanRow, PlanT } from './campaignPlan.js';
import { loadSettings } from './settings.js';
import { alexVoice } from './alexVoice.js';
import { rulesFor } from './rulesDigest.js';

const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const PERF = 'skills/scribe-cold-email-copywriter/references/ingest/performance';
const slugOf = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
/** Every script we ran for this client, with its numbers (one file per client), capped to stay readable. */
export function scriptsFor(dir: string, client: string, max = 60_000): string {
  const c = slugOf(client); if (!c) return '';
  let files: string[] = [];
  try { files = fs.readdirSync(path.join(dir, PERF, 'scripts')).filter((f) => f.endsWith('.md') && f !== 'INDEX.md'); } catch { return ''; }
  const f = files.find((x) => x === `${c}.md`) ?? files.find((x) => x.startsWith(`${c}-`) || c.startsWith(x.replace(/\.md$/, '')));
  if (!f) return '';
  const t = readKnowledge(dir, `${PERF}/scripts/${f}`);
  return t.length > max ? `${t.slice(0, max)}\n\n[... more scripts in ${f}, cut for length]` : t;
}
const WORKSPACES = 'tblcjRBGJEWh5KgOt';
/** Campaign copy fields (Campaigns table). */
export const CC = {
  review: [
    { subject: 'fldZTtdvwRV53voZE', body: 'fldjnYRokcvObXphA' }, { subject: 'fldAikx1V83MsK3Ql', body: 'fldw7AQWalsiisKrM' },
    { subject: 'fldu2xpTQFuuyU71Q', body: 'fld6U4bB1335Ac5vM' }, { subject: 'fldFrZUqdTeydSTUV', body: 'fldJ8gNIksLd8WZ8t' },
  ],
  /** Sequence fields: [step][variant] (Campaign Subject N Version v / Campaign Body N Version v; step 4 subject is "Campaign Email 4 Subject"). */
  seq: [
    [{ subject: 'fldzT18PUxePQIYLJ', body: 'fldIX1lC9HGgbIaSh' }, { subject: 'fld7JbSeUeGRIErm6', body: 'fldGoEivHNQeokI0Z' }],
    [{ subject: 'fldj6TMQJYy0PxEko', body: 'fldRL9Q0XLFlJ9Mkn' }],
    [{ subject: 'fldhwjgXT5at1lZdE', body: 'fld2unmibesFQ2Sqc' }],
    [{ subject: 'fldlpfpmRywwxorso', body: 'fldLWnxQ1MJqzuJdw' }],
  ],
  variants: ['fldNIQxQkubt8LAT0', 'fld8zzSiQMwejvoZ4', 'fldpnrrUrJ8NPtxPC', 'fldT1Jw7wLftwkuGK'],
  thread: { 2: 'fldz66DfS1zAGHKcO', 3: 'fldUxqdktQwDc1OoC', 4: 'fld5UmGOG4X9EqHpL' } as Record<number, string>,
  workflow: 'fldOVJmlGWxW1dveo',
  submittedAt: 'fldTwdx8HHei9LeQp', autoApproveAt: 'fldC3vCiTcqhGaZrK', approvalSource: 'fldgHA5CcgM885Itp', exception: 'fld1vE0Exqlw7MMvq',
  clientFeedback: 'fldWJJEJYzKxyLwti', selectChanges: 'fldhKpDiiRjqMJ2o0', reviewFeedback: 'fldWeCXf5tCIwJMRd', additionalContext: 'fldkRCt0spCxZribv',
} as const;

// ---------- What Claude writes ----------
const Variant = z.object({
  angle: z.string().describe('Which of the plan\'s 2 angles this is'),
  subject: z.string().describe('1-3 words, no punctuation'),
  body: z.string().describe('The email body with {FIRST_NAME}/{COMPANY} variables, plain text, line breaks between sentences/paragraphs. No signature (added by the system).'),
});
export const Copy = z.object({
  email1: z.array(Variant).describe('Exactly 2: one per plan angle, same direction, testing the angle only'),
  followups: z.array(z.object({
    step: z.number().int().describe('2, 3 or 4'),
    purpose: z.string().describe('What this follow-up adds (clarify, proof, value). Same offer'),
    thread_reply: z.boolean().describe('true = sent as a reply in the same thread (no subject)'),
    subject: z.string().describe('Empty when thread_reply is true'),
    body: z.string(),
  })).describe('The cold follow-ups, steps 2 to 4'),
  custom_variables: z.array(z.object({
    name: z.string().describe('UPPER_SNAKE, e.g. KEYWORD, HERO_PRODUCT. Used in the copy as {NAME}'),
    find: z.string().describe('Plain English: what to find for each company, from where (their website, Google), e.g. "the main product category the company sells, 1-3 words, lowercase"'),
    fallback: z.string().describe('Words used when it cannot be found; must read right in every sentence that uses it'),
  })).describe('At most 2 per-company facts the list must be enriched with. Empty if {FIRST_NAME}/{COMPANY} are enough. Only facts a web lookup can find reliably'),
  claims: z.array(z.object({ claim: z.string(), source: z.string().describe('Where it comes from in the client facts given, or UNKNOWN') })).describe('Every factual claim in the copy and its source'),
  questions_for_alex: z.array(z.string()).describe('Only what blocks the copy. Name exactly what is missing and where you looked, e.g. "The My Singing Monsters result (2.39M views): not in the client file and not found on their site (scrollstop.com)". Never a vague "it is not in the client file"'),
  notes: z.string().describe('One or two lines: why this copy, what the 2 angles test'),
});
export type CopyT = z.infer<typeof Copy>;
const Review = z.object({
  issues: z.array(z.string()).describe('Every rule broken or weakness, quoting the words. Empty if none'),
  copy: Copy.describe('The fixed copy (the same copy if nothing needed fixing)'),
});

// ---------- Hard rules, in code (the parts that can be checked exactly) ----------
export const words = (s: string) => s.replace(/\{[A-Z_]+\}/g, 'X').split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
const BANNED: [RegExp, string][] = [
  [/https?:\/\/|www\.|\.com\b|\.io\b/i, 'a link (no links in cold copy)'],
  [/;/, 'a semicolon'],
  // Alex 2026-12-11: no dashes ever, not even " - ". Use a comma or a full stop.
  [/—|–|\S[ \t]+-[ \t]+\S/, 'a dash (use a comma or a full stop; no dashes ever)'],
  [/(?:this isn|it's not|it is not) just/i, '"this isn\'t just" / "it\'s not just"'],
  [/\b(?:i am|i'm|just) following up\b|\bfollowing up on\b/i, '"following up"'],
  [/\bjust checking in\b|\bcircling back\b|\bbumping this\b/i, 'a canned follow-up phrase'],
  [/hope (?:this|you)(?:'re| are)? ?(?:email )?finds? you/i, '"hope this finds you"'],
  [/\{[^{}]*\|[^{}]*\}/, 'spintax (added later, after the client approves)'],
  // Alex 2026-12-04: never call the offer an audit ("no one wants an audit"). Say what we'll show them instead.
  [/\baudit(?:s|ed|ing)?\b/i, 'the word "audit" (say what we\'ll show them instead, e.g. why ChatGPT recommends others)'],
];
const CALL_ASK = /\b(?:lunch\b[^.?!]*\bmy treat|grab lunch|book (?:a|some) (?:call|time|meeting)|hop on a (?:quick )?call|(?:15|20|30)[- ]min(?:ute)?s?\b|calendar link|schedule a (?:call|meeting)|jump on a call|quick call|grab (?:a|some) time)/i;
/** Problems a human would bounce the copy for. `allowCall` = the plan says a call is the only logical next step. */
export function lintCopy(c: CopyT, opts: { variables?: string[]; allowCall?: boolean } = {}): string[] {
  const allowed = new Set(['FIRST_NAME', 'COMPANY', ...(opts.variables ?? []), ...(c.custom_variables ?? []).map((v) => v.name)]);
  const out: string[] = [];
  if (c.email1.length !== 2) out.push(`Email 1 has ${c.email1.length} variants (needs exactly 2 angles)`);
  if ((c.custom_variables ?? []).length > 2) out.push(`${c.custom_variables.length} custom variables (2 at most)`);
  const all = [...c.email1.map((v, i) => ({ label: `Email 1 variant ${i + 1}`, subject: v.subject, body: v.body, first: true, thread: false })),
    ...c.followups.map((f) => ({ label: `Email ${f.step}`, subject: f.subject, body: f.body, first: false, thread: f.thread_reply }))];
  for (const e of all) {
    const n = words(e.body);
    if (e.first && (n < 30 || n > 75)) out.push(`${e.label}: ${n} words (30-75)`);
    if (!e.first && n > 75) out.push(`${e.label}: ${n} words (keep follow-ups under 75)`);
    if (!e.thread) {
      const sw = e.subject.trim().split(/\s+/).filter(Boolean).length;
      if (sw < 1 || sw > 3) out.push(`${e.label}: subject "${e.subject}" is ${sw} words (1-3)`);
      if (/[^\w\s{}']/.test(e.subject.replace(/\{[A-Z_]+\}/g, ''))) out.push(`${e.label}: subject "${e.subject}" has punctuation`);
    }
    for (const [re, what] of BANNED) if (re.test(e.body) || re.test(e.subject)) out.push(`${e.label}: has ${what}`);
    for (const m of `${e.subject} ${e.body}`.matchAll(/\{([A-Za-z_ ]+)\}/g)) if (!allowed.has(m[1])) out.push(`${e.label}: unknown variable {${m[1]}}`);
    if (!opts.allowCall && CALL_ASK.test(e.body)) out.push(`${e.label}: asks for a call (cold sequence uses a low-friction one-word-reply ask)`);
  }
  const steps = c.followups.map((f) => f.step);
  if (steps.some((s) => s < 2 || s > 4) || new Set(steps).size !== steps.length) out.push(`Follow-up steps must be unique, 2-4 (got ${steps.join(', ')})`);
  return out;
}

// ---------- Airtable fields ----------
const withVariants = (vs: string[]) => vs.map((v, i) => `Variant ${i + 1}\n${v}`).join('\n\n');
/** The Campaign record update: review copy + sequence copy + variant counts + thread replies. */
export function copyFields(c: CopyT): Record<string, unknown> {
  const f: Record<string, unknown> = {
    [CC.review[0].subject]: c.email1.map((v, i) => `Variant ${i + 1}: ${v.subject}`).join('\n'),
    [CC.review[0].body]: withVariants(c.email1.map((v) => v.body)),
    [CC.variants[0]]: String(c.email1.length),
    [CC.workflow]: 'Internal Review',
  };
  c.email1.slice(0, 2).forEach((v, i) => { f[CC.seq[0][i].subject] = v.subject; f[CC.seq[0][i].body] = v.body; });
  for (const s of c.followups) {
    const k = s.step - 1;
    f[CC.review[k].subject] = s.thread_reply ? '' : s.subject; f[CC.review[k].body] = s.body;
    f[CC.seq[k][0].subject] = s.thread_reply ? '' : s.subject; f[CC.seq[k][0].body] = s.body;
    f[CC.variants[k]] = '1'; f[CC.thread[s.step]] = s.thread_reply;
  }
  return f;
}

/**
 * The Campaign Center's "Refresh copy" (prepareSequenceFromReview), in code: each step's review copy split on
 * line-start "Variant 1 / Variant 2 / …" labels (any number up to 10, as the page does; two or more labels needed),
 * written to Campaign Subject/Body N Version v plus "Number of variants - Step N". Respects any edit Alex or the
 * client made to the review copy.
 */
export function parseVariants(raw: string): string[] {
  const src = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!src) return [];
  // [ \t] (not \s) so a label line never swallows the email's first line or its blank lines.
  const marks = [...src.matchAll(/^(?:\[[ \t]*)?variant[ \t]+(10|[1-9]|[A-J])(?:[ \t]*\])?[ \t]*(?:(?::|[-–—])[ \t]*)?(.*)$/gim)];
  if (marks.length < 2) return [src];
  return marks.map((m, i) => {
    const end = (m.index ?? 0) + m[0].length; const next = marks[i + 1]?.index ?? src.length;
    const inline = String(m[2] ?? '').trim(); const rest = src.slice(end, next).replace(/^\n/, '').trimEnd();
    return (inline ? `${inline}\n${rest}` : rest).trim();
  });
}
/** Review subjects → one per variant, labels removed, inline or line-start ("Variant 1: x Variant 2: y" → [x, y]). Pure. */
export function parseSubjects(raw: string): string[] {
  const s = String(raw ?? '').trim();
  if (!s) return [];
  const parts = s.split(/(?:^|\s+)\[?variant[ \t]+(?:10|[1-9]|[A-J])\]?[ \t]*[:\-–—][ \t]*/i).map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts : [s];
}
export function reviewSequenceFields(review: { subject: string; body: string }[]): { fields: Record<string, unknown>; counts: number[] } {
  const fields: Record<string, unknown> = {}; const counts: number[] = [];
  review.forEach((r, i) => {
    // Subjects: Airtable keeps the review subject on one line ("Variant 1: x Variant 2: y"), so split inline labels too.
    const step = i + 1; const bodies = parseVariants(r.body); const subjects = parseSubjects(r.subject);
    if (!bodies.length) return;
    const n = Math.min(10, bodies.length);
    for (let v = 1; v <= n; v++) {
      const subjectId = CAMPAIGN_FIELDS[`Campaign Subject ${step} Version ${v}`] ?? (step === 4 && v === 1 ? CAMPAIGN_FIELDS['Campaign Email 4 Subject'] : undefined);
      const bodyId = CAMPAIGN_FIELDS[`Campaign Body ${step} Version ${v}`];
      if (!bodyId) throw new Error(`Email ${step} has variant ${v} but no "Campaign Body ${step} Version ${v}" field`);
      fields[bodyId] = bodies[v - 1];
      if (subjectId) fields[subjectId] = subjects.length > 1 ? (subjects[v - 1] ?? '') : (subjects[0] ?? '');
    }
    fields[CC.variants[i]] = String(n); counts[step] = n;
  });
  return { fields, counts };
}

/** Only the sequence fields (Campaign Subject/Body N Version v, variant counts, thread replies): what the build reads. */
export function sequenceFields(c: CopyT): Record<string, unknown> {
  const all = copyFields(c);
  const review = new Set<string>(CC.review.flatMap((x) => [x.subject, x.body]));
  return Object.fromEntries(Object.entries(all).filter(([k]) => !review.has(k) && k !== CC.workflow));
}

/** States a plan reaches only after Alex ✅'d its copy (approval 2). */
export const COPY_APPROVED_STATES = ['client_review', 'prospect_draft', 'prospect_email', 'prospect_review', 'client_approved', 'spintax', 'warmup_wait', 'need_inboxes', 'building', 'launching', 'live', 'done'];
/**
 * This client's other campaigns whose copy Alex approved, newest first (Alex 2026-12-06: "match the Private-Pay Medical
 * structure" failed because Scribe could not see that copy). Same client only: never another client's copy or facts.
 */
export async function approvedClientCopy(db: { query: (q: string, v: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }, wsRec: string, planId: number, limit = 3): Promise<string> {
  if (!wsRec) return '';
  const rows = (await db.query(`SELECT id, COALESCE(NULLIF(plan->>'campaign_name',''), NULLIF(list_name,''), 'plan ' || id) AS name, copy FROM campaign_plans
    WHERE ws_rec=$1 AND id<>$2 AND copy IS NOT NULL AND state = ANY($3) ORDER BY updated_at DESC LIMIT $4`, [wsRec, planId, COPY_APPROVED_STATES, limit])).rows;
  return rows.map((r) => { try { return `## ${String(r.name)}\n${copyText(r.copy as CopyT).slice(0, 6000)}`; } catch { return ''; } }).filter(Boolean).join('\n\n');
}

/** How the copy reads in Slack for approval 2. */
export function copyText(c: CopyT): string {
  const e1 = c.email1.map((v, i) => `*Email 1 · Variant ${i + 1} (${v.angle})*\nSubject: ${v.subject}\n${v.body}`).join('\n\n');
  const fu = [...c.followups].sort((a, b) => a.step - b.step).map((f) => `*Email ${f.step}* (${f.thread_reply ? 'same thread' : `subject: ${f.subject}`}) · ${f.purpose}\n${f.body}`).join('\n\n');
  const vars = (c.custom_variables ?? []).map((v) => `{${v.name}} = ${v.find} (if not found: "${v.fallback}")`).join('\n');
  return `${e1}\n\n${fu}${vars ? `\n\n*Variables the list is enriched with:*\n${vars}` : ''}`;
}
/**
 * The copy as the approval 2 card shows it (Alex 2026-11-30: "I want to see what the scripts are"; round 3: "group the
 * copy by email"): ONE block per email. Email 1 holds its variants, each labelled inside ("Variant A · tests offer",
 * then "Subject: …", a blank line, the body with its paragraphs); then Email 2, 3 and 4 when it exists. A thread reply
 * is "*Email 2 · same thread*" (no subject). No purposes, no variable specs (those go to the card's team details).
 * `tests` = the plan's angle "tests" by variant. Pure.
 */
export function copyBlocks(c: CopyT, tests: (string | undefined)[] = []): string {
  const what = (v: CopyT['email1'][number], i: number) => {
    const t = tests[i]?.trim() || /\(tests ([^()]+)\)\s*$/i.exec(v.angle)?.[1]?.trim();
    return t ? `tests ${t.replace(/^tests\s+/i, '')}` : v.angle.replace(/^[A-J]\s*[-–:]\s*/, '').trim();
  };
  const part = (subject: string | null, body: string) => `${subject !== null ? `Subject: ${subject}\n\n` : ''}${body.replace(/\r\n?/g, '\n').trim()}`;
  const e1 = c.email1.length === 1 ? `*Email 1*\n${part(c.email1[0].subject, c.email1[0].body)}`
    : `*Email 1*\n${c.email1.map((v, i) => `Variant ${String.fromCharCode(65 + i)}${what(v, i) ? ` · ${what(v, i)}` : ''}\n${part(v.subject, v.body)}`).join('\n\n')}`;
  const fu = [...c.followups].sort((a, b) => a.step - b.step).map((f) => `*Email ${f.step}${f.thread_reply ? ' · same thread' : ''}*\n${part(f.thread_reply ? null : f.subject, f.body)}`);
  return [...(c.email1.length ? [e1] : []), ...fu].join('\n\n');
}
/** Scribe's own note, only when it says something (a model once returned "x" and the card showed it). Pure. */
export const copyNote = (s: string | null | undefined) => (words(String(s ?? '')) >= 4 ? String(s).trim() : '');

/** HTML → readable text (scripts, styles and tags dropped, entities for spaces and quotes). Pure. */
export function htmlText(html: string): string {
  return html.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|section)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n\s*\n+/g, '\n').trim();
}
/** Links on a page that look like proof pages (case studies, results, work, testimonials), same site only. Pure. */
export function proofLinks(html: string, base: string): string[] {
  const out: string[] = [];
  let host = '';
  try { host = new URL(base).hostname.replace(/^www\./, ''); } catch { return out; }
  for (const m of html.matchAll(/href=["']([^"'#]+)["']/gi)) {
    let u: URL; try { u = new URL(m[1], base); } catch { continue; }
    if (u.hostname.replace(/^www\./, '') !== host || !/case|stud|result|work|portfolio|testimonial|client|success/i.test(u.pathname)) continue;
    const href = `${u.origin}${u.pathname}`;
    if (!out.includes(href) && href !== base) out.push(href);
  }
  return out.slice(0, 3);
}
/**
 * The client's own website, read now (Alex 2026-11-30: a case study that lives on the client's site should be used
 * or reported as "not found on their site", never "it's not in the client file"): the homepage and up to 3 proof
 * pages, as text, at most `max` characters. No JavaScript; short timeouts; never throws ('' when unreadable).
 */
export async function clientSiteText(url: string, fetchImpl: typeof fetch = fetch, max = 12_000): Promise<string> {
  if (!/^https?:\/\/\S+$/.test(url)) return '';
  const get = async (u: string) => {
    try {
      const r = await fetchImpl(u, { redirect: 'follow', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; dulcy-scribe/1.0)', accept: 'text/html' } });
      return r.ok && /html/i.test(r.headers.get('content-type') ?? 'text/html') ? (await r.text()).slice(0, 400_000) : '';
    } catch { return ''; }
  };
  const home = await get(url);
  if (!home) return '';
  const pages = [`## ${url}\n${htmlText(home).slice(0, 4000)}`];
  for (const u of proofLinks(home, url)) { const h = await get(u); if (h) pages.push(`## ${u}\n${htmlText(h).slice(0, 3000)}`); }
  return pages.join('\n\n').slice(0, max);
}

/** The plain-English enrichment request for the Lead List (Prepare Enrichment Prompt turns it into the DiscoGen prompt). */
export function enrichmentRequest(c: CopyT): string {
  return (c.custom_variables ?? []).map((v) => `Column name: ${v.name}. Scope: company. Find: ${v.find}. If not found, use exactly: "${v.fallback}".`).join('\n');
}

/**
 * Scribe's style (Alex, 2026-11-30, round 3): a blend of Nick Abraham (very simple) and Mitchell Keller (in-depth),
 * keeping the personalised observation openers. The sources are in the repo knowledge and in the playbook Scribe
 * reads (skills/scribe-cold-email-copywriter/references/playbook.md "1c. Style: Nick Abraham + Mitchell Keller").
 */
export const STYLE_BLEND = `Style: blend Nick Abraham (very simple) and Mitchell Keller (in-depth). Playbook section "1c. Style: Nick Abraham + Mitchell Keller" has the details; sources:
- Nick Abraham, dead simple (references/ingest/drive-notion-extra.md D44 and D54; references/ingest/2-hour-sop.md 03 Offer Examples, L3117-3123): 2-3 short lines, one tangible thing on offer, a non-decision CTA ("Want me to send it over?"), no links or images in Email 1, the offer does the work, personalisation only supports it.
- Mitchell Keller, in depth (playbook.md 1b, the psychology Alex cares about most; references/creator-learnings.md): show you looked (one real, specific thing they do), show the gap, offer a concrete piece of it for free, ask one one-word question; a trigger or news opener says why it matters to THIS reader; when the outcome sounds too good, a follow-up explains how it works.
- The blend: Email 1 is Keller's shape in Nick's word count (keep the personalised observation opener, e.g. "noticed you're running Meta ads for {HERO_PRODUCT}"); the follow-ups add Keller's depth (how it works, the proof in detail, the objection answered) and stay short.`;

const WRITER = `You are Scribe, Dulcy's cold email copywriter. You report to Atlas, who brings your copy to Alex on his card. Copy is the most important thing Dulcy does: write the best cold email this client has ever sent.
Follow Scribe's playbook below exactly; it is Alex's own SOPs, his Source of Truth, his copy reviews and the real results of past campaigns. RULES.md wins on any conflict.
Non-negotiables (Alex):
- One direction (the plan's thesis). Email 1 has exactly 2 variants, one per plan angle; they test the angle only (same offer, same audience), never word swaps.
- At least 1 strong proof, from THIS client's facts only. More proof only if just as strong. If no proof is given, do not invent one: say so in questions_for_alex.
- No call ask in the cold sequence unless the plan says it is the only logical next step. Default: a low-friction ask answerable in one word.
- Never invent results, numbers, customers, prices, guarantees or promises. Never use another client's facts. List every claim with its source.
- No signature, no P.S., no spintax: the system adds them later.
- Proof can also come from the client's own website text given below (source: "client website: <page>"). A question for Alex names exactly what is missing and where you looked ("<result>: not in the client file and not found on their site (<url>)"); never a vague "it is not in the client file".
${STYLE_BLEND}`;
const REVIEWER = `You are Alex's copy reviewer at Dulcy. Review the draft below against Scribe's playbook and RULES.md like Alex would, line by line:
the hard rules (length, subject, one CTA, low-friction ask, no links, banned phrases, style), the truth (every claim backed by the client facts; nothing invented or borrowed),
the 2 angles (same direction, testing something that matters), and the send checks ("Why would I care? Why would I believe it? Why reply? Is the ask small? Could a scammer have sent this?").
List every issue, then return the fixed copy. Rewrite once; keep what already works.`;

/** Scribe's writer / reviewer instructions with Alex's voice profile (Talk like Alex, 2026-11-30). */
export const scribeSystem = (dir: string, kind: 'writer' | 'reviewer') => `${kind === 'writer' ? WRITER : REVIEWER}\n\n${alexVoice(dir)}`;

export const scribeCopyStage: Stage = async (ctx) => {
  const cfg = ctx.cfg; const i = ctx.job.input as { planId: number; feedback?: string; round?: number };
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const row = (await ctx.db.query('SELECT * FROM campaign_plans WHERE id=$1', [i.planId])).rows[0] as (PlanRow & { copy_state: string | null; copy_round: number; copy_feedback: string | null; chat_agreed?: string | null }) | undefined;
  if (!row?.plan || !row.campaign_rec) throw new PermanentError(`campaign plan ${i.planId} not found or not planned yet`);
  const plan = row.plan as PlanT;
  const feedback = i.feedback ?? row.copy_feedback ?? '';
  const lastCopy = (row as { copy?: CopyT | null }).copy ?? null;
  const prevVars = lastCopy?.custom_variables ?? [];
  const round = i.round ?? row.copy_round ?? 1;
  const ws = await at.get(WORKSPACES, row.ws_rec, ['fld48x6Yg3v6RP30W', ...Object.keys(FILTER_CLIENT_FIELDS)]);
  const bisonId = Number(val((await at.list(WORKSPACES, `RECORD_ID()='${row.ws_rec}'`, ['ID'], 1, { byName: true }))[0]?.fields.ID)) || 0;
  const offer = Object.entries(FILTER_CLIENT_FIELDS).map(([id, label]) => (val(ws?.fields[id]) ? `${label}: ${val(ws?.fields[id])}` : '')).filter(Boolean).join('\n');
  const file = bisonId ? clientFileFor(cfg.knowledgeDir, bisonId) : null;
  const replies = bisonId ? await at.list(EMAILS, `AND({Workspace ID (Bison)}='${bisonId}',IS_AFTER({Latest Reply Time},DATEADD(NOW(),-180,'days')),{Latest Reply}!='')`, [EF.leadStatus, EF.latestReply, EF.company], 300) : [];
  const said = (re: RegExp, n: number) => replies.filter((r) => re.test(val(r.fields[EF.leadStatus]))).slice(0, n).map((r) => `- [${val(r.fields[EF.leadStatus])}] ${val(r.fields[EF.latestReply]).replace(/\s+/g, ' ').slice(0, 300)}`).join('\n');
  const k = (rel: string) => readKnowledge(cfg.knowledgeDir, rel);
  const playbook = [
    `# Scribe playbook\n${k('skills/scribe-cold-email-copywriter/references/playbook.md')}`,
    `# Real results across every campaign we ran (agency averages, A/B tests, patterns)\n${k(`${PERF}/analysis.md`)}`,
    `# The top 10 and bottom 10 campaigns, full copy\n${k(`${PERF}/top-bottom.md`)}`,
    `# Standing rules (newest wins)\n${rulesFor(cfg.knowledgeDir, 'Scribe')}\n${k('rules/client-promise-contract.md')}`,
    `# Recent learnings from creators and the market (claims, not benchmarks; rules and client facts win)\n${k('skills/scribe-cold-email-copywriter/references/creator-learnings.md')}`,
  ].join('\n\n---\n\n');
  const user = [
    `Client: ${row.client}. Campaign: ${plan.campaign_name}.`,
    `# The approved plan (approval 1, Alex)\nMove: ${plan.move}: ${plan.why_move}\nICP: ${plan.icp}\nWho: ${plan.persona}\nPain: ${plan.pain}\nDream outcome: ${plan.dream_outcome}\nProof: ${plan.proof}\nStructure: ${plan.structure}\nAngles:\n${plan.angles.map((a, n) => `${n + 1}. ${a.name} (tests ${a.tests}): ${a.hypothesis}`).join('\n')}\nObjections to answer early: ${plan.objections_to_preempt.join('; ') || 'none'}`,
    `# Offer (client record)\n${offer || 'UNKNOWN'}`,
    `# What this client's prospects actually said (last 180 days)\nInterested:\n${said(/interested|meeting|info/i, 20) || 'none'}\nObjections / not interested:\n${said(/objection|not interested/i, 15) || 'none'}`,
    // Talk about a card in chat (Alex 2026-11-30): what Alex agreed with Atlas in HQ chat when he approved the plan.
    row.chat_agreed ? `# Agreed with Alex in HQ chat when he approved the plan (follow the Agreed line; it wins over the plan where they differ, but never invent facts or proof)\n${row.chat_agreed}` : '',
    // Every change request so far, and the last version itself (Alex 2026-12-02: a second change undid the first,
    // because Scribe rewrote from the plan with only the newest notes). Scribe edits the last version, never starts over.
    feedback ? `# Every change request so far (client or Alex), oldest first: all of them still apply; where two conflict, the newer wins\n${feedback}` : '',
    feedback && lastCopy ? `# The last version (edit THIS: make the requested changes, keep everything else exactly as it is)\n${copyText(lastCopy)}` : '',
    prevVars.length
      ? `Variables you may use: {FIRST_NAME}, {COMPANY}${prevVars.map((v) => `, {${v.name}}`).join('')} (the list is already enriched with these; add no new ones). Write the full sequence now.`
      : 'Variables you may use: {FIRST_NAME}, {COMPANY}, plus at most 2 custom per-company variables you define in custom_variables (the list gets enriched with them; the strongest 2026 openers use one, e.g. their product category or search term). Write the full sequence now.',
  ].filter(Boolean).join('\n\n');
  if (ctx.dryRun) return { message: `Would write the copy for ${plan.campaign_name} (dry run: Claude not called)` };
  const claude = createClaude({ tag: { agent: 'Scribe', job: 'campaign copy' }, apiKey: cfg.anthropicApiKey, model: cfg.claudeModel, baseURL: cfg.anthropicBaseUrl });
  const ran = scriptsFor(cfg.knowledgeDir, file?.name ?? row.client) || scriptsFor(cfg.knowledgeDir, row.client);
  const docs = await clientDocsFor(ctx.db, cfg, at, row.ws_rec);
  const approved = await approvedClientCopy(ctx.db, row.ws_rec, row.id);
  // The client's website (its URL from the AI replier settings), read now so proof on the site can be used.
  const siteUrl = (await loadSettings(at, row.ws_rec)).companyUrl;
  const site = siteUrl ? await clientSiteText(siteUrl) : '';
  const clientBlock = [file ? `# Client file: ${file.name}\n${file.text}` : 'No client file in the repo: use only the offer on the client record and the plan.',
    ...(docs ? [`# Client documents (portal uploads and the Documents table: case studies, proof; client facts, newest first; quote proof from here with its document title as the source)\n${docs}`] : []),
    site ? `# The client's own website, read just now (client facts; cite the page as the source)\n${site}` : `# The client's website: ${siteUrl ? `could not be read (${siteUrl})` : 'no website on file (AI replier settings → Company website)'}`,
    approved ? `# This client's other campaigns: copy Alex approved, newest first (when a note says "match <campaign>", copy that campaign's structure, length and tone; its proof is this client's, but check it fits this audience)\n${approved}` : '# No other approved copy for this client yet.',
    ran ? `# Every script we already ran for THIS client, with results (build on what worked, don't repeat what failed; re-sent copy fatigues)\n${ran}` : '# No past scripts for this client.'].join('\n\n');
  const draft = await ctx.paid({ callKey: `scribe-draft:${row.id}:${round}`, provider: 'anthropic', units: 1, scope: 'record',
    run: () => claude.structured(Copy, [scribeSystem(cfg.knowledgeDir, 'writer'), playbook], clientBlock, user, 'high'), dryRunResult: () => ({}) as CopyT });
  const lint1 = lintCopy(draft, { allowCall: /only logical next step/i.test(plan.why_move) });
  const reviewed = await ctx.paid({ callKey: `scribe-review:${row.id}:${round}`, provider: 'anthropic', units: 1, scope: 'record',
    run: () => claude.structured(Review, [scribeSystem(cfg.knowledgeDir, 'reviewer'), playbook], clientBlock,
      `${user}\n\n# Draft to review\n${JSON.stringify(draft, null, 1)}\n\n# Rule checks the code found (must be fixed)\n${lint1.join('\n') || 'none'}`, 'high'),
    dryRunResult: () => ({ issues: [], copy: draft }) });
  const copy = reviewed.copy; copy.email1 = copy.email1.slice(0, 2);
  if (prevVars.length) copy.custom_variables = prevVars; // the list is already enriched: the variables cannot change on a rewrite
  const left = lintCopy(copy, { allowCall: /only logical next step/i.test(plan.why_move) });
  await ctx.step(`write:${round}`, () => at.update(CAMPAIGNS, row.campaign_rec!, copyFields(copy)));
  await ctx.db.query(`UPDATE campaign_plans SET copy=$2, copy_state='ready', copy_issues=$3, updated_at=now() WHERE id=$1`, [row.id, JSON.stringify(copy), JSON.stringify({ reviewer: reviewed.issues, left })]);
  await logActivity(cfg, { event: `Copy written: ${plan.campaign_name}`, type: 'Step done', agent: 'Scribe', details: `${copyText(copy)}\n\nReviewer fixed: ${reviewed.issues.join(' · ') || 'nothing'}${left.length ? `\nStill flagged: ${left.join(' · ')}` : ''}`, campaignRecordIds: [row.campaign_rec], jobId: ctx.job.id }, at);
  return { message: `Copy written for ${plan.campaign_name} (round ${round}): ${reviewed.issues.length} fixed by review${left.length ? `, ${left.length} still flagged` : ', all rule checks pass'}`, left };
};
