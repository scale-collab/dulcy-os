// Desktop alerts (Alex 2026-11-30: "Is it just inbox replies for the alerts or all replies? It shouldn't just be inbox
// replies. It should be all. Whatever is checked above for what pings you."). The browser's own Notification API on a
// computer (Chrome, Safari, Edge), no app install: while an HQ tab is open on that computer, every kind this person has
// switched on under Notifications (replies, decisions, agent messages, client updates, errors, urgent, …) shows as a
// desktop notification; a click opens the item in HQ.
//   • Permission comes from a clear button (Inbox "Turn on desktop alerts", or Notifications → Desktop alerts): browsers
//     only ask in answer to a click. The per-person switch is kept on the server (desktopReplies on
//     /hq/api/push/settings: members on by default, the owner off), the permission per browser.
//   • What to show comes from the server (POST /hq/api/push/desktop): the same items the phone push gets, already
//     filtered by this person's switches and what they may see. Asked on every live change and once a minute; the
//     first ask only records where the list is (nothing old pops up).
//   • At most 4 notifications at once; more come as one "N new in HQ".
import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
import { onLive } from './live';

const subs = new Set<() => void>();
let enabled: boolean | null = null; // the server switch (null = not read yet)
const emit = () => subs.forEach((f) => f());

/** A computer with the browser's Notification API (not a phone: phones get the push notifications instead). */
export function desktopSupported(): boolean {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod|Android/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return false;
  return true;
}
export const permission = (): NotificationPermission | 'unsupported' => (desktopSupported() ? Notification.permission : 'unsupported');

/** The person's switch (server) and this browser's permission. */
export function useDesktopAlerts(): { supported: boolean; enabled: boolean | null; permission: NotificationPermission | 'unsupported' } {
  const on = useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => enabled);
  return { supported: desktopSupported(), enabled: on, permission: permission() };
}
export function setDesktopEnabled(v: boolean): void { if (enabled !== v) { enabled = v; emit(); } }

/** The click on "Turn on desktop alerts": ask the browser, then switch it on for this person. Returns what happened. */
export async function turnOnDesktopAlerts(): Promise<'on' | 'denied' | 'dismissed' | 'unsupported'> {
  if (!desktopSupported()) return 'unsupported';
  // First thing on the click: the browser only shows its question in answer to a click.
  const p = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (p !== 'granted') { emit(); return p === 'denied' ? 'denied' : 'dismissed'; }
  await api('/push/settings', { method: 'PUT', body: { desktopReplies: true } });
  setDesktopEnabled(true);
  return 'on';
}
export async function turnOffDesktopAlerts(): Promise<void> {
  await api('/push/settings', { method: 'PUT', body: { desktopReplies: false } });
  setDesktopEnabled(false);
}

/** One item the server queued for this person (engine push.ts desktopItems). */
export interface DesktopItem { id: number; type: string; title: string; body: string; url: string; at: string }
export const MAX_AT_ONCE = 4;
/** What to show for one batch: the items one by one, or one summary past MAX_AT_ONCE. Pure. */
export function desktopBatch(items: DesktopItem[]): { title: string; body: string; url: string; tag: string }[] {
  if (items.length > MAX_AT_ONCE) return [{ title: `${items.length} new in HQ`, body: items.slice(0, 3).map((x) => x.title).join(' · '), url: '', tag: 'hq-desktop-batch' }];
  return items.map((x) => ({ title: x.title || 'Dulcy HQ', body: x.body, url: x.url, tag: `hq-${x.type}-${x.id}` }));
}

function show(items: DesktopItem[]): void {
  for (const n0 of desktopBatch(items)) {
    const n = new Notification(n0.title, { body: n0.body.slice(0, 180), tag: n0.tag });
    n.onclick = () => { try { window.focus(); } catch { /* ignore */ } window.location.hash = n0.url.startsWith('#') ? n0.url : `#/${n0.url || 'today'}`; n.close(); };
  }
}

/**
 * App-wide, while signed in (staff, not "view as"): reads the switch once, then on every Inbox change shows the new
 * replies as desktop notifications (only with the switch on and the browser's permission given).
 */
export function useDesktopReplyAlerts(on: boolean): void {
  useEffect(() => {
    if (!on || !desktopSupported()) return;
    let stop = false;
    let last: number | null = null;
    let t: number | undefined;
    api<{ desktopReplies?: boolean }>('/push/settings').then((s) => { if (!stop) setDesktopEnabled(s.desktopReplies === true); }).catch(() => undefined);
    const look = () => {
      t = undefined;
      if (stop || enabled !== true || Notification.permission !== 'granted') { last = null; return; }
      api<{ on: boolean; lastId: number; items: DesktopItem[] }>('/push/desktop', { body: { after: last } }).then((x) => {
        if (stop) return;
        if (last !== null && x.items.length) show(x.items);
        last = Math.max(last ?? 0, x.lastId, ...x.items.map((i) => i.id));
      }).catch(() => undefined);
    };
    const kick = () => { if (t === undefined) t = window.setTimeout(look, 1_500); };
    // Any live change may have queued something; once a minute also keeps this computer counted as "HQ open".
    const off = onLive(() => kick());
    const every = window.setInterval(kick, 60_000);
    // Switched on (button) → record where the list is now.
    const onSwitch = () => { if (enabled === true) kick(); else last = null; };
    subs.add(onSwitch);
    kick();
    return () => { stop = true; off(); window.clearInterval(every); subs.delete(onSwitch); window.clearTimeout(t); };
  }, [on]);
}
