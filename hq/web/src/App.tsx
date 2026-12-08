import { useCallback, useEffect, useRef, useState } from 'react';
import { VersionBar } from './version';
import { createPortal } from 'react-dom';
import { api, ApiError, setViewAsMember, switchViewAsMember, viewingAsMember, viewingAsWho, type PortalMe, type User } from './api';
import { cx, go, Icon, IconButton, Loading, Logo, setCount, Toaster, useCounts, useRoute, useTheme, type ThemeMode } from './ui';
import Login from './pages/Login';
import Today from './pages/Today';
import { VoiceHost } from './pages/VoiceMode';
import Decisions from './pages/Decisions';
import Tasks from './pages/Tasks';
import Needs from './pages/Needs';
import Agents from './pages/Agents';
import AgentPage from './pages/AgentPage';
import Chat from './pages/Chat';
import ReportPage from './pages/ReportPage';
import Clients from './pages/Clients';
import ClientPage from './pages/ClientPage';
import Users from './pages/Users';
import Inbox, { ThreadPage } from './pages/Inbox';
import Campaigns from './pages/Campaigns';
import Deliverability from './pages/Deliverability';
import Content from './pages/Content';
import Sales from './pages/Sales';
import Finances from './pages/Finances';
import MoneyGooglePage from './pages/MoneyGoogle';
import Notifications, { usePush } from './notifications';
import { onLive, startLive } from './live';
import { refreshChatUnread } from './chatUnread';
import { useHqPresence } from './presence';
import { useDesktopReplyAlerts } from './desktopAlerts';

// Menu order (Alex, 2026-11-27): agency first, Content at the bottom, then Users (owner).
const TABS: { key: string; label: string; icon: string; count: string; ownerOnly?: boolean }[] = [
  { key: 'today', label: 'Today', icon: 'sun', count: '' },
  { key: 'decisions', label: 'Decisions', icon: 'inbox', count: 'decisions' },
  { key: 'inbox', label: 'Inbox', icon: 'reply', count: 'inbox' },
  { key: 'needs', label: 'To-do', icon: 'bell', count: 'needs' },
  { key: 'clients', label: 'Clients', icon: 'briefcase', count: '' },
  // Sales: owner only (money). Phone: reached from the Clients page (the header is full at 390 px).
  { key: 'sales', label: 'Sales', icon: 'dollar', count: 'sales', ownerOnly: true },
  // Round 4 (Alex 2026-11-28): Finances = company income and costs (Xero) + Personal. Owner only; phone: from Clients.
  { key: 'finances', label: 'Finances', icon: 'layers', count: '', ownerOnly: true },
  { key: 'campaigns', label: 'Campaigns', icon: 'megaphone', count: 'campaigns' },
  { key: 'deliverability', label: 'Deliverability', icon: 'mail', count: 'deliverability' },
  { key: 'agents', label: 'Team', icon: 'users', count: '' },
  // Unread agent messages (2026-11-30: agents message you in chat).
  { key: 'chat', label: 'Chat', icon: 'message', count: 'chat' },
  // Content is Alex-only (members get 403). Phone: camera icon in the top bar (Alex, 2026-12-07).
  { key: 'content', label: 'Content', icon: 'film', count: 'content', ownerOnly: true },
];
// Phone bottom bar, in order (Round 7, Alex 2026-11-28: Campaigns where Inbox was; Inbox is in the top bar).
const BAR = ['today', 'decisions', 'campaigns', 'needs', 'clients', 'chat'];
const THEMES: { mode: ThemeMode; icon: string; label: string }[] = [
  { mode: 'system', icon: 'monitor', label: 'System' },
  { mode: 'light', icon: 'sun', label: 'Light' },
  { mode: 'dark', icon: 'moon', label: 'Dark' },
];

export default function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  // "View as" (started on Users → a person): the owner sees HQ as that role, read only. The server decides (X-HQ-View).
  const [viewing, setViewing] = useState(false);
  const route = useRoute();
  const load = useCallback(() => {
    api<{ user: User; signups?: number; viewing?: string; moneyLock?: User['moneyLock'] }>('/me').then((r) => {
      setUser(r.moneyLock ? { ...r.user, moneyLock: r.moneyLock } : r.user); setCount('signups', r.signups ?? 0);
      const on = r.viewing === 'member';
      if (!on && viewingAsMember()) setViewAsMember(false); // not an owner (or the server said no): forget it
      setViewing(on);
    })
      // A client login gets 403 on every HQ route: it has the portal instead (/portal/me).
      .catch((e) => (e instanceof ApiError && e.status === 403 ? api<PortalMe>('/portal/me').then((r) => setUser(r.user)) : Promise.reject(e)))
      .catch(() => setUser(null));
  }, []);
  useEffect(() => { load(); const out = () => setUser(null); window.addEventListener('hq:signed-out', out); return () => window.removeEventListener('hq:signed-out', out); }, [load]);
  // A money route answered "sign in with Google to see money": show the Google card on the money pages.
  useEffect(() => {
    const locked = (e: Event) => { const l = (e as CustomEvent).detail; if (l === 'google' || l === 'google-off') setUser((u) => (u && u.role === 'owner' && u.moneyLock !== l ? { ...u, moneyLock: l } : u)); };
    window.addEventListener('hq:money-lock', locked); return () => window.removeEventListener('hq:money-lock', locked);
  }, []);
  // Phone notifications: service worker, fresh push address, open screen, tap → item (2026-11-27).
  usePush(user && user.role !== 'client' ? route.join('/') : null);
  // Live updates (2026-11-28): one stream per tab; pages reload what changed, the menu counts follow.
  useLiveChannel(!!user && user.role !== 'client');
  // In HQ (2026-11-30): a visible tab tells the server, so an agent's chat message is not pushed while you are here.
  useHqPresence(!!user && user.role !== 'client' && !viewing);
  // Desktop alerts for new Inbox replies (2026-11-30): on a computer, with the switch on and the browser's permission.
  useDesktopReplyAlerts(!!user && user.role !== 'client' && !viewing);

  if (user === undefined) return <Loading what="Opening HQ" />;
  // After a password sign-in, read /me again: it says whether money needs Google sign-in (moneyLock).
  if (!user) return <Login onIn={(u) => { setUser(u); go(u.role === 'client' ? 'overview' : 'today'); if (u.role !== 'client') load(); }} />;

  const [page, a, b, c] = route;
  const signOut = async () => { try { await api('/auth/logout', { body: {} }); } catch { /* signed out anyway */ } setUser(null); };
  // Client logins: their own app, the portal (its own bundle; the server refuses them everything else).
  if (user.role === 'client') { window.location.replace(window.location.pathname.startsWith('/hq/') ? '/hq/portal/' : '/portal/'); return <Loading what="Opening your portal" />; }
  let body;
  switch (page) {
    case 'decisions': body = <Decisions user={user} pile={a} client={b} />; break;
    case 'clients': body = a ? <ClientPage id={a} user={user} tab={b} sub={c} /> : <Clients user={user} />; break;
    case 'inbox': body = <Inbox tab={a} client={b} user={user} />; break;
    case 'deliverability': body = <Deliverability tab={a} client={b} status={c} />; break;
    case 'thread': body = <ThreadPage id={a ?? ''} user={user} />; break;
    case 'campaigns': body = <Campaigns a={a} b={b} />; break;
    case 'content': body = user.role === 'owner' ? <Content a={a} b={b} c={c} /> : <Today user={user} />; break;
    case 'sales': body = user.role === 'owner' && user.moneyLock ? <MoneyGooglePage title="Sales" lock={user.moneyLock} /> : <Sales user={user} a={a} b={b} />; break;
    case 'finances': body = user.role !== 'owner' ? <Today user={user} /> : user.moneyLock ? <MoneyGooglePage title="Finances" lock={user.moneyLock} /> : <Finances user={user} a={a} />; break;
    case 'users': body = <Users user={user} />; break;
    case 'needs': body = <Needs user={user} />; break;
    // The old Eisenhower to-do (Airtable Tasks): still at #/tasks, out of the main navigation.
    case 'tasks': body = <Tasks />; break;
    // #/agents/<name>/task/<id> (one task, from its notification) and #/agents/<name>/runs/<kind> (its failed runs), 2026-12-02.
    case 'agents': body = a ? <AgentPage name={a} task={b === 'task' && /^\d{1,15}$/.test(c ?? '') ? Number(c) : undefined} runs={b === 'runs' ? c || '' : undefined} /> : <Agents />; break;
    case 'chat': body = <Chat user={user} agent={a || 'Ada'} threadId={b ? Number(b) : undefined} />; break;
    case 'report': body = <ReportPage id={Number(a)} />; break;
    case 'notifications': body = <Notifications user={user} />; break;
    default: body = <Today user={user} />;
  }
  const active = page === 'notifications' ? 'notifications' : page === 'report' ? 'today' : page === 'thread' ? 'inbox' : page === 'users' ? 'users' : page === 'tasks' ? 'needs' : TABS.some((t) => t.key === page) ? page : 'today';
  const viewKey = page === 'agents' || page === 'clients' || page === 'thread' || page === 'campaigns' || page === 'sales' || page === 'finances' ? `${page}/${a ?? ''}` : page === 'report' ? `report/${a}` : page;
  return (
    // Phone (Alex, 2026-12-08): a fixed frame, top bar · #scroller · bottom bar. Only #scroller scrolls, so the bottom
    // bar is part of the layout and iOS can never leave it mid-screen. It reaches the real bottom even when iOS keeps a
    // stale layout height (--vv-gap, viewportGuard.ts). Computers: the window scrolls, as before.
    <div className="fixed inset-x-0 top-0 bottom-[calc(0px-var(--vv-gap,0px))] flex flex-col md:static md:block md:min-h-dvh">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2 focus:shadow-pop">Skip to content</a>
      <Sidebar active={active} user={user} onSignOut={signOut} viewing={viewing} />
      <MobileHeader onSignOut={signOut} user={user} viewing={viewing} active={active} />
      <div id="scroller" className="min-h-0 flex-1 overflow-y-auto overscroll-contain md:overflow-visible md:pl-64">
        {viewing && <ViewingBanner />}
        <main id="main" className={cx('mx-auto w-full px-4', page === 'chat' ? 'max-w-[1600px]' : 'max-w-6xl', 'pb-8 pt-5 sm:px-6 md:pb-14 md:pt-10 lg:px-10')}>
          <div key={viewKey} className="anim-in">{body}</div>
        </main>
      </div>
      {/* Phone pass (2026-11-28): Sales and Finances are not in the bottom bar, so nothing is highlighted there (it used to light up Clients). */}
      <TabBar active={active} />
      <Toaster />
      {/* A new deploy while this page is open: "New version: tap to refresh" (Josh 2026-12-01). */}
      <VersionBar />
      {/* The voice call screen (one per tab): outside the pages, so loading or leaving a page never ends a call. */}
      <VoiceHost />
    </div>
  );
}

/** The live stream for this tab, and the menu counts (Decisions, To-do, Inbox) when something changes. */
function useLiveChannel(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const stop = startLive(viewingAsMember());
    let t: number | undefined;
    const badges = () => { t = undefined; api<{ decisions: number; needs: number; inbox?: number }>('/badges').then((b) => { setCount('decisions', b.decisions); setCount('needs', b.needs); if (b.inbox !== undefined) setCount('inbox', b.inbox); }).catch(() => undefined); };
    const off = onLive((c) => {
      if (c !== 'resync' && !['decisions', 'needs', 'inbox'].includes(c.topic)) return;
      if (t === undefined) t = window.setTimeout(badges, 2_500);
    });
    return () => { off(); stop(); window.clearTimeout(t); };
  }, [on]);
  // Unread agent messages (Alex 2026-11-30: agents message you in chat): the Chat tab and each agent's badge.
  useEffect(() => {
    if (!on) return;
    let t: number | undefined;
    const load = () => { t = undefined; void refreshChatUnread(); };
    load();
    const off = onLive((c) => { if (c !== 'resync' && c.topic !== 'chat') return; if (t === undefined) t = window.setTimeout(load, 600); });
    return () => { off(); window.clearTimeout(t); };
  }, [on]);
}

function ViewingBanner() {
  const who = viewingAsWho();
  return (
    <div role="status" className="sticky top-0 z-20 border-b border-warn/40 bg-warn-soft">
      <div className="mx-auto flex w-full max-w-6xl items-center gap-3 px-4 py-2 sm:px-6 lg:px-10">
        <Icon name="user" size={17} className="shrink-0 text-warn" />
        <span className="min-w-0 flex-1 text-sm font-medium text-fg">Viewing as {who.name} ({who.role}). Read only.</span>
        <button onClick={() => switchViewAsMember(false)} className="min-h-10 shrink-0 rounded-xl bg-ink px-4 text-sm font-semibold text-ink-fg hover:bg-ink-hover">Exit</button>
      </div>
    </div>
  );
}

function Sidebar({ active, user, onSignOut, viewing }: { active: string; user: User; onSignOut: () => void; viewing: boolean }) {
  const c = useCounts();
  const [mode, setMode] = useTheme();
  return (
    <aside className="fixed inset-y-0 left-0 z-20 hidden w-64 flex-col border-r border-line bg-surface/60 backdrop-blur md:flex">
      <button onClick={() => go('today')} className="mx-3 mt-4 flex min-h-12 items-center gap-3 rounded-xl px-2 text-left hover:bg-hover">
        <Logo className="h-8 w-8" />
        <div><div className="text-[15px] font-semibold leading-tight tracking-tight">Dulcy HQ</div><div className="text-xs text-muted">Operator</div></div>
      </button>
      <nav aria-label="Main" className="mt-6 flex flex-col gap-0.5 px-3">
        {TABS.filter((t) => !t.ownerOnly || user.role === 'owner').map((t) => {
          const on = active === t.key;
          const n = t.count ? c[t.count] : undefined;
          return (
            <button key={t.key} onClick={() => go(t.key)} aria-current={on ? 'page' : undefined}
              className={cx('group flex min-h-11 items-center gap-3 rounded-xl px-3 text-[15px] font-medium transition', on ? 'bg-hover text-fg' : 'text-muted hover:bg-hover hover:text-fg')}>
              <Icon name={t.icon} size={18} className={on ? 'text-fg' : 'text-muted group-hover:text-fg'} />
              <span className="flex-1 text-left">{t.label}</span>
              {!!n && <span className={cx('tabular rounded-full px-2 py-0.5 text-xs font-semibold', t.key === 'decisions' ? 'bg-ink text-ink-fg' : t.key === 'deliverability' ? 'bg-bad-soft text-bad' : t.key === 'needs' || t.key === 'inbox' || t.key === 'campaigns' || t.key === 'content' || t.key === 'sales' || t.key === 'chat' ? 'bg-accent text-accent-fg' : 'bg-sunken text-fg-2 border border-line')}>{n}</span>}
            </button>
          );
        })}
        {user.role === 'owner' && (
          <button onClick={() => go('users')} aria-current={active === 'users' ? 'page' : undefined}
            className={cx('group mt-3 flex min-h-11 items-center gap-3 rounded-xl border-t border-line px-3 pt-px text-[15px] font-medium transition', active === 'users' ? 'bg-hover text-fg' : 'text-muted hover:bg-hover hover:text-fg')}>
            <Icon name="shield" size={18} className={active === 'users' ? 'text-fg' : 'text-muted group-hover:text-fg'} />
            <span className="flex-1 text-left">Users</span>
            {!!c.signups && <span className="tabular rounded-full bg-ink px-2 py-0.5 text-xs font-semibold text-ink-fg" aria-label={`${c.signups} sign-up${c.signups === 1 ? '' : 's'} waiting`}>{c.signups}</span>}
          </button>
        )}
      </nav>
      {/* "View as" lives on Users only (Alex, 2026-11-27): no switch here. */}
      <div className="mt-auto space-y-3 p-3">
        <button onClick={() => go('notifications')} aria-current={active === 'notifications' ? 'page' : undefined}
          className={cx('flex min-h-10 w-full items-center gap-2.5 rounded-xl border px-3 text-sm font-medium transition', active === 'notifications' ? 'border-line-strong bg-hover text-fg' : 'border-line text-muted hover:bg-hover hover:text-fg')}>
          <Icon name="bell" size={16} /><span className="flex-1 text-left">Notifications</span>
        </button>
        <div role="radiogroup" aria-label="Theme" className="grid grid-cols-3 gap-1 rounded-xl border border-line bg-sunken p-1">
          {THEMES.map((t) => (
            <button key={t.mode} role="radio" aria-checked={mode === t.mode} onClick={() => setMode(t.mode)} title={t.label}
              className={cx('flex min-h-9 items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition', mode === t.mode ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>
              <Icon name={t.icon} size={14} />{t.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3 rounded-xl px-2 py-1.5">
          <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-sunken text-sm font-semibold text-fg-2 border border-line">{(user.name || user.email).slice(0, 1).toUpperCase()}</span>
          <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{user.name}</div><div className="truncate text-xs text-muted">{viewing ? `Viewing as ${viewingAsWho().name}` : user.role === 'owner' ? 'Owner' : 'Member'}</div></div>
          <IconButton icon="logout" label="Sign out" onClick={onSignOut} />
        </div>
      </div>
    </aside>
  );
}

// Round 7 phone (Alex, 2026-11-28): the header keeps Inbox (moved up from the bottom bar), Team and Deliverability; Content (owner) added 2026-12-07.
// Users, Notifications, Theme and Sign out moved into the profile sheet the Dulcy logo opens. Desktop unchanged.
function MobileHeader({ onSignOut, user, viewing, active }: { onSignOut: () => void; user: User; viewing: boolean; active: string }) {
  const c = useCounts();
  const [open, setOpen] = useState(false);
  const owner = user.role === 'owner';
  const dot = owner && !!c.signups; // sign-ups wait behind the logo now (the Users row)
  const inbox = c.inbox ?? 0;
  return (
    <header className="z-20 shrink-0 border-b border-line bg-bg/85 pt-[env(safe-area-inset-top)] backdrop-blur-md md:hidden">
      <div className="flex h-14 items-center justify-between pl-2 pr-2">
        <button onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}
          aria-label={dot ? `Profile and settings: ${c.signups} sign-up${c.signups === 1 ? '' : 's'} waiting` : 'Profile and settings'}
          className="relative flex min-h-11 min-w-11 items-center justify-center rounded-xl px-2 active:bg-hover">
          <Logo className="h-7 w-7" />
          {dot && <span aria-hidden="true" className="pointer-events-none absolute right-1 top-1.5 h-2.5 w-2.5 rounded-full border-2 border-bg bg-bad" />}
        </button>
        <div className="flex items-center">
          <span className="relative">
            <IconButton icon="reply" label={inbox ? `Inbox: ${inbox} to approve` : 'Inbox'} active={active === 'inbox'} onClick={() => go('inbox')} />
            {!!inbox && <span aria-hidden="true" className="tabular pointer-events-none absolute right-0.5 top-1 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-bold leading-none text-accent-fg">{inbox > 99 ? '99+' : inbox}</span>}
          </span>
          <IconButton icon="users" label="Team" active={active === 'agents'} onClick={() => go('agents')} />
          <IconButton icon="mail" label={c.deliverability ? `Deliverability: ${c.deliverability} need attention` : 'Deliverability'} active={active === 'deliverability'} onClick={() => go('deliverability')} />
          {/* Content Center (Alex, 2026-12-07): there was no way to open it on the phone. Owner only. */}
          {owner && <IconButton icon="film" label="Content Center" active={active === 'content'} onClick={() => go('content')} />}
        </div>
      </div>
      {open && <ProfileSheet user={user} viewing={viewing} active={active} onSignOut={onSignOut} onClose={() => setOpen(false)} />}
    </header>
  );
}

/** Phone profile sheet (Round 7): who is signed in, then Users, Notifications, Theme, Sign out. ✕, tap outside, swipe down or Esc closes. */
function ProfileSheet({ user, viewing, active, onSignOut, onClose }: { user: User; viewing: boolean; active: string; onSignOut: () => void; onClose: () => void }) {
  const c = useCounts();
  const [mode, setMode] = useTheme();
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [drag, setDrag] = useState(0);
  const start = useRef<number | null>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const was = document.body.style.overflow; document.body.style.overflow = 'hidden';
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') closeRef.current(); };
    // Rotated or resized to a computer-sized screen: the sidebar has all of this, so close.
    const wide = window.matchMedia('(min-width: 768px)');
    const grow = () => { if (wide.matches) closeRef.current(); };
    window.addEventListener('keydown', key); wide.addEventListener('change', grow);
    return () => { document.body.style.overflow = was; window.removeEventListener('keydown', key); wide.removeEventListener('change', grow); before?.focus?.(); };
  }, []);
  const to = (path: string) => { onClose(); go(path); };
  const row = 'flex min-h-14 w-full items-center gap-3.5 rounded-2xl px-3 text-left text-[16px] font-medium transition active:bg-hover';
  const who = viewing ? `Viewing as ${viewingAsWho().name}` : user.role === 'owner' ? 'Owner' : 'Member';
  const theme = THEMES.find((t) => t.mode === mode) ?? THEMES[0];
  return createPortal(
    <div className="fixed inset-0 z-40 md:hidden">
      <button aria-label="Close" tabIndex={-1} onClick={onClose} className="absolute inset-0 h-full w-full cursor-default bg-black/40 anim-fade" />
      <div ref={panel} role="dialog" aria-modal="true" aria-label="Profile and settings" tabIndex={-1}
        style={drag ? { translate: `0 ${drag}px` } : undefined /* translate, not transform: the open animation holds transform */}
        onTouchStart={(e) => { start.current = e.touches[0].clientY; }}
        onTouchMove={(e) => { if (start.current !== null) setDrag(Math.max(0, e.touches[0].clientY - start.current)); }}
        onTouchEnd={() => { const d = drag; start.current = null; setDrag(0); if (d > 70) onClose(); }}
        className="sheet-panel absolute inset-x-0 bottom-0 flex max-h-[92dvh] flex-col rounded-t-3xl border border-line bg-bg shadow-pop outline-none">
        <div aria-hidden="true" className="mx-auto mt-2 h-1.5 w-10 shrink-0 rounded-full bg-line-strong" />
        <div className="flex shrink-0 items-center gap-3 pb-3 pl-4 pr-2 pt-2">
          <span aria-hidden="true" className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line bg-sunken text-base font-semibold text-fg-2">{(user.name || user.email).slice(0, 1).toUpperCase()}</span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[16px] font-semibold text-fg">{user.name || user.email}</div>
            <div className="truncate text-sm text-muted">{user.email}</div>
            <div className="truncate text-sm text-muted">{who}</div>
          </div>
          <IconButton icon="x" label="Close" onClick={onClose} />
        </div>
        <div className="safe-bottom min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-line px-2 pb-4 pt-2">
          {user.role === 'owner' && (
            <button onClick={() => to('users')} aria-current={active === 'users' ? 'page' : undefined} className={cx(row, active === 'users' ? 'bg-hover text-fg' : 'text-fg')}>
              <Icon name="shield" size={20} className="text-muted" /><span className="flex-1">Users</span>
              {!!c.signups && <span className="tabular rounded-full bg-ink px-2 py-0.5 text-xs font-semibold text-ink-fg" aria-label={`${c.signups} sign-up${c.signups === 1 ? '' : 's'} waiting`}>{c.signups}</span>}
              <Icon name="chevronRight" size={18} className="text-muted" />
            </button>
          )}
          <button onClick={() => to('notifications')} aria-current={active === 'notifications' ? 'page' : undefined} className={cx(row, active === 'notifications' ? 'bg-hover text-fg' : 'text-fg')}>
            <Icon name="bell" size={20} className="text-muted" /><span className="flex-1">Notifications</span>
            <Icon name="chevronRight" size={18} className="text-muted" />
          </button>
          {/* The monitor icon was the theme switch (System → Light → Dark, one per tap). Here all three are one tap away. */}
          <div className="flex min-h-14 w-full flex-wrap items-center gap-x-3.5 gap-y-2 px-3 py-2 text-[16px] font-medium text-fg">
            <Icon name={theme.icon} size={20} className="text-muted" />
            <span className="flex-1">Theme</span>
            <div role="radiogroup" aria-label="Theme" className="grid basis-full grid-cols-3 gap-1 rounded-xl border border-line bg-sunken p-1">
              {THEMES.map((t) => (
                <button key={t.mode} role="radio" aria-checked={mode === t.mode} onClick={() => setMode(t.mode)}
                  className={cx('flex min-h-10 items-center justify-center gap-1.5 rounded-lg px-2.5 text-sm font-medium transition', mode === t.mode ? 'bg-surface text-fg shadow-card' : 'text-muted')}>
                  <Icon name={t.icon} size={15} />{t.label}
                </button>
              ))}
            </div>
          </div>
          <div className="mx-3 my-1 border-t border-line" />
          <button onClick={() => { onClose(); onSignOut(); }} className={cx(row, 'text-bad')}>
            <Icon name="logout" size={20} /><span className="flex-1">Sign out</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function TabBar({ active }: { active: string }) {
  const c = useCounts();
  return (
    <nav aria-label="Main" className="kb-hide safe-bottom z-20 shrink-0 border-t border-line bg-surface/90 backdrop-blur-md md:hidden">
      <div className="mx-auto grid max-w-lg grid-cols-6">
        {/* Phone: Inbox, Team and Deliverability are icons in the top bar (six tabs fit). Round 7 (Alex, 2026-11-28): Campaigns took Inbox's slot. */}
        {BAR.map((k) => TABS.find((t) => t.key === k)!).map((t) => {
          const on = active === t.key;
          const n = t.key === 'decisions' || t.key === 'needs' || t.key === 'campaigns' || t.key === 'chat' ? c[t.key] : 0;
          return (
            <button key={t.key} onClick={() => go(t.key)} aria-current={on ? 'page' : undefined}
              className={cx('relative flex min-h-16 flex-col items-center justify-center gap-1 text-[11px] font-medium transition', on ? 'text-fg' : 'text-muted')}>
              {on && <span aria-hidden="true" className="absolute top-0 h-0.5 w-8 rounded-full bg-accent" />}
              <span className="relative">
                <Icon name={t.icon} size={22} strokeWidth={on ? 2.1 : 1.8} />
                {!!n && <span aria-label={t.key === 'chat' ? `${n} unread from your agents` : undefined} className={cx('tabular absolute -right-2.5 -top-1.5 grid h-4 min-w-4 place-items-center rounded-full px-1 text-[10px] font-bold leading-none', t.key === 'needs' || t.key === 'campaigns' || t.key === 'chat' ? 'bg-accent text-accent-fg' : 'bg-bad text-surface')}>{n > 99 ? '99+' : n}</span>}
              </span>
              {t.label}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
