// HQ chat: api_read, any read (GET) in any connected system, for every agent (Alex 2026-12-09: "if I'm asking an AI
// agent to use anything in the systems we have hooked up, why can't it use it?"). The systems are hq/connected.ts.
// Money systems (Xero, Mercury) only for Alex; his Google only in his own chats. Changes go on a Run Change card.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { SERVICES, SERVICE_NAMES, callService } from './connected.js';
import { xeroPeriod, periodStamp, type Period } from './periodLabel.js';

const MAX_CHARS = 40_000;

export async function apiRead(db: Db, cfg: Config, who: { owner: boolean; asked: boolean }, input: { system?: unknown; path?: unknown; params?: unknown }, fetchImpl?: typeof fetch) {
  const name = String(input.system ?? '').trim().toLowerCase();
  const s = SERVICES[name];
  if (!s) throw new Error(`system must be one of: ${SERVICE_NAMES.join(', ')}`);
  if (s.money && !who.owner) throw new Error(`${s.label} is money: only Alex's chats read it`);
  if (s.personal && (!who.owner || who.asked)) throw new Error(`${s.label} is Alex's own account: read in his own chats only`);
  const params = input.params && typeof input.params === 'object' ? input.params as Record<string, unknown> : {};
  const raw = await callService(db, cfg, name, 'GET', String(input.path ?? ''), { params, fetchImpl });
  // A Xero report carries the exact dates it covers, so the answer is labelled from what was read (periodLabel.ts).
  const period: Period | null = name === 'xero' ? xeroPeriod(String(input.path ?? ''), params, raw) : null;
  const data = period ? { period: periodStamp(period), report: raw } : raw;
  let text = JSON.stringify(data);
  const cut = text.length > MAX_CHARS;
  if (cut) text = text.slice(0, MAX_CHARS);
  return { source: s.label, note: cut ? `answer shortened to ${MAX_CHARS} characters: narrow it (fewer fields, a limit, a date range)` : 'read', data: cut ? text : data, ...(period ? { period } : {}) };
}

export function apiReadTool() {
  return {
    name: 'api_read',
    description: `Read ANYTHING in a connected system (GET, read-only), like an employee with the login. Use it whenever a question needs a system and no other tool covers it, before saying you can't. Systems:\n${SERVICE_NAMES.map((n) => `- ${n}: ${SERVICES[n].label}. ${SERVICES[n].about}`).join('\n')}\nTo CHANGE something in one of them, use propose_change with an "api" step.`,
    input_schema: {
      type: 'object',
      properties: {
        system: { type: 'string', enum: SERVICE_NAMES },
        path: { type: 'string', description: 'The API path, e.g. /activity/sms/?lead_id=lead_xxx (Close) or /meetings (Fathom)' },
        params: { type: 'object', description: 'Query parameters (optional)' },
      },
      required: ['system', 'path'],
      additionalProperties: false,
    },
  } as const;
}
