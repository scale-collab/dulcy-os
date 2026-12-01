// Tab 2, Leads: "Your leads". Softr: Pipeline, Lead Details Full, Close a Deal, Call Feedback Form, Call Feedback,
// Emails details. A lead's page: what they wrote, the meeting, the call feedback form and the close-a-deal form.
// Round 2 (Alex 2026-11-30: "This is awful… I can't scroll down and go through all these conversations"; "I like the
// pipeline we had before"): the Softr kanban again. The data's stages as columns on a computer (New interested · In
// conversation · Meeting booked · Call done · Closed won · Closed lost; there is no Proposal stage in the data), stage
// tabs with counts on the phone; compact cards (name, company, last activity; tap = the lead's page); the totals strip
// on top (real numbers only, UNKNOWN when they cannot be read); the filters (search, call feedback needed, Meetings)
// run on the server, which keeps the rows cached, and each column comes 30 cards at a time (Show more).
// 2026-11-30 (Alex's live review; the look stays as it is): all time; each card is the name, the campaign and the last
// reply's date and time; on a computer a card can be dragged to another stage (the same Pipeline Stage the stage menu
// writes; the phone keeps tap → stage menu); the lead's page shows the details on top, "Replied …", Report closed deal /
// Call feedback, then the conversation as HQ's inbox thread shows it (newest at the bottom).
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api';
import { Button, Card, cx, Empty, ErrorBox, go, Icon, Pill, SectionHeader } from '../ui';
import { BackTo, CenterLoader, Choice, Done, Field, inputCls, money, niceDate, niceDateTime, Page, StarRow, Stars, TextArea, Updated, useLoad, useReadOnly, useSlow } from './kit';
import { Message } from '../pages/inbox/parts';
import type { LeadDetail, PipeColumn, PipeColumnKey, PipeTotals, Pipeline as PipelineT, PipelineLead } from './types';
import { PageSkeleton, PageTitle } from '../ui';

const STAGE_TONE: Record<string, 'accent' | 'good' | 'info' | 'warn' | 'plain'> = {
  'New Interested': 'info', 'In Conversation': 'info', 'Booked Meeting': 'accent', 'Completed Meeting': 'accent', 'Closed Deal': 'good', 'Closed -- Not Moving Forward': 'plain', Lost: 'plain',
};
const STAGE_LABEL: Record<string, string> = {
  'New Interested': 'New interested', 'In Conversation': 'In conversation', 'Booked Meeting': 'Meeting booked', 'Completed Meeting': 'Call done', 'Closed Deal': 'Closed won', 'Closed -- Not Moving Forward': 'Not moving forward', Lost: 'Lost',
};
const stageLabel = (s: string) => STAGE_LABEL[s] ?? s;
const COL_TONE: Record<PipeColumnKey, string> = { new: 'bg-info', talking: 'bg-info', booked: 'bg-accent', held: 'bg-accent', won: 'bg-good', lost: 'bg-line-strong' };
/** The Pipeline Stage a card dropped on a column gets (the column's first stage; Closed lost = Lost). */
const COL_STAGE: Record<PipeColumnKey, string> = { new: 'New Interested', talking: 'In Conversation', booked: 'Booked Meeting', held: 'Completed Meeting', won: 'Closed Deal', lost: 'Lost' };

/** Old links (#/leads/<chip>) still land: a stage tab, or the Meetings view. */
export type LeadChip = 'all' | 'new' | 'talking' | 'booked' | 'held' | 'won' | 'closed' | 'lost' | 'meetings';
export const LEAD_CHIPS: LeadChip[] = ['all', 'new', 'talking', 'booked', 'held', 'won', 'closed', 'lost', 'meetings'];
const chipColumn = (c: LeadChip): PipeColumnKey => (c === 'closed' ? 'won' : c === 'all' || c === 'meetings' ? 'new' : c);

/** A read that keeps the last answer on screen while the next one loads (filters never blank the page). */
function useFresh<T>(path: string) {
  const [d, setD] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const seq = useRef(0);
  const load = () => {
    const n = ++seq.current; setBusy(true); setError('');
    api<T>(path).then((x) => { if (n === seq.current) setD(x); }).catch((e) => { if (n === seq.current) setError((e as Error).message); }).finally(() => { if (n === seq.current) setBusy(false); });
  };
  useEffect(load, [path]); // eslint-disable-line react-hooks/exhaustive-deps
  return { d, setD, error, busy, load };
}
const leadsQuery = (q: string, due: boolean, extra: Record<string, string> = {}) => {
  const p = new URLSearchParams(extra);
  if (q.trim()) p.set('q', q.trim());
  if (due) p.set('due', '1');
  const s = p.toString();
  return `/portal/pipeline${s ? `?${s}` : ''}`;
};

export function Leads({ chip }: { chip: LeadChip }) {
  const [view, setView] = useState<'pipeline' | 'meetings'>(chip === 'meetings' ? 'meetings' : 'pipeline');
  const [col, setCol] = useState<PipeColumnKey>(chipColumn(chip));
  const [text, setText] = useState(''); const [q, setQ] = useState('');
  const [due, setDue] = useState(false);
  useEffect(() => { const t = window.setTimeout(() => setQ(text), 250); return () => window.clearTimeout(t); }, [text]);
  useEffect(() => { setView(chip === 'meetings' ? 'meetings' : 'pipeline'); setCol(chipColumn(chip)); }, [chip]);
  const s = useFresh<PipelineT>(leadsQuery(q, due));
  const slow = useSlow(!s.d && !s.error);
  const head = <PageTitle title="Your leads" sub="Everyone who said yes to your campaigns, by stage (all time). Tap a lead to see the conversation." />;
  if (s.error && !s.d) return <>{head}<ErrorBox error={s.error} retry={s.load} /></>;
  if (!s.d) return <>{head}{slow ? <CenterLoader what="Loading your leads…" /> : <PageSkeleton kind="board" />}</>;
  const d = s.d;
  return (
    <div>
      {head}
      <div className="space-y-4">
        <Totals t={d.totals} />
        <div className="flex flex-wrap items-center gap-2">
          <div role="radiogroup" aria-label="Show" className="inline-flex rounded-full border border-line bg-sunken p-1">
            {([['pipeline', 'Pipeline'], ['meetings', 'Meetings']] as const).map(([k, l]) => (
              <button key={k} role="radio" aria-checked={view === k} onClick={() => go(k === 'meetings' ? 'leads/meetings' : 'leads')}
                className={cx('min-h-9 rounded-full px-3.5 text-sm font-semibold transition', view === k ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>{l}</button>
            ))}
          </div>
          <button role="switch" aria-checked={due} onClick={() => setDue(!due)}
            className={cx('inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-sm font-medium transition', due ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line-strong bg-surface text-fg-2 hover:bg-hover')}>
            <Icon name="star" size={14} />Feedback needed{d.needFeedback > 0 && <span className="tabular">{d.needFeedback}</span>}
          </button>
          <label className="relative ml-auto w-full sm:w-64">
            <span className="sr-only">Search leads</span>
            <Icon name="target" size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
            <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search name or company" className="min-h-10 w-full rounded-full border border-line-strong bg-surface pl-9 pr-3 text-[16px] text-fg outline-none placeholder:text-faint focus:border-accent focus:ring-4 focus:ring-accent-soft sm:text-sm" />
          </label>
        </div>
        {s.busy && <div role="status" aria-label="Updating" className="center-bar"><span /></div>}
        {view === 'meetings' ? <MeetingsView q={q} due={due} /> : <Board d={d} col={col} setCol={setCol} q={q} due={due} reload={s.load} />}
        <Updated at={d.readAt} />
      </div>
    </div>
  );
}

/* ---------- The totals strip (real numbers only; UNKNOWN when they cannot be read) ---------- */
function Tile({ label, value, sub, strong }: { label: string; value: ReactNode; sub?: string; strong?: boolean }) {
  return (
    <div className="w-[9.5rem] min-w-0 shrink-0 snap-start rounded-2xl sm:w-auto border border-line bg-surface px-3.5 py-3 shadow-card">
      <div className={cx('tabular truncate text-[22px] font-bold leading-tight tracking-tight sm:text-[24px]', strong ? 'text-accent-ink' : 'text-fg')}>{value}</div>
      <div className="mt-0.5 text-[13px] font-medium leading-snug text-fg-2">{label}</div>
      {sub && <div className="mt-0.5 text-xs leading-snug text-muted">{sub}</div>}
    </div>
  );
}
const UNKNOWN = <span className="text-[17px] text-muted">UNKNOWN</span>;
function Totals({ t }: { t: PipeTotals }) {
  return (
    <section aria-label="Totals" className="no-scrollbar -mx-4 flex snap-x gap-2.5 overflow-x-auto px-4 pb-1 sm:mx-0 sm:grid sm:grid-cols-3 sm:px-0 lg:grid-cols-6">
      <Tile label="Interested leads" value={t.interested.toLocaleString('en-US')} sub="All time" />
      <Tile label="Meetings booked" value={t.meetings.toLocaleString('en-US')} sub="of those leads" strong />
      <Tile label="Deals closed" value={t.deals.toLocaleString('en-US')} sub="as you recorded them" />
      <Tile label="Revenue you reported" value={money(t.dealValue)} sub="from your closed deals" />
      <Tile label="Investment per meeting" value={t.perMeeting ? money(t.perMeeting.value, t.perMeeting.currency) : UNKNOWN}
        sub={t.perMeeting ? `${money(t.perMeeting.paid, t.perMeeting.currency)} paid ÷ ${t.perMeeting.meetings} meetings (all time)` : 'needs paid invoices and meetings'} />
      <Tile label="Interested → meeting" value={t.toMeetingPct === null ? UNKNOWN : `${t.toMeetingPct}%`} sub="meetings ÷ interested leads" />
    </section>
  );
}

/* ---------- The board: columns on a computer, stage tabs on the phone ---------- */
function Board({ d, col, setCol, q, due, reload }: { d: PipelineT; col: PipeColumnKey; setCol: (c: PipeColumnKey) => void; q: string; due: boolean; reload: () => void }) {
  // Extra pages (Show more) per column, dropped whenever the filters change.
  const [extra, setExtra] = useState<Record<string, { leads: PipelineLead[]; more: boolean }>>({});
  const [busy, setBusy] = useState(''); const [error, setError] = useState('');
  // Drag and drop (computer only): cards moved here wait in `moved` until the next answer has them in their new column.
  const ro = useReadOnly();
  const [moved, setMoved] = useState<Record<string, { lead: PipelineLead; to: PipeColumnKey }>>({});
  const [drag, setDrag] = useState<{ key: string; from: PipeColumnKey } | null>(null);
  const [over, setOver] = useState<PipeColumnKey | null>(null);
  useEffect(() => { setExtra({}); setMoved({}); }, [d]);
  const leadsOf = (c: PipeColumn) => [
    ...[...c.leads, ...(extra[c.key]?.leads ?? [])].filter((l) => !moved[l.key] || moved[l.key].to === c.key),
    ...Object.values(moved).filter((m) => m.to === c.key && !c.leads.some((l) => l.key === m.lead.key)).map((m) => m.lead),
  ];
  const countOf = (c: PipeColumn) => c.count + Object.values(moved).filter((m) => m.to === c.key).length - Object.values(moved).filter((m) => m.to !== c.key && [...c.leads, ...(extra[c.key]?.leads ?? [])].some((l) => l.key === m.lead.key)).length;
  const drop = async (to: PipeColumn) => {
    const g = drag; setDrag(null); setOver(null);
    if (!g || g.from === to.key) return;
    const lead = d.columns.flatMap((c) => leadsOf(c)).find((l) => l.key === g.key);
    if (!lead) return;
    setMoved((m) => ({ ...m, [g.key]: { lead: { ...lead, stage: COL_STAGE[to.key] }, to: to.key } }));
    setError('');
    try { await api(`/portal/lead/${encodeURIComponent(g.key)}/stage`, { body: { stage: COL_STAGE[to.key] } }); reload(); }
    catch (e) { setMoved((m) => { const n = { ...m }; delete n[g.key]; return n; }); setError((e as Error).message); }
  };
  const moreOf = (c: PipeColumn) => extra[c.key]?.more ?? c.more;
  const showMore = async (c: PipeColumn) => {
    setBusy(c.key); setError('');
    try {
      const r = await api<{ leads: PipelineLead[]; more: boolean }>(leadsQuery(q, due, { col: c.key, offset: String(leadsOf(c).length) }));
      setExtra((x) => ({ ...x, [c.key]: { leads: [...(x[c.key]?.leads ?? []), ...r.leads], more: r.more } }));
    } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  if (!d.shown) return <Card><Empty icon="reply" title={d.total ? 'No lead matches' : 'No leads here yet'} sub={d.total ? 'Try another name, or clear the filters.' : 'When a prospect says yes, they show up here.'} /></Card>;
  const cur = d.columns.find((c) => c.key === col) ?? d.columns[0];
  const more = (c: PipeColumn) => moreOf(c) && (
    <button onClick={() => showMore(c)} disabled={busy === c.key} className="mt-1 min-h-10 w-full rounded-xl border border-dashed border-line-strong text-sm font-semibold text-fg-2 hover:bg-hover disabled:opacity-50">
      {busy === c.key ? 'Loading…' : `Show more (${c.count - leadsOf(c).length} more)`}
    </button>
  );
  return (
    <>
      {error && <ErrorBox error={error} />}
      {/* Computer: the kanban (scrolls sideways inside its own box when the columns do not fit). */}
      <div className="hidden lg:block">
        <div className="no-scrollbar -mx-2 grid snap-x auto-cols-[minmax(164px,1fr)] grid-flow-col gap-2.5 overflow-x-auto px-2 pb-2">
          {d.columns.map((c) => (
            <section key={c.key} aria-label={`${c.label}: ${countOf(c)}`} data-col={c.key}
              onDragOver={(e) => { if (drag && drag.from !== c.key) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (over !== c.key) setOver(c.key); } }}
              onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === c.key ? null : o)); }}
              onDrop={(e) => { e.preventDefault(); void drop(c); }}
              className={cx('flex min-w-0 snap-start flex-col rounded-2xl border border-line bg-sunken/60 p-2 transition', over === c.key && 'border-accent ring-4 ring-accent-soft')}>
              <header className="flex items-center gap-2 px-1.5 pb-2 pt-1">
                <span aria-hidden="true" className={cx('h-2 w-2 rounded-full', COL_TONE[c.key])} />
                <h3 className="min-w-0 flex-1 text-sm font-semibold leading-tight text-fg">{c.label}</h3>
                <span className="tabular rounded-full bg-surface px-2 py-0.5 text-xs font-semibold text-fg-2">{countOf(c)}</span>
              </header>
              <div className="-mr-1 flex max-h-[calc(100dvh-15rem)] min-h-24 flex-col gap-2 overflow-y-auto overscroll-contain pr-1">
                {leadsOf(c).map((l) => <LeadCard key={l.key} l={l} drag={ro ? undefined : { start: () => setDrag({ key: l.key, from: c.key }), end: () => { setDrag(null); setOver(null); } }} />)}
                {!countOf(c) && <p className="px-1.5 pb-2 text-xs text-muted">No one here yet.</p>}
                {more(c)}
              </div>
            </section>
          ))}
        </div>
      </div>
      {/* Phone: the stages as tabs with counts, then that stage's cards. */}
      <div className="lg:hidden">
        <div role="tablist" aria-label="Stage" className="no-scrollbar -mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1">
          {d.columns.map((c) => (
            <button key={c.key} role="tab" aria-selected={cur.key === c.key} onClick={() => setCol(c.key)}
              className={cx('inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-sm font-semibold transition', cur.key === c.key ? 'border-accent bg-accent text-accent-fg' : 'border-line-strong bg-surface text-fg-2')}>
              {c.label}<span className={cx('tabular text-xs', cur.key === c.key ? 'text-accent-fg/90' : 'text-muted')}>{c.count}</span>
            </button>
          ))}
        </div>
        <div role="tabpanel" aria-label={cur.label} className="mt-3 flex flex-col gap-2">
          {leadsOf(cur).map((l) => <LeadCard key={l.key} l={l} />)}
          {!cur.count && <Card><Empty icon="reply" title={`No one in ${cur.label.toLowerCase()} yet`} /></Card>}
          {more(cur)}
        </div>
      </div>
    </>
  );
}

/**
 * A compact lead card (2026-11-30, like the old Softr portal): the person's name, the campaign, the last reply's date and
 * time. Nothing else. Tap = the lead's page; on a computer it can be dragged to another stage.
 */
function LeadCard({ l, drag }: { l: PipelineLead; drag?: { start: () => void; end: () => void } }) {
  return (
    <button onClick={() => go(l.feedbackDue ? `lead/${l.key}/feedback` : `lead/${l.key}`)} aria-label={`${l.name}${l.campaign ? `, ${l.campaign}` : ''}`}
      draggable={!!drag} onDragStart={drag ? (e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', l.key); drag.start(); } : undefined} onDragEnd={drag?.end}
      className={cx('w-full min-w-0 rounded-xl border border-line bg-surface px-3 py-2.5 text-left shadow-card transition hover:border-line-strong hover:shadow-pop', drag && 'cursor-grab active:cursor-grabbing')}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold text-fg">{l.name}</div>
          {/* The campaign without its "[Client name]" prefix (the client's own name tells them nothing on the card). */}
          {l.campaign && <div className="line-clamp-2 text-sm text-fg-2 [overflow-wrap:anywhere]" title={l.campaign}>{l.campaign.replace(/^\s*\[[^\]]*\]\s*/, '') || l.campaign}</div>}
        </div>
        <Icon name="chevronRight" size={15} className="mt-1 shrink-0 text-faint" />
      </div>
      {l.date && <div className="mt-1 text-xs text-muted">{niceDateTime(l.date)}</div>}
    </button>
  );
}

/* ---------- Meetings: booked meetings by month, like a calendar ---------- */
function MeetingsView({ q, due }: { q: string; due: boolean }) {
  const s = useFresh<{ meetings: PipelineLead[]; count: number }>(leadsQuery(q, due, { view: 'meetings' }));
  if (s.error && !s.d) return <ErrorBox error={s.error} retry={s.load} />;
  if (!s.d) return <PageSkeleton kind="list" />;
  if (!s.d.meetings.length) return <Card><Empty icon="calendar" title="No meetings booked yet" sub="Booked meetings show up here." /></Card>;
  return (
    <>
      <MeetingList rows={s.d.meetings} />
      {s.d.count > s.d.meetings.length && <p className="text-sm text-muted">Showing the newest {s.d.meetings.length} of {s.d.count}. Search to find an older one.</p>}
      <p className="text-xs text-muted">Each date is the day the meeting was booked, or the day of the call when we have it.</p>
    </>
  );
}
function MeetingList({ rows }: { rows: PipelineLead[] }) {
  const months = new Map<string, PipelineLead[]>();
  for (const l of rows) { const m = l.bookedOn.slice(0, 7); months.set(m, [...(months.get(m) ?? []), l]); }
  return (
    <div className="space-y-5">
      {[...months.entries()].map(([m, list]) => (
        <section key={m}>
          <SectionHeader title={new Date(`${m}-01T12:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })} icon="calendar" />
          <Card className="divide-y divide-line p-0">
            {list.map((l) => {
              const day = new Date(l.bookedOn.length === 10 ? `${l.bookedOn}T12:00:00` : l.bookedOn);
              return (
                <button key={l.key} onClick={() => go(l.feedbackDue ? `lead/${l.key}/feedback` : `lead/${l.key}`)} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-hover sm:px-5">
                  <div className="w-12 shrink-0 text-center"><div className="text-xs uppercase text-muted">{day.toLocaleDateString(undefined, { weekday: 'short' })}</div><div className="tabular text-xl font-bold text-fg">{day.getDate()}</div></div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-semibold text-fg">{l.name}</div>
                    <div className="truncate text-sm text-muted">{l.company || stageLabel(l.stage)}</div>
                  </div>
                  <div className="shrink-0 text-right text-sm">
                    {l.feedbackDue ? <span className="font-semibold text-accent-ink">Give feedback</span>
                      : l.lastFeedback ? <div className="flex flex-col items-end gap-0.5"><span className="font-medium text-fg-2">{l.lastFeedback.status}</span><StarRow n={l.lastFeedback.rating} /></div>
                        : <span className="text-muted">{stageLabel(l.stage)}</span>}
                  </div>
                </button>
              );
            })}
          </Card>
        </section>
      ))}
    </div>
  );
}

/** Move a lead by hand (Won, Lost, Not a fit, ...): the same Pipeline Stage the Softr board used. */
function StagePicker({ id, stage, choices, onDone }: { id: string; stage: string; choices: readonly string[]; onDone: () => void }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const change = async (next: string) => {
    if (next === stage) return;
    setBusy(true); setError('');
    try { await api(`/portal/lead/${encodeURIComponent(id)}/stage`, { body: { stage: next } }); onDone(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <label className="mt-4 block text-sm font-medium text-fg-2">Stage
      <select className={cx(inputCls, 'mt-1')} value={stage} disabled={busy} onChange={(e) => void change(e.target.value)}>
        {choices.map((c) => <option key={c} value={c}>{stageLabel(c)}</option>)}
      </select>
      {error && <div className="mt-2"><ErrorBox error={error} /></div>}
    </label>
  );
}

export function LeadPage({ id, open }: { id: string; open?: 'feedback' | 'deal' }) {
  const s = useLoad<LeadDetail>(`/portal/lead/${encodeURIComponent(id)}`);
  const ro = useReadOnly();
  const [form, setForm] = useState<'feedback' | 'deal' | null>(ro ? null : open ?? null);
  return (
    <div>
      <BackTo tab="leads" />
      <Page title={s.d?.name ?? 'Lead'} sub={s.d ? [s.d.title, s.d.company].filter(Boolean).join(' · ') || undefined : undefined} state={s} loading="Loading the conversation…">
        {(d) => (
          <div className="flex flex-col gap-6 lg:grid lg:grid-cols-[minmax(0,1fr)_380px]">
            <div className="min-w-0 space-y-4">
              <Card>
                {/* The lead's details (2026-11-30, like the Softr lead page; job title and company address 2026-12-01): whatever exists, empty ones hidden. */}
                <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[8.5rem_1fr]">
                  {d.title && <><dt className="text-muted">Job title</dt><dd className="font-medium text-fg [overflow-wrap:anywhere]">{d.title}</dd></>}
                  {d.company && <><dt className="text-muted">Company</dt><dd className="font-medium text-fg [overflow-wrap:anywhere]">{d.company}</dd></>}
                  {d.address && <><dt className="text-muted">Company address</dt><dd className="font-medium text-fg [overflow-wrap:anywhere]">{d.address}</dd></>}
                  {d.campaign && <><dt className="text-muted">Campaign</dt><dd className="font-medium text-fg [overflow-wrap:anywhere]">{d.campaign}</dd></>}
                  {d.email && <><dt className="text-muted">Email</dt><dd><a className="inline-flex items-center gap-1.5 font-medium text-accent-ink hover:underline [overflow-wrap:anywhere]" href={`mailto:${d.email}`}><Icon name="mail" size={15} />{d.email}</a></dd></>}
                  {d.linkedin && <><dt className="text-muted">LinkedIn</dt><dd><a className="inline-flex items-center gap-1.5 font-medium text-accent-ink hover:underline [overflow-wrap:anywhere]" href={d.linkedin} target="_blank" rel="noopener noreferrer"><Icon name="link" size={15} />{d.linkedin.replace(/^https?:\/\/(www\.)?/, '')}</a></dd></>}
                  {d.phone && <><dt className="text-muted">Phone</dt><dd><a className="inline-flex items-center gap-1.5 font-medium text-accent-ink hover:underline" href={`tel:${d.phone.replace(/[^\d+]/g, '')}`}><Icon name="phone" size={15} />{d.phone}</a></dd></>}
                </dl>
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  {d.date && <span className="text-sm font-medium text-fg-2">Replied {niceDateTime(d.date)}</span>}
                  <Pill tone={STAGE_TONE[d.stage] ?? 'plain'}>{stageLabel(d.stage)}</Pill>{d.bookedOn && <span className="text-sm text-muted">Booked {niceDate(d.bookedOn)}</span>}
                </div>
              </Card>
              {!ro && !form && (d.canCloseDeal || d.canFeedback) && (
                <div className="flex flex-wrap gap-2">
                  {d.canCloseDeal && <Button icon="dollar" onClick={() => setForm('deal')}>Report closed deal</Button>}
                  {d.canFeedback && <Button tone={d.feedbackDue ? 'accent' : 'quiet'} icon="star" onClick={() => setForm('feedback')}>Call feedback</Button>}
                </div>
              )}
              <Conversation d={d} />
              {d.feedback.length > 0 && (
                <Card>
                  <SectionHeader title="Your call feedback" icon="star" />
                  <div className="space-y-3">{d.feedback.map((x) => (
                    <div key={x.key} className="rounded-xl bg-sunken p-3">
                      <div className="flex flex-wrap items-center gap-2"><span className="font-semibold text-fg">{x.status}</span><StarRow n={x.rating} /><span className="text-xs text-muted">{niceDate(x.date)}</span></div>
                      {x.newDate && <div className="text-sm text-muted">New date: {niceDate(x.newDate)}</div>}
                      {x.comments && <p className="mt-1 whitespace-pre-wrap text-sm text-fg-2">{x.comments}</p>}
                      {x.recording && <a href={x.recording} target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex min-h-10 items-center gap-1 text-sm font-medium text-accent-ink hover:underline"><Icon name="external" size={14} />Recording</a>}
                    </div>
                  ))}</div>
                </Card>
              )}
              {d.deal && (
                <Card className="border-good/40">
                  <SectionHeader title="Deal closed" icon="dollar" />
                  <div className="tabular text-2xl font-bold text-good">{money(d.deal.value)}</div>
                  <div className="text-sm text-muted">{[d.deal.type, d.deal.day && niceDate(d.deal.day)].filter(Boolean).join(' · ')}</div>
                  {d.deal.why && <p className="mt-2 whitespace-pre-wrap text-sm text-fg-2">{d.deal.why}</p>}
                </Card>
              )}
            </div>
            <aside className={cx('space-y-4', form && 'order-first lg:order-none')}>
              {ro ? <Card><p className="text-sm text-muted">Read only: you are viewing this client's portal.</p></Card>
                : form === 'feedback' && d.canFeedback ? <FeedbackForm d={d} onDone={() => { setForm(null); s.load(); }} />
                : form === 'deal' && d.canCloseDeal ? <DealForm d={d} onDone={() => { setForm(null); s.load(); }} />
                  : (
                    <Card>
                      {/* Report closed deal and Call feedback sit under "Replied …" (2026-11-30); here the stage menu (the phone's way to move a lead). */}
                      <SectionHeader title="What happened next?" icon="flag" />
                      {d.feedbackDue && <p className="text-sm text-muted">The call has happened: 30 seconds of feedback helps us book better calls.</p>}
                      {d.choices.stage && <StagePicker id={id} stage={d.stage} choices={d.choices.stage} onDone={() => s.load()} />}
                    </Card>
                  )}
            </aside>
          </div>
        )}
      </Page>
    </div>
  );
}

/** The conversation: what we said vs what they said, newest at the bottom, with HQ's inbox thread message (parts.tsx). */
function Conversation({ d }: { d: LeadDetail }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { const el = end.current?.parentElement; if (el) el.scrollTop = el.scrollHeight; }, [d.conversation.length]);
  const msgs = d.conversation.map((m) => ({ who: m.who, name: m.who === 'us' ? 'Your team' : d.name, email: '', at: m.at, body: m.body, quoted: '', kind: 'reply' as const, step: null, stepFrom: null, latest: false }));
  return (
    <section aria-label="Conversation">
      <SectionHeader title="Conversation" icon="message" />
      {msgs.length ? (
        <div tabIndex={0} aria-label="Messages, scroll up for older ones" className="max-h-[70dvh] space-y-4 overflow-y-auto overscroll-contain rounded-2xl border border-line bg-sunken/50 p-3 outline-none focus-visible:ring-4 focus-visible:ring-accent-soft sm:p-4">
          {msgs.map((m, i) => <Message key={i} m={m} />)}
          <div ref={end} />
        </div>
      ) : <Card className="text-sm text-muted">{d.message ? d.message : 'No messages saved for this lead yet.'}</Card>}
    </section>
  );
}

function FeedbackForm({ d, onDone }: { d: LeadDetail; onDone: () => void }) {
  const [f, setF] = useState({ status: '', rating: 0, comments: '', recording: '', newDate: '' });
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [ok, setOk] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await api(`/portal/lead/${d.key}/feedback`, { body: { ...f, rating: f.rating || undefined } }); setOk(true); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  if (ok) return <Card><Done title="Thanks for the feedback" sub="It helps us book better calls for you."><Button onClick={onDone}>Back to the lead</Button></Done></Card>;
  return (
    <Card className="border-accent/50">
      <SectionHeader title={`Call with ${d.name}`} icon="star" right={<button className="min-h-10 px-2 text-sm text-muted hover:text-fg" onClick={onDone}>Cancel</button>} />
      <form onSubmit={submit} className="space-y-4">
        <Choice label="How did it go?" value={f.status as never} options={d.choices.status as never[]} onChange={(v) => setF({ ...f, status: v })} />
        {f.status === 'New Date' && <Field label="New call date"><input type="date" className={inputCls} value={f.newDate} onChange={(e) => setF({ ...f, newDate: e.target.value })} required /></Field>}
        <Stars value={f.rating} onChange={(rating) => setF({ ...f, rating })} />
        <Field label="Notes and next steps"><TextArea value={f.comments} onChange={(comments) => setF({ ...f, comments })} rows={3} /></Field>
        <Field label="Link to the call recording (optional)"><input type="url" inputMode="url" className={inputCls} placeholder="https://" value={f.recording} onChange={(e) => setF({ ...f, recording: e.target.value })} /></Field>
        {error && <ErrorBox error={error} />}
        <Button type="submit" tone="accent" size="lg" className="w-full" disabled={busy || !f.status || (f.status === 'New Date' && !f.newDate)}>{busy ? 'Sending…' : 'Send feedback'}</Button>
      </form>
    </Card>
  );
}

function DealForm({ d, onDone }: { d: LeadDetail; onDone: () => void }) {
  const [f, setF] = useState({ value: '', date: new Date().toLocaleDateString('en-CA'), type: '', why: '' });
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [ok, setOk] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await api(`/portal/lead/${d.key}/deal`, { body: { ...f, value: Number(f.value) } }); setOk(true); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  if (ok) return <Card><Done title="Congratulations!" sub="The deal is recorded."><Button onClick={onDone}>Back to the lead</Button></Done></Card>;
  return (
    <Card className="border-good/50">
      <SectionHeader title={`Deal with ${d.name}`} icon="dollar" right={<button className="min-h-10 px-2 text-sm text-muted hover:text-fg" onClick={onDone}>Cancel</button>} />
      <form onSubmit={submit} className="space-y-4">
        <Field label="Deal value (USD)"><input type="number" inputMode="decimal" min={0} step="0.01" className={inputCls} value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} required /></Field>
        <Field label="Date the deal closed"><input type="date" className={inputCls} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} required /></Field>
        <Choice label="Deal type" value={f.type as never} options={d.choices.deal as never[]} onChange={(type) => setF({ ...f, type })} />
        <Field label="Why they said yes (optional)"><TextArea rows={3} value={f.why} onChange={(why) => setF({ ...f, why })} /></Field>
        {error && <ErrorBox error={error} />}
        <Button type="submit" tone="accent" size="lg" className="w-full" disabled={busy || f.value === '' || !f.type || !f.date}>{busy ? 'Saving…' : 'Record the deal'}</Button>
      </form>
    </Card>
  );
}
