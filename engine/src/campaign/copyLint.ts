// Atlas's final review of the copy as EmailBison will send it (Alex, 2026-12-08: "Atlas should
// have caught that in the final review in EmailBison"). Reads every step and variant that is
// actually in the campaign and names anything a prospect must never see: a "Variant 1:" style
// label, a "Subject:" prefix, "Re: Re:", an unfilled placeholder, a draft note, broken spintax,
// or an empty subject or body. Pure: the launch gate calls it on EmailBison's own steps.

export interface SentStepLike {
  id?: number; order?: number; email_subject?: string | null; email_body?: string | null;
  variant?: boolean; variant_from_step_id?: number | null; thread_reply?: boolean;
}

const LABEL = /\[?\b(?:variant|version|option)[ \t]+(?:10|[1-9]|[A-J])\b\]?[ \t]*[:\-–—]/i;
const BODY_LABEL = new RegExp(`(?:^|<br\\s*/?>|<p[^>]*>|<div[^>]*>|\\n)\\s*${LABEL.source}`, 'i');
const SUBJECT_PREFIX = /^\s*subject(?:[ \t]+line)?[ \t]*\d*[ \t]*:/i;
const BODY_SUBJECT = /(?:^|<br\s*\/?>|<p[^>]*>|<div[^>]*>|\n)\s*subject(?:[ \t]+line)?[ \t]*\d*[ \t]*:/i;
const DOUBLE_RE = /^\s*re:\s*re:/i;
const DOUBLE_CURLY = /\{\{|\}\}/;
const SQUARE_PLACEHOLDER = /\[(?:[A-Z][A-Za-z_ ]{1,40}|first ?name|company(?: ?name)?|name|city|state|industry)\]/i;
const DRAFT_NOTE = /\b(?:TODO|TBD|XXX)\b|lorem ipsum|\bplaceholder\b|\binsert (?:here|name|company|link)\b/i;

const plain = (s: string) => s.replace(/<[^>]*>/g, ' ');

function braceProblem(s: string): string | null {
  let depth = 0;
  for (const ch of s) {
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth < 0) return 'a } with no {'; }
  }
  return depth === 0 ? null : 'a { that is never closed';
}

/** One line per problem, e.g. `email 1 variant 2 subject: has a "Variant 2:" label`. Empty = clean. */
export function sequenceCopyProblems(steps: SentStepLike[]): string[] {
  const primaries = steps.filter((s) => !s.variant).sort((a, b) => Number(a.order) - Number(b.order));
  const orderOf = new Map(primaries.map((p) => [p.id, Number(p.order)]));
  const threadOf = new Map(primaries.map((p) => [p.id, p.thread_reply === true]));
  const variantNo = new Map<number | undefined, number>();
  const out: string[] = [];
  for (const s of [...primaries, ...steps.filter((x) => x.variant).sort((a, b) => Number(a.id) - Number(b.id))]) {
    let name: string, thread: boolean;
    if (s.variant) {
      const n = (variantNo.get(s.variant_from_step_id ?? undefined) ?? 1) + 1;
      variantNo.set(s.variant_from_step_id ?? undefined, n);
      name = `email ${orderOf.get(s.variant_from_step_id ?? undefined) ?? s.order ?? '?'} variant ${n}`;
      thread = s.thread_reply ?? threadOf.get(s.variant_from_step_id ?? undefined) ?? false;
    } else {
      name = `email ${s.order ?? '?'}`;
      thread = s.thread_reply === true;
    }
    const subject = String(s.email_subject ?? '');
    const body = String(s.email_body ?? '');
    const bad = (where: string, what: string) => out.push(`${name} ${where}: ${what}`);

    const label = LABEL.exec(subject);
    if (label) bad('subject', `has a "${label[0].trim()}" label`);
    if (SUBJECT_PREFIX.test(subject)) bad('subject', 'starts with "Subject:"');
    if (DOUBLE_RE.test(subject)) bad('subject', 'starts with "Re: Re:"');
    if (!subject.trim() && !thread) bad('subject', 'is empty');
    if (!plain(body).trim()) bad('body', 'is empty');
    const bodyLabel = BODY_LABEL.exec(body);
    if (bodyLabel) bad('body', `has a "${bodyLabel[0].replace(/<[^>]*>/g, '').trim()}" label`);
    if (BODY_SUBJECT.test(body)) bad('body', 'has a "Subject:" line in it');
    for (const [where, text] of [['subject', subject], ['body', plain(body)]] as const) {
      if (DOUBLE_CURLY.test(text)) bad(where, 'has {{ }} (EmailBison variables use single { })');
      const sq = SQUARE_PLACEHOLDER.exec(text);
      if (sq) bad(where, `has an unfilled placeholder "${sq[0]}"`);
      const note = DRAFT_NOTE.exec(text);
      if (note) bad(where, `has a draft note "${note[0]}"`);
      const esc = /\{[^{}\n]*\\[^{}\n]*\}/.exec(text);
      if (esc) bad(where, `has a broken variable "${esc[0]}" (a backslash inside { })`);
      const brace = braceProblem(text);
      if (brace) bad(where, `spintax/variable braces are broken (${brace})`);
    }
  }
  return out;
}
