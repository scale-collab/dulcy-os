import { handleMacUploader } from './hq/macUploader.js';
import { handleAreaLink } from './agentArea/link.js';
import { createAirtableClient } from './providers/airtable.js';
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Db } from './db/pool.js';
import type { Config } from './config.js';
import { enqueue, getJob } from './queue.js';
import { STAGES } from './stages/index.js';
import { createHqHandler, type HqDeps } from './hq/server.js';
import { handleClientPrefsHook } from './hq/clientNotifyPrefs.js';
import { handleHook } from './instant/hooks.js';
import { handleTwilio } from './hq/urgentCalls.js';
import { handleTextInbound } from './hq/portalSms.js';
import { handleTaskLink } from './hq/taskLink.js';
import { handleStoryImage } from './hq/storyImage.js';

/**
 * Requests are signed: header `x-dulcy-timestamp` (ms since epoch) and
 * `x-dulcy-signature` = hex HMAC-SHA256 of `${timestamp}.${rawBody}` with ENGINE_SECRET.
 * Old timestamps are rejected so a captured request can't be replayed.
 */
export function sign(secret: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function verifySignature(cfg: Config, timestamp: string | undefined, signature: string | undefined, body: string, now = Date.now()): string | null {
  if (!timestamp || !signature) return 'missing signature';
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > cfg.maxRequestAgeMs) return 'stale or invalid timestamp';
  const expected = Buffer.from(sign(cfg.engineSecret, timestamp, body), 'hex');
  const got = Buffer.from(signature, 'hex');
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return 'bad signature';
  return null;
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage, limit = 10_000_000): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createServer(db: Db, cfg: Config, hqDeps: HqDeps = {}) {
  const hq = createHqHandler(db, cfg, hqDeps);
  // The agent-area link's client (routes moved tables to Postgres like every other client).
  const areaAt = hqDeps.at ?? (cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : undefined);
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      if (req.method === 'GET' && url.pathname === '/health') {
        await db.query('SELECT 1');
        // commit: the short commit this engine was deployed from (ENGINE_COMMIT), or null when unknown.
        return send(res, 200, { ok: true, dryRun: cfg.dryRun, commit: cfg.engineCommit ? cfg.engineCommit.slice(0, 7) : null });
      }
      // Instant webhooks (2026-11-28): POST /hooks/<source> on the engine host (never on HQ_HOST / PORTAL_HOST).
      // Each source has its own secret or provider signature (src/instant/hooks.ts); no ENGINE_SECRET signature here.
      const host = String(req.headers.host ?? '').split(':')[0].toLowerCase();
      // Client notification settings for n8n (2026-11-30): GET /hooks/client-prefs/<rec>, the n8n / Make hook secret.
      if (url.pathname.startsWith('/hooks/client-prefs/') && host !== cfg.hqHost && host !== cfg.portalHost && await handleClientPrefsHook(db, cfg, req, res, url)) return;
      if (url.pathname.startsWith('/hooks/') && host !== cfg.hqHost && host !== cfg.portalHost && await handleHook(db, cfg, req, res, url)) return;
      // Urgent phone calls (2026-11-29): the signed 15-minute audio link Twilio plays and Twilio's status callback (signature checked).
      // Talk back on those calls (2026-11-30): POST /twilio/talk/<id> answers with the HQ chat model (read-only) and Airtable.
      // Client texts (2026-12-01): POST /twilio/sms, Twilio's "a message comes in" webhook (signature checked): STOP turns Text off.
      if (url.pathname === '/twilio/sms' && host !== cfg.hqHost && host !== cfg.portalHost && await handleTextInbound(db, cfg, req, res, url)) return;
      if (url.pathname.startsWith('/twilio/') && host !== cfg.hqHost && host !== cfg.portalHost && await handleTwilio(db, cfg, req, res, url, Date.now(), { ...hqDeps.urgent, chatModel: hqDeps.urgent?.chatModel ?? hqDeps.chatModel, chatAt: hqDeps.urgent?.chatAt ?? hqDeps.at })) return;
      // Alex's Mac YouTube uploader asks for work once a minute (2026-12-09): src/hq/macUploader.ts, MAC_UPLOADER_KEY.
      if (url.pathname.startsWith('/mac/youtube/') && host !== cfg.hqHost && host !== cfg.portalHost && await handleMacUploader(cfg, req, res, url)) return;
      // Agent routines move their own HQ tasks (2026-11-29): the signed 72-hour link in each start (src/hq/taskLink.ts).
      if (url.pathname.startsWith('/agent-task/') && host !== cfg.hqHost && host !== cfg.portalHost && await handleTaskLink(db, cfg, req, res, url)) return;
      // Agent-area link (Airtable → Postgres step 2, 2026-12-11): cloud agent sessions read and write cards and System Issues.
      if (url.pathname === '/agent-area' && host !== cfg.hqHost && host !== cfg.portalHost && await handleAreaLink(db, cfg, areaAt as any, req, res, url)) return;
      // Finished story images (2026-12-10): GET /story-image/<frame>.jpg?s=<sig>, for HQ and for Instagram to fetch.
      if (url.pathname.startsWith('/story-image/') && await handleStoryImage(db, cfg, req, res, url)) return;
      // Dulcy HQ: /hq/* on any host, everything on HQ_HOST (the engine's signed API is not reachable there).
      if (await hq(req, res, url)) return;

      // Everything else needs a valid signature (GETs sign an empty body).
      const body = req.method === 'POST' ? await readBody(req) : '';
      const err = verifySignature(cfg, req.headers['x-dulcy-timestamp'] as string, req.headers['x-dulcy-signature'] as string, body);
      if (err) return send(res, 401, { error: err });

      if (req.method === 'POST' && url.pathname === '/jobs') {
        let p: { kind?: string; recordId?: string; clientId?: string; input?: Record<string, unknown>; requestId?: string };
        try { p = JSON.parse(body); } catch { return send(res, 400, { error: 'invalid JSON' }); }
        if (!p.kind || !STAGES[p.kind]) return send(res, 400, { error: `unknown kind; known: ${Object.keys(STAGES).join(', ')}` });
        if (!p.recordId || !/^rec[A-Za-z0-9]{14}$/.test(p.recordId)) return send(res, 400, { error: 'recordId must be a record id (rec…)' });
        const def = STAGES[p.kind];
        const r = await enqueue(db, {
          kind: p.kind, recordId: p.recordId, clientId: p.clientId, input: p.input ?? {}, requestId: p.requestId,
          dryRun: cfg.dryRun && !cfg.liveStages.includes(p.kind), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs,
        });
        const code = r.status === 'queued' ? 202 : 200;
        return send(res, code, { status: r.status, jobId: r.job.id, jobStatus: r.job.status });
      }

      const m = url.pathname.match(/^\/jobs\/(\d+)$/);
      if (req.method === 'GET' && m) {
        const j = await getJob(db, Number(m[1]));
        return j ? send(res, 200, j) : send(res, 404, { error: 'not found' });
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', message: 'http error', err: String(e) }));
      // Headers already out (a streamed answer): end it; a second writeHead would throw out of this handler.
      if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
      return send(res, 500, { error: 'internal error' });
    }
  });
}
