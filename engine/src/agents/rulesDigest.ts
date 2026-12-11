// The standing rules each agent reads (Alex 2026-12-11, the spending review): rules/RULES.md is ~290k characters
// (~72k tokens) and growing. Echo, Scribe and Atlas each loaded ALL of it into every job's cached prompt, so every
// rule change made all three pay to write it again; HQ chat loaded only the FIRST 60k characters, so agents missed
// every rule written after about 2026-11-26 (Ledger raised a false Opus alarm from a 12-10 rule it never saw).
// Now each agent reads one digest: the always-on sections, the sections whose heading is about that agent's work
// plus every rule from the last 7 days, then the newest other sections until the size cap. Newest rules are kept first when the cap is reached (newest
// wins on conflict). Output keeps the file's order. Pure apart from reading the file.
import { readKnowledge } from './knowledge.js';

export const RULES_FILE = 'rules/RULES.md';

/** Sections every agent always reads (heading match). */
const ALWAYS = /how to read these rules|safety and approval|how to work with alex|talk like alex|how agents report to alex|never invent|no "airtable" and no person names/i;

/** The headings that are about each agent's work (heading match only: bodies mention everything). */
export const RULE_TOPICS: Record<string, RegExp> = {
  Ada: /\bada\b|brief|morning|org chart|every agent|agents? (watch|do|work|report)|decision|card|task|to-?do|hq\b|deploy|chat/i,
  Atlas: /atlas|scout|campaign|list|lead|launch|bounce|workspace|\btam\b|ladder|discolike|verif|client|onboard|inbox|domain|sender|generic|copy stage|approval|portal|kpi|health/i,
  Scout: /scout|list|lead|\btam\b|ladder|discolike|leadmagic|millionverifier|verif|filter|icp|lookalike|enrich|generic|company name|phone/i,
  Scribe: /scribe|copy|subject|spintax|proof|offer|opener|variant|cta|cold email|email 1|personali|follow-?up|forge|phrase/i,
  Echo: /echo|sean|repl(y|ies|ier)|inbox|josh|booking|book|meeting|calendar|out of office|prospect|follow-?up|no-?show|gmail|draft/i,
  Riley: /riley|n8n|make\b|automation|airtable|fix|deploy|webhook|script|engine|code|server|system/i,
  Cole: /cole|sales|close\b|closing|call|contract|pipeline|no-?show|funnel|meeting/i,
  Ledger: /ledger|xero|invoice|payroll|money|revenue|cost|spend|financ|wise|mercury|bill|reconcil|purchase|price|pricing|credit/i,
  Sienna: /sienna|content|video|clip|youtube|script|post|social|thumbnail|opus|frame\.?io|newsletter|idea/i,
};

interface Section { at: number; heading: string; text: string }
/** Rules this new (days before the newest rule's date) every agent reads, whatever they are about. */
export const RECENT_DAYS = 7;

/** RULES.md → its sections (## or ### headings), the text before the first one as section 0. Pure. */
export function ruleSections(text: string): Section[] {
  const lines = text.split('\n');
  const starts = lines.map((l, i) => (/^#{2,3} /.test(l) ? i : -1)).filter((i) => i >= 0);
  const out: Section[] = [];
  const head = lines.slice(0, starts[0] ?? lines.length).join('\n');
  if (head.trim()) out.push({ at: 0, heading: '', text: head });
  starts.forEach((s, n) => out.push({ at: s, heading: lines[s], text: lines.slice(s, starts[n + 1] ?? lines.length).join('\n') }));
  return out;
}

/**
 * The digest for one agent (Ada, Atlas, Scribe, Echo, ...), at most `cap` characters. Pure.
 * Order of choice: the preamble and ALWAYS sections, then the agent's topic sections and the last week's rules
 * newest first, then any other
 * section newest first, while it fits. The kept sections come back in the file's order.
 */
export function rulesDigestOf(text: string, agent: string, cap: number): string {
  const secs = ruleSections(text);
  if (text.length <= cap) return text;
  const topic = RULE_TOPICS[agent] ?? new RegExp(agent.replace(/[^a-z]/gi, ''), 'i');
  // Rules from the last RECENT_DAYS (by the date in the heading) count as the agent's own: newest wins on conflict.
  const dateOf = (h: string) => { const m = /(\d{4}-\d{2}-\d{2})/.exec(h); return m ? Date.parse(m[1]) : 0; };
  const newest = Math.max(0, ...secs.map((s) => dateOf(s.heading)));
  const recent = (s: Section) => newest > 0 && dateOf(s.heading) >= newest - RECENT_DAYS * 86_400_000;
  const tier = (s: Section) => (!s.heading || ALWAYS.test(s.heading) ? 0 : topic.test(s.heading) || recent(s) ? 1 : 2);
  const order = [...secs].sort((a, b) => tier(a) - tier(b) || b.at - a.at);
  const keep = new Set<Section>();
  let size = 0;
  for (const s of order) {
    if (size + s.text.length + 1 > cap) continue;
    keep.add(s); size += s.text.length + 1;
  }
  const kept = secs.filter((s) => keep.has(s));
  const left = secs.length - kept.length;
  return `${kept.map((s) => s.text).join('\n')}${left ? `\n\n(${left} older rule sections about other work are not shown here; they live in rules/RULES.md.)` : ''}`;
}

/** The digest read from the repo. Default cap 80k characters (~20k tokens, about a quarter of the whole file). */
export function rulesFor(knowledgeDir: string, agent: string, cap = 80_000): string {
  return rulesDigestOf(readKnowledge(knowledgeDir, RULES_FILE), agent, cap);
}
