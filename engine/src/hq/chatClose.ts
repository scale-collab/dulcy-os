// HQ chat: read Close (Dulcy's own CRM) from chat, READ-ONLY (Alex 2026-11-30: "If I need to look up anything live,
// decisions, tasks, client messages ... Cole should be able to read my email"). close_lookup finds leads by words or
// an email, and with lead_id gives the lead (contacts, opportunities) and its recent emails, SMS, calls, notes and
// meetings, newest first. For Ada, Cole, Echo and Atlas. Members see no deal values (money is the owner's).
// Sending an email through Close is NOT here: it is a draft card (chatSend.ts) that only Alex's tap sends.
import type { Config } from '../config.js';
import { createCloseClient, type CloseClient, type CloseOpportunity } from '../providers/close.js';
import { redactText } from './chatEngine.js';
import { splitQuoted } from './thread.js';

/** Every agent reads Close (Alex 2026-12-02: full access; members still never see deal values). */
export const CLOSE_AGENTS: string[] = ['Ada', 'Atlas', 'Scribe', 'Scout', 'Echo', 'Riley', 'Cole', 'Ledger', 'Sienna'];

let closeFetch: typeof fetch | undefined;
export function _setChatCloseFetch(f: typeof fetch | undefined): void { closeFetch = f; }
export function chatClose(cfg: Pick<Config, 'closeApiKey'>): CloseClient {
  const c = createCloseClient(cfg.closeApiKey, closeFetch ?? fetch);
  if (!c) throw new Error('Close is not connected on this server (CLOSE_API_KEY)');
  return c;
}

/** An activity's text for the chat: an email's own words whole (the quoted earlier emails left out), anything else up to 4,000. */
function closeText(a: { type: string; text: string }): string {
  if (/email/i.test(a.type)) { const { body, quoted } = splitQuoted(String(a.text ?? '')); return redactText(body || quoted, 4000); }
  return redactText(a.text, 4000);
}

const opp = (o: CloseOpportunity, money: boolean) => ({
  id: o.id, status: o.status, status_type: o.statusType, contact: o.contactName, owner: o.userName, created: o.created, updated: o.updated, won: o.won || null, note: redactText(o.note, 400),
  ...(money ? { value: o.value, value_period: o.valuePeriod, confidence: o.confidence } : {}),
});

export async function closeLookup(cfg: Pick<Config, 'closeApiKey'>, who: { owner: boolean }, input: { search?: unknown; email?: unknown; lead_id?: unknown; activities?: unknown }) {
  const close = chatClose(cfg);
  const leadId = String(input.lead_id ?? '').trim();
  if (leadId) {
    if (!/^lead_[A-Za-z0-9]+$/.test(leadId)) throw new Error('lead_id looks like lead_…');
    const d = await close.leadDetail(leadId);
    if (!d) throw new Error(`no Close lead ${leadId}`);
    const n = Math.min(50, Math.max(1, Number(input.activities) || 20));
    const acts = await close.activities(leadId, n);
    return {
      source: 'Close (live)', note: `${d.name}: ${acts.length} activities`,
      data: {
        lead: { id: d.id, name: d.name, url: d.url, contacts: d.contacts, custom: Object.fromEntries(Object.entries(d.custom).map(([k, v]) => [k, redactText(v, 300)])) },
        opportunities: d.opportunities.map((o) => opp(o, who.owner)),
        activities: acts.map((a) => ({ type: a.type, at: a.at, direction: a.direction || null, subject: a.subject || null, text: closeText(a), status: a.status || null, disposition: a.disposition || null, duration_sec: a.durationSec, by: a.userName || null, starts: a.startsAt ?? null })),
      },
    };
  }
  const email = String(input.email ?? '').trim();
  if (email) {
    const leads = await close.leadsByEmail(email);
    return { source: 'Close (live)', note: `${leads.length} leads`, data: { leads: leads.map((l) => ({ id: l.id, name: l.name, emails: l.emails })), hint: 'close_lookup with lead_id for the conversation' } };
  }
  const q = String(input.search ?? '').trim();
  if (!q) throw new Error('give search (company, person or words), email, or lead_id');
  if (!close.searchLeads) throw new Error('Close search is not available');
  const leads = await close.searchLeads(q, 10);
  return { source: 'Close (live)', note: `${leads.length} leads`, data: { leads, hint: 'close_lookup with lead_id for the emails, SMS, calls and notes' } };
}

export const CLOSE_LOOKUP_TOOL = {
  name: 'close_lookup',
  description: "Read Close (Dulcy's own CRM) live, read-only: find leads by words (company, person, email) or an exact email; with lead_id get the lead's contacts, opportunities and its recent emails, SMS, calls, notes and meetings (newest first) — the real prospect / client conversation.",
  input_schema: { type: 'object', properties: { search: { type: 'string' }, email: { type: 'string' }, lead_id: { type: 'string', description: 'lead_… from a search' }, activities: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false },
} as const;
