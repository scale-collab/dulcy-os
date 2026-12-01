// New version check (Josh 2026-12-01: he saw an old version of HQ until he closed and reopened the page).
// The open page knows the build it runs (its entry script, assets/index-<hash>.js); GET /version says which build the
// server serves now (and the engine commit). Asked on load, when the page gets focus again and every 2 minutes.
// A different build: a "New version: tap to refresh" bar, and the page reloads by itself when nobody is using it
// (no key or tap for 3 minutes, nothing being typed, no unsaved draft) or when the tab is hidden.
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Icon } from './ui';

const CHECK_MS = 120_000;
const IDLE_MS = 180_000;

/** This page's own build ('' in dev, where there is no hashed entry). */
export function runningEntry(doc: Document = document): string {
  const el = [...doc.querySelectorAll('script[type="module"][src]')].map((x) => x.getAttribute('src') ?? '').find((x) => /assets\/index-[A-Za-z0-9_-]+\.js/.test(x)) ?? '';
  return /(assets\/index-[A-Za-z0-9_-]+\.js)/.exec(el)?.[1] ?? '';
}
/** Is the server's build newer than this page's? (Unknown either side = no.) Pure. */
export function isNewBuild(running: string, firstCommit: string | null, server: { entry: string | null; commit: string | null }): boolean {
  if (running && server.entry && server.entry !== running) return true;
  return !!firstCommit && !!server.commit && server.commit !== firstCommit;
}
/** Safe to reload without losing anything: nothing focused for typing and no unsaved draft on screen. */
function quietPage(): boolean {
  const a = document.activeElement as HTMLElement | null;
  if (a && (['TEXTAREA', 'INPUT', 'SELECT'].includes(a.tagName) || a.isContentEditable)) return false;
  return !document.querySelector('[data-unsaved="true"]');
}

export function VersionBar() {
  const [stale, setStale] = useState(false);
  const first = useRef<string | null | undefined>(undefined);
  const lastUse = useRef(Date.now());
  useEffect(() => {
    const running = runningEntry();
    let stop = false;
    const check = () => {
      if (stop || document.visibilityState !== 'visible') return;
      api<{ commit: string | null; entry: string | null }>('/version').then((v) => {
        if (first.current === undefined) first.current = v.commit;
        if (isNewBuild(running, first.current ?? null, v)) setStale(true);
      }).catch(() => { /* offline or signed out: try again later */ });
    };
    check();
    const h = window.setInterval(check, CHECK_MS);
    const onVis = () => { if (document.visibilityState === 'visible') check(); };
    const used = () => { lastUse.current = Date.now(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    for (const ev of ['keydown', 'pointerdown', 'touchstart'] as const) window.addEventListener(ev, used, { passive: true });
    return () => {
      stop = true; window.clearInterval(h);
      document.removeEventListener('visibilitychange', onVis); window.removeEventListener('focus', onVis);
      for (const ev of ['keydown', 'pointerdown', 'touchstart'] as const) window.removeEventListener(ev, used);
    };
  }, []);
  // Reload by itself when nobody is using the page (or it is in the background), never over unsaved work.
  useEffect(() => {
    if (!stale) return;
    const h = window.setInterval(() => {
      const idle = Date.now() - lastUse.current > IDLE_MS || document.visibilityState === 'hidden';
      if (idle && quietPage()) window.location.reload();
    }, 15_000);
    return () => window.clearInterval(h);
  }, [stale]);
  if (!stale) return null;
  return (
    <button type="button" onClick={() => window.location.reload()} data-testid="new-version"
      className="fixed inset-x-3 top-[calc(0.5rem+env(safe-area-inset-top))] z-50 mx-auto flex min-h-12 max-w-md items-center justify-center gap-2 rounded-2xl bg-ink px-4 text-sm font-semibold text-ink-fg shadow-pop">
      <Icon name="refresh" size={16} />New version of HQ: tap to refresh
    </button>
  );
}
