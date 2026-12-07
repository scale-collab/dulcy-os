// Campaign review: what the client sees after sending an answer (Alex 2026-12-07: "it should be like a form you
// submit — request changes or approval … a 'thank you for submitting the feedback, you'll receive the edits in
// xyz' like the old Softr message said"). Pure and import-free: engine/test/portalReviewOnce.test.ts loads it as it ships.
//
// Request changes wording: Alex, 2026-12-07 (48-hour turnaround, logged in rules/RULES.md). The greeting uses the
// signed-in client's first name; without one it says "Hi there".
export const EDIT_TURNAROUND = 'within 48 hours';

/** First word of a person's name, or '' (pure). */
export const firstNameOf = (name: string | undefined | null): string => (name ?? '').trim().split(/\s+/)[0] ?? '';

/** How long the portal remembers an answer it just sent (matches the server's 10-minute repeat window). */
export const REMEMBER_MS = 10 * 60_000;

/** The thank-you shown in place of the form. Pure. */
export function reviewThanks(decision: string, name: string = ''): { title: string; sub: string } {
  if (decision === 'Approve Campaign') return { title: 'Thanks for approving.', sub: "We'll launch your campaign and let you know when it's live." };
  const hi = firstNameOf(name) || 'there';
  return {
    title: 'Thanks for your feedback.',
    sub: `Hi ${hi}, we'll make the requested changes and submit a new version ${EDIT_TURNAROUND} for you to review. Our team will implement your feedback, revise the campaign, and you'll receive another review notification in Slack. Thank you!`,
  };
}

/** One send at a time: a second tap while the first is still sending does nothing. */
export function submitGate() {
  let busy = false;
  return {
    start(): boolean { if (busy) return false; busy = true; return true; },
    end(): void { busy = false; },
    get busy(): boolean { return busy; },
  };
}

/** The answer remembered for a campaign (session storage), if it is still recent. Pure. */
export function recentAnswer(raw: string | null, now: number): string {
  if (!raw) return '';
  try {
    const x = JSON.parse(raw) as { decision?: unknown; at?: unknown };
    if (typeof x?.decision !== 'string' || typeof x?.at !== 'number') return '';
    return now - x.at >= 0 && now - x.at < REMEMBER_MS ? x.decision : '';
  } catch { return ''; }
}
export const answerKey = (campaignKey: string) => `portal.review.${campaignKey}`;
