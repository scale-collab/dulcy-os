// Spintax + spam QA of the client-approved copy, in the engine (Alex 2026-12-09: "all of our processes now should not
// be using n8n"). Replaces n8n "[Campaign Center - GPT] Spintax and Spam QA" (KqkYFOs5AZ1RM3G-F1AWu). The pure parts:
// reading the approved copy, the spintax structure checks (ported as is), the spam-word swap, the pass rule, the
// subject check and the Airtable update. The stage (stages/campaignSpintax.ts) adds Claude and EmailGuard.
//
// Alex's rules (2026-12-09):
//   • Tough spam words are REWORDED, not kept: click → press, sale → order, ad(s) → creative(s), purchase → order/buy.
//     A plain-code swap runs before every EmailGuard check, so no option (old or new) can carry them.
//   • A score of 0 is not needed: pass at EmailGuard isSpam false (score ≤ 2); on the last check, after the rewrites,
//     pass at score ≤ 3. Only above that does it stop for manual review.
//   • A labelled subject ("Variant 1: x Variant 2: y") never ships: cleaned when obvious, else stopped with a clear error.
import { CAMPAIGN_FIELDS } from './campaignFields.js';
import { parseSubjects, parseVariants } from '../agents/scribe.js';

export interface SourceEmail { step: number; subject: string; body: string; requestedVariants: number }
export interface Row {
  step: number; variant: string; subject: string; body: string; approvedSubject: string; approvedBody: string;
}
export interface Quality {
  spintaxValid: boolean; spintaxIssue: string; spintaxGroups: number; bodySpintaxGroups: number; spintaxCombinations: number;
  spintaxDensityMet?: boolean;
}
export interface SpamResult { ok: boolean; isSpam: boolean; score: number; words: string[] }

/** Checks per variant: the first check, then up to 5 rewrites each followed by a check (as in n8n). */
export const MAX_CHECKS = 6;
/** EmailGuard's own spam line (isSpam false = score ≤ 2); the last check after the rewrites accepts this score. */
export const LAST_CHECK_MAX_SCORE = 3;

/** Does this check pass? Pure. */
export function passes(spam: SpamResult, q: Pick<Quality, 'spintaxValid'>, check: number, maxChecks = MAX_CHECKS): boolean {
  if (!spam.ok || !q.spintaxValid) return false;
  if (!spam.isSpam) return true;
  return check >= maxChecks && Number.isFinite(spam.score) && spam.score <= LAST_CHECK_MAX_SCORE;
}

// ---------- spam-word swap (plain code, before every check) ----------

const cap = (orig: string, rep: string) => (orig[0] && orig[0] === orig[0].toUpperCase() && orig[0] !== orig[0].toLowerCase() ? rep[0].toUpperCase() + rep.slice(1) : rep);
const allCaps = (s: string) => s.length > 1 && s === s.toUpperCase();
const NOUN_BEFORE = /\b(a|an|the|your|their|our|his|her|its|each|every|first|next|one|this|that|any|no)\s+$/i;
const articleFix = (before: string, rep: string) => before.replace(/\b(a|an)(\s+)$/i, (_m, a: string, sp: string) => {
  const an = /^[aeiou]/i.test(rep);
  const word = an ? 'an' : 'a';
  return (a[0] === 'A' ? word[0].toUpperCase() + word.slice(1) : word) + sp;
});

interface Swap { re: RegExp; to: (m: string, before: string) => string }
const SWAPS: Swap[] = [
  { re: /\bclick(?:ed|ing|s)?\b(?!-)/gi, to: (m) => ({ click: 'press', clicks: 'presses', clicked: 'pressed', clicking: 'pressing' } as Record<string, string>)[m.toLowerCase()] },
  { re: /\bfor sale\b/gi, to: () => 'available' },
  { re: /\bsale\b(?!-)/gi, to: () => 'order' },
  { re: /\bads\b(?!-)/gi, to: () => 'creatives' },
  { re: /\bad\b(?![-'’])/gi, to: () => 'creative' },
  { re: /\bpurchas(?:e|es|ed|ing)\b(?!-)/gi, to: (m, before) => {
    const w = m.toLowerCase();
    if (w === 'purchased') return 'bought';
    if (w === 'purchasing') return 'buying';
    if (w === 'purchases') return NOUN_BEFORE.test(before) || /\bthe\s+$/i.test(before) ? 'orders' : 'buys';
    return NOUN_BEFORE.test(before) ? 'order' : 'buy';
  } },
];
/** The tough spam words Alex named, swapped for plain ones (merge tags and ALL-CAPS acronyms untouched). Pure. */
export function swapSpamWords(text: string): string {
  // Merge tags {LIKE_THIS} are kept aside so no swap can touch them.
  const tags: string[] = [];
  let s = String(text ?? '').replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, (t) => { tags.push(t); return `${tags.length - 1}`; });
  for (const sw of SWAPS) {
    let out = ''; let last = 0;
    for (const m of s.matchAll(sw.re)) {
      const i = m.index ?? 0; const word = m[0];
      if (allCaps(word)) continue;
      let before = s.slice(last, i);
      const rep = cap(word, sw.to(word, s.slice(0, i)));
      before = articleFix(before, rep);
      out += before + rep; last = i + word.length;
    }
    s = out + s.slice(last);
  }
  return dedupeGroups(s.replace(/(\d+)/g, (_m, n) => tags[Number(n)]));
}
/** After a swap two options can be the same ({sale|order} → {order|order}): drop repeats; one left = no group. Pure. */
export function dedupeGroups(text: string): string {
  return String(text).replace(/\{([^{}]*\|[^{}]*)\}/g, (_g, inner: string) => {
    const seen = new Set<string>(); const opts: string[] = [];
    for (const o of inner.split('|')) { const k = o.trim().toLowerCase(); if (!seen.has(k)) { seen.add(k); opts.push(o); } }
    return opts.length > 1 ? `{${opts.join('|')}}` : opts[0] ?? '';
  });
}
/** The swap words still in the text (for the rewrite prompt). Pure. */
export function toughWordsIn(text: string): string[] {
  const hits = new Set<string>();
  for (const re of [/\bclick\w*/gi, /\bsale\b/gi, /\bads?\b(?!-)/gi, /\bpurchas\w*/gi]) for (const m of String(text).matchAll(re)) if (!allCaps(m[0])) hits.add(m[0].toLowerCase());
  return [...hits];
}

// ---------- subjects ----------

const LABEL = /(?:^|\s+)\[?variant[ \t]+(?:10|[1-9]|[A-J])\]?[ \t]*[:\-–—]/i;
/** "Variant 1: x Variant 2: y" in a subject = a review label left in. Pure. */
export const hasVariantLabel = (subject: string) => LABEL.test(String(subject ?? ''));
/**
 * A subject that still carries review labels → this variant's clean subject when it is obvious (the labelled part for
 * this variant), else an error. A clean subject is returned as is. Pure.
 */
export function fixSubject(subject: string, variant: number): { subject: string; fixed: boolean; error?: string } {
  const s = String(subject ?? '').trim();
  if (!hasVariantLabel(s)) return { subject: s, fixed: false };
  const parts = parseSubjects(s);
  const pick = parts.length > 1 ? parts[variant - 1] : parts[0];
  if (pick && !hasVariantLabel(pick) && pick.length >= 2) return { subject: pick, fixed: true };
  return { subject: s, fixed: false, error: `the subject still has review labels ("${s.slice(0, 120)}"): write one clean subject per variant in the review copy` };
}

// ---------- the approved copy ----------

const fid = (name: string) => CAMPAIGN_FIELDS[name as keyof typeof CAMPAIGN_FIELDS] as string | undefined;
const plain = (v: unknown): string => (v == null ? '' : Array.isArray(v) ? plain(v[0]) : typeof v === 'object' ? String((v as any).name ?? '') : String(v));

/** Email 1-4 review copy (subject, body, variant count) as the client approved it. Pure. */
export function sourceEmails(review: { subject: string; body: string }[], variantCounts: unknown[]): SourceEmail[] {
  return review.map((r, i) => {
    const n = Number(plain(variantCounts[i]).match(/\d+/)?.[0] ?? 1);
    return { step: i + 1, subject: plain(r.subject).trim(), body: plain(r.body).trim(), requestedVariants: Math.max(1, Math.min(10, Number.isFinite(n) ? n : 1)) };
  }).filter((e) => e.subject || e.body);
}

/** Each (step, variant) the output must have, with its own approved subject and body. Throws on a mismatch. Pure. */
export function expectedRows(src: SourceEmail[]): Map<string, { approvedSubject: string; approvedBody: string; subjectError?: string }> {
  const out = new Map<string, { approvedSubject: string; approvedBody: string; subjectError?: string }>();
  for (const e of src) {
    const bodies = parseVariants(e.body);
    if (!bodies.length) throw new Error(`Email ${e.step} has a subject but no body`);
    const count = bodies.length > 1 ? bodies.length : e.requestedVariants;
    if (bodies.length > 1 && bodies.length !== e.requestedVariants && e.requestedVariants > 1) throw new Error(`Email ${e.step} has ${bodies.length} variants in the copy but "Number of variants - Step ${e.step}" says ${e.requestedVariants}`);
    const subjects = parseSubjects(e.subject);
    for (let i = 0; i < count; i++) {
      const raw = subjects.length > 1 ? (subjects[i] ?? subjects[0]) : (subjects[0] ?? '');
      const f = fixSubject(raw, i + 1);
      out.set(`${e.step}:${String.fromCharCode(65 + i)}`, { approvedBody: bodies[bodies.length === 1 ? 0 : i], approvedSubject: f.subject, ...(f.error ? { subjectError: f.error } : {}) });
    }
  }
  return out;
}

// ---------- spintax structure (ported from n8n as is) ----------

/** A spintax option that changes an approved number goes back to the approved one. Pure. */
export function lockApprovedNumbers(text: string, approved: string): string {
  return String(text).replace(/\{([^{}]*\|[^{}]*)\}/g, (group, inner: string) => {
    const options = inner.split('|').map((x) => x.trim());
    if (!options.some((x) => /\d/.test(x))) return group;
    return options.find((x) => String(approved).includes(x)) || group;
  });
}

function spinStats(value: string) {
  const text = String(value || ''); let groups = 0, substantive = 0, combinations = 1;
  const masked = text.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_w, name) => `${name}`);
  const rest = masked.replace(/\{([^{}]*)\}/g, (whole, inside: string) => {
    if (!inside.includes('|')) return whole;
    const options = inside.split('|').map((x) => x.trim());
    if (options.length > 4 || options.some((x) => !x) || new Set(options.map((x) => x.toLowerCase())).size !== options.length) throw new Error('Spintax has empty or duplicate alternatives');
    const sigs = options.map((o) => [...o.matchAll(/([A-Za-z_][A-Za-z0-9_]*)/g)].map((x) => x[1]).sort().join('|'));
    if (new Set(sigs).size !== 1) throw new Error('Merge tags inside spintax must appear unchanged in every alternative');
    groups++; combinations = Math.min(Number.MAX_SAFE_INTEGER, combinations * options.length);
    if (!options.every((x) => /^(hi|hey|hello|dear|thanks|thank you|best|regards|cheers)[!, .]*$/i.test(x))) substantive++;
    return '';
  });
  if (/[{}]/.test(rest)) throw new Error('Malformed or nested spintax');
  return { groups, substantive, combinations };
}
const tagPath = (t: string) => {
  const masked = String(t || '').replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_w, name) => `${name}`);
  const first = masked.replace(/\{([^{}]*)\}/g, (whole, inside: string) => (inside.includes('|') ? inside.split('|')[0] : whole));
  return [...first.matchAll(/([A-Za-z_][A-Za-z0-9_]*)/g)].map((x) => x[1]).sort().join('|');
};
/** Spintax valid (groups, merge tags, numbers outside groups) and its density. Never throws. Pure. */
export function spinQuality(row: Row): Quality {
  try {
    if (/\{[^{}]*\d[^{}]*\|[^{}]*\}|\{[^{}]*\|[^{}]*\d[^{}]*\}/.test(`${row.body} ${row.subject}`)) throw new Error('Keep approved numbers and time commitments fixed outside spintax groups');
    if (hasVariantLabel(row.subject)) throw new Error('The subject still has a "Variant N:" review label');
    const b = spinStats(row.body), s = spinStats(row.subject);
    const words = String(row.approvedBody || row.body || '').split(/\s+/).filter(Boolean).length;
    const targetGroups = words >= 150 ? 6 : words >= 100 ? 5 : words >= 50 ? 4 : 3;
    const targetCombinations = words >= 50 ? 32 : 18;
    if (tagPath(row.body) !== tagPath(row.approvedBody) || tagPath(row.subject) !== tagPath(row.approvedSubject)) throw new Error('Merge tags differ from approved copy');
    const total = Math.min(Number.MAX_SAFE_INTEGER, b.combinations * s.combinations);
    return { spintaxValid: true, spintaxIssue: '', spintaxGroups: b.groups + s.groups, bodySpintaxGroups: b.substantive, spintaxCombinations: total, spintaxDensityMet: b.substantive >= targetGroups && total >= targetCombinations };
  } catch (e) {
    return { spintaxValid: false, spintaxIssue: (e as Error).message, spintaxGroups: 0, bodySpintaxGroups: 0, spintaxCombinations: 0 };
  }
}

/** Every rewrite of a row before it is checked: control characters out, swap, numbers locked, subject label fixed. Pure. */
export function prepareRow(row: Row): Row {
  const clean = (t: string) => String(t ?? '').replace(/\\_/g, '_').replace(/(\d)[\u0000-\u001f](?=\d)/g, '$1-').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim();
  const v = Math.max(1, row.variant.toUpperCase().charCodeAt(0) - 64);
  let subject = swapSpamWords(clean(row.subject));
  const f = fixSubject(subject, v); if (f.fixed) subject = f.subject;
  const body = stripGeneratedLabel(swapSpamWords(clean(row.body)));
  return { ...row, subject: lockApprovedNumbers(subject, row.approvedSubject), body: lockApprovedNumbers(body, row.approvedBody) };
}
const stripGeneratedLabel = (value: string) => String(value ?? '')
  .replace(/^\s*(?:(?:variant|email)\s*#?\s*(?:\d+|[A-Z])|step\s*#?\s*\d+(?:\s*variant\s*#?\s*[A-Z])?)\s*(?:[:\-–—])?\s*(?:\r?\n)+/i, '')
  .trimStart();

// ---------- the Airtable update ----------

/** Sequence fields for one checked variant: the fields n8n wrote, plus the name the build reads first when it exists. Pure. */
export function sequenceFieldsFor(step: number, variantLetter: string, subject: string, body: string): Record<string, string> {
  const v = Math.max(1, variantLetter.toLowerCase().charCodeAt(0) - 96);
  const out: Record<string, string> = {};
  const set = (name: string, value: string) => { const id = fid(name); if (id) out[id] = value; return !!id; };
  const n8nSubject = step === 1 ? (v === 1 ? 'Campaign Email 1 Subject Version 1' : `Campaign Subject 1 Version ${v}`)
    : step === 2 || step === 3 ? `Campaign Email ${step} Subject` : v === 1 ? 'Campaign Email 4 Subject' : `Campaign Email 4 Subject Version ${v}`;
  const n8nBody = step === 2 || step === 3 ? `Campaign Body ${step} Version 1` : `Campaign Body ${step} Version ${v}`;
  // Steps 2 and 3 have one variant in n8n's update; a second variant there goes to its own Version fields.
  const multi23 = (step === 2 || step === 3) && v > 1;
  if (multi23) { set(`Campaign Subject ${step} Version ${v}`, subject); set(`Campaign Body ${step} Version ${v}`, body); }
  else { set(n8nSubject, subject); set(n8nBody, body); }
  // The build reads "Campaign Email N Subject Version v" first: keep it the same when that field exists.
  set(`Campaign Email ${step} Subject Version ${v}`, subject);
  set(`Campaign Subject ${step} Version ${v}`, subject);
  return out;
}
