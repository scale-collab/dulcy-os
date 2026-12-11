import { loadConfig } from './config.js';
import { createPool, migrate } from './db/pool.js';
import { createServer } from './http.js';
import { drain, jobsRunning, SHUTDOWN_WAIT_MS, workerConcurrency, workLoop } from './worker.js';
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
import { startCardRevisions } from './hq/cardRevise.js';
import { createAirtableClient } from './providers/airtable.js';
import { setUsageSink } from './providers/claude.js';
import { setOpenAiUsageSink } from './providers/openai.js';
import { startMirror } from './airtable/mirror.js';
import { startMirrorFiles } from './airtable/mirrorFiles.js';
import { AreaStore, setAgentArea } from './agentArea/store.js';
import { startAreaLateRows } from './agentArea/move.js';
import { startAreaBridge } from './agentArea/bridge.js';
import { aiUsageSink, startAiSpendAlert } from './hq/aiSpend.js';

const cfg = loadConfig();
const db = createPool(cfg.databaseUrl);
await migrate(db);
// Airtable → Postgres step 2 (Alex 2026-12-11): a table switched to Postgres (`cli.js airtable-area move`) is served
// from there by every Airtable client; nothing is switched by default. The Airtable reader is only the just-moved net.
const rawAt = cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl, route: false }) : null;
setAgentArea(new AreaStore(db, { pull: rawAt ? (t, id) => rawAt.get(t, id, []) : undefined }));
// AI spend (Alex 2026-12-04): every Claude call's tokens, for Ledger's weekly report; OpenAI calls too (2026-12-11).
const usage = aiUsageSink(db);
setUsageSink(usage);
setOpenAiUsageSink(usage);
// Webhook secrets from the hook_secrets table (hooks connect / hooks secret) join the .env ones before anything starts.
await refreshHookSecrets(db, cfg).catch((e) => console.error(JSON.stringify({ level: 'error', message: 'hook secrets not loaded', err: String(e) })));

// MONEY_REQUIRES_GOOGLE on without Google sign-in: money stays locked (fail closed); say so once at startup.
const moneyWarn = moneyGoogleWarning(cfg);
if (moneyWarn) console.warn(JSON.stringify({ level: 'warn', message: moneyWarn }));

const server = createServer(db, cfg);
server.listen(cfg.port, () => console.log(JSON.stringify({ level: 'info', message: 'engine listening', port: cfg.port, dryRun: cfg.dryRun })));

const stop = new AbortController();
startHookSecretRefresh(db, cfg, stop.signal);
// WORKER_CONCURRENCY parallel loops (default 5, Alex 2026-12-04: one long job must not hold up every approval) (claims use FOR UPDATE SKIP LOCKED, one active job per record+kind).
const loop = Promise.all(Array.from({ length: workerConcurrency() }, () => workLoop(db, cfg, stop.signal)));
startScheduler(db, cfg, stop.signal);
startAirtableBridge(db, cfg, stop.signal);
startDecisions(db, cfg, stop.signal);
// AI spend alert (Alex 2026-12-11): today's Claude + OpenAI spend over AI_SPEND_ALERT_USD → one Ledger report in HQ a day.
startAiSpendAlert(db, cfg, stop.signal);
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
// Request changes (2026-12-02): every 20 s the locked cards' revisions move on (the revised card replaces the old one,
// or the wait runs out and the card unlocks) (hq/cardRevise.ts).
startCardRevisions(db, cfg, stop.signal);
// Airtable → Postgres copy (migration step 1, Alex 2026-12-10): read-only, about 1 Airtable read a second at most, secrets
// never copied (airtable/mirror.ts). AIRTABLE_MIRROR=off stops it. Nothing reads the copy yet.
if (cfg.airtableMirrorOn && cfg.airtableApiKey) {
  startMirror({ db, at: createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }), gapMs: cfg.airtableMirrorGapMs, pagesPerRun: cfg.airtableMirrorPagesPerRun }, stop.signal);
  // Its attachments onto the server (2026-12-10): from Airtable's file links, bounded, never under 1.5 GB disk free.
  if (cfg.airtableMirrorFilesOn) startMirrorFiles({ db, dir: cfg.airtableMirrorFilesDir }, stop.signal);
}
// Rows something still writes to a moved table in Airtable are copied in every 5 minutes (and logged).
startAreaLateRows(db, stop.signal);
// Step 3: Emails and Reply Agent Events, once moved, pull what n8n and the Airtable automations change (every 30 s).
if (rawAt) startAreaBridge(db, rawAt, stop.signal);
// Copy-change cards drawn like the copy card (Alex 2026-12-08): open ones made earlier are redrawn once at start.
if (cfg.airtableApiKey) {
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  void import('./campaign/copyCard.js').then((m) => m.refreshCopyChangeCards(at as any))
    .then((t) => { if (t.length) console.log(JSON.stringify({ level: 'info', message: 'copy cards redrawn', cards: t })); })
    .catch((e) => console.error(JSON.stringify({ level: 'error', message: 'copy cards not redrawn', err: String(e) })));
}

// A deploy (SIGTERM): take no new job, let the running one finish (at most SHUTDOWN_WAIT_MS, 2.5 min; worker.ts drain),
// keep HQ answering meanwhile, then stop. docker-compose.yml stop_grace_period (3 min) is the backstop.
let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    stop.abort();
    const capMs = Number(process.env.SHUTDOWN_WAIT_MS) > 0 ? Number(process.env.SHUTDOWN_WAIT_MS) : SHUTDOWN_WAIT_MS;
    const n = jobsRunning();
    if (n) console.log(JSON.stringify({ level: 'info', message: 'stopping: letting the running job finish first', jobs: n, capMs }));
    const finished = await drain(loop, capMs);
    if (!finished) console.warn(JSON.stringify({ level: 'warn', message: 'stopping anyway: a job is still running after the wait; it is picked up again after the restart', jobs: jobsRunning(), capMs }));
    server.close();
    if (finished) await db.end().catch(() => undefined);
    process.exit(0);
  });
}
