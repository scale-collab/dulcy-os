// Every connected system, one way in (Alex 2026-12-09: "why can't I just connect the tool and have it be able to use
// the tool?"). Before this, each system was wired job by job (Close for incoming email, Close for sending texts, Fathom
// for the automatic call reviews), so an agent could not use a connected system for anything outside that one job.
// Now: one registry of every system whose key or login the server holds. Agents READ anything in any of them in chat
// (api_read, hq/chatApi.ts), and CHANGE anything through the one Run Change card (agents/runChange.ts "api" step).
// Adding a system = one entry here. Never: money writes (Mercury, Xero, Cheap Inboxes orders), secrets in answers.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { CLOSE_API } from '../providers/close.js';
import { cheapInboxesConfig } from '../providers/cheapInboxes.js';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
interface Service {
  label: string;
  /** What it holds, for the agent. */
  about: string;
  /** Read only when the user may see money (Alex). */
  money?: boolean;
  /** Alex's own account (Google): his chats only. */
  personal?: boolean;
  /** May a Run Change card write to it? Money and purchases never. */
  writes: boolean;
  /** null = not connected on this server. */
  connect: (db: Db, cfg: Config) => Promise<{ base: string; headers: Record<string, string>; query?: Record<string, string> } | null>;
}

export const SERVICES: Record<string, Service> = {
  close: {
    label: 'Close (CRM)', writes: true,
    about: 'leads, contacts, opportunities, every email / SMS / call / meeting / note (GET /activity/?lead_id=…, /activity/sms/, /lead/{id}/, /opportunity/?status_type=active, /task/). Base https://api.close.com/api/v1',
    connect: async (_db, cfg) => (cfg.closeApiKey ? { base: CLOSE_API, headers: { authorization: `Basic ${Buffer.from(`${cfg.closeApiKey}:`).toString('base64')}` } } : null),
  },
  fathom: {
    label: 'Fathom (call recordings)', writes: false,
    about: 'recorded calls (GET /meetings?created_after=…&include_summary=true). fathom_meetings is the easy way to search.',
    connect: async (_db, cfg) => (cfg.fathomApiKey ? { base: cfg.fathomBaseUrl, headers: { 'x-api-key': cfg.fathomApiKey } } : null),
  },
  xero: {
    label: 'Xero (accounting)', writes: false, money: true,
    about: 'invoices, contacts, bank transactions, reports (GET /Invoices, /Contacts, /Reports/ProfitAndLoss, /Reports/BankSummary)',
    connect: async (db, cfg) => {
      const { session } = await import('../providers/xero.js');
      const s = await session(db, cfg as any).catch(() => null);
      return s ? { base: `${cfg.xeroApiUrl.replace(/\/+$/, '')}/api.xro/2.0`, headers: { authorization: `Bearer ${s.token}`, 'xero-tenant-id': s.tenant } } : null;
    },
  },
  mercury: {
    label: 'Mercury (bank)', writes: false, money: true,
    about: 'accounts, balances, transactions (GET /accounts, /account/{id}/transactions)',
    connect: async (_db, cfg) => (cfg.mercuryToken ? { base: cfg.mercuryBaseUrl, headers: { authorization: `Bearer ${cfg.mercuryToken}` } } : null),
  },
  google: {
    label: 'Google (Alex\'s Gmail, Calendar, Drive)', writes: false, personal: true,
    about: 'Gmail /gmail/v1/users/me/messages?q=…, Calendar /calendar/v3/calendars/primary/events?timeMin=…, Drive /drive/v3/files?q=… (Calendar and Drive need one Gmail reconnect in HQ to add their read access)',
    connect: async (db, cfg) => {
      const { accessToken } = await import('./gmail.js');
      const t = await accessToken(db, cfg as any).catch(() => null);
      return t ? { base: 'https://www.googleapis.com', headers: { authorization: `Bearer ${t}` } } : null;
    },
  },
  discolike: {
    label: 'DiscoLike (companies)', writes: true,
    about: 'company search and profiles (prepaid credits: keep it bounded)',
    connect: async (_db, cfg) => (cfg.discoLikeApiKey ? { base: cfg.discoLikeBaseUrl, headers: { 'x-discolike-key': cfg.discoLikeApiKey } } : null),
  },
  leadmagic: {
    label: 'LeadMagic (emails, enrichment)', writes: true,
    about: 'GET /credits; lookups are POST (cost prepaid credits) and go on a card',
    connect: async (_db, cfg) => (cfg.leadMagicApiKey ? { base: cfg.leadMagicBaseUrl, headers: { 'X-API-Key': cfg.leadMagicApiKey } } : null),
  },
  millionverifier: {
    label: 'MillionVerifier (email checks)', writes: true,
    about: 'bulk files and credits (GET /bulkapi/v2/filelist, /bulkapi/v2/fileinfo?file_id=…)',
    connect: async (_db, cfg) => (cfg.millionVerifierApiKey ? { base: cfg.millionVerifierBaseUrl, headers: {}, query: { key: cfg.millionVerifierApiKey } } : null),
  },
  cheapinboxes: {
    label: 'Cheap Inboxes (domains, mailboxes)', writes: false,
    about: 'domains, mailboxes, renewals (GET /domains, /mailboxes). Orders cost money: never written from here',
    connect: async () => { const c = cheapInboxesConfig(); return c ? { base: c.baseUrl, headers: c.authHeader ? { [c.authHeader]: c.apiKey } : { authorization: `Bearer ${c.apiKey}` } } : null; },
  },
  opusclip: {
    label: 'OpusClip (video clips)', writes: true,
    about: 'clip projects and clips',
    connect: async (_db, cfg) => (cfg.opusclipApiKey ? { base: cfg.opusclipApiUrl, headers: { authorization: `Bearer ${cfg.opusclipApiKey}` } } : null),
  },
  frameio: {
    label: 'Frame.io (video review)', writes: true,
    about: 'accounts, projects, files, comments',
    connect: async (db, cfg) => {
      const { frameioToken } = await import('../providers/frameio.js');
      const t = await frameioToken(db, cfg as any).catch(() => null);
      return t ? { base: cfg.frameioApiUrl, headers: { authorization: `Bearer ${t}` } } : null;
    },
  },
  make: {
    label: 'Make (automations)', writes: false,
    about: 'scenarios, blueprints, run logs (GET /scenarios?teamId=…, /scenarios/{id}/blueprint, /scenarios/{id}/logs). make_scenarios (search inside every blueprint) and make_executions are the easy way',
    connect: async (_db, cfg) => (cfg.makeApiToken ? { base: cfg.makeBaseUrl, headers: { authorization: `Token ${cfg.makeApiToken}` } } : null),
  },
  typefully: {
    label: 'Typefully (social posts)', writes: true,
    about: `drafts and scheduled posts (GET /v2/social-sets/{id}/drafts)`,
    connect: async (_db, cfg) => (cfg.typefullyApiKey ? { base: 'https://api.typefully.com', headers: { authorization: `Bearer ${cfg.typefullyApiKey}` } } : null),
  },
};
export const SERVICE_NAMES = Object.keys(SERVICES);

/** A path the agent may call: relative, no host, no "..". Pure. */
export function cleanPath(path: unknown): string {
  const p = String(path ?? '').trim();
  if (!p.startsWith('/') || p.startsWith('//') || p.includes('..') || /^\/?[a-z]+:/i.test(p) || /\s/.test(p)) throw new Error('path must start with / and be a path on that system (no host, no "..")');
  return p;
}

const SECRET_KEY = /(^|_)(api_?key|token|access_token|refresh_token|secret|password|smtp_password|imap_password|private_key|authorization)$/i;
/** Drop secret-looking keys from an answer. Pure. */
export function scrubSecrets(v: unknown, depth = 0): unknown {
  if (depth > 12 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => scrubSecrets(x, depth + 1));
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !SECRET_KEY.test(k)).map(([k, x]) => [k, scrubSecrets(x, depth + 1)]));
}

/** One call to a connected system. Throws a plain message the agent can read. */
export async function callService(db: Db, cfg: Config, service: string, method: Method, path: string, opts: { params?: Record<string, unknown>; body?: unknown; fetchImpl?: typeof fetch } = {}): Promise<unknown> {
  const s = SERVICES[service];
  if (!s) throw new Error(`unknown system "${service}". Connected systems: ${SERVICE_NAMES.join(', ')}`);
  const c = await s.connect(db, cfg);
  if (!c) throw new Error(`${s.label} is not connected on this server (no key or login)`);
  const p = cleanPath(path);
  const [rawPath, rawQ] = p.split('?');
  const q = new URLSearchParams(rawQ ?? '');
  for (const [k, v] of Object.entries(opts.params ?? {})) if (v !== undefined && v !== null) q.set(k, String(v));
  for (const [k, v] of Object.entries(c.query ?? {})) q.set(k, v);
  const url = `${c.base.replace(/\/+$/, '')}${rawPath}${q.size ? `?${q}` : ''}`;
  let res: Response;
  try {
    res = await (opts.fetchImpl ?? fetch)(url, { method, headers: { accept: 'application/json', ...c.headers, ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), signal: AbortSignal.timeout(60_000) });
  } catch { throw new Error(`${s.label}: network error or timeout`); }
  const text = await res.text().catch(() => '');
  let data: unknown = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* plain text */ }
  if (!res.ok) throw new Error(`${s.label} ${method} ${rawPath}: HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`);
  return scrubSecrets(data);
}
