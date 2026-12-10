// EmailBison client: the same endpoints the old n8n builder and top-up used (proven calls).
// Error rules:
//  - Writes (create, upload, attach): a clear "not accepted" (4xx) is a PermanentError with
//    EmailBison's own message kept (the old builder lost it, e.g. "422 [line 24]").
//    A timeout, network drop or 5xx is a plain Error: the outcome is unknown, so the
//    receipt stays 'pending' and the stage reconciles before trying again.
//  - Reads: timeouts, 429 and 5xx are retryable.
// Emails inside EmailBison messages are masked before they reach logs or Airtable.
// Workspaces: the engine NEVER calls EmailBison's switch-workspace endpoint (Alex 2026-12-01). A switch moves the admin
// user's current workspace, so Alex was kicked out of the workspace he was viewing in send.dulcy.io. Every workspace is
// read and written with its OWN key (EMAILBISON_KEY_WS<ID>, written by `cli.js bison-keys-sync`), which can only answer
// for its own workspace. A workspace with no own key is not reached at all: bisonForTeam / bisonFor throw a clear
// PermanentError (noOwnKeyError). Listing workspaces (GET /api/workspaces) with the admin key is fine: it does not switch.
// Keys never appear in errors or logs: EmailBison's answer text is cleaned of the key before it is quoted.
import { NeedsReviewError, PermanentError, RetryableError } from '../errors.js';
import { createAirtableClient } from './airtable.js';

export interface BisonOptions {
  apiKey?: string; baseUrl: string; timeoutMs?: number; fetchImpl?: typeof fetch; teamId?: number;
  /** With no apiKey: fetch the workspace's own key on the first call (the Airtable fallback, cached in memory). */
  keyLoader?: () => Promise<string | undefined>;
  /** The key is the workspace's own key (EMAILBISON_KEY_WS<teamId>); teamId only names the workspace. Required with teamId. */
  ownKey?: boolean;
}
/** The one error for a workspace the engine cannot reach without switching (2026-12-01: no switching, ever). */
export const noOwnKeyError = (teamId: number | string | undefined) =>
  new PermanentError(`no own EmailBison key for workspace ${teamId ?? '(unknown)'} on the server: run bison-keys-sync`);
const WRONG_WORKSPACE = /switch to the workspace|this action is unauthorized/i;

export interface BisonCampaign { id: number; name: string; status?: string; created_at?: string }
export interface BisonStep { id: number; order: number; email_subject?: string; email_body?: string; thread_reply?: boolean; variant?: boolean; variant_from_step_id?: number | null }
export interface BisonLeadList { id: number; name?: string; status?: string; leads_processed?: number; leads_succeeded?: number; leads_failed?: number; error_messages?: unknown }
export interface BisonSender { id: string; status: string; email?: string }

const maskEmails = (s: string) => s.replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1***@$2');
const short = (s: string) => maskEmails(s.replace(/\s+/g, ' ')).slice(0, 300);

export function createBisonClient(o: BisonOptions) {
  const f = o.fetchImpl ?? fetch;
  const timeoutMs = o.timeoutMs ?? 60_000;
  const base = o.baseUrl.replace(/\/+$/, '');
  let key = o.apiKey;
  async function auth() {
    if (!key && o.keyLoader) key = await o.keyLoader();
    if (!key) throw o.teamId ? noOwnKeyError(o.teamId) : new PermanentError('no EmailBison API key on the server for this workspace');
    return { authorization: `Bearer ${key}`, accept: 'application/json' };
  }
  // EmailBison's answer is quoted in errors: never with the key in it.
  const clip = (text: string) => short(key && key.length >= 6 ? text.split(key).join('[key]') : text);
  // No switch-workspace call exists in this client (2026-12-01). A workspace ID without its own key cannot be reached.
  if (o.teamId && !o.ownKey) throw noOwnKeyError(o.teamId);

  async function call(method: string, path: string, body?: unknown, opts: { write: boolean; form?: FormData; timeoutMs?: number } = { write: false }) {
    const headers: Record<string, string> = await auth();
    let payload: BodyInit | undefined;
    if (opts.form) payload = opts.form;
    else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    let res: Response;
    try {
      res = await f(`${base}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(opts.timeoutMs ?? timeoutMs) });
    } catch (e) {
      if (e instanceof PermanentError) throw e;
      if (opts.write) throw new Error(`EmailBison ${method} ${path}: network error or timeout; outcome unknown`);
      throw new RetryableError(`EmailBison ${method} ${path}: network error or timeout`);
    }
    const text = await res.text();
    if (res.status === 429) throw new RetryableError(`EmailBison ${method} ${path}: rate limited (HTTP 429)`);
    if (res.status >= 500) {
      if (opts.write) throw new Error(`EmailBison ${method} ${path}: HTTP ${res.status}; outcome unknown`);
      throw new RetryableError(`EmailBison ${method} ${path}: HTTP ${res.status}`);
    }
    // The workspace's own key cannot be moved by anyone: "switch to the workspace" means the record is in another workspace.
    if (res.status === 403 && o.ownKey && WRONG_WORKSPACE.test(text)) throw new PermanentError(`EmailBison ${method} ${path}: not in workspace ${o.teamId} (refused for that workspace's own key)`);
    // A key with no workspace set (only used for GET /api/workspaces) answering "wrong workspace": refused, never switched.
    if (res.status === 403 && WRONG_WORKSPACE.test(text)) throw new PermanentError(`EmailBison ${method} ${path}: refused for this key's workspace (the engine never switches workspaces)`);
    if (!res.ok) throw new PermanentError(`EmailBison ${method} ${path} refused: HTTP ${res.status} ${clip(text)}`);
    try { return text ? JSON.parse(text) : {}; } catch {
      if (opts.write) throw new Error(`EmailBison ${method} ${path}: answer was not JSON; outcome unknown`);
      throw new RetryableError(`EmailBison ${method} ${path}: answer was not JSON`);
    }
  }
  const unwrapList = (r: any): any[] => (Array.isArray(r?.data) ? r.data : Array.isArray(r) ? r : []);

  async function pages<T>(path: string, maxPages = 200): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const r = await call('GET', `${path}${sep}page=${page}`);
      out.push(...unwrapList(r));
      const last = Number(r?.meta?.last_page ?? 0);
      if (!(last > page || r?.links?.next)) return out;
    }
    throw new PermanentError(`EmailBison ${path}: more than ${maxPages} pages`);
  }

  return {
    /**
     * Any EmailBison API call in THIS workspace (Alex 2026-12-02: agents work like employees with full access). GET is a
     * read (the chat's emailbison_get); anything else is a write and only runs from an approved "Run Change" card
     * (agents/runChange.ts). Never the switch-workspace endpoint. The path must start with /api/.
     */
    async raw(method: string, path: string, body?: unknown): Promise<any> {
      const m = String(method).toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) throw new PermanentError(`EmailBison: method ${method} is not allowed`);
      if (!/^\/api\/[A-Za-z0-9_\-./?=&%,:]+$/.test(path) || path.includes('..')) throw new PermanentError(`EmailBison: path must start with /api/ and be a plain API path (got ${String(path).slice(0, 80)})`);
      if (/switch-workspace|\/api\/users\/|api-tokens|\/tokens?\b/i.test(path)) throw new PermanentError('EmailBison: workspace switching, users and API tokens are never called');
      return call(m, path, m === 'GET' ? undefined : body, { write: m !== 'GET' });
    },
    /** How this client reaches its workspace: 'own' (the workspace's own key) or 'key' (a key with no workspace set, e.g. for listing workspaces). Never the key itself. There is no switching mode. */
    keyMode: (o.ownKey ? 'own' : 'key') as 'own' | 'key',
    /**
     * Confirm a campaign is in our workspace. Uses the workspace's own campaign list: some single
     * reads answer for campaigns in other workspaces, the list does not.
     */
    /** Is this campaign in our workspace's campaign list (false once it is deleted)? */
    async hasCampaign(id: number): Promise<boolean> {
      return (await pages<any>('/api/campaigns')).some((c) => Number(c.id) === id);
    },
    async confirmCampaignHere(id: number): Promise<void> {
      const here = (await pages<any>('/api/campaigns')).some((c) => Number(c.id) === id);
      if (!here) throw new NeedsReviewError(`campaign ${id} is not in workspace ${o.teamId ?? '(no workspace set)'}; it was created while the key pointed at another workspace. Find it with: cli.js whereis ${id} <workspace IDs>`);
    },
    async findCampaignsByName(name: string): Promise<BisonCampaign[]> {
      const all = await pages<BisonCampaign>('/api/campaigns');
      return all.filter((c) => String(c.name).trim() === name.trim()).map((c) => ({ ...c, id: Number(c.id) }));
    },
    /** One campaign with its settings (max emails/new leads per day, plain text, tracking). */
    /** Reply in an existing thread (reply_all picks our sender and the prospect). Returns the new reply's ID. */
    async sendReply(replyId: number, message: string): Promise<{ id: number }> {
      const r = await call('POST', `/api/replies/${replyId}/reply`, { message, reply_all: true, inject_previous_email_body: true, content_type: 'text' }, { write: true });
      return { id: Number(r?.data?.reply?.id ?? 0) };
    },
    /** The reply with every older and newer message of its thread. */
    async conversationThread(replyId: number): Promise<{ current_reply: any; newer_messages: any[]; older_messages: any[] }> {
      const r = await call('GET', `/api/replies/${replyId}/conversation-thread`);
      return { current_reply: r?.data?.current_reply ?? null, newer_messages: r?.data?.newer_messages ?? [], older_messages: r?.data?.older_messages ?? [] };
    },
    /** Free: one lead by its email (custom_variables [{name, value}] and its fields), or null when EmailBison has none. */
    async leadByEmail(email: string): Promise<Record<string, any> | null> {
      try { const r = await call('GET', `/api/leads/${encodeURIComponent(email.trim().toLowerCase())}`); return (r?.data && typeof r.data === 'object' ? r.data : r) ?? null; }
      catch (e) { if (e instanceof PermanentError && /HTTP 404\b/.test(e.message)) return null; throw e; }
    },
    async senderEmail(id: number): Promise<{ id: number; email: string }> {
      const r = await call('GET', `/api/sender-emails/${id}`);
      return { id: Number(r?.data?.id ?? 0), email: String(r?.data?.email ?? r?.data?.email_address ?? '').toLowerCase() };
    },
    /** Reply to the prospect only (the same body the Airtable "Send Email" button sends): one To, explicit CC/BCC. */
    async replyTo(replyId: number, p: { html: string; senderEmailId: number; to: { name: string; email: string }; cc: string[]; bcc: string[] }): Promise<{ id: number; folder: string }> {
      const r = await call('POST', `/api/replies/${replyId}/reply`, {
        inject_previous_email_body: true, message: p.html, sender_email_id: p.senderEmailId, content_type: 'html', reply_all: false,
        to_emails: [{ name: p.to.name, email_address: p.to.email }],
        cc_emails: p.cc.map((e) => ({ name: '', email_address: e })), bcc_emails: p.bcc.map((e) => ({ name: '', email_address: e })),
      }, { write: true });
      const reply = r?.data?.reply ?? {};
      return { id: Number(reply.id ?? 0), folder: String(reply.folder ?? reply.status ?? '').toLowerCase() };
    },
    async getCampaign(id: number): Promise<Record<string, any>> {
      const r = await call('GET', `/api/campaigns/${id}`);
      return r?.data ?? r ?? {};
    },
    /** Every workspace (team) this key can reach: [{id, name}] (live 2026-11-24: the Dulcy key reaches all 35). */
    async listWorkspaces(): Promise<{ id: number; name: string }[]> {
      const r = await call('GET', '/api/workspaces');
      const rows = Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : [];
      return rows.map((w: any) => ({ id: Number(w.id), name: String(w.name ?? '') })).filter((w: { id: number }) => Number.isSafeInteger(w.id) && w.id > 0);
    },
    /** Every campaign in the workspace with EmailBison's own stats (same list the daily sync reads). */
    async listCampaigns(): Promise<any[]> {
      return pages<any>('/api/campaigns');
    },
    pauseCampaign: (id: number) => call('PATCH', `/api/campaigns/${id}/pause`, undefined, { write: true }),
    /**
     * Resume a paused campaign. The same call launches a draft (live test 2026-11-23:
     * draft → queued → launching → active in about 7 seconds). Only the launch and sender
     * stages call it, after their checks.
     */
    resumeCampaign: (id: number) => call('PATCH', `/api/campaigns/${id}/resume`, undefined, { write: true }),
    /** The campaign's status in lower case (draft, queued, launching, active, paused, completed, ...). */
    async campaignStatus(id: number): Promise<string> {
      const r = await call('GET', `/api/campaigns/${id}`);
      return String((r?.data ?? r)?.status ?? '').trim().toLowerCase();
    },
    async createCampaign(name: string, type: string): Promise<BisonCampaign> {
      const r = await call('POST', '/api/campaigns', { name, type }, { write: true });
      const id = Number(r?.data?.id ?? r?.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error('EmailBison create campaign: no id in the answer; outcome unknown');
      return { id, name };
    },
    setSchedule: (id: number, schedule: Record<string, unknown>) => call('POST', `/api/campaigns/${id}/schedule`, schedule, { write: true }),
    updateSettings: (id: number, settings: Record<string, unknown>) => call('PATCH', `/api/campaigns/${id}/update`, settings, { write: true }),
    async getSteps(id: number): Promise<BisonStep[]> {
      const r = await call('GET', `/api/campaigns/v1.1/${id}/sequence-steps`);
      const list = Array.isArray(r?.data?.sequence_steps) ? r.data.sequence_steps : unwrapList(r);
      return list.map((s: any) => ({ ...s, id: Number(s.id), order: Number(s.order), variant: s.variant === true || s.variant === 1, variant_from_step_id: s.variant_from_step_id == null ? null : Number(s.variant_from_step_id) }));
    },
    addSteps: (id: number, payload: Record<string, unknown>) => call('POST', `/api/campaigns/v1.1/${id}/sequence-steps`, payload, { write: true }),
    async customVariables(): Promise<Set<string>> {
      const list = await pages<any>('/api/custom-variables', 1000);
      return new Set(list.map((v) => String(v?.name ?? v).trim().toLowerCase()));
    },
    createCustomVariable: (name: string) => call('POST', '/api/custom-variables', { name }, { write: true }),
    async uploadLeadsCsv(name: string, columnsToMap: Record<string, string>, csv: string): Promise<BisonLeadList> {
      const form = new FormData();
      form.append('name', name);
      for (const [dest, src] of Object.entries(columnsToMap)) form.append(`columnsToMap[${dest}]`, src);
      form.append('csv', new Blob([csv], { type: 'text/csv' }), `${name.replace(/[^A-Za-z0-9 _-]/g, '')}.csv`);
      const r = await call('POST', '/api/leads/bulk/csv', undefined, { write: true, form, timeoutMs: 120_000 });
      const id = Number(r?.data?.id ?? r?.data?.lead_list_id ?? r?.id ?? r?.lead_list_id);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error('EmailBison CSV upload: no lead list id in the answer; outcome unknown');
      return { id, name };
    },
    async findLeadListsByName(name: string): Promise<BisonLeadList[]> {
      const all = await pages<BisonLeadList>('/api/lead-lists');
      return all.filter((l) => String(l.name).trim() === name.trim()).map((l) => ({ ...l, id: Number(l.id) }));
    },
    async getLeadList(id: number): Promise<BisonLeadList> {
      const r = await call('GET', `/api/lead-lists/${id}`);
      return (r?.data ?? r) as BisonLeadList;
    },
    attachLeadList: (campaignId: number, leadListId: number) =>
      call('POST', `/api/campaigns/${campaignId}/leads/attach-lead-list`, { lead_list_id: leadListId }, { write: true }),
    /** Every lead in a campaign: id, email, whether they replied (Remove Bad Fits, 2026-12-09). */
    async campaignLeadStates(campaignId: number): Promise<{ id: number; email: string; replied: boolean; status: string }[]> {
      const rows = await pages<any>(`/api/campaigns/${campaignId}/leads?per_page=100`, 2000);
      return rows.map((x) => {
        const d = x?.lead_campaign_data ?? {};
        const status = String(d.status ?? '').toLowerCase();
        return { id: Number(x?.id), email: String(x?.email ?? '').toLowerCase(), replied: Number(d.replies ?? 0) > 0 || !!d.interested || status === 'replied', status };
      }).filter((l) => Number.isSafeInteger(l.id) && l.id > 0);
    },
    /** Stop this campaign's future emails to these leads. History, stats and conversations are kept (not a delete). */
    async stopFutureEmails(campaignId: number, leadIds: number[]): Promise<void> {
      await call('POST', `/api/campaigns/${campaignId}/leads/stop-future-emails`, { lead_ids: leadIds }, { write: true });
    },
    async campaignLeadTotal(campaignId: number): Promise<number> {
      const r = await call('GET', `/api/campaigns/${campaignId}/leads?page=1`);
      const total = Number(r?.meta?.total);
      if (!Number.isSafeInteger(total) || total < 0) throw new RetryableError('EmailBison campaign leads: no total in the answer');
      return total;
    },
    /** Every sender inbox in the workspace (id, email, status). */
    async workspaceSenders(): Promise<BisonSender[]> {
      const rows = await pages<any>('/api/sender-emails', 200);
      return rows.map((x) => {
        const email = x.email ?? x.email_address ?? x.from_email_address;
        return { id: String(x.id), status: String(x.status ?? '').toLowerCase(), email: email ? String(email).trim().toLowerCase() : undefined };
      });
    },
    // Used only by the ENGINE TEST cleanup command (cli.js cleanup-test), never by a stage.
    campaignLeads: (campaignId: number) => pages<any>(`/api/campaigns/${campaignId}/leads`, 500),
    customVariableList: () => pages<any>('/api/custom-variables', 1000),
    leadLists: () => pages<any>('/api/lead-lists', 1000),
    deleteLeads: (leadIds: number[]) => call('DELETE', '/api/leads/bulk', { lead_ids: leadIds }, { write: true }),
    deleteCustomVariable: (id: number) => call('DELETE', `/api/custom-variables/${id}`, undefined, { write: true }),
    deleteCampaign: (id: number) => call('DELETE', `/api/campaigns/${id}`, undefined, { write: true }),
    attachSenders: (campaignId: number, senderIds: string[]) =>
      call('POST', `/api/campaigns/${campaignId}/attach-sender-emails`, { sender_email_ids: senderIds.map(String) }, { write: true }),
    /** EmailBison allows sender changes only while the campaign is a draft or paused. */
    removeSenders: (campaignId: number, senderIds: string[]) =>
      call('DELETE', `/api/campaigns/${campaignId}/remove-sender-emails`, { sender_email_ids: senderIds.map(String) }, { write: true }),
    /** The campaign's inboxes with their (lifetime) send and bounce counts, for the bounce investigation. */
    /**
     * The workspace's totals for a date range (both days included), the same EmailBison call the
     * n8n "Analytics - Email" flows write into Airtable's Email Analytics Overview. Read only.
     * n8n sends start_date / end_date as a JSON body on a GET; fetch cannot, so they go in the query.
     */
    async workspaceStats(from: string, to: string): Promise<{ sent: number; contacted: number; replies: number; interested: number; bounced: number }> {
      const r = await call('GET', `/api/workspaces/v1.1/stats?start_date=${encodeURIComponent(from)}&end_date=${encodeURIComponent(to)}`);
      const d = r?.data ?? r ?? {};
      const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      return { sent: n(d.emails_sent), contacted: n(d.total_leads_contacted), replies: n(d.unique_replies_per_contact), interested: n(d.interested), bounced: n(d.bounced) };
    },
    async campaignSenderStats(campaignId: number): Promise<{ id: string; email: string; status: string; sent: number; bounced: number; contacted: number }[]> {
      const rows = await pages<any>(`/api/campaigns/${campaignId}/sender-emails`, 100);
      const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      return rows.map((x) => ({ id: String(x.id), email: String(x.email ?? '').toLowerCase(), status: String(x.status ?? '').toLowerCase(), sent: n(x.emails_sent_count), bounced: n(x.bounced_count), contacted: n(x.total_leads_contacted_count) }));
    },
    /** Set the cold-email daily limit of sender inboxes (0 = rest the account). */
    setDailyLimit: (senderIds: (string | number)[], limit: number) =>
      call('PATCH', '/api/sender-emails/daily-limits/bulk', { sender_email_ids: senderIds.map(Number), daily_limit: limit }, { write: true }),
    /** Set the warm-up emails per day of sender inboxes (the same call n8n "Email Accounts Bulk Controls" makes). */
    setWarmupLimit: (senderIds: (string | number)[], limit: number) =>
      call('PATCH', '/api/warmup/sender-emails/update-daily-warmup-limits', { sender_email_ids: senderIds.map(Number), daily_limit: limit }, { write: true }),
    /** One inbox's current settings (daily limit, status). */
    async senderEmailDetails(id: number): Promise<{ id: number; email: string; dailyLimit: number; status: string }> {
      const r = await call('GET', `/api/sender-emails/${id}`);
      const x = r?.data ?? r ?? {};
      return { id: Number(x.id ?? id), email: String(x.email ?? '').toLowerCase(), dailyLimit: Number(x.daily_limit ?? 0), status: String(x.status ?? '').toLowerCase() };
    },
    /** A sample of the campaign's lead emails (first pages only), for where-the-bounces-land comparisons. */
    async campaignLeadEmailsSample(campaignId: number, maxPages = 10): Promise<string[]> {
      const out: string[] = [];
      for (let page = 1; page <= maxPages; page++) {
        const r = await call('GET', `/api/campaigns/${campaignId}/leads?page=${page}`);
        out.push(...unwrapList(r).map((x: any) => String(x?.email ?? x?.lead?.email ?? '').toLowerCase()).filter(Boolean));
        const last = Number(r?.meta?.last_page ?? 0);
        if (!(last > page || r?.links?.next)) break;
      }
      return out;
    },
    /**
     * One page of the workspace's received replies (GET /api/replies?folder=inbox), newest first, 15 a page.
     * Read only (inbox.reconcile, 2026-11-28: every reply must have its Airtable Emails row). last = no more pages.
     */
    async repliesPage(page: number, folder = 'inbox'): Promise<{ rows: any[]; last: boolean }> {
      const r = await call('GET', `/api/replies?folder=${encodeURIComponent(folder)}&page=${Math.max(1, Math.floor(page))}`);
      const last = Number(r?.meta?.last_page ?? 0);
      return { rows: unwrapList(r), last: !(last > page || r?.links?.next) };
    },
    /** Bounce notices for a campaign (the "bounced" folder), newest first, at most maxPages pages. */
    async bouncedReplies(campaignId: number, maxPages = 5): Promise<any[]> {
      const out: any[] = [];
      for (let page = 1; page <= maxPages; page++) {
        const r = await call('GET', `/api/replies?campaign_id=${campaignId}&folder=bounced&page=${page}`);
        out.push(...unwrapList(r));
        const last = Number(r?.meta?.last_page ?? 0);
        if (!(last > page || r?.links?.next)) break;
      }
      return out;
    },
    /**
     * The workspace's webhooks (GET /api/webhook-url) and the engine's own one (hooks connect, 2026-11-28).
     * Only the engine's "Dulcy engine" webhook is ever created or updated; others are never changed or deleted.
     */
    async listWebhooks(): Promise<{ id: number; name: string; url: string; events: string[] }[]> {
      const rows = await pages<any>('/api/webhook-url', 20);
      return rows.map((w) => ({ id: Number(w.id), name: String(w.name ?? ''), url: String(w.url ?? w.webhook_url ?? ''), events: Array.isArray(w.events) ? w.events.map(String) : [] }));
    },
    async createWebhook(name: string, url: string, events: string[]): Promise<{ id: number }> {
      const r = await call('POST', '/api/webhook-url', { name, url, events }, { write: true });
      return { id: Number(r?.data?.id ?? r?.id ?? 0) };
    },
    updateWebhook: (id: number, name: string, url: string, events: string[]) => call('PUT', `/api/webhook-url/${id}`, { name, url, events }, { write: true }),
    async campaignSenders(campaignId: number): Promise<BisonSender[]> {
      const rows = await pages<any>(`/api/campaigns/${campaignId}/sender-emails`, 100);
      return rows.map((x) => ({ id: String(x.id), status: String(x.status ?? '').toLowerCase(), email: x.email ? String(x.email) : undefined }));
    },
  };
}

export type BisonClient = ReturnType<typeof createBisonClient>;

/** EMAILBISON_KEY_WS<ID> (a workspace's own key) is parsed into cfg.emailBisonKeys under this name. */
export const ownKeyName = (teamId: number) => `ws${teamId}`;
/** "ws72" → true: a workspace's own key, not a shared (switching) key name. */
export const isOwnKeyName = (name: string) => /^ws\d+$/.test(name);
type AtCfg = { airtableApiKey?: string; airtableBaseId?: string; airtableBaseUrl?: string };
type KeyCfg = { emailBisonKeys: Record<string, string>; emailBisonBaseUrl: string } & AtCfg;

// ---- The Airtable fallback for a workspace's own key (Alex 2026-12-01) ----
// A workspace with no EMAILBISON_KEY_WS<ID> on the server is read with the key in Airtable (Workspace IDs → "EmailBison
// API" of the Active record with that ID), read by airtable.ts workspaceBisonKey only, kept in memory for 1 hour (a miss
// for 5 minutes), never logged, written, put in job input/output, error text or chat. The env key always wins.
export const AIRTABLE_KEY_TTL_MS = 60 * 60_000;
export const AIRTABLE_KEY_MISS_TTL_MS = 5 * 60_000;
const atKeys = new Map<string, { key?: string; until: number }>();
const atLoading = new Map<string, Promise<string | undefined>>();
const cacheId = (cfg: AtCfg, teamId: number) => `${cfg.airtableBaseUrl ?? ''}|${cfg.airtableBaseId ?? ''}|${teamId}`;
/** Tests: forget every key read from Airtable. */
export function clearBisonKeyCache(): void { atKeys.clear(); atLoading.clear(); }
const validTeam = (teamId?: number) => { const id = Number(teamId); return Number.isSafeInteger(id) && id > 0 ? id : 0; };
const cachedAtKey = (cfg: AtCfg, id: number): { key?: string } | undefined => {
  const c = atKeys.get(cacheId(cfg, id));
  return c && c.until > Date.now() ? c : undefined;
};

/** The workspace's own key: EMAILBISON_KEY_WS<ID> first, else one already read from Airtable (in memory). Sync. */
export function ownKeyOf(cfg: Pick<KeyCfg, 'emailBisonKeys'> & AtCfg, teamId?: number): string | undefined {
  const id = validTeam(teamId);
  if (!id) return undefined;
  return cfg.emailBisonKeys?.[ownKeyName(id)] || cachedAtKey(cfg, id)?.key || undefined;
}

/**
 * Make sure the workspace's own key is known: the env key, else the Airtable value (read once, cached). true = it has
 * one. An Airtable failure is reported without the key and is not cached (the next call tries again).
 */
export async function loadOwnKey(cfg: Pick<KeyCfg, 'emailBisonKeys'> & AtCfg, teamId?: number, opts: { rethrow?: boolean } = {}): Promise<boolean> {
  const id = validTeam(teamId);
  if (!id) return false;
  if (cfg.emailBisonKeys?.[ownKeyName(id)]) return true;
  const hit = cachedAtKey(cfg, id);
  if (hit) return !!hit.key;
  if (!cfg.airtableApiKey || !cfg.airtableBaseId) return false;
  const cid = cacheId(cfg, id);
  let p = atLoading.get(cid);
  if (!p) {
    const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
    p = at.workspaceBisonKey(id).finally(() => atLoading.delete(cid));
    atLoading.set(cid, p);
  }
  try {
    const key = await p;
    atKeys.set(cid, { key, until: Date.now() + (key ? AIRTABLE_KEY_TTL_MS : AIRTABLE_KEY_MISS_TTL_MS) });
    return !!key;
  } catch (e) {
    const why = `workspace ${id}: its EmailBison key could not be read from the client records (${String((e as Error)?.message ?? e).slice(0, 120)})`;
    // A job about to use the key retries later (Airtable down is not "no key"); a sweep just skips the workspace.
    if (opts.rethrow) throw new RetryableError(why);
    console.error(why);
    return false;
  }
}

// ---- Read-only look-ups (HQ chat) may also use an Inactive workspace's key (Alex 2026-12-10) ----
// "It should be able to search all records": a past client's campaigns (e.g. an Inactive workspace) are looked up too.
// Only the chat's GET look-ups use this; writes, launches, pauses and sweeps still need the Active record's key.
const anyKeys = new Map<string, { key?: string; until: number }>();
/** Tests: forget the read-only keys too. */
export function clearReadKeyCache(): void { anyKeys.clear(); }
async function loadAnyStatusKey(cfg: AtCfg, id: number): Promise<string | undefined> {
  const cid = `${cacheId(cfg, id)}|any`;
  const c = anyKeys.get(cid);
  if (c && c.until > Date.now()) return c.key;
  if (!cfg.airtableApiKey || !cfg.airtableBaseId) return undefined;
  try {
    const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
    const key = await at.workspaceBisonKey(id, { anyStatus: true });
    anyKeys.set(cid, { key, until: Date.now() + (key ? AIRTABLE_KEY_TTL_MS : AIRTABLE_KEY_MISS_TTL_MS) });
    return key;
  } catch (e) {
    console.error(`workspace ${id}: its EmailBison key could not be read from the client records (${String((e as Error)?.message ?? e).slice(0, 120)})`);
    return undefined;
  }
}
/** For READ-ONLY look-ups: which workspaces can be read (own key, or any record's key incl. Inactive). */
export async function readKeysFor(cfg: Pick<KeyCfg, 'emailBisonKeys'> & AtCfg, teamIds: number[]): Promise<{ ready: number[]; skipped: number[] }> {
  const ready: number[] = [], skipped: number[] = [];
  for (const t of teamIds) ((await loadOwnKey(cfg, t)) || (validTeam(t) && (await loadAnyStatusKey(cfg, validTeam(t)))) ? ready : skipped).push(t);
  return { ready, skipped };
}
/** A client for READ-ONLY look-ups (call readKeysFor first). Callers only use its GET methods. */
export function readOnlyClient(cfg: KeyCfg, teamId: number, extra: Pick<BisonOptions, 'fetchImpl' | 'timeoutMs'> = {}): BisonClient {
  if (ownKeyOf(cfg, teamId)) return ownClient(cfg, teamId, extra);
  const any = anyKeys.get(`${cacheId(cfg, teamId)}|any`);
  if (any?.key && any.until > Date.now()) return createBisonClient({ ...extra, apiKey: any.key, baseUrl: cfg.emailBisonBaseUrl, teamId, ownKey: true });
  return ownClient(cfg, teamId, extra);
}

/** Which of these workspaces have an own key (env or Airtable); the rest are skipped, never switched to. */
export async function ownKeysFor(cfg: Pick<KeyCfg, 'emailBisonKeys'> & AtCfg, teamIds: number[]): Promise<{ ready: number[]; skipped: number[] }> {
  const ready: number[] = [], skipped: number[] = [];
  for (const t of teamIds) (await loadOwnKey(cfg, t) ? ready : skipped).push(t);
  return { ready, skipped };
}
/** The one line a run's report carries for skipped workspaces. */
export const skippedNoKeyLine = (n: number) => `skipped ${n} workspace${n === 1 ? '' : 's'} with no own key`;

/** Can this workspace be reached: only with its own key, env or Airtable (2026-12-01: the shared key is never switched). */
export async function canReach(cfg: Pick<KeyCfg, 'emailBisonKeys'> & AtCfg, _sharedKeyName: string, teamId?: number): Promise<boolean> {
  return loadOwnKey(cfg, teamId);
}
/**
 * The client for ONE workspace ID, with that workspace's own key (EMAILBISON_KEY_WS<ID>). No own key: throws
 * noOwnKeyError. There is no shared-key fallback: switching moved Alex out of the workspace he was viewing (2026-12-01).
 */
export function bisonForTeam(cfg: KeyCfg, _sharedKeyName: string, teamId: number, extra: Pick<BisonOptions, 'fetchImpl' | 'timeoutMs'> = {}): BisonClient {
  return ownClient(cfg, teamId, extra);
}
/** The own-key client: the env (or cached) key now, else the Airtable key on the first call, else noOwnKeyError. */
function ownClient(cfg: KeyCfg, teamId: number, extra: Pick<BisonOptions, 'fetchImpl' | 'timeoutMs'> = {}): BisonClient {
  const own = ownKeyOf(cfg, teamId);
  if (own) return createBisonClient({ ...extra, apiKey: own, baseUrl: cfg.emailBisonBaseUrl, teamId, ownKey: true });
  if (!cfg.airtableApiKey || !cfg.airtableBaseId) throw noOwnKeyError(teamId);
  return createBisonClient({ ...extra, baseUrl: cfg.emailBisonBaseUrl, teamId, ownKey: true, keyLoader: async () => ((await loadOwnKey(cfg, teamId, { rethrow: true })) ? ownKeyOf(cfg, teamId) : undefined) });
}

/** Which of these workspaces holds the campaign (by each workspace's own campaign list, with its own key). Workspaces with no own key are skipped. */
export async function findCampaignWorkspace(cfg: KeyCfg, sharedKeyName: string, campaignId: number, teamIds: number[]): Promise<{ teamId: number; name: string; status: string }[]> {
  const found: { teamId: number; name: string; status: string }[] = [];
  const { ready, skipped } = await ownKeysFor(cfg, teamIds);
  if (skipped.length) console.error(`${skippedNoKeyLine(skipped.length)}: ${skipped.join(', ')} (run bison-keys-sync)`);
  for (const teamId of ready) {
    const list = await bisonForTeam(cfg, sharedKeyName, teamId).listCampaigns();
    const hit = list.find((x) => Number(x.id) === campaignId);
    if (hit) found.push({ teamId, name: String(hit.name ?? ''), status: String(hit.status ?? '') });
  }
  return found;
}

/**
 * The client for one workspace: its workspace ID (from the job or the server .env, EMAILBISON_TEAM_<WORKSPACE>), read with
 * that workspace's own key. A workspace ID with no own key throws noOwnKeyError (never switched). With no workspace ID at
 * all, the named key (EMAILBISON_KEY_<WORKSPACE>) is used as is, unswitched (e.g. to list workspaces).
 */
export function bisonFor(cfg: KeyCfg & { emailBisonTeams: Record<string, number> }, workspace: string, workspaceId?: number) {
  const ws = workspace.toLowerCase();
  const teamId = Number(workspaceId ?? cfg.emailBisonTeams[ws]) || undefined;
  if (!teamId) return createBisonClient({ apiKey: cfg.emailBisonKeys[ws], baseUrl: cfg.emailBisonBaseUrl });
  return ownClient(cfg, teamId);
}

/** bisonFor can reach this workspace: its own key, env or Airtable (or, with no workspace ID, the named key). */
export async function bisonKeyFor(cfg: Pick<KeyCfg, 'emailBisonKeys'> & AtCfg & { emailBisonTeams: Record<string, number> }, workspace: string, workspaceId?: number): Promise<boolean> {
  const ws = workspace.toLowerCase();
  const teamId = Number(workspaceId ?? cfg.emailBisonTeams[ws]) || undefined;
  return teamId ? loadOwnKey(cfg, teamId) : !!cfg.emailBisonKeys[ws];
}
