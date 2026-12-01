// Inbox: every reply thread, every client. Echo drafts; a person sends, edits or skips (the same
// buttons as the Decisions reply card). Everything is rendered as escaped text.
// Inbox round (2026-11-28): readable threads (Email 1 / 2 / 3), the replier settings link, "Old drafts
// with a link" (Have Echo redo it), Echo live.
// Inbox redevelopment (Round 8, Alex 2026-11-28): two ways in.
//   - One at a time (VA mode, the default for members like Josh): pages/inbox/Queue.tsx.
//   - All conversations (Alex's default): dropdown filters (status, client, date), search, counts that
//     add up (every thread in exactly one status), the Unsorted bucket ("needs a home"), and each
//     thread with the full conversation, who sent what, every draft version, the approval trail and
//     the client's AI replier settings that applied.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, viewingAsMember, type EchoLive, type InboxFilter, type InboxList, type InboxRow, type InboxThread, type InboxWhen, type LinkDraftRow, type LinkDraftsReport, type Note, type RedoResult, type ThreadMsg, type User } from '../api';
import { slashDate, nyDateTime } from '../dates';
import { ClientPicker } from '../clientPicker';
import { Avatar, BackLink, Button, Card, cx, Empty, ErrorBox, ExtLink, go, Icon, IconButton, Kbd, PageSkeleton, PageTitle, Pill, setCount, showToast, timeAgo } from '../ui';
import { useLive } from '../live';
import { Queue } from './inbox/Queue';
import { StatsView } from './inbox/Stats';
import { CATEGORY_LABEL, Conversation, DetailsCard, FlagTags, HistoryCard, INBOX_FACE, PriorityPill, SettingsCard, StatusTag, SummaryBox, Tag, TagLegend, TrailCard, WaitTag, plural } from './inbox/parts';
import { DraftEditor, copiesProblem, sendBody, toastSent, useDraft, type DraftEditorHandle } from './inbox/DraftEditor';
import { NavArrows, SyncedLine, neighbours, rememberList, usePoll } from './inbox/nav';
// Desktop alerts for new replies (Alex 2026-11-30): the permission comes from this clear button.
import { DesktopAlertsBanner } from './DesktopAlerts';
import { openReplier } from '../replierNav';

/**
 * The full view's filter (a dropdown): Alex's categories (2026-11-28, like the Airtable Inbox tabs), each thread in
 * exactly one, then Unsorted (no client could be determined) and Everything. The client hub uses the same keys.
 */
export const INBOX_TABS: { key: InboxFilter; label: string; short: string; empty: string; indent?: boolean }[] = [
  { key: 'meeting', label: 'Meeting requested', short: 'Meeting', empty: 'Nobody is asking for a meeting right now. A request is not a booking: booked ones are in Won.' },
  { key: 'interested', label: 'Interested', short: 'Interested', empty: 'No interested replies, questions or objections in this view.' },
  { key: 'new', label: 'New replies', short: 'New', empty: 'No other new replies (untracked replies to a client land here too).' },
  { key: 'followups', label: 'Follow-ups', short: 'Follow-ups', empty: 'No threads where we wrote last with a follow-up planned.' },
  { key: 'won', label: 'Won', short: 'Won', empty: 'No meetings booked in the last 60 days.' },
  { key: 'lost', label: 'Lost', short: 'Lost', empty: 'Nothing lost or skipped in the last 30 days.' },
  { key: 'all', label: 'Everything', short: 'All', empty: 'No conversations in this view.' },
];
/** Older links (#/inbox/needs, #/inbox/approve …) still open: the statuses before the categories. */
const OLD_TABS: { key: InboxFilter; label: string; short: string; empty: string }[] = [
  { key: 'needs', label: 'Needs reply (older view)', short: 'Needs reply', empty: 'No reply is waiting for anyone.' },
  { key: 'approve', label: 'Draft ready (older view)', short: 'Draft ready', empty: 'Nothing waiting for your OK.' },
  { key: 'nodraft', label: 'No draft yet (older view)', short: 'No draft', empty: 'Every reply that needs an answer has a draft.' },
  { key: 'waiting', label: 'Waiting on prospect (older view)', short: 'Waiting', empty: 'Nothing waiting on a prospect.' },
  { key: 'booked', label: 'Meeting booked (older view)', short: 'Booked', empty: 'No meetings booked in the last 60 days.' },
  { key: 'handed', label: 'Handed to client (older view)', short: 'Handed', empty: 'No threads handed to a client in the last 30 days.' },
  { key: 'closed', label: 'Closed (older view)', short: 'Closed', empty: 'Nothing skipped or lost in the last 30 days.' },
];
const isFilter = (t?: string): t is InboxFilter => INBOX_TABS.some((x) => x.key === t) || OLD_TABS.some((x) => x.key === t);
const CATEGORY_KEYS = ['meeting', 'interested', 'new', 'followups', 'won', 'lost'] as const;
const WHENS: { key: InboxWhen; label: string }[] = [{ key: '', label: 'Any time' }, { key: 'today', label: 'Today (New York)' }, { key: '7d', label: 'Last 7 days' }, { key: '30d', label: 'Last 30 days' }];

/** Problem → Data → Fix, one or two short lines each. */
export function NoteList({ notes, className }: { notes: Note[]; className?: string }) {
  if (!notes.length) return null;
  return (
    <ul className={cx('space-y-2', className)}>
      {notes.map((n) => (
        <li key={n.problem} className="flex gap-2.5 rounded-xl border border-warn/25 bg-warn-soft px-4 py-3 text-sm leading-snug">
          <Icon name="alert" size={16} className="mt-0.5 text-warn" />
          <div className="min-w-0">
            <div className="font-semibold text-fg">{n.problem}</div>
            <div className="mt-0.5 text-fg-2"><span className="text-muted">{n.data}</span>{n.fix && <><span aria-hidden="true" className="px-1.5 text-faint">→</span><span>{n.fix}</span></>}</div>
          </div>
        </li>
      ))}
    </ul>
  );
}

// ---------- mode: one at a time (VA) or all conversations ----------
type Mode = 'queue' | 'full';
const MODE_KEY = 'hq.inbox.mode';
const savedMode = (): Mode | '' => { try { const m = localStorage.getItem(MODE_KEY); return m === 'queue' || m === 'full' ? m : ''; } catch { return ''; } };
const saveMode = (m: Mode) => { try { localStorage.setItem(MODE_KEY, m); } catch { /* private window */ } };
/** Members (and "view as member") start in VA mode; the owner in all conversations; a saved choice wins. */
export const defaultMode = (user?: User): Mode => savedMode() || (!user || user.role !== 'owner' || viewingAsMember() ? 'queue' : 'full');

function ModeSwitch({ mode }: { mode: Mode | 'stats' }) {
  const pick = (m: Mode) => { saveMode(m); go(m === 'queue' ? 'inbox/queue' : 'inbox/all'); };
  return (
    <div role="radiogroup" aria-label="Inbox view" className="inline-grid grid-cols-2 gap-1 rounded-xl border border-line bg-sunken p-1">
      {([['queue', 'One at a time', 'target'], ['full', 'All conversations', 'list']] as const).map(([m, label, icon]) => (
        <button key={m} role="radio" aria-checked={mode === m} onClick={() => pick(m)}
          className={cx('inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-sm font-semibold transition', mode === m ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>
          <Icon name={icon} size={15} />
          {/* Phone: "All" so the view switch and the stats button fit on one row (390 px). */}
          {m === 'full' ? <><span className="sm:hidden">All</span><span className="hidden sm:inline">{label}</span></> : label}
        </button>
      ))}
    </div>
  );
}

/** Full page: #/inbox (your view) · #/inbox/queue (one at a time) · #/inbox/<status>[/<client>] · #/inbox/links[/<client>]. */
export default function Inbox({ tab, client, user }: { tab?: string; client?: string; user?: User }) {
  const owner = user?.role === 'owner' && !viewingAsMember();
  // Reply stats (Alex 2026-11-30): the small stats button next to the view switch opens #/inbox/stats[/<client>].
  if (tab === 'stats') {
    return (
      <div>
        <InboxHeader mode="stats" kicker="Reply stats · real data only" sub="How fast we answer, who answered, and what it brought. Missing data says UNKNOWN." />
        <StatsView client={client} onClient={(k) => go(`inbox/stats${k ? `/${encodeURIComponent(k)}` : ''}`)} />
      </div>
    );
  }
  const mode: Mode = tab === 'queue' ? 'queue' : !tab ? defaultMode(user) : 'full';
  const links = tab === 'links';
  const t: InboxFilter = tab === 'skipped' ? 'lost' : isFilter(tab) ? tab : 'all';
  if (mode === 'queue') {
    return (
      <div>
        <InboxHeader mode="queue" kicker="One at a time · biggest first" sub="Read what happened, change Echo's reply if you want, then Send or Skip. The arrows move between conversations." />
        <DesktopAlertsBanner />
        <Queue />
      </div>
    );
  }
  return <InboxPanel tab={t} links={links} client={client ?? ''} owner={owner} route={(nt, nc) => go(`inbox/${nt}${nc ? `/${encodeURIComponent(nc)}` : ''}`)} />;
}

// ---------- all conversations (the full view; also the client hub's Inbox tab, with fixedClient) ----------
export function InboxPanel({ tab, client, route, fixedClient, links, owner = false }: { tab: InboxFilter; client: string; route: (tab: InboxFilter | 'links', client: string) => void; fixedClient?: { key: string; name: string }; links?: boolean; owner?: boolean }) {
  const [d, setD] = useState<InboxList | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [when, setWhen] = useState<InboxWhen>(() => { try { return (localStorage.getItem('hq.inbox.when') ?? '') as InboxWhen; } catch { return ''; } });
  // "No draft yet" is a flag inside every category (Alex 2026-11-28): this narrows the category to those.
  const [noDraftOnly, setNoDraftOnly] = useState(false);
  const key = fixedClient?.key ?? client;
  // Only the newest request may fill the list: a filter change on page 3 asks twice (page 3, then page 1)
  // and typing a search asks per pause, so a slower older answer could land last and show the wrong list.
  const seq = useRef(0);
  const load = useCallback((refresh = false) => {
    const mine = ++seq.current;
    setBusy(true); setError('');
    const qs = new URLSearchParams({ tab, page: String(page), ...(key ? { client: key } : {}), ...(search ? { q: search } : {}), ...(when ? { when } : {}), ...(noDraftOnly ? { nodraft: '1' } : {}), ...(refresh ? { refresh: '1' } : {}) });
    api<InboxList>(`/inbox?${qs}`).then((x) => { if (mine !== seq.current) return; setD(x); if (!key && !when) setCount('inbox', x.counts.approve); })
      .catch((e) => { if (mine === seq.current) setError(e.message); }).finally(() => { if (mine === seq.current) setBusy(false); });
  }, [tab, page, key, search, when, noDraftOnly]);
  useEffect(() => load(), [load]);
  useLive(['inbox'], load, { delayMs: 1_000 });
  // Stale page (Josh 2026-12-01): also on focus and every 60 s.
  usePoll(() => load(), 60_000);
  useEffect(() => setPage(1), [tab, key, search, when, noDraftOnly]);
  useEffect(() => { const h = setTimeout(() => setSearch(q.trim()), 300); return () => clearTimeout(h); }, [q]);
  const pickWhen = (w: InboxWhen) => { setWhen(w); try { if (w) localStorage.setItem('hq.inbox.when', w); else localStorage.removeItem('hq.inbox.when'); } catch { /* private window */ } };

  const oldTab = OLD_TABS.find((x) => x.key === tab);
  const info = INBOX_TABS.find((x) => x.key === tab) ?? oldTab ?? INBOX_TABS[INBOX_TABS.length - 1];
  // Previous / Next on an opened conversation step through this list, in this order (Josh 2026-12-01).
  useEffect(() => { if (d) rememberList(d.rows.map((r) => r.id), info.label); }, [d, info.label]);
  const here = d?.replierClients.find((c) => c.key === key);
  const needs = d ? d.counts.approve + d.counts.nodraft : 0;
  const noDraftTotal = d ? Object.values(d.noDraftBy ?? {}).reduce((n, x) => n + x, 0) : 0;
  const countOf = (k: InboxFilter): number | undefined => {
    if (!d) return undefined;
    if (k === 'all') return d.check.total;
    if (k === 'needs') return needs;
    if (k in (d.categories ?? {})) return d.categories[k as keyof InboxList['categories']];
    return d.counts[k as keyof InboxList['counts']];
  };
  const noDraftIn = d ? (tab === 'all' ? noDraftTotal : (d.noDraftBy?.[tab as keyof InboxList['noDraftBy']] ?? (tab === 'nodraft' || tab === 'needs' ? d.counts.nodraft : 0))) : 0;
  // Client dropdown: active clients, then "Inactive clients" and "No client" when they have threads (nothing is lost).
  const clientOptions = d ? [
    ...d.clients.filter((c) => c.active && c.key !== '_none').map((c) => ({ key: c.key, name: c.name, count: c.count })),
    ...(d.clients.some((c) => !c.active) ? [{ key: '_inactive', name: 'Inactive clients', count: d.clients.filter((c) => !c.active).reduce((n, c) => n + c.count, 0) }] : []),
    ...d.clients.filter((c) => c.key === '_none').map((c) => ({ key: '_none', name: 'No client (needs a home)', count: c.count })),
  ] : [];
  const header = fixedClient ? null : (
    <InboxHeader mode="full" kicker={d ? `${needs} need${needs === 1 ? 's' : ''} a reply · ${d.counts.approve} with a draft ready` : 'Every reply, every client'}
      sub="Every conversation, every client. Echo drafts every answer; you send, edit or skip."
      replier={d ? { clients: d.replierClients, current: here } : undefined} />
  );
  return (
    <div>
      {header}
      {!fixedClient && <DesktopAlertsBanner />}
      {!fixedClient && <EchoLiveStrip />}
      {fixedClient && here && <div className="mb-3 flex justify-end"><ReplierLinks clients={[]} current={here} /></div>}

      {/* Filters: dropdowns (RULES 2026-11-27), then search. */}
      <div className="grid gap-2 sm:grid-cols-[minmax(0,15rem)_minmax(0,12rem)_minmax(0,14rem)_minmax(0,11rem)_1fr] sm:items-center">
        <label className="relative inline-flex min-h-10 items-center">
          <span className="sr-only">Category</span>
          <Icon name="inbox" size={16} className="pointer-events-none absolute left-3 text-muted" />
          <select value={links ? 'links' : tab} onChange={(e) => route(e.target.value as InboxFilter | 'links', client)}
            className="min-h-10 w-full appearance-none rounded-xl border border-line bg-surface py-2 pl-9 pr-9 text-sm font-medium text-fg focus:outline-none focus:ring-2 focus:ring-accent">
            {INBOX_TABS.map((x) => <option key={x.key} value={x.key}>{x.label}{countOf(x.key) !== undefined ? ` (${countOf(x.key)})` : ''}</option>)}
            {oldTab && <option value={oldTab.key}>{oldTab.label}{countOf(oldTab.key) !== undefined ? ` (${countOf(oldTab.key)})` : ''}</option>}
            {!fixedClient && d && d.linkDrafts > 0 && <option value="links">Old drafts with a link ({d.linkDrafts})</option>}
          </select>
          <Icon name="chevron-down" size={16} className="pointer-events-none absolute right-3 text-muted" />
        </label>
        {!links && (
          <label className="relative inline-flex min-h-10 items-center">
            <span className="sr-only">Draft</span>
            <Icon name="sparkles" size={16} className="pointer-events-none absolute left-3 text-muted" />
            <select value={noDraftOnly ? 'nodraft' : ''} onChange={(e) => setNoDraftOnly(e.target.value === 'nodraft')}
              className={cx('min-h-10 w-full appearance-none rounded-xl border bg-surface py-2 pl-9 pr-9 text-sm font-medium text-fg focus:outline-none focus:ring-2 focus:ring-accent', noDraftOnly ? 'border-accent' : 'border-line')}>
              <option value="">Any draft</option>
              <option value="nodraft">No draft yet{d ? ` (${noDraftIn})` : ''}</option>
            </select>
            <Icon name="chevron-down" size={16} className="pointer-events-none absolute right-3 text-muted" />
          </label>
        )}
        {!fixedClient && <ClientPicker screen="inbox" value={client} options={clientOptions} onChange={(k) => route(tab, k)} allLabel="All clients" className="[&_select]:sm:w-full" />}
        <label className="relative inline-flex min-h-10 items-center">
          <span className="sr-only">Date</span>
          <Icon name="calendar" size={16} className="pointer-events-none absolute left-3 text-muted" />
          <select value={when} onChange={(e) => pickWhen(e.target.value as InboxWhen)} className="min-h-10 w-full appearance-none rounded-xl border border-line bg-surface py-2 pl-9 pr-9 text-sm font-medium text-fg focus:outline-none focus:ring-2 focus:ring-accent">
            {WHENS.map((w) => <option key={w.key} value={w.key}>{w.label}</option>)}
          </select>
          <Icon name="chevron-down" size={16} className="pointer-events-none absolute right-3 text-muted" />
        </label>
        {!links && (
          <div className="flex items-center gap-2">
            <label className="relative min-w-0 flex-1">
              <span className="sr-only">Search by name, company or email</span>
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, company, email" maxLength={100}
                className="min-h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-[15px] text-fg outline-none placeholder:text-faint focus:border-accent focus:ring-4 focus:ring-accent-soft" />
            </label>
            <IconButton icon="refresh" label="Refresh" onClick={() => load(true)} className={cx('border border-line bg-surface', busy && '[&_svg]:animate-spin')} />
          </div>
        )}
      </div>

      {d && !links && <CountsLine d={d} onUnsorted={() => route('unsorted', client)} onNoDraft={() => setNoDraftOnly(true)} />}
      {d && !links && <TagLegend className="mt-2" />}

      {links ? <LinkDraftsPanel client={key} /> : (
        <>
          {error && <div className="mt-4"><ErrorBox error={error} retry={() => load()} /></div>}
          {!d && !error && <div className="mt-4"><PageSkeleton kind="list" /></div>}
          {d && (
            <>
              <NoteList notes={d.notes} className="mt-4" />
              <Card className="mt-4 overflow-hidden p-0">
                {d.rows.length ? (
                  <ul className="divide-y divide-line">
                    {d.rows.map((r) => <Row key={r.id} r={r} showClient={!fixedClient && !client} showCategory={tab === 'all' || !!oldTab} />)}
                  </ul>
                ) : <Empty icon={noDraftOnly || tab === 'needs' || tab === 'approve' ? 'check' : 'inbox'} tone={(noDraftOnly || tab === 'needs' || tab === 'approve') && !search ? 'good' : 'plain'}
                  title={search ? 'No match' : noDraftOnly ? 'Every reply here has a draft' : tab === 'needs' ? (d.truncated ? 'Nothing in this read' : 'All caught up') : `Nothing in ${info.label}`}
                  sub={search ? `Nothing in ${info.label} matches "${search}".` : noDraftOnly ? `No reply in ${info.label} is waiting for Echo's draft.` : info.empty} />}
              </Card>
              {d.pages > 1 && (
                <div className="mt-3 flex items-center justify-between gap-2 text-sm text-muted">
                  <Button disabled={d.page <= 1} onClick={() => setPage(d.page - 1)} icon="arrowLeft">Newer</Button>
                  <span className="tabular">Page {d.page} of {d.pages} · {d.total}</span>
                  <Button disabled={d.page >= d.pages} onClick={() => setPage(d.page + 1)}>Older<Icon name="arrowRight" size={17} /></Button>
                </div>
              )}
              <SyncedLine readAt={d.readAt} lastManualSend={d.lastManualSend} className="mt-4" />
              <p className="mt-1 text-xs text-muted">Times in New York (ET).</p>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** The counts that add up: every conversation is in exactly one category, Unsorted is its own box (Alex 2026-11-28). */
function CountsLine({ d, onUnsorted, onNoDraft }: { d: InboxList; onUnsorted: () => void; onNoDraft: () => void }) {
  const parts: [string, number][] = [...CATEGORY_KEYS.map((k) => [CATEGORY_LABEL[k], d.categories?.[k] ?? 0] as [string, number])];
  const noDraft = Object.values(d.noDraftBy ?? {}).reduce((n, x) => n + x, 0);
  return (
    <div className="mt-4 space-y-2">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-sunken/70 px-4 py-2.5 text-sm text-fg-2">
        {parts.map(([label, n], i) => <span key={label} className="whitespace-nowrap">{i > 0 && <span className="pr-2 text-faint">+</span>}{label} <b className="tabular text-fg">{n}</b></span>)}
        <span className="whitespace-nowrap"><span className="pr-2 text-faint">=</span><b className="tabular text-fg">{d.check.total}</b> conversations</span>
        {d.check.ok ? <span className="inline-flex items-center gap-1 text-good"><Icon name="check" size={14} />all accounted for</span> : <span className="font-semibold text-bad">counts do not add up ({d.check.sum} of {d.check.total}): tell Riley</span>}
        {noDraft > 0 && <button onClick={onNoDraft} className="inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded-lg px-1.5 font-medium text-accent-ink underline-offset-2 hover:underline">· {noDraft} with no draft yet</button>}
      </p>
      {d.unsorted.total > 0 && (
        <div className="flex flex-col gap-2 rounded-xl border border-warn/30 bg-warn-soft px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
          <span className="text-fg-2"><b className="text-warn">{plural(d.unsorted.total, 'new reply', 'new replies')} with no client</b> (the workspace is not in Workspaces). They are in New replies; tell Alex where {d.unsorted.total === 1 ? 'it belongs' : 'they belong'}.</span>
          {d.tab !== 'unsorted' && <Button onClick={onUnsorted} icon="folder" className="min-h-10 shrink-0 px-3 text-sm">Show them</Button>}
        </div>
      )}
    </div>
  );
}

/**
 * One header for both Inbox views (Alex 2026-11-30: "the layout of the menu changes on screen size"):
 * title, then the view switch and Replier settings on their own row, in the same place on every screen.
 * The one-at-a-time view reads the replier client list itself (a light page-1 read of the inbox).
 */
function InboxHeader({ mode, kicker, sub, replier }: { mode: Mode | 'stats'; kicker: ReactNode; sub: ReactNode; replier?: { clients: InboxList['replierClients']; current?: { name: string; wsRec: string } } }) {
  const [own, setOwn] = useState<InboxList['replierClients'] | null>(null);
  useEffect(() => {
    if (replier || mode !== 'queue') return;
    let live = true;
    api<InboxList>('/inbox?tab=all&page=1').then((x) => { if (live) setOwn(x.replierClients); }).catch(() => { /* the button just stays hidden */ });
    return () => { live = false; };
  }, [mode, replier]);
  const r = replier ?? (own ? { clients: own } : undefined);
  return (
    <div className="mb-6">
      <PageTitle title="Inbox" kicker={kicker} sub={sub} />
      <div className="-mt-3 flex flex-wrap items-center gap-2">
        <ModeSwitch mode={mode} />
        <IconButton icon="stats" label="Reply stats" active={mode === 'stats'} onClick={() => go(mode === 'stats' ? 'inbox' : 'inbox/stats')}
          className={cx('border', mode === 'stats' ? 'border-line-strong' : 'border-line bg-surface')} />
        {r && mode !== 'stats' && <ReplierLinks clients={r.clients} current={r.current} />}
      </div>
    </div>
  );
}

/** "Replier settings": a direct link for the client in view, else a small menu of every client. */
function ReplierLinks({ clients, current }: { clients: { key: string; name: string; wsRec: string }[]; current?: { name: string; wsRec: string } }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', off); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', off); document.removeEventListener('keydown', esc); };
  }, [open]);
  if (current) return <Button icon="wrench" onClick={() => openReplier(current.wsRec)} className="min-h-10 px-3 text-sm">Replier settings<span className="hidden sm:inline">&nbsp;· {current.name}</span></Button>;
  if (!clients.length) return null;
  return (
    <div ref={box} className="relative">
      <Button icon="wrench" onClick={() => setOpen((v) => !v)} className="min-h-10 px-3 text-sm">Replier settings<Icon name="chevronDown" size={14} className={cx('transition', open && 'rotate-180')} /></Button>
      {open && (
        <ul role="menu" aria-label="AI replier settings per client" className="absolute right-0 z-30 mt-1.5 max-h-80 w-64 overflow-y-auto max-sm:left-0 max-sm:right-auto max-sm:max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-surface p-1 shadow-pop">
          {clients.map((c) => (
            <li key={c.key}><button role="menuitem" onClick={() => openReplier(c.wsRec)} className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-3 text-left text-sm text-fg hover:bg-hover">{c.name}<Icon name="chevronRight" size={15} className="text-faint" /></button></li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Round 9: few tags, coloured by meaning (needs you / waiting / good news / info); the legend explains each. */
function RowPills({ r }: { r: InboxRow }) {
  return (
    <>
      {r.followup > 0 && r.tab !== 'approve' && r.tab !== 'nodraft' && <Tag kind="info">Follow-up {r.followup}{r.followupType === 'Out of Office' ? ' · back from OOO' : ''}</Tag>}
      <FlagTags r={r} />
    </>
  );
}

function Row({ r, showClient, showCategory }: { r: InboxRow; showClient: boolean; showCategory: boolean }) {
  const needsReply = r.tab === 'approve' || r.tab === 'nodraft';
  const when = r.tab === 'waiting' ? (r.nextFollowUp ? `follow-up ${slashDate(r.nextFollowUp)}` : 'no date') : r.tab === 'booked' && r.bookedAt ? `booked ${slashDate(r.bookedAt)}` : timeAgo(r.at);
  return (
    <li>
      <button onClick={() => go(`thread/${r.id}`)} className="group flex w-full items-start gap-3 px-4 py-4 text-left transition hover:bg-hover sm:px-5">
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-3">
            <div className="min-w-0 break-words text-[15px] font-semibold text-fg sm:truncate">{r.prospect}{r.company && <span className="font-normal text-muted"> · {r.company}</span>}</div>
            {needsReply ? <span className="shrink-0" title={r.at ? nyDateTime(r.at) : undefined}><WaitTag r={r} /></span>
              : <span className={cx('tabular shrink-0 text-xs', r.tab === 'waiting' ? 'font-medium text-fg-2' : 'text-muted')} title={r.at ? nyDateTime(r.at) : undefined}>{when}</span>}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <StatusTag tab={r.tab} />
            {showCategory && r.category && r.category !== 'unsorted' && <Tag kind="info">{CATEGORY_LABEL[r.category]}</Tag>}
            {needsReply && r.priority === 4 && <PriorityPill r={r} />}
            {showClient && <Tag kind="info">{r.client}</Tag>}
            <RowPills r={r} />
          </div>
          <div className="mt-2 text-sm leading-snug text-fg"><span className="line-clamp-2 sm:line-clamp-1">{r.summary.said}</span></div>
          <div className="mt-0.5 text-sm leading-snug text-muted"><span className="line-clamp-2 sm:line-clamp-1">{r.summary.next}{r.campaign ? ` · ${r.campaign}` : ''}</span></div>
        </div>
        <Icon name="chevronRight" size={18} className="mt-1 text-faint group-hover:text-muted" />
      </button>
    </li>
  );
}

// ---------- Echo live (read only) ----------
function EchoLiveStrip() {
  const [d, setD] = useState<EchoLive | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let stop = false;
    const tick = () => api<EchoLive>('/inbox/live').then((x) => { if (!stop) { setD(x); setError(''); } }).catch((e) => !stop && setError(e.message));
    tick();
    const h = window.setInterval(tick, 60_000);
    return () => { stop = true; window.clearInterval(h); };
  }, []);
  if (!d) return error ? <div className="mb-3 text-xs text-muted">Echo live: {error}</div> : null;
  const c = d.counts;
  const did = [c.drafted && plural(c.drafted, 'draft') + ' written', c.needInput && `${c.needInput} need${c.needInput === 1 ? 's' : ''} your input`, c.noReply && `${c.noReply} no reply needed`, c.leftToClient && `${c.leftToClient} left to the client`, c.redone && `${c.redone} redone`].filter(Boolean) as string[];
  const lastRun = [...d.lastRuns].sort((a, b) => b.at.localeCompare(a.at))[0];
  return (
    <section aria-label="Echo live" className="mb-4 rounded-2xl border border-line bg-surface px-4 py-3 shadow-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="inline-flex items-center gap-2 text-sm font-semibold text-fg">
          <span className="relative flex h-2.5 w-2.5" aria-hidden="true"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-dot-good opacity-60" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-dot-good" /></span>
          <Avatar name={INBOX_FACE} size="xs" />Echo · last hour
        </span>
        <span className="text-sm text-fg-2">{did.length ? did.join(' · ') : 'No new drafts'}</span>
        <span className="text-sm text-fg-2"><span className="font-semibold text-fg tabular">{d.waiting}</span> waiting for approval{d.waitingOldest ? ` (oldest ${timeAgo(d.waitingOldest)})` : ''}</span>
        <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="ml-auto inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted hover:bg-hover hover:text-fg">{open ? 'Hide' : 'What Echo did'}<Icon name="chevronDown" size={13} className={cx('transition', open && 'rotate-180')} /></button>
      </div>
      {c.dryRun > 0 && <p className="mt-1.5 text-xs text-warn">{plural(c.dryRun, 'run')} in dry run: Echo is not switched live, nothing was written.</p>}
      {open && (
        <div className="mt-3 border-t border-line pt-3">
          {d.recent.length ? (
            <ul className="space-y-1.5">
              {d.recent.map((x) => (
                <li key={`${x.id}${x.at}`}>
                  <button onClick={() => go(`thread/${x.id}`)} className="flex w-full min-w-0 items-baseline gap-2 rounded-lg px-1 py-1 text-left text-sm hover:bg-hover">
                    <span className="tabular w-16 shrink-0 text-xs text-muted">{timeAgo(x.at)}</span>
                    <span className="min-w-0 flex-1 truncate"><span className="font-medium text-fg">{x.prospect || 'A prospect'}</span>{x.client && <span className="text-muted"> · {x.client}</span>}<span className="text-fg-2"> · {LIVE_ACTION[x.action] ?? x.action}{x.kind === 'followup' ? ' (follow-up)' : x.kind === 'redo' ? ' (redo)' : ''}</span></span>
                    {x.waiting && <Pill tone="accent">waiting</Pill>}
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted">Nothing in the last hour.</p>}
          {d.lastRuns.length > 0 && <p className="mt-2 text-xs text-muted">{d.lastRuns.map((r) => `${r.kind}: last run ${timeAgo(r.at)} (${r.status}${r.dryRun ? ', dry run' : ''})`).join(' · ')}</p>}
        </div>
      )}
      {!open && lastRun && <p className="mt-1 text-xs text-muted">Last run {timeAgo(lastRun.at)}. Read only; refreshes every minute.</p>}
    </section>
  );
}
const LIVE_ACTION: Record<string, string> = { reply: 'draft written', ask_alex: 'needs your input', skip: 'no reply needed', client_off: 'left to the client', complete: 'follow-ups finished', answered: 'they answered' };

// ---------- Old drafts with a link (read only report + Have Echo redo it) ----------
function LinkDraftsPanel({ client }: { client: string }) {
  const [d, setD] = useState<LinkDraftsReport | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);
  const [msg, setMsg] = useState('');
  const load = useCallback((refresh = false) => {
    setError('');
    api<LinkDraftsReport>(`/inbox/link-drafts?${new URLSearchParams({ ...(client ? { client } : {}), ...(refresh ? { refresh: '1' } : {}) })}`).then(setD).catch((e) => setError(e.message));
  }, [client]);
  useEffect(() => load(), [load]);
  const redo = async (ids: string[] | 'all', label: string) => {
    setBusy(label); setMsg(''); setError(''); setConfirmAll(false);
    try {
      const r = await api<RedoResult>('/inbox/redo', { body: { ids } });
      const dry = r.queued.some((x) => x.dryRun);
      setMsg(`${r.queued.length ? `${plural(r.queued.length, 'draft')} on Echo's list${dry ? ' (dry run: Echo is not switched live, nothing changes yet)' : ''}` : 'Nothing queued'}${r.skipped.length ? `; ${r.skipped.length} left as they are (${[...new Set(r.skipped.map((s) => s.why))].slice(0, 2).join('; ')})` : ''}. Nothing is sent: redone drafts still need approval.`);
      load(true);
    } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  if (error && !d) return <div className="mt-4"><ErrorBox error={error} retry={() => load()} /></div>;
  if (!d) return <div className="mt-4"><PageSkeleton kind="list" /></div>;
  const can = d.rows.filter((r) => !r.blocked && r.task?.status !== 'in_progress');
  return (
    <div className="mt-4">
      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-fg">{d.total} of {d.pending} pending drafts offer a booking link, not two times</h2>
            <p className="mt-1 text-sm text-fg-2">{d.byClient.map((c) => `${c.name} ${c.count}`).join(' · ') || 'None'}</p>
            <p className="mt-1 text-sm text-muted">Alex's rule: two specific times from the client's calendar; a link only if they asked for one. Echo can redraft each with real times. Nothing is sent: the new draft waits for approval.</p>
          </div>
          {can.length > 0 && (confirmAll
            ? <div className="flex flex-wrap gap-2"><Button tone="accent" icon="sparkles" disabled={!!busy} onClick={() => void redo('all', 'all')}>Yes, redo {plural(can.length, 'draft')}</Button><Button tone="ghost" onClick={() => setConfirmAll(false)}>Cancel</Button></div>
            : <Button tone="accent" icon="sparkles" disabled={!!busy} onClick={() => setConfirmAll(true)}>{busy === 'all' ? 'Adding…' : `Have Echo redo all (${can.length})`}</Button>)}
        </div>
        {msg && <p role="status" className="mt-3 rounded-xl bg-good-soft px-3 py-2 text-sm font-medium text-good">{msg}</p>}
        {error && <div className="mt-3"><ErrorBox error={error} /></div>}
      </Card>
      <Card className="mt-3 overflow-hidden p-0">
        {d.rows.length ? <ul className="divide-y divide-line">{d.rows.map((r) => <LinkDraftItem key={r.id} r={r} busy={busy === r.id} disabled={!!busy} redo={() => void redo([r.id], r.id)} />)}</ul>
          : <Empty icon="check" tone="good" title="No drafts with a link" sub="Every pending draft offers times (or there are none)." />}
      </Card>
      <p className="mt-3 text-xs text-muted">Read only, read {timeAgo(d.readAt) || 'just now'}. Each redo is a task on Echo's list (Team → Echo).</p>
    </div>
  );
}

function LinkDraftItem({ r, busy, disabled, redo }: { r: LinkDraftRow; busy: boolean; disabled: boolean; redo: () => void }) {
  const host = (u: string) => u.replace(/^https?:\/\//, '').split('/')[0];
  const taskLine = r.task ? (r.task.status === 'done' ? `Echo: ${r.task.note}` : r.task.status === 'in_progress' ? `Echo is on it: ${r.task.note}` : `On Echo's list: ${r.task.note}`) : '';
  return (
    <li className="flex flex-col gap-2 px-4 py-3.5 sm:flex-row sm:items-start sm:gap-4 sm:px-5">
      <button onClick={() => go(`thread/${r.id}`)} className="min-w-0 flex-1 text-left">
        <div className="flex items-baseline justify-between gap-3">
          <div className="min-w-0 truncate text-[15px] font-semibold text-fg">{r.prospect}{r.company && <span className="font-normal text-muted"> · {r.company}</span>}</div>
          <span className="tabular shrink-0 text-xs text-muted">{slashDate(r.at)}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <Pill>{r.client}</Pill>
          {r.kind === 'followup' && <Pill tone="info">Follow-up</Pill>}
          <Pill tone="warn" icon="link">{host(r.links[0])}</Pill>
          {r.times === 1 && <Pill>1 time only</Pill>}
          {r.noTimesThen && <Pill>No calendar times when drafted</Pill>}
          {r.askedForLink && <Pill tone="info">They asked for a link</Pill>}
          {r.gap && <Pill tone="warn">Needs a fact</Pill>}
        </div>
        {taskLine && <p className="mt-1.5 text-sm text-fg-2">{taskLine}</p>}
        {r.blocked && <p className="mt-1.5 text-sm text-muted">Can't redo: {r.blocked}.</p>}
      </button>
      <div className="flex shrink-0 gap-2 sm:pt-0.5">
        <Button onClick={() => go(`thread/${r.id}`)} className="min-h-10 px-3 text-sm">Open</Button>
        <Button tone="accent" icon="sparkles" disabled={disabled || !!r.blocked || r.task?.status === 'in_progress'} onClick={redo} className="min-h-10 px-3 text-sm">{busy ? 'Adding…' : 'Have Echo redo it'}</Button>
      </div>
    </li>
  );
}

// ---------- Thread (full detail) ----------
export function ThreadPage({ id, user }: { id: string; user?: User }) {
  const owner = user?.role === 'owner' && !viewingAsMember();
  const [t, setT] = useState<InboxThread | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => { setError(''); api<InboxThread>(`/inbox/${encodeURIComponent(id)}`).then(setT).catch((e) => setError(e.message)); }, [id]);
  useEffect(load, [load]);
  // Live: Echo's new draft, a send finishing, a reply arriving (the reply box keeps what is typed).
  useLive(['inbox'], load, { id });
  usePoll(load, 60_000);
  // Arrows step through the list this conversation was opened from (replacing this page in the history, so Back
  // still returns to the list).
  const nb = neighbours(id);
  const step = (to: string | null) => (to ? () => window.location.replace(`#/thread/${to}`) : null);
  const nav = { prev: step(nb.prev), next: step(nb.next), pos: nb.pos, total: nb.total, label: nb.label };
  const back = <BackLink label="Inbox" onClick={() => go('inbox')} />;
  if (error && !t) return <div className="mx-auto max-w-3xl">{back}<ErrorBox error={error} retry={load} /></div>;
  if (!t) return <div className="mx-auto max-w-3xl">{back}<PageSkeleton kind="deck" /></div>;
  return <div className="mx-auto max-w-6xl">{back}<ThreadBody key={t.row.id} t={t} reload={load} owner={owner} nav={nav} /></div>;
}
type ThreadNav = { prev: (() => void) | null; next: (() => void) | null; pos: number; total: number; label: string };

type Done = '' | 'sent' | 'edited' | 'skipped';
function ThreadBody({ t, reload, owner, nav }: { t: InboxThread; reload: () => void; owner: boolean; nav: ThreadNav }) {
  const r = t.row;
  const s = useDraft(t.draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<Done>('');
  const editor = useRef<DraftEditorHandle>(null);
  const act = t.canAct && !done;
  // While Echo rewrites, look every 4 s as well (the live channel may be down), for at most 2 minutes.
  const [watch, setWatch] = useState(0);
  useEffect(() => {
    if (!watch && !t.rewrite?.busy) return;
    const started = Date.now();
    const h = window.setInterval(() => { if (Date.now() - started > 120_000) { window.clearInterval(h); setWatch(0); return; } reload(); }, 4_000);
    return () => window.clearInterval(h);
  }, [watch, t.rewrite?.busy, reload]);

  const send = useCallback(async (verdict: 'approve' | 'edited' | 'reject') => {
    if (busy || !act) return;
    if (verdict !== 'reject' && (s.holes.length || !s.draft.trim() || copiesProblem(s.cc) || copiesProblem(s.bcc))) return;
    setBusy(true); setError('');
    try {
      await api(`/inbox/${r.id}`, { body: verdict === 'reject' ? { verdict } : sendBody(s) });
      setDone(verdict === 'reject' ? 'skipped' : verdict === 'edited' ? 'edited' : 'sent');
      if (verdict === 'reject') showToast({ text: `Skipped: nothing is sent to ${r.prospect}.` }); else toastSent(r.prospect, verdict === 'edited');
    } catch (e) { const err = e as ApiError; setError(err.message); if (err.status === 409) reload(); } finally { setBusy(false); }
  }, [busy, act, s, r.id, r.prospect, reload]);
  const sendNow = () => void send(s.edited ? 'edited' : 'approve');

  // Keyboard (computer), the same as One at a time: S send · E edit · X skip · W rewrite · ← / → (K / J) previous / next · Esc stop typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && ['TEXTAREA', 'INPUT', 'SELECT'].includes(el.tagName)) { if (e.key === 'Escape') el.blur(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const k = e.key.toLowerCase();
      if ((k === 'arrowleft' || k === 'k') && nav.prev) { e.preventDefault(); nav.prev(); return; }
      if ((k === 'arrowright' || k === 'j') && nav.next) { e.preventDefault(); nav.next(); return; }
      if (!act) return;
      if (k === 's') { e.preventDefault(); sendNow(); }
      else if (k === 'x') { e.preventDefault(); void send('reject'); }
      else if (k === 'e') { e.preventDefault(); editor.current?.focus(); }
      else if (k === 'w') { e.preventDefault(); editor.current?.focusRewrite(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const status = r.tab === 'waiting' ? `We wrote last. Next follow-up ${t.dueAt ? nyDateTime(t.dueAt) : 'not set'}.`
    : r.tab === 'booked' ? `Booked${r.bookedAt ? ` ${slashDate(r.bookedAt)}` : ''}.` : r.tab === 'handed' ? 'The client handles this thread; Dulcy does not send here.'
    : r.tab === 'closed' ? 'Closed: nothing more is sent.'
    : r.tab === 'nodraft' ? (r.echoFailed ? 'Echo tried 3 times and stopped: answer it in EmailBison. Riley has the error.' : !r.echoDrafts ? 'A new reply Echo does not draft (not an interested type): read it and answer in EmailBison if it needs one.' : 'The prospect wrote and Echo has no draft yet: it shows here as soon as Echo writes one.') : r.state === 'Sent' ? `Sent${t.sentAt ? ` ${timeAgo(t.sentAt)}` : ''}.` : '';
  const timeline = t.timeline?.length ? t.timeline : (t.latest || r.theySaid) ? [{ who: 'them', name: r.prospect, email: r.email, at: r.at, body: t.latest || r.theySaid, quoted: '', kind: 'reply', step: null, stepFrom: null, latest: true } as ThreadMsg] : [];

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="min-w-0 space-y-4">
        <Card className="p-0 anim-in">
          <div className="flex items-start gap-3 px-5 pt-4 sm:px-6 sm:pt-5">
            <div className="min-w-0 flex-1">
              <h1 className="break-words text-xl font-semibold leading-snug tracking-tight text-fg sm:text-2xl">{r.prospect}{r.company && <span className="font-normal text-muted"> · {r.company}</span>}</h1>
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <StatusTag tab={r.tab} />
                {(r.tab === 'approve' || r.tab === 'nodraft') && !done && <WaitTag r={r} />}
                <Tag kind="info">{r.client}</Tag>
                {r.category && r.category !== 'unsorted' && <Tag kind="info">{CATEGORY_LABEL[r.category]}</Tag>}
                {(r.tab === 'approve' || r.tab === 'nodraft') && <PriorityPill r={r} />}
                <RowPills r={{ ...r, pressed: done ? (done === 'skipped' ? 'Skip' : 'Approve Draft') : r.pressed, bookingLink: false, gap: false }} />
              </div>
              {(t.subject || r.email) && <div className="mt-1.5 break-words text-xs text-muted [overflow-wrap:anywhere] sm:truncate">{[r.email, t.subject && `“${t.subject}”`].filter(Boolean).join(' · ')}</div>}
            </div>
            {t.threadUrl && <ExtLink href={t.threadUrl} className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm"><Icon name="external" size={14} /><span className="hidden sm:inline">Open in EmailBison</span><span className="sm:hidden">EmailBison</span></ExtLink>}
          </div>
          <div className="px-5 pb-5 pt-3 sm:px-6"><SummaryBox r={r} /></div>
        </Card>

        {(r.bookedLine || status || (!done && t.notes.length > 0)) && (
          <div className="space-y-3">
            {r.bookedLine && (
              <div className="flex flex-wrap items-center gap-2 rounded-xl bg-good-soft px-4 py-3 text-sm font-medium text-good">
                <Icon name="calendar" size={15} />{r.bookedLine}
                {r.bookedUrl && <a href={r.bookedUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-8 items-center underline underline-offset-2">Open</a>}
              </div>
            )}
            {status && <div className="rounded-xl bg-sunken px-4 py-3 text-sm text-fg-2">{status}{r.echoNote ? ` ${r.echoNote}.` : ''}</div>}
            <NoteList notes={done ? [] : t.notes} />
          </div>
        )}

        <Conversation msgs={timeline} campaign={t.campaign} fromCopy={t.stepsFromCopy} threadUrl={t.threadUrl} />

        {(t.reason || t.question) && (
          <div className="space-y-2">
            {t.reason && (
              <div className="flex gap-2.5 rounded-xl bg-info-soft px-4 py-3 text-sm leading-relaxed text-fg-2">
                <Avatar name={INBOX_FACE} size="xs" className="mt-0.5" />
                <div className="min-w-0"><span className="font-semibold text-info">Echo · why this reply: </span><span className="whitespace-pre-wrap">{t.reason}</span></div>
              </div>
            )}
            {t.question && <div className="flex gap-2.5 rounded-xl bg-warn-soft px-4 py-3 text-sm leading-relaxed text-fg-2"><Icon name="alert" size={16} className="mt-0.5 text-warn" /><div><span className="font-semibold text-warn">Echo needs from you: </span>{t.question}</div></div>}
          </div>
        )}

        {(t.draft || t.canAct) && !done && <DraftEditor ref={editor} t={t} s={s} act={act} busy={busy} onSend={sendNow} onRewriting={() => setWatch((w) => w + 1)} />}
        {t.customReply && !act && <div className="rounded-xl border border-line bg-surface p-4 text-sm"><div className="mb-1 font-semibold text-fg">The edited reply that went out</div><div className="whitespace-pre-wrap break-words text-fg-2">{t.customReply}</div></div>}
        {error && <ErrorBox error={error} />}

        {done && (
          <Card className="flex flex-col items-center gap-3 py-6 text-center anim-in">
            <span className="grid h-12 w-12 place-items-center rounded-full bg-accent text-accent-fg"><Icon name={done === 'skipped' ? 'x' : 'check'} size={24} strokeWidth={2.4} /></span>
            <div className="text-lg font-semibold">{done === 'skipped' ? 'Skipped. Nothing is sent.' : done === 'edited' ? 'Your edit goes out within a minute.' : 'It goes out within a minute.'}</div>
            <div className="text-sm text-muted">The engine sends from the right inbox, then closes the decision.</div>
            <div className="mt-1 flex flex-wrap justify-center gap-2"><Button onClick={() => go('inbox')} icon="inbox">Back to Inbox</Button><Button onClick={reload} icon="refresh">Refresh</Button></div>
          </Card>
        )}

        {(act || nav.prev || nav.next) && (
          <>
            {/* The arrows sit in the sticky bar with Send, so they stay in reach on a phone (Josh 2026-12-01). */}
            <div className="vv-shift sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-10 -mx-4 bg-bg/90 px-4 py-3 backdrop-blur-md sm:-mx-6 sm:px-6 md:bottom-0 md:mx-0 md:rounded-2xl md:px-0">
              {nav.total > 0 && <div className="mb-1.5 text-center text-xs font-medium text-muted tabular" data-testid="thread-pos">{nav.pos} of {nav.total}{nav.label ? ` · ${nav.label}` : ''}</div>}
              <div className={cx('grid gap-2', act ? 'grid-cols-[auto_1fr_1.4fr_auto]' : 'grid-cols-[auto_1fr_auto]')}>
                <NavArrows which="prev" onClick={nav.prev} />
                {act ? <>
                  <Button tone="danger" disabled={busy} onClick={() => void send('reject')} icon="x" kbd="X">Skip<span className="hidden sm:inline">&nbsp;(no reply)</span></Button>
                  <Button tone="accent" disabled={busy || s.holes.length > 0 || !s.draft.trim() || !!copiesProblem(s.cc) || !!copiesProblem(s.bcc)} onClick={sendNow} icon="send" kbd="S">{busy ? 'Sending…' : s.edited ? 'Send my edit' : 'Send'}</Button>
                </> : <span className="self-center text-center text-sm text-muted">Nothing to send here</span>}
                <NavArrows which="next" onClick={nav.next} />
              </div>
            </div>
            <div className="hidden items-center justify-center gap-3 text-xs text-muted md:flex">
              <Icon name="keyboard" size={15} />{act && <><span className="flex items-center gap-1"><Kbd>S</Kbd> send</span><span className="flex items-center gap-1"><Kbd>E</Kbd> type in the draft</span><span className="flex items-center gap-1"><Kbd>X</Kbd> skip</span><span className="flex items-center gap-1"><Kbd>W</Kbd> rewrite</span></>}<span className="flex items-center gap-1"><Kbd>←</Kbd><Kbd>→</Kbd> previous / next</span><span className="flex items-center gap-1"><Kbd>Esc</Kbd> stop editing</span>
            </div>
          </>
        )}
      </div>

      <aside className="min-w-0 space-y-4">
        <DetailsCard t={t} />
        <SettingsCard s={t.settings} owner={owner} />
        {t.versions && <HistoryCard versions={t.versions} />}
        {t.trail && <TrailCard trail={t.trail} />}
      </aside>
    </div>
  );
}
