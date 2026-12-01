// The client's Google Sheet stop-response list (Alex 2026-12-01: "Google responses: not connected to HQ"; the Airtable
// Reply Agent's "Google Sheet stop-response list", Objective Settings JSON dncEnabled / dncSource / dncColumn, which the
// old page showed as "not connected in this pilot"). HQ saves the pasted sheet link; Echo reads the sheet with the
// engine's Google Sheets access (the service account in GOOGLE_KEY_FILE: the client shares the sheet with it) and never
// drafts a reply or a follow-up for an address on it. Read only: nothing is written to the sheet.
//   - The column named dncColumn (default STOP_RESPONSE) holds the addresses; with no such column, every email-looking
//     cell of the first tab counts. "@acme.com" or "acme.com" stops the whole domain.
//   - Read at most every 3 minutes per sheet (Airtable's dncSyncMinutes default). A sheet that cannot be read stops
//     nothing (the DNC and unsubscribe rules still apply) and the reason is kept for the replier page's check.
import type { Config } from '../config.js';
import { createSheetsClient, type SheetsClient } from '../providers/google.js';

export const STOP_LIST_TTL_MS = 3 * 60_000;

/** The spreadsheet id (and tab gid) of a Google Sheets link ('' = not a sheet link). Pure. */
export function sheetOf(url: string): { id: string; gid: number | null } {
  const m = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})(?:[/?#].*)?$/.exec(String(url ?? '').trim());
  if (!m) return { id: '', gid: null };
  const g = /[#&?]gid=(\d+)/.exec(url);
  return { id: m[1], gid: g ? Number(g[1]) : null };
}

/** The addresses and domains in a tab (header row first). Pure. */
export function stopEntries(rows: string[][], column = 'STOP_RESPONSE'): { emails: Set<string>; domains: Set<string> } {
  const emails = new Set<string>(), domains = new Set<string>();
  const head = (rows[0] ?? []).map((h) => String(h ?? '').trim().toLowerCase());
  const col = head.indexOf(column.trim().toLowerCase());
  const cells = col >= 0 ? rows.slice(1).map((r) => r[col] ?? '') : rows.flat();
  for (const c of cells) {
    for (const part of String(c ?? '').split(/[\s,;]+/)) {
      const x = part.trim().toLowerCase().replace(/^mailto:/, '');
      if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(x)) emails.add(x);
      else if (/^@?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x) && (col >= 0 || x.startsWith('@'))) domains.add(x.replace(/^@/, ''));
    }
  }
  return { emails, domains };
}

const cache = new Map<string, { at: number; list: ReturnType<typeof stopEntries> | null; error: string }>();
export const _resetStopListCache = () => cache.clear();

/** The list for one sheet (cached 3 minutes). null = could not be read (error says why). */
export async function readStopList(cfg: Pick<Config, 'googleKeyFile' | 'googleImpersonateUser' | 'googleScope' | 'googleSheetsBaseUrl'>, s: { url: string; column: string }, sheets?: SheetsClient, now = Date.now()): Promise<{ list: ReturnType<typeof stopEntries> | null; error: string }> {
  const { id, gid } = sheetOf(s.url);
  if (!id) return { list: null, error: 'the stop-response list is not a Google Sheets link' };
  const key = `${id}|${gid ?? ''}|${s.column}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < STOP_LIST_TTL_MS) return hit;
  let out: { list: ReturnType<typeof stopEntries> | null; error: string };
  try {
    const c = sheets ?? createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl, timeoutMs: 15_000 });
    const meta = await c.meta(id);
    const tab = (gid !== null ? meta.sheets.find((x) => x.properties.sheetId === gid) : null)?.properties.title ?? meta.sheets[0]?.properties.title;
    if (!tab) throw new Error('the sheet has no tabs');
    out = { list: stopEntries(await c.tab(id, tab), s.column), error: '' };
  } catch (e) {
    out = { list: null, error: `the stop-response sheet could not be read (${String((e as Error).message ?? e).slice(0, 160)}): share it with the engine's Google account` };
  }
  cache.set(key, { at: now, ...out });
  return out;
}

/** Why this address must not get a reply ('' = not on the list, or the list could not be read). */
export async function onStopList(cfg: Parameters<typeof readStopList>[0], s: { enabled: boolean; url: string; column: string }, email: string, sheets?: SheetsClient): Promise<string> {
  const e = String(email ?? '').trim().toLowerCase();
  if (!s.enabled || !e) return '';
  const { list } = await readStopList(cfg, s, sheets);
  if (!list) return '';
  const domain = e.split('@')[1] ?? '';
  if (list.emails.has(e)) return `${e} is on the client's stop-response list (Google Sheet): no reply, no follow-up`;
  if (domain && list.domains.has(domain)) return `${domain} is on the client's stop-response list (Google Sheet): no reply, no follow-up`;
  return '';
}
