// Every text the engine sends reads cleanly on a phone (Alex 2026-12-01: "this goes for any text"): a short first line
// saying who / what, a blank line, one item per line with "• ", a blank line, then the link. No run-on sentences, no
// dangling "and" / "-", a long list capped with "+N more in HQ". Links point to the new apps only: HQ (hq.dulcy.io/#/…)
// and the client portal (portal.dulcy.io/#/…), never an old Softr page. Pure; used by urgentCalls.ts (Alex's texts)
// and portalSms.ts (client notification texts).

/** Old Softr page paths that must never appear in a link we text (the portal replaced them, 2026-11-30). */
export const SOFTR_PATHS = /\/(campaign-calendar|campaign-overview|campaign-details|campaign-review|performance-analytics|email-analytics|mail-analytics|lead-details(-full)?|tasks-requested|our-previous-meetings|schedule-meeting|call-feedback(-form)?|close-a-deal|onboarding-form|implementation-pathway|documents-info|partnership-information|dulcy-esp-portal|pipeline)(\/|\?|#|$)/i;
/** A link we may text: https, on one of the new apps' hash routes, no Softr page. Pure. */
export const linkOk = (link: string) => /^https:\/\/[^\s/]+\/#\/[^\s]*$/.test(link) && !SOFTR_PATHS.test(link);

const DANGLING = /(?:^|[\s,;:–—-]+)(?:and|or|but|&)$|[\s,;:–—-]+$/i;
/** After a cut, a last little word dangles too ("… sent to the"). */
const DANGLING_CUT = /\s+(?:with|to|of|the|a|an|for|at|in|on|from|by|is|are|was)$/i;
/** One item: one line, no control characters, at most `max` characters (cut at a word), no dangling "and" or "-". Pure. */
export function textLine(x: unknown, max = 160): string {
  let t = String(x ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/^\s*[•*-]\s+/, '').replace(/\s+/g, ' ').trim();
  const cut = t.length > max;
  if (cut) t = t.slice(0, max).replace(/\s+\S*$/, '');
  for (let i = 0; i < 4; i++) t = t.replace(DANGLING, '').replace(cut ? DANGLING_CUT : /$^/, '').trim();
  return t.replace(/[.;,]+$/, '').trim();
}

export interface PhoneText {
  /** First line: who / what ("Atlas: 1 campaign auto-paused for bounces over 4%:"). */
  head: string;
  /** One per line, each shown with "• ". */
  items: string[];
  link: string;
  /** "Details in HQ" (Alex) or "Open" (clients). */
  linkLabel: string;
  /** The words after "+N" when the list is cut ("more in HQ", "more in your portal"). */
  more?: string;
  /** A last line (the client's first text: "Reply STOP to opt out"). */
  footer?: string;
  /** The longest text; items that do not fit are counted in "+N more …". */
  max?: number;
}
/** The text. Pure. */
export function phoneText(o: PhoneText): string {
  // "Atlas: 1 campaign auto-paused …:" keeps its colon (a list follows); "Echo: Ready to sign" stays as it is.
  const head = textLine(o.head, 120) + (/:\s*$/.test(o.head) && o.items.length ? ':' : '');
  const items = o.items.map((i) => textLine(i, 200)).filter(Boolean);
  const max = o.max ?? 1500;
  const build = (k: number) => [head, '', ...items.slice(0, k).map((i) => `• ${i}`), ...(k < items.length ? [`+${items.length - k} ${o.more ?? 'more in HQ'}`] : []),
    '', `${o.linkLabel}: ${o.link}`, ...(o.footer ? [o.footer] : [])].join('\n').replace(/\n{3,}/g, '\n\n');
  let best = 0;
  for (let k = 1; k <= items.length; k++) if (build(k).length <= max) best = k;
  return build(best);
}
