import { loadConfig } from './config.js';
import { createPool, migrate } from './db/pool.js';
import { createServer } from './http.js';
import { workLoop } from './worker.js';
import { startAirtableBridge, startDecisions, startScheduler } from './scheduler.js';
import { startPushLoop } from './hq/pushWatch.js';
import { startUrgentLoop } from './hq/urgentCalls.js';
import { startAgentWatch } from './hq/agentWatch.js';
import { startAgentFires } from './agents/fire.js';
import { startTaskListener } from './instant/taskNotify.js';
import { refreshHookSecrets, startHookSecretRefresh } from './instant/secrets.js';
import { moneyGoogleWarning } from './hq/auth.js';
import { startDeployWatch } from './hq/deployNeeded.js';
import { startTaskWaits } from './hq/taskWaits.js';
import { createAirtableClient } from './providers/airtable.js';

const cfg = loadConfig();
const db = createPool(cfg.databaseUrl);
await migrate(db);
// Webhook secrets from the hook_secrets table (hooks connect / hooks secret) join the .env ones before anything starts.
await refreshHookSecrets(db, cfg).catch((e) => console.error(JSON.stringify({ level: 'error', message: 'hook secrets not loaded', err: String(e) })));

// MONEY_REQUIRES_GOOGLE on without Google sign-in: money stays locked (fail closed); say so once at startup.
const moneyWarn = moneyGoogleWarning(cfg);
if (moneyWarn) console.warn(JSON.stringify({ level: 'warn', message: moneyWarn }));

const server = createServer(db, cfg);
server.listen(cfg.port, () => console.log(JSON.stringify({ level: 'info', message: 'engine listening', port: cfg.port, dryRun: cfg.dryRun })));

const stop = new AbortController();
startHookSecretRefresh(db, cfg, stop.signal);
// WORKER_CONCURRENCY parallel loops (claims use FOR UPDATE SKIP LOCKED, one active job per record+kind).
const loop = Promise.all(Array.from({ length: Math.max(1, Number(process.env.WORKER_CONCURRENCY) || 1) }, () => workLoop(db, cfg, stop.signal)));
startScheduler(db, cfg, stop.signal);
startAirtableBridge(db, cfg, stop.signal);
startDecisions(db, cfg, stop.signal);
// HQ phone notifications (Web Push): the watch loop, every minute while a device has them on.
startPushLoop(db, cfg, stop.signal);
// Urgent phone calls to Alex's mobile (Twilio), every minute; off unless URGENT_CALLS=on and Twilio is set up.
startUrgentLoop(db, cfg, stop.signal);
// Agents tell Alex in chat (2026-11-30): Riley when the n8n error check is late, Cole on new incoming Close messages.
startAgentWatch(db, cfg, stop.signal);
// Agents start instantly: sends the routine starts that waited out their 2-minute window (or a 429).
startAgentFires(db, cfg, stop.signal);
// HQ task changes (also from the agent-task CLI) move the open Team pages at once (progress bars).
startTaskListener(cfg.databaseUrl, stop.signal);
// Deploy needed: every 3 minutes, what GitHub main has that this engine does not (owner's To-do, Today, one push).
startDeployWatch(db, cfg, stop.signal);
// "Waiting on you" means a real card (2026-11-30): every 5 minutes (and after each decision) every agent's tasks are
// checked against the facts: live card, decided card, deploy, no worker (hq/taskWaits.ts).
startTaskWaits(db, cfg, stop.signal, cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : null);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    stop.abort();
    server.close();
    await loop.catch(() => undefined);
    await db.end();
    process.exit(0);
  });
}
