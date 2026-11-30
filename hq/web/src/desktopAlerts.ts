// Desktop alerts for new replies (Alex 2026-11-30: Josh gets desktop notifications in the HQ Inbox for new replies;
// "I didn't test desktop notifications"). The browser's own Notification API on a computer (Chrome, Safari, Edge), no
// app install and no phone push: while an HQ tab is open on that computer, each NEW prospect reply in the Inbox shows a
// desktop notification; a click opens that thread in HQ.
//   • Permission comes from a clear button (Inbox "Turn on desktop alerts", or Notifications → Desktop alerts):
//     browsers only ask in answer to a click. The per-person switch is kept on the server (desktopReplies on
//     /hq/api/push/settings: members on by default, the owner off), the permission per browser.
//   • New replies come from the live stream (GET /hq/api/events "inbox" changes): the Inbox list of today is read
//     again and replies not seen before in this tab are shown (the first read only records what is there).
//   • At most 4 notifications at once; more come as one "N new replies".
import { useEffect, useSyncExternalStore } from 'react';
import { api, type InboxList, type InboxRow } from './api';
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

const replyKey = (r: Pick<InboxRow, 'id' | 'at'>) => `${r.id}|${r.at}`;
/** A prospect's reply waiting on us (not our own message, not a follow-up we plan). Pure. */
export const isNewReply = (r: Pick<InboxRow, 'kind' | 'lastSentByUs'>) => r.kind === 'reply' && !r.lastSentByUs;
export const MAX_AT_ONCE = 4;

/** Which rows are new since the keys already seen. Pure. */
export function freshReplies(rows: InboxRow[], seen: Set<string>): InboxRow[] {
  return rows.filter((r) => isNewReply(r) && !seen.has(replyKey(r)));
}

function show(rows: InboxRow[]): void {
  const open = (id: string) => () => { try { window.focus(); } catch { /* ignore */ } window.location.hash = `#/thread/${id}`; };
  if (rows.length > MAX_AT_ONCE) {
    const n = new Notification(`${rows.length} new replies in the Inbox`, { body: rows.slice(0, 3).map((r) => `${r.prospect || r.email} (${r.client})`).join(' · '), tag: 'hq-replies' });
    n.onclick = () => { try { window.focus(); } catch { /* ignore */ } window.location.hash = '#/inbox'; n.close(); };
    return;
  }
  for (const r of rows) {
    const who = r.prospect || r.email || 'A prospect';
    const n = new Notification(`New reply: ${who}${r.company ? ` at ${r.company}` : ''}`, { body: [r.client, r.summary?.said || r.theySaid].filter(Boolean).join(' · ').slice(0, 180), tag: `hq-reply-${r.id}` });
    n.onclick = () => { open(r.id)(); n.close(); };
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
    let seen: Set<string> | null = null;
    let t: number | undefined;
    api<{ desktopReplies?: boolean }>('/push/settings').then((s) => { if (!stop) setDesktopEnabled(s.desktopReplies === true); }).catch(() => undefined);
    const look = () => {
      t = undefined;
      if (stop || enabled !== true || Notification.permission !== 'granted') { seen = null; return; }
      api<InboxList>('/inbox?tab=all&when=today').then((x) => {
        if (stop) return;
        const keys = new Set(x.rows.filter(isNewReply).map(replyKey));
        if (seen) { const fresh = freshReplies(x.rows, seen); if (fresh.length) show(fresh); for (const k of keys) seen.add(k); }
        else seen = keys; // the first read only records what is there
      }).catch(() => undefined);
    };
    const kick = () => { if (t === undefined) t = window.setTimeout(look, 1_500); };
    const off = onLive((c) => { if (c === 'resync' || c.topic === 'inbox') kick(); });
    // Switched on (button) → record what is there now.
    const onSwitch = () => { if (enabled === true) kick(); else seen = null; };
    subs.add(onSwitch);
    kick();
    return () => { stop = true; off(); subs.delete(onSwitch); window.clearTimeout(t); };
  }, [on]);
}
