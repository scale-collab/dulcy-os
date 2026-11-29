// HQ task changes from any process move the open pages (2026-11-29: the progress bar must move without
// a refresh). A trigger on hq_agent_tasks sends pg_notify('hq_agent_tasks', <agent>) on every visible
// change (schema.sql), so a change made outside this server (the agent-task CLI) is seen too. The
// server keeps one listening connection and turns each note into a live event for Team / Needs you.
// Changes made inside this process also publish directly (agentTasks.ts); a double is merged by the
// stream's 250 ms batching.
import pg from 'pg';
import { OWNER_ONLY } from '../hq/agents.js';
import { publish } from './live.js';

export const TASK_CHANNEL = 'hq_agent_tasks';

/** Listen until the signal ends; reconnects after 5 s when the connection drops. Never throws. */
export function startTaskListener(databaseUrl: string, signal: AbortSignal): void {
  let client: pg.Client | null = null;
  let timer: NodeJS.Timeout | null = null;
  const again = () => { if (!signal.aborted && !timer) timer = setTimeout(() => { timer = null; void connect(); }, 5_000); };
  const connect = async () => {
    if (signal.aborted) return;
    const c = new pg.Client({ connectionString: databaseUrl });
    client = c;
    c.on('error', () => { void c.end().catch(() => undefined); if (client === c) client = null; again(); });
    c.on('notification', (n) => {
      if (n.channel !== TASK_CHANNEL) return;
      publish(['team', 'needs'], { ownerOnly: OWNER_ONLY.includes(String(n.payload ?? '')) });
    });
    try { await c.connect(); await c.query(`LISTEN ${TASK_CHANNEL}`); }
    catch (e) {
      console.error(JSON.stringify({ level: 'warn', message: 'task change listener not connected; retrying', err: String((e as Error).message ?? e).slice(0, 200) }));
      void c.end().catch(() => undefined); if (client === c) client = null; again();
    }
  };
  signal.addEventListener('abort', () => { if (timer) clearTimeout(timer); void client?.end().catch(() => undefined); });
  void connect();
}
