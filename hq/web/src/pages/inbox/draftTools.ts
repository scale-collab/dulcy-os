// Inbox redevelopment (2026-11-28): small pure helpers for the reply editor.
//   - diffWords: what changed between Echo's draft and the text in the box (word by word).
//   - draftHints: plain length / tone hints from Echo's evidence (skills/echo-reply-handling: under 40
//     words books best; two specific times beat a link) and the client's own length setting.
// The real send guard (placeholders) is placeholders.ts + the server; these hints never block.

export type DiffPart = { kind: 'same' | 'add' | 'del'; text: string };

const tokens = (s: string) => String(s ?? '').match(/\s+|[^\s]+/g) ?? [];

/** Word-level diff (longest common subsequence). Long texts fall back to "all replaced". Pure. */
export function diffWords(before: string, after: string): DiffPart[] {
  const a = tokens(before), b = tokens(after);
  if (a.length * b.length > 400_000) return [{ kind: 'del', text: before }, { kind: 'add', text: after }];
  const n = a.length, m = b.length;
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffPart[] = [];
  const push = (kind: DiffPart['kind'], text: string) => { const last = out[out.length - 1]; if (last && last.kind === kind) last.text += text; else out.push({ kind, text }); };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { push('same', a[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { push('del', a[i]); i++; }
    else { push('add', b[j]); j++; }
  }
  while (i < n) push('del', a[i++]);
  while (j < m) push('add', b[j++]);
  return out;
}

export const wordCount = (s: string) => (String(s ?? '').trim().match(/\S+/g) ?? []).length;

const BOOKING = /https?:\/\/[^\s)>\]"']*(?:calendly\.com|cal\.com|hubspot\.com\/meetings|meetings[^\s/]*\.hubspot\.com|leadconnectorhq\.com\/widget\/booking|savvycal\.com|zcal\.co|tidycal\.com|acuityscheduling\.com|youcanbook\.me|calendar\.app\.google|calendar\.google\.com\/calendar\/appointments)/i;
const TIME_RE = /\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+(?:[a-z]{3,9}\.?\s+\d{1,2},?\s+)?(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)/gi;
const FILLER: [RegExp, string][] = [
  [/hope (?:this|you)(?:'re| are)? (?:finds? you )?(?:well|doing well)/i, '"hope this finds you well"'],
  [/just (?:bumping|checking in|following up|circling back)/i, '"just checking in"'],
  [/circling back|touch(?:ing)? base/i, '"circling back"'],
  [/take your time|no pressure at all/i, '"take your time" (ask what they need to think about instead)'],
  [/^\s*dear\b/i, 'a formal "Dear"'],
];

/** The client's length setting → about how many words. */
export function lengthTarget(setting: string): number {
  if (/very brief/i.test(setting)) return 40;
  if (/standard/i.test(setting)) return 100;
  return 60; // Brief, or not set (Echo's brief: usually under 60 words)
}

export interface Hint { tone: 'good' | 'warn'; text: string }
/** Plain hints for the reply in the box. Pure. */
export function draftHints(text: string, o: { length?: string } = {}): Hint[] {
  const t = String(text ?? '');
  if (!t.trim()) return [{ tone: 'warn', text: 'The reply is empty.' }];
  const out: Hint[] = [];
  const words = wordCount(t), target = lengthTarget(o.length ?? '');
  if (words <= 40) out.push({ tone: 'good', text: `${words} words: short replies (under 40) book the most calls.` });
  else if (words <= target) out.push({ tone: 'good', text: `${words} words: inside this client's length (${o.length || 'Brief'}, about ${target}).` });
  else out.push({ tone: 'warn', text: `${words} words: long for this client (${o.length || 'Brief'}, about ${target}). Shorter replies book more calls.` });
  const times = new Set((t.match(TIME_RE) ?? []).map((x) => x.toLowerCase().replace(/\s+/g, ' ')));
  if (BOOKING.test(t)) out.push({ tone: 'warn', text: 'Has a booking link: two specific times book far more calls.' });
  else if (times.size >= 2) out.push({ tone: 'good', text: 'Offers two specific times.' });
  for (const [re, what] of FILLER) if (re.test(t)) { out.push({ tone: 'warn', text: `Sounds like a template: ${what}.` }); break; }
  if ((t.match(/!/g) ?? []).length >= 2) out.push({ tone: 'warn', text: 'More than one "!": Alex writes calm, plain replies.' });
  return out;
}
