// Phone notifications (Web Push), Alex 2026-11-27. The Notifications screen (#/notifications): turn
// them on for this device (the permission request comes from the tap: iOS requires it), the four
// switches, a test, and this person's devices. Plus usePush(): registers the service worker
// (/hq/sw.js), keeps this device's push address fresh and opens the item when a notification is tapped.
// (Which chat is open, so an answer you are looking at is not pushed: presence.ts.)
// Urgent phone calls (owner only, Alex 2026-11-29): the agent phones Alex's mobile for something urgent
// (UrgentCalls below; the server is engine/src/hq/urgentCalls.ts). Never shows a phone number or key.
import { useCallback, useEffect, useRef, useState } from 'react';
import { GmailConnect } from './gmailConnect';
import { FrameioConnect } from './frameioConnect';
import { api, viewingAsMember, type User } from './api';
import { Button, Card, cx, ErrorBox, Icon, PageSkeleton, PageTitle, Pill, SectionHeader, showToast, timeAgo } from './ui';
// Desktop alerts (Alex 2026-11-30): the browser's own notification on a computer, for every kind switched on above.
import { desktopSupported, permission as desktopPermission, turnOffDesktopAlerts, turnOnDesktopAlerts } from './desktopAlerts';

const SW_URL = '/hq/sw.js';
const DEVICE_KEY = 'hq.pushDevice';
const SYNC_KEY = 'hq.pushSynced';
const ROUTE = /^#\/[A-Za-z0-9_\-./%?=&]*$/;

// Per person (Alex 2026-11-30): which kinds ping. Defaults: the owner everything except replies; a member replies only.
export type PushKind = 'decision' | 'agent' | 'client' | 'error' | 'urgent' | 'deploy' | 'good' | 'step' | 'reply';
export type PushSettings = Record<PushKind, boolean>;
interface Device { id: number; label: string; created: string; lastOk: string | null; failing: boolean }
interface SettingsData { settings: PushSettings; desktopReplies?: boolean; devices: Device[]; limits: { perMinute: number; perDay: number; groupMinutes: number; agentMinutes?: number }; role: string }

// ---------- browser helpers ----------
export const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
export const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches === true || (navigator as unknown as { standalone?: boolean }).standalone === true;
const store = { get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k: string, v: string | null) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private window */ } } };

function keyBytes(b64: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function sameKey(sub: PushSubscription, key: Uint8Array): boolean {
  const k = sub.options?.applicationServerKey;
  if (!k) return true; // the browser does not say: keep it
  const a = new Uint8Array(k);
  return a.length === key.length && a.every((x, i) => x === key[i]);
}
/** The service worker for the whole site (scope /: HQ runs at / on hq.dulcy.io and at /hq/). */
async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  try { return await navigator.serviceWorker.register(SW_URL, { scope: '/' }); } catch { return null; }
}
/** This device's push address, made with the server's current key (an old key's address is replaced). */
async function subscribe(reg: ServiceWorkerRegistration, publicKey: string): Promise<PushSubscription> {
  const key = keyBytes(publicKey);
  const old = await reg.pushManager.getSubscription();
  if (old && sameKey(old, key)) return old;
  if (old) await old.unsubscribe().catch(() => false);
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}
async function saveDevice(sub: PushSubscription): Promise<void> {
  const r = await api<{ id: number }>('/push/subscribe', { body: { subscription: sub.toJSON() } });
  store.set(DEVICE_KEY, String(r.id)); store.set(SYNC_KEY, String(Date.now()));
}

/**
 * App-wide (call once, before any early return): the service worker, this device's push address
 * kept fresh (twice a day at most) and a tapped notification moving an open HQ window to its item.
 * route = null: not signed in (does nothing).
 */
export function usePush(route: string | null) {
  const on = route !== null;
  // Keep the push address fresh (permission given earlier on this device; no prompt here).
  useEffect(() => {
    if (!on || !pushSupported() || viewingAsMember() || Notification.permission !== 'granted') return;
    if (Date.now() - Number(store.get(SYNC_KEY) ?? 0) < 12 * 3600_000) return;
    void (async () => {
      const reg = await registration();
      if (!reg) return;
      try { const { publicKey } = await api<{ publicKey: string }>('/push/key'); await saveDevice(await subscribe(reg, publicKey)); } catch { /* next load tries again */ }
    })();
  }, [on]);
  // A tapped notification: go to the item (2026-12-02: on any HQ page, signed in or still loading, not only
  // once the route is known). Two ways in: the worker's message, and the "pending open" entry the worker
  // writes before it does anything else (iOS can bring the app forward without the message): read on load,
  // when the app comes back to the screen and on focus.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMsg = (e: MessageEvent) => { const d = e.data; if (d && d.type === 'hq:open') openRoute(d.url); };
    navigator.serviceWorker.addEventListener('message', onMsg);
    navigator.serviceWorker.startMessages?.();
    void takePendingOpen();
    const check = () => { if (document.visibilityState === 'visible') void takePendingOpen(); };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    return () => {
      navigator.serviceWorker.removeEventListener('message', onMsg);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
    };
  }, []);
}

/** Move HQ to a tapped notification's route (#/…; anything else is ignored). */
function openRoute(url: unknown) {
  if (typeof url !== 'string' || !ROUTE.test(url)) return;
  if (window.location.hash !== url) window.location.hash = url;
}
// The worker's "pending open" entry (public/sw.js): { url, at } in a tiny Cache Storage entry. One use, 2 minutes.
const PENDING_CACHE = 'hq-pending-open';
const PENDING_TTL_MS = 2 * 60_000;
let taking = false;
/** Go to the route a notification tap left for this page, if it is fresh, and remove it. Never throws. */
export async function takePendingOpen(now = Date.now()): Promise<void> {
  if (taking || typeof caches === 'undefined') return;
  taking = true;
  try {
    const c = await caches.open(PENDING_CACHE);
    const key = new URL('/hq/__pending-open', window.location.origin).href;
    const r = await c.match(key);
    if (!r) return;
    await c.delete(key);
    const d = (await r.json().catch(() => null)) as { url?: unknown; at?: unknown } | null;
    if (d && typeof d.at === 'number' && now - d.at >= 0 && now - d.at < PENDING_TTL_MS) openRoute(d.url);
  } catch { /* no Cache Storage here (private window): the message still works */ } finally { taking = false; }
}

// ---------- the screen ----------
const KINDS: PushKind[] = ['decision', 'agent', 'client', 'error', 'urgent', 'deploy', 'reply', 'good', 'step'];
/** What a member can get at all (the rest is the owner's: the server decides too). */
const MEMBER_KINDS: PushKind[] = ['reply', 'decision', 'agent', 'good'];
const TEXT: Record<'owner' | 'member', Record<PushKind, { label: string; sub: string; icon: string }>> = {
  owner: {
    decision: { label: 'Approvals', sub: 'Each new card in Decisions (reply drafts are New replies). Several within 3 minutes come as one ("4 new decisions").', icon: 'inbox' },
    agent: { label: 'Agent questions and updates', sub: 'An agent messages you in chat, a chat answer when you are not on that chat, and asks or tasks waiting on you.', icon: 'message' },
    client: { label: 'Client and prospect messages', sub: "A reply or a Close message that needs you, with the agent's draft (Echo, Cole). Nothing is sent without you.", icon: 'reply' },
    error: { label: 'System errors', sub: 'Riley tells you about a new n8n error in chat, and a failed engine run.', icon: 'alert' },
    urgent: { label: 'Urgent problems', sub: 'Bounce over 4% or a campaign paused, an inbox in spam, warm-up off.', icon: 'alert' },
    deploy: { label: 'Deploy needed', sub: 'New code is merged and waiting for the server command.', icon: 'layers' },
    reply: { label: 'New replies', sub: 'Each reply draft waiting in the Inbox. Off by default for you: the inbox manager handles the Inbox.', icon: 'reply' },
    good: { label: 'Good news', sub: 'A meeting booked, a client signed or paid.', icon: 'star' },
    step: { label: 'Step-by-step updates', sub: 'Each lead list and Campaign Center step that finishes ("Step 5/11 done: Expand companies · next: Find contacts"). Steps of one list within a minute come as one.', icon: 'layers' },
  },
  member: {
    decision: { label: 'Other decisions', sub: 'Team cards waiting for an OK (reply drafts are New replies).', icon: 'inbox' },
    agent: { label: 'Agent messages to you', sub: 'A chat answer when you are not on that chat, and asks for the team.', icon: 'message' },
    client: { label: 'Client messages', sub: 'These go to the owner.', icon: 'reply' },
    error: { label: 'System errors', sub: 'These go to the owner.', icon: 'alert' },
    urgent: { label: 'Urgent problems', sub: 'These go to the owner.', icon: 'alert' },
    deploy: { label: 'Deploy needed', sub: 'These go to the owner.', icon: 'layers' },
    reply: { label: 'New replies', sub: 'Each new reply draft waiting in the Inbox. Several within 3 minutes come as one.', icon: 'reply' },
    good: { label: 'Good news', sub: 'A meeting booked.', icon: 'star' },
    step: { label: 'Step-by-step updates', sub: 'These go to the owner.', icon: 'layers' },
  },
};

type DeviceState = 'checking' | 'unsupported' | 'install' | 'off' | 'on' | 'blocked';

export default function Notifications({ user }: { user: User }) {
  const role = user.role === 'owner' ? 'owner' : 'member';
  const readOnly = viewingAsMember();
  const [data, setData] = useState<SettingsData | null>(null);
  const [error, setError] = useState('');
  const [state, setState] = useState<DeviceState>('checking');
  const [busy, setBusy] = useState('');
  const reg = useRef<ServiceWorkerRegistration | null>(null);
  const key = useRef('');
  const myDevice = Number(store.get(DEVICE_KEY) ?? 0);

  const load = useCallback(() => { setError(''); api<SettingsData>('/push/settings').then(setData).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);
  // Get everything ready before the tap, so the tap can ask for permission straight away (iOS).
  useEffect(() => {
    let live = true;
    void (async () => {
      if (!pushSupported()) { if (live) setState(isIos() && !isStandalone() ? 'install' : 'unsupported'); return; }
      if (isIos() && !isStandalone()) { if (live) setState('install'); return; }
      const [r, k] = await Promise.all([registration(), api<{ publicKey: string }>('/push/key').then((x) => x.publicKey).catch(() => '')]);
      reg.current = r; key.current = k;
      const sub = r ? await r.pushManager.getSubscription().catch(() => null) : null;
      if (!live) return;
      if (!r) { setState('unsupported'); return; }
      setState(Notification.permission === 'denied' ? 'blocked' : sub && Notification.permission === 'granted' ? 'on' : 'off');
    })();
    return () => { live = false; };
  }, []);

  const turnOn = async () => {
    setError(''); setBusy('on');
    try {
      // First thing on the tap: the permission prompt (iOS only shows it in answer to a tap).
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { setState(perm === 'denied' ? 'blocked' : 'off'); throw new Error(perm === 'denied' ? 'Notifications are blocked for HQ on this device. See below how to allow them.' : 'Notifications were not allowed. Tap again to try once more.'); }
      const r = reg.current ?? (await registration());
      if (!r) throw new Error('This browser cannot get notifications.');
      reg.current = r;
      if (!key.current) key.current = (await api<{ publicKey: string }>('/push/key')).publicKey;
      await saveDevice(await subscribe(r, key.current));
      setState('on'); load();
      showToast({ text: 'Notifications are on for this device.' });
    } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const turnOff = async () => {
    setError(''); setBusy('off');
    try {
      const sub = await reg.current?.pushManager.getSubscription();
      if (sub) { await api('/push/subscribe', { method: 'DELETE', body: { endpoint: sub.endpoint } }); await sub.unsubscribe().catch(() => false); }
      store.set(DEVICE_KEY, null); store.set(SYNC_KEY, null);
      setState('off'); load();
      showToast({ text: 'Notifications are off for this device.' });
    } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const test = async () => {
    setError(''); setBusy('test');
    try { const r = await api<{ sent: number; failed: number; removed: number }>('/push/test', { body: {} }); showToast({ text: r.sent ? `Test sent to ${r.sent} device${r.sent === 1 ? '' : 's'}. It should arrive in a few seconds.` : 'The test did not reach a device. Turn notifications off and on again.' }); load(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const flip = async (k: PushKind) => {
    if (!data) return;
    const next = !data.settings[k];
    setData({ ...data, settings: { ...data.settings, [k]: next } });
    try { const r = await api<{ settings: PushSettings }>('/push/settings', { method: 'PUT', body: { [k]: next } }); setData((d) => (d ? { ...d, settings: r.settings } : d)); }
    catch (e) { setError((e as Error).message); load(); }
  };
  const removeDevice = async (d: Device) => {
    setError('');
    try { await api(`/push/devices/${d.id}`, { method: 'DELETE', body: {} }); if (d.id === myDevice) { store.set(DEVICE_KEY, null); setState('off'); } load(); }
    catch (e) { setError((e as Error).message); }
  };

  const title = <PageTitle title="Notifications" kicker="Pings on your phone and computer" sub="HQ is the one place for what needs you: it pings this device. Slack is for client channels only." />;
  if (error && !data) return <>{title}<ErrorBox error={error} retry={load} /></>;
  if (!data) return <>{title}<PageSkeleton kind="list" /></>;
  const text = TEXT[role];
  const kinds = role === 'owner' ? KINDS : MEMBER_KINDS;

  return (
    <div className="mx-auto max-w-2xl">
      {title}
      {readOnly && <Card className="mb-4 border-warn/40 bg-warn-soft"><p className="text-sm text-fg">Viewing as a member: read only. Exit member view to change notifications.</p></Card>}
      {error && <div className="mb-4"><ErrorBox error={error} /></div>}

      <Card className="mb-5">
        <SectionHeader title="This device" icon="bell" right={<DevicePill state={state} />} />
        {state === 'install' && <InstallHint />}
        {state === 'unsupported' && <p className="text-sm text-muted">This browser cannot get notifications. On a computer, use Chrome, Edge or Safari. On iPhone, open HQ from its Home Screen icon.</p>}
        {state === 'blocked' && <BlockedHint />}
        {(state === 'off' || state === 'on' || state === 'blocked') && (
          <div className="mt-3 flex flex-wrap gap-2">
            {state !== 'on'
              ? <Button tone="accent" size="lg" icon="bell" onClick={turnOn} disabled={readOnly || busy !== ''}>{busy === 'on' ? 'Turning on…' : 'Turn on notifications on this device'}</Button>
              : <Button tone="quiet" icon="x" onClick={turnOff} disabled={readOnly || busy !== ''}>{busy === 'off' ? 'Turning off…' : 'Turn off on this device'}</Button>}
            <Button tone="quiet" icon="send" onClick={test} disabled={readOnly || busy !== '' || !data.devices.length}>{busy === 'test' ? 'Sending…' : 'Send a test'}</Button>
          </div>
        )}
        {state === 'checking' && <p className="text-sm text-muted">Checking this device…</p>}
      </Card>

      <Card className="mb-5 p-0">
        <div className="px-5 pt-5"><SectionHeader title="What pings you" icon="list" /></div>
        <ul className="divide-y divide-line">
          {kinds.map((k) => (
            <li key={k} className="flex items-center gap-3 px-5 py-3.5">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-line bg-sunken text-fg-2"><Icon name={text[k].icon} size={17} /></span>
              <div className="min-w-0 flex-1"><div className="text-[15px] font-medium text-fg">{text[k].label}</div><div className="text-sm text-muted">{text[k].sub}</div></div>
              <Switch on={data.settings[k]} label={text[k].label} onChange={() => flip(k)} disabled={readOnly} />
            </li>
          ))}
          {role === 'member' && <li className="px-5 py-3.5 text-sm text-muted">Client messages, system errors, urgent problems, deploys, step-by-step updates, money and the owner's own work go to the owner.</li>}
        </ul>
        <p className="border-t border-line px-5 py-3 text-xs text-muted">At most one ping a minute (more are grouped into one) and {data.limits.perDay} a day. Tapping a ping opens that item in HQ. An agent's own messages in chat: at most one ping per agent every {data.limits.agentMinutes ?? 10} minutes ("Cole: 3 new"), none while you are in HQ (the Chat badge shows them), and none in quiet hours{role === 'owner' ? ' (set under Urgent phone calls below)' : ''}: they wait until quiet hours end.</p>
      </Card>

      <DesktopReplies on={data.desktopReplies === true} readOnly={readOnly} onSaved={(v) => setData((d) => (d ? { ...d, desktopReplies: v } : d))} />

      {role === 'owner' && <UrgentCalls readOnly={readOnly} />}

      {role === 'owner' && <GmailConnect readOnly={readOnly} />}
      {role === 'owner' && <FrameioConnect readOnly={readOnly} />}

      <Card className="p-0">
        <div className="px-5 pt-5"><SectionHeader title="Your devices" icon="monitor" right={<span className="text-sm text-muted">{data.devices.length}</span>} /></div>
        {!data.devices.length ? <p className="px-5 pb-5 text-sm text-muted">No device yet. Turn notifications on above, on each phone or computer you want pinged.</p> : (
          <ul className="divide-y divide-line">
            {data.devices.map((d) => (
              <li key={d.id} className="flex items-center gap-3 px-5 py-3">
                <Icon name={/iPhone|iPad|Android/.test(d.label) ? 'phone' : 'monitor'} size={18} className="shrink-0 text-muted" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-[15px] font-medium text-fg">{d.label}{d.id === myDevice && <Pill tone="accent">This device</Pill>}{d.failing && <Pill tone="warn">Last ping failed</Pill>}</div>
                  <div className="text-xs text-muted">Added {timeAgo(d.created)}{d.lastOk ? ` · last ping ${timeAgo(d.lastOk)}` : ' · no ping yet'}</div>
                </div>
                <Button tone="ghost" icon="x" onClick={() => removeDevice(d)} disabled={readOnly}>Remove</Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function DevicePill({ state }: { state: DeviceState }) {
  if (state === 'on') return <Pill tone="good" icon="check">On</Pill>;
  if (state === 'blocked') return <Pill tone="bad">Blocked</Pill>;
  if (state === 'install') return <Pill tone="warn">Add to Home Screen first</Pill>;
  if (state === 'unsupported') return <Pill>Not available</Pill>;
  if (state === 'checking') return <Pill>Checking</Pill>;
  return <Pill>Off</Pill>;
}

function InstallHint() {
  return (
    <div className="rounded-xl border border-warn/40 bg-warn-soft p-4 text-sm text-fg">
      <p className="font-semibold">On iPhone, notifications only work in the HQ app on your Home Screen.</p>
      <ol className="mt-2 list-decimal space-y-1 pl-5">
        <li>In Safari, tap Share (the square with the arrow).</li>
        <li>Tap Add to Home Screen, then Add.</li>
        <li>Open HQ from the new icon and come back to this screen (Notifications).</li>
      </ol>
      <p className="mt-2 text-muted">Added HQ before 27 Nov 2026? Delete that old icon first (press and hold it, Remove App), then add it again: only the new one can get notifications.</p>
    </div>
  );
}

function BlockedHint() {
  return (
    <div className="rounded-xl border border-bad-line bg-bad-soft p-4 text-sm text-fg">
      <p className="font-semibold">Notifications are blocked for HQ on this device.</p>
      <p className="mt-1">{isIos() ? 'iPhone: Settings → Notifications → HQ → Allow Notifications. Then come back and tap Turn on.' : 'Click the lock (or settings) icon left of the address, set Notifications to Allow, reload, then tap Turn on.'}</p>
    </div>
  );
}

function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: () => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={onChange} disabled={disabled}
      className={cx("relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition before:absolute before:-inset-2 before:content-[''] disabled:opacity-45", on ? 'border-accent bg-accent' : 'border-line-strong bg-sunken')}>
      <span aria-hidden="true" className={cx('inline-block h-5 w-5 rounded-full bg-surface shadow-card transition', on ? 'translate-x-6' : 'translate-x-1')} />
    </button>
  );
}

// ---------- Urgent phone calls (owner only, 2026-11-29) ----------
type UrgentType = 'ready_to_sign' | 'meeting_today' | 'campaign_alert' | 'client_negative' | 'system_down';
interface UrgentCall {
  id: number; type: string; typeLabel: string; agent: string; what: string; at: string; outcome: string; outcomeLabel: string;
  seconds: number | null; waitingUntil: string | null; voice: string | null; sms: string | null; note: string; canHandle: boolean;
}
interface UrgentData {
  state: { on: boolean; reason: string; missing: string[] };
  settings: { on: boolean; quietStart: string; quietEnd: string; types: Record<UrgentType, boolean>; adaTexts: boolean };
  quietNow: boolean;
  types: { key: UrgentType; label: string; sub: string; agent: string }[];
  limits: { perHour: number; perDay: number; audioMinutes: number };
  /** Ada texts Alex first (2026-12-11): server state, the daily cap, texts sent today. */
  ada?: { on: boolean; reason: string; perDay: number; sentToday: number; lastAt: string | null };
  calls: UrgentCall[];
}
const OUTCOME_TONE: Record<string, 'good' | 'warn' | 'bad' | 'plain' | 'info'> = { answered: 'good', no_answer: 'warn', failed: 'bad', calling: 'info', waiting: 'info', limited: 'warn' };
const nyClock = (iso: string) => new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function UrgentCalls({ readOnly }: { readOnly: boolean }) {
  const [d, setD] = useState<UrgentData | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [quiet, setQuiet] = useState({ start: '22:00', end: '07:00' });
  const load = useCallback(() => {
    api<UrgentData>('/urgent').then((x) => { setD(x); setQuiet({ start: x.settings.quietStart, end: x.settings.quietEnd }); setError(''); }).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const save = async (body: Record<string, unknown>) => {
    setError('');
    try { const r = await api<{ settings: UrgentData['settings'] }>('/urgent/settings', { method: 'PUT', body }); setD((x) => (x ? { ...x, settings: r.settings } : x)); return true; }
    catch (e) { setError((e as Error).message); load(); return false; }
  };
  const test = async () => {
    setError(''); setBusy('test');
    try { await api('/urgent/test', { body: {} }); showToast({ text: 'Calling your phone now. Ada says: "This is a test call from Ada."' }); load(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const handled = async (c: UrgentCall) => {
    setError('');
    try { await api(`/urgent/calls/${c.id}/handled`, { body: {} }); showToast({ text: 'Marked handled: it will not call.' }); load(); }
    catch (e) { setError((e as Error).message); }
  };
  const saveQuiet = async () => {
    setBusy('quiet');
    if (await save({ quietStart: quiet.start, quietEnd: quiet.end })) showToast({ text: `Quiet hours ${quiet.start} to ${quiet.end} (New York time).` });
    setBusy('');
  };

  if (!d) return <Card className="mb-5"><SectionHeader title="Urgent phone calls" icon="phone" />{error ? <ErrorBox error={error} retry={load} /> : <p className="text-sm text-muted">Loading…</p>}</Card>;
  const off = !d.state.on;
  const lock = readOnly || off;
  return (
    <Card className="mb-5 p-0">
      <div className="px-5 pt-5">
        <SectionHeader title="Urgent phone calls" icon="phone" right={off ? <Pill tone="warn">Not set up</Pill> : d.settings.on ? <Pill tone="good" icon="check">On</Pill> : <Pill>Off</Pill>} />
        <p className="text-sm text-muted">For something urgent the agent phones your mobile from the Dulcy Twilio number and says it in its own voice ("Hey, it's Echo. … I've put the details in HQ."), then texts you the HQ link. Only your number is ever called.</p>
        {off && <p className="mt-3 rounded-xl border border-warn/40 bg-warn-soft p-3 text-sm text-fg">{d.state.reason}</p>}
        {error && <div className="mt-3"><ErrorBox error={error} /></div>}
      </div>
      <ul className="mt-3 divide-y divide-line border-t border-line">
        <li className="flex items-center gap-3 px-5 py-3.5">
          <div className="min-w-0 flex-1"><div className="text-[15px] font-medium text-fg">Call me for urgent things</div><div className="text-sm text-muted">Off: no calls or texts. Phone notifications stay as they are.</div></div>
          <Switch on={d.settings.on} label="Call me for urgent things" disabled={lock} onChange={() => void save({ on: !d.settings.on })} />
        </li>
        <li className="flex items-center gap-3 px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-medium text-fg">Ada texts me first <span className="text-sm font-normal text-muted">· Ada</span></div>
            <div className="text-sm text-muted">{d.ada && !d.ada.on ? d.ada.reason : `A short text with the HQ link when something needs you: a card holding up a send or launch, a card waiting over 4 working hours, a client message unread for an hour, something stuck. Not in quiet hours, at most ${d.ada?.perDay ?? 3} a day, never what a call already covered.${d.ada?.sentToday ? ` Sent today: ${d.ada.sentToday}.` : ''}`}</div>
          </div>
          <Switch on={d.settings.adaTexts !== false} label="Ada texts me first" disabled={readOnly || off || !d.ada?.on} onChange={() => void save({ adaTexts: d.settings.adaTexts === false })} />
        </li>
        {d.types.map((t) => (
          <li key={t.key} className="flex items-center gap-3 px-5 py-3.5">
            <div className="min-w-0 flex-1"><div className="text-[15px] font-medium text-fg">{t.label} <span className="text-sm font-normal text-muted">· {t.agent}</span></div><div className="text-sm text-muted">{t.sub}</div></div>
            <Switch on={d.settings.types[t.key]} label={t.label} disabled={lock || !d.settings.on} onChange={() => void save({ types: { [t.key]: !d.settings.types[t.key] } })} />
          </li>
        ))}
        <li className="px-5 py-3.5">
          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
            <div className="min-w-0 sm:flex-1">
              <div className="flex items-center gap-2 text-[15px] font-medium text-fg">Quiet hours {d.quietNow && <Pill tone="info" icon="moon">Now</Pill>}</div>
              <div className="text-sm text-muted">New York time. No calls or texts, only the phone notification; the call comes when quiet hours end if it is still not handled. System down calls anyway.</div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
            <label className="text-sm text-muted">From <input type="time" value={quiet.start} disabled={lock} onChange={(e) => setQuiet({ ...quiet, start: e.target.value })} className="ml-1 rounded-lg border border-line bg-surface px-2 py-1 text-fg" /></label>
            <label className="text-sm text-muted">to <input type="time" value={quiet.end} disabled={lock} onChange={(e) => setQuiet({ ...quiet, end: e.target.value })} className="ml-1 rounded-lg border border-line bg-surface px-2 py-1 text-fg" /></label>
            <Button tone="quiet" onClick={saveQuiet} disabled={lock || busy !== '' || (quiet.start === d.settings.quietStart && quiet.end === d.settings.quietEnd)}>{busy === 'quiet' ? 'Saving…' : 'Save'}</Button>
            </div>
          </div>
        </li>
        <li className="flex flex-wrap items-center gap-3 px-5 py-3.5">
          <div className="min-w-0 flex-1 text-sm text-muted">Each urgent thing calls once. At most {d.limits.perHour} calls an hour and {d.limits.perDay} a day (past that: the text only). No retries: if you miss it, the text still comes and it stays in HQ.</div>
          <Button tone="accent" icon="phone" onClick={test} disabled={lock || busy !== ''}>{busy === 'test' ? 'Calling…' : 'Test call'}</Button>
        </li>
      </ul>
      <div className="border-t border-line px-5 pt-4"><SectionHeader title="Last urgent calls" icon="clock" right={<span className="text-sm text-muted">{d.calls.length}</span>} /></div>
      {!d.calls.length ? <p className="px-5 pb-5 text-sm text-muted">No urgent calls yet.</p> : (
        <ul className="divide-y divide-line">
          {d.calls.map((c) => (
            <li key={c.id} className="flex items-center gap-3 px-5 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[15px] font-medium text-fg">{c.typeLabel}<Pill tone={OUTCOME_TONE[c.outcome] ?? 'plain'}>{c.outcomeLabel}</Pill>{c.sms === 'sent' && <Pill>Text sent</Pill>}{c.voice === 'say' && <Pill tone="warn">Twilio voice</Pill>}</div>
                <div className="truncate text-sm text-muted">{c.agent}: {c.what}</div>
                <div className="text-xs text-muted">{nyClock(c.at)} ET{c.seconds ? ` · ${c.seconds}s` : ''}{c.waitingUntil ? ` · calls at ${nyClock(c.waitingUntil)} ET if not handled` : ''}{c.note && !c.waitingUntil ? ` · ${c.note}` : ''}</div>
              </div>
              {c.canHandle && <Button tone="ghost" icon="check" onClick={() => handled(c)} disabled={readOnly}>Handled</Button>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------- Desktop alerts (2026-11-30) ----------
/** On a computer: the browser's own notification, while HQ is open, for every kind switched on above (per person; members on by default). */
function DesktopReplies({ on, readOnly, onSaved }: { on: boolean; readOnly: boolean; onSaved: (v: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const supported = desktopSupported();
  const perm = desktopPermission();
  const flip = async () => {
    setBusy(true); setNote('');
    try {
      if (on) { await turnOffDesktopAlerts(); onSaved(false); showToast({ text: 'Desktop alerts are off.' }); }
      else {
        const r = await turnOnDesktopAlerts();
        if (r === 'on') { onSaved(true); showToast({ text: 'Desktop alerts are on: everything switched on above shows on this computer.' }); }
        else if (r === 'denied') setNote('The browser blocked notifications for HQ. Click the lock icon left of the address, set Notifications to Allow, reload, then switch it on.');
        else if (r === 'dismissed') setNote('Notifications were not allowed. Switch it on again and choose Allow.');
        else setNote('This browser cannot show desktop alerts. On a computer, use Chrome, Edge or Safari.');
      }
    } catch (e) { setNote((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Card className="mb-5 p-0">
      <div className="px-5 pt-5"><SectionHeader title="Desktop alerts" icon="monitor" right={on && perm === 'granted' ? <Pill tone="good" icon="check">On here</Pill> : on ? <Pill tone="warn">Allow on this computer</Pill> : <Pill>Off</Pill>} /></div>
      <ul className="divide-y divide-line border-t border-line">
        <li className="flex items-center gap-3 px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-medium text-fg">Show my pings on my computer</div>
            <div className="text-sm text-muted">Everything switched on above (replies, decisions, agent messages, clients, errors, urgent and the rest) also pops up on your computer while HQ is open there (Chrome, Edge or Safari; no app needed). A click opens it.{supported ? (perm === 'denied' ? ' Blocked in this browser: allow notifications for HQ in the address bar, then reload.' : '') : ' Not available on this device: phones get the notifications above instead.'}</div>
            {note && <div className="mt-1 text-sm text-warn">{note}</div>}
          </div>
          <Switch on={on} label="Desktop alerts" onChange={() => void flip()} disabled={readOnly || busy || (!on && !supported)} />
        </li>
      </ul>
    </Card>
  );
}
