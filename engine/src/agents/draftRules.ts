// Echo's reply rules, checked in code after every draft (Josh's 2026-12-01 walkthrough: a 60-word draft with a booking
// link instead of two times; RULES 2026-11-25 "Booking asks: two specific times", the Twenty West plan):
//   (Short replies stay a style rule in the prompt; Alex 2026-12-01: no hard word count.)
//   • a reply that asks for a call offers the two calendar times when the client's calendar gave two;
//   • no booking link, unless the client's replier settings allow one (a Calendar Link and links not switched off) AND
//     it is the last resort: no two open times could be read, or the prospect asked for a link.
// Pure. The draft stage (sean.ts) asks Claude once more with the problems; what is still wrong waits for a person.

/** Booking links in a draft (a calendar link instead of two times, RULES 2026-11-25). Pure. */
const BOOKING_RE = /https?:\/\/[^\s)>\]"']*(?:calendly\.com|cal\.com|hubspot\.com\/meetings|meetings[^\s/]*\.hubspot\.com|leadconnectorhq\.com\/widget\/booking|savvycal\.com|zcal\.co|tidycal\.com|acuityscheduling\.com|youcanbook\.me|calendar\.app\.google|calendar\.google\.com\/calendar\/appointments)[^\s)>\]"']*/gi;
export function bookingLinks(draft: string, savedLink = ''): string[] {
  const found = new Set((String(draft ?? '').match(BOOKING_RE) ?? []).map((u) => u.replace(/[.,;:!?]+$/, '')));
  const link = savedLink.trim().replace(/\/+$/, '');
  if (link && /^https?:\/\//.test(link) && String(draft ?? '').includes(link)) found.add(link);
  return [...found];
}

/** Specific times written in a draft: "Tue, Dec 1 at 2:00 PM", "Wed 10am", "Thursday at 3:30pm ET". */
// The client's custom format joins with "@", "at" or "-" ("Wed, 12/2 @ 2:30pm est", replier Calendar Settings, 2026-12-01).
const TIME_RE = /\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+(?:[a-z]{3,9}\.?\s+\d{1,2},?\s+|\d{1,2}\/\d{1,2},?\s+)?(?:(?:at|@|-|–)\s*)?\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)/gi;

/** How many distinct specific times a draft offers (the calendar's own times count first). Pure. */
export function timesInDraft(draft: string, offered: string[] = []): number {
  const text = String(draft ?? '');
  const lower = text.toLowerCase().replace(/\s+/g, ' ');
  const hits = new Set<string>();
  for (const t of offered) {
    const core = String(t).toLowerCase().replace(/\s+(?:e[sd]t|c[sd]t|m[sd]t|p[sd]t|et|ct|mt|pt|utc|gmt|gmt[+-]\d+)$/, '').replace(/\s+/g, ' ').trim();
    if (core && lower.includes(core)) hits.add(core);
  }
  // A calendar time already counted is not counted again from the pattern.
  for (const m of text.match(TIME_RE) ?? []) { const k = m.toLowerCase().replace(/\s+/g, ' '); if (![...hits].some((h) => k.includes(h) || h.includes(k))) hits.add(k); }
  return hits.size;
}

/** Reply types that move to a call (Echo drafts these for every client). */
const CALL_INTENTS = ['Interested', 'Info Request', 'Meeting Request', 'Cost Objection', 'Process Objection'];
/** The draft asks for a call or a meeting. Pure. */
export const asksForCall = (draft: string) => /\b(?:call|chat|meet|meeting|talk|zoom|hop on|speak|walk you through|demo)\b/i.test(draft);
/** The prospect asked for a booking link themselves (then a link is fine). Pure. */
export const askedForLink = (prospect: string) => /\b(?:booking|calendar|calendly|scheduling|meeting)\s+link\b|\blink to (?:book|your calendar|schedule)\b|\bbooking page\b|\bsend (?:me )?(?:a|your) (?:link|calendar)\b/i.test(String(prospect ?? '').split(/\nOn\s[^\n]+wrote:/)[0]);

export interface DraftRuleInput {
  draft: string; intent: string;
  /** The two (or fewer) times the client's calendar gave for this prospect. */
  times: string[];
  /** The client's booking link ('' = none or links switched off in the replier settings). */
  link: string;
  /** What the prospect wrote last. */
  prospect: string;
}
/** What breaks the rules ([] = fine). Pure. */
export function draftProblems(x: DraftRuleInput): string[] {
  const out: string[] = [];
  const draft = String(x.draft ?? '').trim();
  if (!draft) return out;
  const links = bookingLinks(draft, x.link);
  const twoTimes = x.times.length >= 2;
  const theyAsked = askedForLink(x.prospect);
  if (links.length) {
    if (!x.link && !theyAsked) out.push('a booking link this client does not allow: offer two specific times instead');
    else if (twoTimes && !theyAsked) out.push(`a booking link while two times are open (${x.times.slice(0, 2).join(' or ')}): offer those instead`);
  }
  if (twoTimes && CALL_INTENTS.includes(x.intent) && asksForCall(draft) && timesInDraft(draft, x.times) < 2 && !(links.length && theyAsked)) {
    out.push(`not the two specific times (${x.times.slice(0, 2).join(' or ')})`);
  }
  const canned = cannedPhrase(draft);
  if (canned) out.push(`a canned follow-up phrase ("${canned}"): open with the real reason to reply instead`);
  return out;
}

/** Echo never writes "just following up", "checking in", "circling back", "bumping this", "touching base" (Alex 2026-12-02). Pure. */
const CANNED = /\b(?:just\s+)?following\s+up\b|\bjust\s+(?:wanted\s+to\s+)?follow(?:ing)?\s+up\b|\b(?:just\s+)?checking\s+in\b|\bcircling\s+back\b|\bbump(?:ing)?\s+this\b|\btouching\s+base\b|\bfloating\s+this\b/i;
export function cannedPhrase(draft: string): string {
  const body = String(draft ?? '').split(/\nOn\s[^\n]+wrote:/)[0];
  return CANNED.exec(body)?.[0] ?? '';
}

/** The one follow-up instruction to Claude when the first draft broke the rules. */
export function rulesFixInstruction(draft: string, problems: string[], x: Pick<DraftRuleInput, 'times'>): string {
  return `\nYour draft breaks Echo's reply rules: ${problems.join('; ')}. Write it again, short, ${x.times.length >= 2 ? `offer exactly these two times, written as given: ${x.times.slice(0, 2).join(' or ')}; no booking link` : 'no booking link unless it is the approved one and no times are given'}. Never "just following up", "checking in", "circling back" or "bumping this": open with the real reason. Put a blank line between the greeting, each paragraph and the sign-off. Keep the same action, intent and meaning; invent nothing.\nDraft to fix:\n${String(draft ?? '').slice(0, 3000)}`;
}
