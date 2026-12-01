// Warm-up off for bounces, checked (Alex 2026-12-01: "turn off the old alert automations tonight"). EmailBison pauses an
// inbox's warm-up when it receives or causes bounces; n8n turns it back on 24 h later, and the old Airtable task
// "Verify Resumed Warm Up" checked that it did. Now:
//   • every read of the inboxes (HQ Deliverability, and atlas.tasks every 30 minutes) records when HQ first saw each
//     inbox with warm-up off for bounces (hq_warmup_bounce_off; gone = forgotten);
//   • after WARMUP_BOUNCE.redAfterMs (48 h) it is a red flag on Deliverability (listed first, and the existing
//     "inboxes with warm-up off" push fires), and Atlas gets ONE task listing them ("Turn warm-up back on"), closed
//     by itself when none is left. An inbox already off when tracking began has an unknown age: it is flagged at once
//     (it has been off at least since then; n8n should have fixed it within a day).
// Writes only HQ's own Postgres tables. Nothing in EmailBison or Airtable changes here.
import type { Db } from '../db/pool.js';
import { CLEARED, alertTaskState, markCleared, trackClose, trackTask } from './agentTasks.js';
import { addDays, nyDate } from './tasks.js';

export const WARMUP_BOUNCE = { redAfterMs: 48 * 3_600_000, taskKey: 'warmup-bounce', listMax: 12 } as const;
const STARTED = '*';

export interface BounceOffSeen { since: string; known: boolean }

/**
 * Record the inboxes with warm-up off for bounces now (Airtable record ids): new ones from now, the ones no longer off
 * are forgotten. The first call ever marks every inbox it sees as "age unknown". Returns id → first seen.
 */
export async function recordBounceOff(db: Db, ids: string[], now = new Date()): Promise<Map<string, BounceOffSeen>> {
  const uniq = [...new Set(ids.filter((x) => x && x !== STARTED))];
  const began = (await db.query(`INSERT INTO hq_warmup_bounce_off (account_rec, first_seen, known) VALUES ($1, $2, true) ON CONFLICT (account_rec) DO NOTHING RETURNING account_rec`, [STARTED, now])).rows.length > 0;
  if (uniq.length) {
    await db.query(`INSERT INTO hq_warmup_bounce_off (account_rec, first_seen, known) SELECT x, $2, $3 FROM unnest($1::text[]) AS x ON CONFLICT (account_rec) DO NOTHING`, [uniq, now, !began]);
  }
  await db.query(`DELETE FROM hq_warmup_bounce_off WHERE account_rec <> $1 AND NOT (account_rec = ANY($2::text[]))`, [STARTED, uniq]);
  const rows = (await db.query(`SELECT account_rec, first_seen, known FROM hq_warmup_bounce_off WHERE account_rec = ANY($1::text[])`, [uniq])).rows;
  return new Map(rows.map((r) => [String(r.account_rec), { since: new Date(r.first_seen).toISOString(), known: r.known === true }]));
}

/** Off for bounces 48 h or more (or since before tracking began). Pure. */
export const bounceOffLate = (e: BounceOffSeen | undefined, now = new Date()): boolean =>
  !!e && (!e.known || now.getTime() - Date.parse(e.since) >= WARMUP_BOUNCE.redAfterMs);

/** "52 h" / "since before 12/1" for one inbox. Pure. */
export function bounceOffAge(e: BounceOffSeen, now = new Date()): string {
  const d = nyDate(new Date(e.since));
  if (!e.known) return `since before ${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const h = Math.floor((now.getTime() - Date.parse(e.since)) / 3_600_000);
  return h >= 72 ? `${Math.floor(h / 24)} days` : `${h} h`;
}

export interface LateInbox { id: string; email: string; client: string; seen: BounceOffSeen }
/** Atlas's one task: open or update it while any inbox is late, close it when none is. Never throws. */
export async function syncWarmupTask(db: Db, late: LateInbox[], now = new Date()): Promise<'open' | 'closed' | 'kept_closed'> {
  const cleared = 'warm-up is back on for every inbox that was paused for bounces';
  if (!late.length) {
    await trackClose(db, WARMUP_BOUNCE.taskKey, `${CLEARED} ${cleared}`);
    await markCleared(db, WARMUP_BOUNCE.taskKey, cleared).catch(() => undefined);
    return 'closed';
  }
  // Closed by Atlas's worker (e.g. it chose to keep warm-up off on an inbox that caused bounces): opened again only for
  // an inbox that went past 48 h after that.
  const st = await alertTaskState(db, WARMUP_BOUNCE.taskKey).catch(() => null);
  if (st?.status === 'done' && !st.cleared && st.doneAt) {
    const doneAt = Date.parse(st.doneAt);
    if (!late.some((x) => x.seen.known && Date.parse(x.seen.since) + WARMUP_BOUNCE.redAfterMs > doneAt)) return 'kept_closed';
  }
  const list = [...late].sort((a, b) => a.seen.since.localeCompare(b.seen.since) || a.email.localeCompare(b.email));
  const shown = list.slice(0, WARMUP_BOUNCE.listMax).map((x) => `${x.email}${x.client ? ` (${x.client})` : ''}: off ${bounceOffAge(x.seen, now)}`);
  const n = list.length;
  await trackTask(db, {
    // An open task keeps the status its worker gave it (in progress, waiting on Alex); a new or closed one opens.
    agent: 'Atlas', key: WARMUP_BOUNCE.taskKey, title: 'Turn warm-up back on (paused for bounces 48 h+)', ...(st && st.status !== 'done' ? {} : { status: 'open' as const, due: addDays(nyDate(now), 1) }), priority: 'high',
    client: [...new Set(list.map((x) => x.client).filter(Boolean))].join(', ').slice(0, 120),
    link: 'deliverability',
    note: `${n} inbox${n === 1 ? '' : 'es'} still with warm-up off 48 h+ after EmailBison paused ${n === 1 ? 'it' : 'them'} for bounces (n8n should turn it back on after 24 h).`,
    details: [
      `Problem: warm-up is still off on ${n} inbox${n === 1 ? '' : 'es'} after a bounce pause; the n8n re-enable did not happen (this replaces the old "Verify Resumed Warm Up" task).`,
      `Data:\n${shown.join('\n')}${n > shown.length ? `\n+${n - shown.length} more on HQ Deliverability` : ''}`,
      'Check: 1) the inbox is still connected in EmailBison (reconnect first if not); 2) its bounce counts (warmup_bounces_caused_count: if it CAUSED bounces, warm-up should stay off and the inbox may need resting or replacing); 3) the n8n workflow that turns warm-up back on ran for it.',
      'Proposed next step: received bounces only → turn warm-up back on in EmailBison (HQ Deliverability → the warm-up Fix it). Caused bounces → keep it off and propose a rest or replacement card for Alex. Then tell Riley if the n8n re-enable did not run.',
      'Why: an inbox with warm-up off loses reputation, and the campaigns that use it send from a colder inbox.',
    ].join('\n\n'),
  });
  return 'open';
}
