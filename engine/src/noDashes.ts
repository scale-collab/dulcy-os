/**
 * No dashes, ever (Alex, 2026-12-11: "I do not want to use any dashes ever... throughout our entire system, not just
 * content"). Every written text an agent makes passes through here: the long dash and the short dash become a comma,
 * a number range "10 to 15" is written out, a spaced " - " between words becomes a comma, and a line that starts with
 * "- " becomes a "• " bullet. Hyphens inside words ("follow-up", "1-page") are not dashes and stay. Pure.
 */
const DASH = /[—–‒―]/;

/**
 * light: only the long and short dash (what agents' structured answers get, because names there use " - " on purpose,
 * e.g. campaign names "Dental - Direct Emails"); full (the default, for stories and posts) also the spaced " - " and
 * "- " bullets.
 */
export function noDashes(text: string, o: { light?: boolean } = {}): string {
  if (typeof text !== 'string' || !text) return text;
  if (!DASH.test(text) && (o.light || !/(^|\n)[ \t]*- |\S[ \t]+-[ \t]+\S/.test(text))) return text;
  if (o.light) {
    return text
      .replace(/(\d)[ \t]*[\u2013\u2014\u2012][ \t]*(\d)/g, '$1 to $2')
      .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[ \t]*[\u2013\u2014][ \t]*(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/g, '$1 to $2')
      .replace(/(^|\n)([ \t]*)[\u2013\u2014][ \t]+/g, '$1$2• ')
      .replace(/[ \t]*[\u2014\u2013\u2012\u2015][ \t]*/g, ', ')
      .replace(/,[ \t]*([,.;:!?])/g, '$1')
      .replace(/(^|\n)([ \t]*),[ \t]*/g, '$1$2')
      .replace(/,[ \t]*(?=\n|$)/g, '');
  }
  let t = text
    // Number ranges: "10–15", "10 - 15", "Mon–Thu".
    .replace(/(\d)[ \t]*[–—‒][ \t]*(\d)/g, '$1 to $2')
    .replace(/(\d)[ \t]+-[ \t]+(\d)/g, '$1 to $2')
    .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[ \t]*[–—][ \t]*(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/g, '$1 to $2')
    // List bullets at the start of a line.
    .replace(/(^|\n)([ \t]*)[-–—][ \t]+/g, '$1$2• ')
    // A dash between words, spaced or not, becomes a comma.
    .replace(/[ \t]*[—–‒―][ \t]*/g, ', ')
    .replace(/(\S)[ \t]+-[ \t]+(?=\S)/g, '$1, ');
  t = t
    .replace(/,[ \t]*([,.;:!?])/g, '$1')
    .replace(/(^|\n)([ \t]*),[ \t]*/g, '$1$2')
    .replace(/,[ \t]*(?=\n|$)/g, '')
    .replace(/(\S)[ \t]{2,}/g, '$1 ');
  return t;
}

/** The same for every string inside an AI answer (objects and arrays, keys kept). Pure. */
export function noDashesDeep<T>(v: T, o: { light?: boolean } = {}): T {
  if (typeof v === 'string') return noDashes(v, o) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => noDashesDeep(x, o)) as unknown as T;
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = noDashesDeep(x, o);
    return out as T;
  }
  return v;
}

/** For text that arrives in pieces (a live answer): only the dash characters, each piece on its own. Pure. */
export const noDashChars = (piece: string) => (DASH.test(piece) ? piece.replace(/[ \t]*[—–‒―][ \t]*/g, ', ') : piece);
