// HQ pages never wait on Airtable (2026-11-30, after Today on 2026-11-29). Cold loads were measured at 7.5 s
// (Campaigns) and 9.2 s (Clients): every Airtable request is paced (one start every 220 ms for the whole
// engine), and each page read its sources from scratch whenever their short caches (60 s) had expired.
// Now, while the Today refresher runs (TODAY_REFRESH_MIN, an owner used HQ in the last 30 minutes):
//   • in the same refresh cycle it also reads the pages' sources (campaigns, inboxes, clients + call feedback,
//     money) in the background, and swaps each in only when its read is done (the copy served never empties);
//   • a copy is served up to warmTtl (the refresh interval + 2 minutes) instead of its normal 60 seconds;
//   • after something changed (a press, a job end: the live event drops the cache), a page waits at most
//     PAGE_BUDGET_MS for the fresh read; if it is not there yet the last copy is served at once, and the open
//     page is told (live, notify only) when the fresh one lands, so it reloads from it.
// Without the refresher (tests with a fake Airtable, TODAY_REFRESH_MIN=0) everything behaves as before.
import { publish, type LiveTopic } from '../instant/live.js';

let warmMs = 0;
/** The Today refresher turns this on (ms a warm copy may be served) and off (0). */
export function setPagesWarm(ms: number): void { warmMs = ms > 0 ? ms : 0; }
export const pagesWarm = (): boolean => warmMs > 0;
/** A cache's time to live: its own, or longer while the refresher keeps it warm. */
export const warmTtl = (normal: number): number => (warmMs > 0 ? Math.max(normal, warmMs) : normal);
/** How long a page waits for a fresh read when it has a last copy to fall back on. */
export const PAGE_BUDGET_MS = 1_200;

/**
 * The fresh read if it lands within the budget, else the last good copy (and the open pages of `topic` are told
 * when the fresh one lands). Only while warm and with a copy; otherwise simply the fresh read.
 */
export async function freshOrLast<T>(fresh: Promise<T>, last: T | undefined, topic: LiveTopic, budgetMs = PAGE_BUDGET_MS): Promise<T> {
  if (last === undefined || !pagesWarm()) return fresh;
  const late = Symbol('late');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const r = await Promise.race([fresh, new Promise<typeof late>((res) => { timer = setTimeout(() => res(late), budgetMs); timer.unref?.(); })]).catch(() => late);
  if (timer) clearTimeout(timer);
  if (r !== late) return r as T;
  fresh.then(() => publish([topic], { notifyOnly: true }), () => undefined);
  return last;
}

/**
 * A cache that a background read can refill without emptying it first: `slot` holds what pages are served,
 * `last` the newest good value (kept across a reset, for freshOrLast), `epoch` counts resets so a read that
 * started before a change never replaces the copy made after it.
 */
export interface WarmSlot<T> { slot: { at: number; data: Promise<T> } | null; last: T | undefined; epoch: number }
export const warmSlot = <T>(): WarmSlot<T> => ({ slot: null, last: undefined, epoch: 0 });
/** The cached read (normal TTL, longer while warm); a reset keeps `last`. */
export function cachedRead<T>(w: WarmSlot<T>, read: () => Promise<T>, ttlMs: number, refreshMs: number, refresh = false, now = Date.now()): Promise<T> {
  if (w.slot && now - w.slot.at < (refresh ? refreshMs : warmTtl(ttlMs))) return w.slot.data;
  const data = read();
  w.slot = { at: now, data };
  data.then((v) => { if (w.slot?.data === data) w.last = v; }, () => { if (w.slot?.data === data) w.slot = null; });
  return data;
}
/** Read again in the background and swap in when done (the served copy stays until then). Never throws. */
export async function prime<T>(w: WarmSlot<T>, read: () => Promise<T>): Promise<boolean> {
  const epoch = w.epoch; const started = Date.now();
  try {
    const v = await read();
    if (epoch !== w.epoch) return false; // something changed meanwhile: the next look reads fresh
    w.slot = { at: started, data: Promise.resolve(v) }; w.last = v;
    return true;
  } catch { return false; }
}
/** Something changed: the next look reads fresh (the last copy stays for freshOrLast). */
export function resetSlot<T>(w: WarmSlot<T>): void { w.slot = null; w.epoch++; }
