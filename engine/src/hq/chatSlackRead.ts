// HQ chat: slack_read, every agent reads Slack (Alex 2026-12-02: full read access to every connected system; the audit
// found no Slack read in chat). A client's channel (by client name, from Workspace IDs → Slack Channel) or a channel id,
// any number of days back (up to 365), with names instead of user ids; or one thread in full. Read-only: posting stays a
// draft card (draft_slack / draft_slack_post) or a Run Change. The bot reads only channels it is a member of.
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import { defaultSlackReader } from './slackWatch.js';

const n = (v: unknown, d: number, max: number) => Math.min(max, Math.max(1, Math.trunc(Number(v) || d)));

export async function slackRead(cfg: Config, at: Pick<HqAirtable, 'list'> | undefined, input: { client?: unknown; channel?: unknown; days?: unknown; thread_ts?: unknown; limit?: unknown }) {
  const reader = defaultSlackReader(cfg, at);
  if (!reader) throw new Error('Slack is not connected on this server (no SLACK_BOT_TOKEN)');
  let channel = String(input.channel ?? '').trim();
  let client = '';
  if (!channel) {
    const want = String(input.client ?? '').trim().toLowerCase();
    if (!want) throw new Error('client (name) or channel (id, e.g. C0123ABCD) is needed');
    const list = await reader.channels();
    const hit = list.find((c) => c.client.toLowerCase() === want) ?? list.find((c) => c.client.toLowerCase().includes(want));
    if (!hit) throw new Error(`no Slack channel on file for "${String(input.client)}" (Workspace IDs → Slack Channel). Clients with one: ${list.map((c) => c.client).join(', ')}`);
    channel = hit.channel; client = hit.client;
  }
  if (!/^[CGD][A-Z0-9]{6,}$/.test(channel)) throw new Error('channel must be a Slack channel id like C0123ABCD');
  const limit = n(input.limit, 200, 1000);
  const msgs = input.thread_ts
    ? await reader.replies(channel, String(input.thread_ts), limit)
    : await reader.history(channel, String(Math.floor(Date.now() / 1000) - n(input.days, 14, 365) * 86_400), limit);
  const names = new Map<string, string>();
  for (const m of msgs) if (m.user && !names.has(m.user)) names.set(m.user, (await reader.user(m.user))?.name ?? m.user);
  const rows = msgs.slice(0, limit).map((m) => ({
    ts: m.ts, when: new Date(Number(m.ts) * 1000).toISOString(), who: m.bot ? 'bot' : names.get(m.user) ?? m.user,
    text: m.text.length > 4000 ? `${m.text.slice(0, 4000)}… (HQ shortened this Slack message; Slack has it whole)` : m.text, ...(m.threadTs && m.threadTs !== m.ts ? { in_thread: m.threadTs } : {}), ...(m.files.length ? { files: m.files } : {}),
  }));
  return { source: `Slack${client ? ` (${client})` : ''}`, note: `${rows.length} message${rows.length === 1 ? '' : 's'}${input.thread_ts ? ' in the thread' : ''}`, data: { channel, client: client || null, messages: rows } };
}

export const SLACK_READ_TOOL = {
  name: 'slack_read',
  description: "Read Slack (read-only): a client's shared channel by client name, or any channel id the bot is in, up to 365 days back, with people's names; or one thread in full (thread_ts). Use it for anything a client said, asked or was promised in Slack, before saying you don't know.",
  input_schema: {
    type: 'object',
    properties: {
      client: { type: 'string', description: 'Client name: their shared Slack channel' },
      channel: { type: 'string', description: 'Or a Slack channel id, e.g. C0123ABCD' },
      days: { type: 'integer', minimum: 1, maximum: 365, description: 'How far back (default 14)' },
      thread_ts: { type: 'string', description: 'One thread in full (its first message ts)' },
      limit: { type: 'integer', minimum: 1, maximum: 1000 },
    },
    additionalProperties: false,
  },
} as const;
