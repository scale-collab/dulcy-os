// Back from the AI replier settings goes where you came from (Alex 2026-11-30: from Inbox → Replier settings,
// Back went to Clients → Dulcy, then to the screen with all the numbers). Every link that opens the settings
// remembers the page it was on; Back returns there, else to the Inbox.
import { go } from './ui';

export const REPLIER_BACK_KEY = 'hq.replierBack';

/** Open one client's replier settings, remembering this page for Back. */
export function openReplier(wsRec: string) {
  try { sessionStorage.setItem(REPLIER_BACK_KEY, window.location.hash.replace(/^#\/?/, '') || 'inbox'); } catch { /* private mode: Back goes to the Inbox */ }
  go(`clients/${wsRec}/replier`);
}

/** Where Back goes, and its label. Pure apart from reading sessionStorage. */
export function replierBack(): { path: string; label: string } {
  let p = '';
  try { p = sessionStorage.getItem(REPLIER_BACK_KEY) ?? ''; } catch { /* none */ }
  if (!p || /\/replier$/.test(p)) p = 'inbox';
  return { path: p, label: p.startsWith('inbox') ? 'Inbox' : p.startsWith('clients/') ? 'Client' : 'Back' };
}
