// Old Softr portal links keep working (Alex, 2026-11-30). The Airtable automation "Send Campaign for
// Client Approval" (and old emails, Slack posts, bookmarks) link to Softr pages such as
//   https://portal.dulcy.io/campaign-calendar?modal=%2Fcampaign-overview%3FrecordId%3Drec...&modalSize=L
// On the new portal, softrRoute() turns that path + query into the portal's own route:
//   a campaign page with a valid Campaigns record ID → "campaign-rec/<rec>" (the page then opens that
//   campaign's review under its opaque key, the same key the server uses: sha256("portal:" + rec));
//   any other old Softr page → its portal route (pipeline, billing, ...) or Home.
// The server still decides what the client may see: a campaign of another client just says "not in your portal".
// THIS FILE has an identical copy in hq/web/src/portal/softrLinks.ts (the copy the browser runs). Keep the two identical.
const REC = /^rec[A-Za-z0-9]{14}$/;
const CAMPAIGN_PAGES = new Set(['campaign-calendar', 'campaign-overview', 'campaign-details', 'campaign-review', 'campaigns', 'campaign']);
/** Softr page → portal route (the portal app also understands these older words itself). */
const PAGES: Record<string, string> = {
  home: 'home', 'performance-analytics': 'email', 'email-analytics': 'email', 'linkedin-analytics': 'linkedin', 'ai-employee': 'ai-caller', mail: 'mail',
  'tasks-requested': 'tasks', tasks: 'tasks', 'our-previous-meetings': 'our-meetings', 'schedule-meeting': 'schedule',
  pipeline: 'pipeline', 'lead-details-full': 'pipeline', 'call-feedback': 'feedback', 'call-feedback-form': 'feedback', 'close-a-deal': 'pipeline',
  'onboarding-form': 'onboarding', 'implementation-pathway': 'pathway', documents: 'documents', 'documents-info': 'documents', logins: 'access',
  billing: 'billing', notifications: 'notifications', 'account-settings': 'account', 'partnership-information': 'account', 'dulcy-esp-portal': 'account',
  // The Close "Dulcy Client Portal Sign Up" email links https://portal.dulcy.io/sign-up (the Softr page): it opens Sign up (2026-12-01).
  'sign-up': 'signup', signup: 'signup', 'sign-in': 'login', login: 'login', 'forgot-password': 'forgot',
};

/** The Campaigns record ID an old link points at (directly, or inside Softr's "modal" parameter), or ''. Pure. */
export function softrRecordId(search: string): string {
  const q = new URLSearchParams(search);
  const direct = q.get('recordId') ?? '';
  if (REC.test(direct)) return direct;
  const modal = q.get('modal') ?? '';
  const i = modal.indexOf('?');
  const inner = i >= 0 ? new URLSearchParams(modal.slice(i + 1)).get('recordId') ?? '' : '';
  return REC.test(inner) ? inner : '';
}

/**
 * The portal route for an old Softr link (pathname + query), or null when the path is not one (the
 * portal root, or the hq.dulcy.io/portal preview). Pure.
 */
export function softrRoute(pathname: string, search: string): string | null {
  const p = String(pathname ?? '').replace(/\/+$/, '');
  if (!p || /^\/(?:hq\/)?portal(?:\.html)?$/.test(p)) return null;
  const page = p.split('/').filter(Boolean)[0]?.toLowerCase() ?? '';
  if (!/^[a-z0-9-]{1,40}$/.test(page)) return 'home';
  const rec = softrRecordId(search);
  if (CAMPAIGN_PAGES.has(page) || /campaign/.test(page)) return rec ? `campaign-rec/${rec}` : 'home';
  return PAGES[page] ?? 'home';
}
