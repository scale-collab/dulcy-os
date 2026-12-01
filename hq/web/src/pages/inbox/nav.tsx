// Inbox navigation and freshness (Josh's walkthrough, 2026-12-01):
//   - Previous / Next between conversations ("right now it looks like you only can do one at a time"): big arrow
//     buttons in the sticky bar (in reach on a phone), and ← / → or K / J on a computer. The full list remembers its
//     order (this tab only), so an opened conversation can step to the one above or below it without going back.
//   - "Synced <time>": a reply sent by hand in EmailBison updates HQ by itself; this line says when HQ last read.
//   - usePoll: data refreshes when the page gets focus again and every ~60 s (the live stream can drop on a phone).
import { useEffect, useRef } from 'react';
import { cx, Icon } from '../../ui';
import { nyDateTime } from '../../dates';

/** One arrow button (disabled at the ends of the line). */
export function NavArrows({ which, onClick, className }: { which: 'prev' | 'next'; onClick: (() => void) | null; className?: string }) {
  const label = which === 'prev' ? 'Previous conversation' : 'Next conversation';
  return (
    <button type="button" onClick={onClick ?? undefined} disabled={!onClick} aria-label={label} title={`${label} (${which === 'prev' ? '←' : '→'})`} data-nav={which}
      className={cx('inline-flex min-h-12 min-w-12 items-center justify-center rounded-xl border border-line bg-surface text-fg shadow-card transition hover:bg-hover disabled:opacity-35', className)}>
      <Icon name={which === 'prev' ? 'arrowLeft' : 'arrowRight'} size={20} strokeWidth={2.2} />
    </button>
  );
}

/** Refresh on focus / tab shown, and every `ms` while the tab is visible. `reload` must be quiet. */
export function usePoll(reload: () => void, ms = 60_000): void {
  const ref = useRef(reload); ref.current = reload;
  useEffect(() => {
    let last = Date.now();
    const go = () => { if (document.visibilityState !== 'visible') return; last = Date.now(); ref.current(); };
    const h = window.setInterval(go, ms);
    // Back on the tab after a while: read again (at most once per 5 s).
    const onFocus = () => { if (Date.now() - last > 5_000) go(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { window.clearInterval(h); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [ms]);
}

/** "Synced 2:14 PM · replies you send in EmailBison show here by themselves." */
export function SyncedLine({ readAt, lastManualSend, className }: { readAt?: string; lastManualSend?: string | null; className?: string }) {
  if (!readAt) return null;
  return (
    <p className={cx('flex flex-wrap items-center gap-x-1.5 text-xs text-muted', className)} data-testid="synced">
      <Icon name="refresh" size={12} />
      <span>Synced {nyDateTime(readAt)}. Replies you send in EmailBison update here by themselves within a few minutes: nothing to update by hand.</span>
      {lastManualSend && <span>Last reply sent from EmailBison: {nyDateTime(lastManualSend)}.</span>}
    </p>
  );
}

// ---------- the list's order, for Previous / Next on an opened conversation ----------
const KEY = 'hq.inbox.nav';
/** Remember the list on screen (ids in order) and a label for it. This tab only. */
export function rememberList(ids: string[], label: string): void {
  try { sessionStorage.setItem(KEY, JSON.stringify({ ids: ids.slice(0, 500), label: label.slice(0, 80) })); } catch { /* private window */ }
}
/** The conversation before and after this one in the remembered list (null at the ends or when unknown). */
export function neighbours(id: string): { prev: string | null; next: string | null; pos: number; total: number; label: string } {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    const ids: string[] = Array.isArray(v?.ids) ? v.ids.filter((x: unknown) => typeof x === 'string') : [];
    const i = ids.indexOf(id);
    if (i < 0) return { prev: null, next: null, pos: 0, total: 0, label: '' };
    return { prev: ids[i - 1] ?? null, next: ids[i + 1] ?? null, pos: i + 1, total: ids.length, label: String(v?.label ?? '') };
  } catch { return { prev: null, next: null, pos: 0, total: 0, label: '' }; }
}
