// HQ actions that make work ready start it now (Alex 2026-11-28), after HQ has answered the person:
//   decision  (Decisions card, Inbox draft approve/edit/skip) → the Decisions loop starts the approved action / reply
//   idea      (Content idea approved)                         → nothing (2026-12-04: scripts are on demand, see scriptJob)
//   campaign  (a Campaign Center / Lead List Center button, a plan created / approved / rewritten)
//             → the Airtable bridge picks the button up, the Decisions loop starts the approval's action,
//               Atlas / Scribe start a plan or copy that is ready
//   review    (a client approves or asks for changes in the portal) → the campaign pipeline reads the answer now
//             (if Airtable's own automation writes it a moment later, the bridge's look at waiting plans sees it)
// Never throws: the HQ answer was already sent. Open pages and caches are told by the route (hq/live.ts).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { kick } from './kick.js';
import { trigger } from './trigger.js';
import { planWork } from './afterJob.js';
import { campaignsAreOn } from './jobs.js';

export type HqEvent = 'decision' | 'idea' | 'campaign' | 'review';

export async function hqInstant(db: Db, cfg: Config, ev: HqEvent): Promise<string[]> {
  const out: string[] = [];
  try {
    if (ev === 'decision' || ev === 'campaign') { void kick('decisions.loop'); out.push('kick:decisions.loop'); }
    if (ev === 'campaign') {
      void kick('airtable.bridge'); out.push('kick:airtable.bridge');
      const n = await planWork(db, cfg); if (n) out.push(`plan-work:${n}`);
    }
    // 'idea' (an approval) starts nothing (Alex 2026-12-04): scripts are on demand, HQ's "Generate script" (scriptJob below).
    if (ev === 'review' && campaignsAreOn(cfg)) {
      out.push(`campaign.pipeline:${await trigger(db, cfg, { kind: 'campaign.pipeline', recordId: 'campaign-pipeline', reason: 'client answered in the portal' })}`);
    }
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', message: 'hq instant trigger failed', ev, err: String(e) }));
  }
  return out;
}

/**
 * HQ "Generate script" (Alex 2026-12-04: on demand and instant): queue Sienna's script writer for THIS video now.
 * The worker wakes at once. Not gated on SIENNA=on: Alex pressed the button himself.
 */
export async function scriptJob(db: Db, cfg: Config, videoId: string, regenerate = false): Promise<string> {
  return trigger(db, cfg, { kind: 'sienna.prep', recordId: videoId, input: regenerate ? { regenerate: true } : {}, reason: regenerate ? 'HQ Regenerate script' : 'HQ Generate script' });
}
