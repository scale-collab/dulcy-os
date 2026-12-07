// Campaign review: what the client sees after sending an answer (Alex 2026-12-07: "it should be like a form you
// submit — request changes or approval … a 'thank you for submitting the feedback, you'll receive the edits in
// xyz' like the old Softr message said"). Pure and import-free: engine/test/portalReviewOnce.test.ts loads it as it ships.
//
// The old Softr success text could not be read (Softr's tools do not show a form block's success message) and no
// edit turnaround is defined in rules/RULES.md or engine/GUIDE.md, so the time is UNKNOWN and left out. When Alex
// gives it, set EDIT_TURNAROUND (e.g. 'within 2 business days') and the sentence carries it.
export const EDIT_TURNAROUND = '';

/** How long the portal remembers an answer it just sent (matches the server's 10-minute repeat window). */
export const REMEMBER_MS = 10 * 60_000;

/** The thank-you shown in place of the form. Pure. */
export function reviewThanks(decision: string, turnaround: string = EDIT_TURNAROUND): { title: string; sub: string } {
  if (decision === 'Approve Campaign') return { title: 'Thanks for approving.', sub: "We'll launch your campaign and let you know when it's live." };
  const when = turnaround.trim();
  return { title: 'Thanks for your feedback.', sub: `You'll receive the edits here in your portal${when ? ` ${when}` : ''}, ready for your review.` };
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
