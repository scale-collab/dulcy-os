// HQ chat: READ-ONLY EmailBison look-ups for every chat agent (Alex 2026-11-30: "such a simple lookup ...
// I'm slightly concerned about complex projects"). emailbison_campaign({campaign_id, workspace?}) and
// emailbison_find({search, workspace?}): name, workspace/client, status, stats, settings (limits), sender count.
// Only GET calls (getCampaign, listCampaigns, campaignSenders); nothing is written, paused or launched.
// Each workspace is read with its own key (EMAILBISON_KEY_WS<ID>, or Airtable's "EmailBison API" at runtime). The engine
// never switches workspaces (Alex 2026-12-01): a workspace with no own key is skipped and said so. Look-ups still go
// through the one-at-a-time queue (clientProfit.oneAtATime) to keep EmailBison's load low.
import type { Config } from '../config.js';
import { bisonForTeam, isOwnKeyName, ownKeysFor, skippedNoKeyLine } from '../providers/emailbison.js';
import { oneAtATime } from './clientProfit.js';
import type { HqAirtable } from './decisions.js';

const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const CAMPAIGN = { name: 'fldSsb4QjS9UyvKhj', id: 'fldxSETE3D66RyWRH', client: 'fldl5bZ644djPsBmN' } as const;
const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const WS = { name: 'fld48x6Yg3v6RP30W', id: 'fldO0DrfcpgxtpBw5', status: 'fldSr8KQs90Uk2d26' } as const;
/** Workspaces scanned when Airtable does not know the campaign (active clients first). */
const SCAN_MAX = 15;

/** Tests swap the HTTP layer; production uses fetch. */
let bisonFetch: typeof fetch | undefined;
export function _setChatBisonFetch(f: typeof fetch | undefined): void { bisonFetch = f; }

type BisonCfg = Pick<Config, 'emailBisonKeys' | 'emailBisonBaseUrl' | 'bounceCheckKey'> & Partial<Pick<Config, 'airtableApiKey' | 'airtableBaseId' | 'airtableBaseUrl'>>;
const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : String(v)).trim();

function keyOf(cfg: BisonCfg): void {
  if (!cfg.emailBisonKeys[cfg.bounceCheckKey] && !Object.keys(cfg.emailBisonKeys).some(isOwnKeyName) && !cfg.airtableApiKey) throw new Error('EmailBison is not connected on this server (no EmailBison key)');
}
/** The workspace's own key (env or Airtable); never switched. Callers pass only workspaces ownKeysFor found ready. */
const clientFor = (cfg: BisonCfg, teamId: number) => bisonForTeam(cfg, cfg.bounceCheckKey, teamId, { fetchImpl: bisonFetch, timeoutMs: 20_000 });

interface Ws { teamId: number; client: string }

/** The workspaces Airtable knows (Workspace IDs with an ID), active ones first. */
async function knownWorkspaces(at: Pick<HqAirtable, 'list'>): Promise<(Ws & { active: boolean })[]> {
  const rows = await at.list(WORKSPACES, `{ID}`, [WS.name, WS.id, WS.status], 300);
  return rows.map((r) => ({ teamId: n(r.fields[WS.id]), client: s(r.fields[WS.name]), active: /^active$/i.test(s(r.fields[WS.status])) }))
    .filter((w) => w.teamId > 0).sort((a, b) => Number(b.active) - Number(a.active));
}

/** "Acme" / "12" → the workspace. */
async function workspaceArg(at: Pick<HqAirtable, 'list'>, want: string): Promise<Ws> {
  const all = await knownWorkspaces(at);
  const w = want.trim().toLowerCase();
  const hit = all.find((x) => String(x.teamId) === w) ?? all.find((x) => x.client.toLowerCase() === w) ?? all.find((x) => x.client.toLowerCase().includes(w));
  if (!hit) throw new Error(`no workspace "${want}" in the client records (Workspaces)`);
  return hit;
}

/** The campaign's workspace from Airtable Campaigns → its Client → Workspace IDs ID. Null when Airtable does not know it. */
async function workspaceOfCampaign(at: Pick<HqAirtable, 'list'>, id: number): Promise<Ws | null> {
  const recs = await at.list(CAMPAIGNS, `{ID}=${id}`, [CAMPAIGN.id, CAMPAIGN.client], 5);
  const rec = recs.find((r) => n(r.fields[CAMPAIGN.id]) === id);
  const clientRec = s(rec?.fields[CAMPAIGN.client]);
  if (!/^rec[A-Za-z0-9]{14}$/.test(clientRec)) return null;
  const ws = (await at.list(WORKSPACES, `RECORD_ID()='${clientRec}'`, [WS.name, WS.id], 1))[0];
  const teamId = n(ws?.fields[WS.id]);
  return teamId > 0 ? { teamId, client: s(ws?.fields[WS.name]) } : null;
}

/** EmailBison's list row → stats. Pure. */
export function campaignStats(c: any) {
  const sent = n(c.emails_sent); const bounced = n(c.bounced);
  return {
    emails_sent: sent, total_leads: n(c.total_leads), leads_contacted: n(c.total_leads_contacted), unique_replies: n(c.unique_replies),
    interested: n(c.interested), bounced, bounce_pct: sent ? Math.round((bounced / sent) * 10_000) / 100 : 0,
    completion_pct: Math.round(n(c.completion_percentage) * 100) / 100,
  };
}
/** The settings worth showing (an allowlist: nothing else from the campaign object is passed on). Pure. */
export function campaignSettings(c: any) {
  const keys = ['type', 'max_emails_per_day', 'max_new_leads_per_day', 'plain_text', 'open_tracking', 'can_unsubscribe', 'sequence_prioritization', 'include_auto_replies_in_stats', 'created_at', 'updated_at'];
  return Object.fromEntries(keys.filter((k) => c?.[k] !== undefined && c?.[k] !== null).map((k) => [k, c[k]]));
}

/** One campaign, read live from EmailBison. */
export async function bisonCampaign(at: Pick<HqAirtable, 'list'>, cfg: BisonCfg, input: { campaign_id?: unknown; workspace?: unknown }) {
  const id = Math.trunc(Number(input.campaign_id));
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('campaign_id must be the EmailBison campaign number, e.g. 607');
  keyOf(cfg);
  const read = (w: Ws) => oneAtATime(async () => {
    const b = clientFor(cfg, w.teamId);
    const hit = (await b.listCampaigns()).find((c) => n(c.id) === id);
    if (!hit) return null;
    const detail: Record<string, any> = await b.getCampaign(id).catch(() => ({}));
    const senders = await b.campaignSenders(id).then((x) => x.length).catch(() => null);
    return { hit, detail, senders };
  });
  const candidates: Ws[] = [];
  if (input.workspace !== undefined && String(input.workspace).trim()) candidates.push(await workspaceArg(at, String(input.workspace)));
  else {
    const fromAirtable = await workspaceOfCampaign(at, id).catch(() => null);
    if (fromAirtable) candidates.push(fromAirtable);
    for (const w of (await knownWorkspaces(at)).slice(0, SCAN_MAX)) if (!candidates.some((c) => c.teamId === w.teamId)) candidates.push(w);
  }
  const { ready, skipped } = await ownKeysFor(cfg, candidates.map((c) => c.teamId));
  for (const w of candidates) {
    if (!ready.includes(w.teamId)) continue;
    const r = await read(w);
    if (!r) continue;
    return {
      source: 'EmailBison (live)', note: `campaign ${id} in workspace ${w.teamId}`,
      data: {
        campaign_id: id, name: s(r.hit.name), status: s(r.hit.status ?? r.detail?.status), workspace: { id: w.teamId, client: w.client },
        stats: campaignStats(r.hit), settings: campaignSettings({ ...r.hit, ...r.detail }), senders: r.senders,
      },
    };
  }
  const looked = candidates.filter((c) => ready.includes(c.teamId));
  throw new Error(`campaign ${id} was not found in ${looked.length} EmailBison workspace(s) (${looked.map((c) => c.client || c.teamId).join(', ')})${skipped.length ? `; ${skippedNoKeyLine(skipped.length)} (run bison-keys-sync)` : ''}`);
}

/** Campaigns by words in the name, from the workspaces' own lists (one workspace, or the known ones, active first). */
export async function bisonFind(at: Pick<HqAirtable, 'list'>, cfg: BisonCfg, input: { search?: unknown; workspace?: unknown }) {
  const words = String(input.search ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) throw new Error('search: words in the campaign name');
  keyOf(cfg);
  const match = (name: string) => words.every((w) => name.toLowerCase().includes(w));
  const asked = input.workspace !== undefined && String(input.workspace).trim() ? [await workspaceArg(at, String(input.workspace))] : (await knownWorkspaces(at)).slice(0, SCAN_MAX);
  const { ready, skipped } = await ownKeysFor(cfg, asked.map((w) => w.teamId));
  const workspaces = asked.filter((w) => ready.includes(w.teamId));
  const out: Record<string, unknown>[] = [];
  for (const w of workspaces) {
    const list = await oneAtATime(() => clientFor(cfg, w.teamId).listCampaigns()).catch(() => [] as any[]);
    for (const c of list) if (match(s(c.name))) out.push({ campaign_id: n(c.id), name: s(c.name), status: s(c.status), workspace: { id: w.teamId, client: w.client }, stats: campaignStats(c) });
    if (out.length >= 20) break;
  }
  return { source: 'EmailBison (live)', note: `${out.length} campaign${out.length === 1 ? '' : 's'} in ${workspaces.length} workspace(s)${skipped.length ? `; ${skippedNoKeyLine(skipped.length)}` : ''}`, data: { search: words.join(' '), campaigns: out.slice(0, 20), workspaces_searched: workspaces.length } };
}

export const BISON_TOOLS = [
  { name: 'emailbison_campaign', description: 'One EmailBison campaign read LIVE from EmailBison (read-only): name, client/workspace, status, stats (sent, contacted, replies, interested, bounced, bounce %, completion), settings (max emails / new leads per day, plain text, tracking) and number of sender inboxes. Use the campaign number (e.g. 607).', input_schema: { type: 'object', properties: { campaign_id: { type: 'integer', minimum: 1 }, workspace: { type: 'string', description: 'Optional client name or workspace id when known' } }, required: ['campaign_id'], additionalProperties: false } },
  { name: 'emailbison_find', description: 'Find EmailBison campaigns LIVE by words in their name (read-only), in one client workspace or across the active ones: id, name, status, client, stats.', input_schema: { type: 'object', properties: { search: { type: 'string' }, workspace: { type: 'string', description: 'Optional client name or workspace id' } }, required: ['search'], additionalProperties: false } },
] as const;
