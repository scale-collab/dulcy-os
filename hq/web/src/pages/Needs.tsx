// "To-do" (was "Needs you", renamed by Alex 2026-11-28) = your to-do list for today (Alex, 2026-11-27: "what do I need to do today for the
// business to succeed?"), not a copy of Decisions. One numbered list, most important first (Ada's
// order, built on the server): every card is Problem → Do → Why with one action button.
// Members (Josh) get their own list from the server (no money, no owner-only agents).
// Day switcher (Alex 2026-11-25): Yesterday = what got handled; Today = the to-do; Tomorrow = back
// from "Not now" + due tomorrow. Phone: one column, the action full width at the bottom of each card.
// 2026-11-30 (Alex's live test): the tabs are centered, with ‹ › to go back or ahead any number of days (#/needs/2026-11-28);
// 2026-11-30 (Alex): the Airtable PM tasks are their own "Project tasks" section again, under the to-do items, for the
// selected day (ProjectTasks.tsx; never twice). The date under the tabs opens a mini calendar to jump to any day.
// 2026-12-02 (Alex: a tapped notification must open the item): #/needs?focus=ask%3A12%2Ctask%3A3 puts those
// to-dos first under "From your notification", highlighted, the first one scrolled to with its steps open.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, viewingAsMember, viewingAsWho, type Need, type NeedCounts, type NeedDay, type NeedLink, type TodoItem, type User } from '../api';
import { slashDate } from '../dates';
import { FixItButton } from '../fixIt';
import { Avatar, Button, cx, Empty, ErrorBox, ExtLink, go, Icon, IconButton, Label, Markdown, PageSkeleton, PageTitle, Pill, setCount, showToast, timeAgo, useRoute } from '../ui';
import { useLive } from '../live';
import { DeployDetails } from '../deploy';
import { ProjectTasks } from './ProjectTasks';
import { DatePicker } from './datePicker';

interface NeedsData { day?: NeedDay | 'date'; date?: string; items: TodoItem[]; counts: NeedCounts; errors: string[]; asked?: string }
const DAYS: NeedDay[] = ['yesterday', 'today', 'tomorrow'];
const isYmd = (x: string | undefined): x is string => !!x && /^\d{4}-\d{2}-\d{2}$/.test(x);
/** How far the arrows go (the server reads 60 days back and ahead). */
const RANGE = 60;
const DAY_LABEL: Record<NeedDay, string> = { yesterday: 'Yesterday', today: 'Today', tomorrow: 'Tomorrow' };
/** "11/25" for a YYYY-MM-DD (New York) date: slashes, no weekday (RULES 2026-11-27, round 4). */
const dateLabel = (ymd?: string) => (ymd ? slashDate(ymd) : '');
const nyToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const shift = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** The route for a day: today → needs, yesterday / tomorrow by name, any other day by its date. Pure. */
export function dayRoute(ymd: string, today = nyToday()): string {
  if (ymd === today) return 'needs';
  if (ymd === shift(today, -1)) return 'needs/yesterday';
  if (ymd === shift(today, 1)) return 'needs/tomorrow';
  return `needs/${ymd}`;
}
const weekday = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
/** The to-do keys a notification asked for (#/needs?focus=ask%3A12%2Ctask%3A3). Pure on the hash. */
export function focusKeys(hash = window.location.hash): string[] {
  const q = new URLSearchParams(hash.split('?')[1] ?? '');
  return [...new Set((q.get('focus') ?? '').split(',').map((k) => k.trim()).filter((k) => /^[a-z]+:[A-Za-z0-9:_-]{1,80}$/.test(k)))].slice(0, 20);
}
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);

/** ‹ Yesterday · Today · Tomorrow ›, centered (Alex 2026-11-30). The arrows move one day at a time, as far as needed. */
function DaySwitch({ date, onPick }: { date: string; onPick: (ymd: string) => void }) {
  const today = nyToday();
  const off = daysBetween(today, date);
  const arrow = 'grid h-12 w-11 shrink-0 place-items-center rounded-xl border border-line bg-surface text-fg-2 shadow-card transition hover:bg-hover hover:text-fg disabled:opacity-40';
  return (
    <div className="mb-5 flex flex-col items-center gap-2">
      <div className="flex w-full items-center justify-center gap-2">
        <button aria-label="Previous day" title="Previous day" disabled={off <= -RANGE} onClick={() => onPick(shift(date, -1))} className={arrow}><Icon name="chevronRight" size={18} className="rotate-180" /></button>
        <div role="tablist" aria-label="Day" className="grid min-w-0 flex-1 grid-cols-3 gap-1 rounded-2xl border border-line bg-sunken p-1 sm:w-[420px] sm:flex-none">
          {DAYS.map((d, i) => {
            const ymd = shift(today, i - 1);
            const on = ymd === date;
            return (
              <button key={d} role="tab" aria-selected={on} onClick={() => onPick(ymd)}
                className={cx('flex min-h-12 flex-col items-center justify-center rounded-xl px-2 leading-tight transition', on ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>
                <span className="text-[15px] font-semibold">{DAY_LABEL[d]}</span>
                <span className="text-[11px] font-medium text-muted">{dateLabel(ymd)}</span>
              </button>
            );
          })}
        </div>
        <button aria-label="Next day" title="Next day" disabled={off >= RANGE} onClick={() => onPick(shift(date, 1))} className={arrow}><Icon name="chevronRight" size={18} /></button>
      </div>
      {/* The date is a button (Alex 2026-11-30): a mini calendar to jump to any day (phone: a sheet from the bottom). */}
      <div className="flex flex-wrap items-center justify-center gap-2 text-sm">
        <DatePicker value={date} today={today} min={shift(today, -RANGE)} max={shift(today, RANGE)} onPick={onPick}
          label={`${weekday(date)} ${dateLabel(date)}`} />
        {Math.abs(off) > 1 && <span className="text-muted">{off < 0 ? `${-off} days ago` : `in ${off} days`}</span>}
        {off !== 0 && <button onClick={() => onPick(today)} className="min-h-8 rounded-lg px-2 font-medium text-accent-ink hover:bg-hover">Back to today</button>}
      </div>
    </div>
  );
}

/** Small tags on Today's cards: why it ranks first. */
function Tags({ n }: { n: Pick<Need, 'money' | 'clientFacing'> }) {
  if (!n.money && !n.clientFacing) return null;
  return <>{n.money && <Pill tone="warn" className="px-2 py-0">Money</Pill>}{n.clientFacing && !n.money && <Pill tone="info" className="px-2 py-0">Client</Pill>}</>;
}

/** An action link: an https:// link opens in a new tab; anything else is an HQ route. */
export const isExternal = (href: string) => /^https:\/\//i.test(href);
export function follow(l: NeedLink) {
  if (isExternal(l.href)) window.open(l.href, '_blank', 'noopener,noreferrer');
  else go(l.href.replace(/^#?\/?/, ''));
}

export function NeedFace({ n, size = 'md' }: { n: Pick<Need, 'agent' | 'icon'>; size?: 'sm' | 'md' }) {
  if (n.icon) {
    return (
      <span aria-hidden="true" className={cx('grid shrink-0 place-items-center bg-accent-soft text-accent-ink', size === 'sm' ? 'h-7 w-7 rounded-lg' : 'h-11 w-11 rounded-xl')}>
        <Icon name={n.icon} size={size === 'sm' ? 15 : 20} />
      </span>
    );
  }
  return <Avatar name={n.agent} size={size === 'sm' ? 'sm' : 'lg'} />;
}
/** "Echo", "Riley", or the label for a non-agent item ("HQ" → "Sign-ups"). */
export const whoLabel = (n: { agent: string; kind: string }) => (n.kind === 'signups' ? 'Sign-ups' : n.agent);

export default function Needs({ user }: { user: User }) {
  const route = useRoute();
  const today = nyToday();
  const date = isYmd(route[1]) ? route[1] : shift(today, route[1] === 'yesterday' ? -1 : route[1] === 'tomorrow' ? 1 : 0);
  const day: 'yesterday' | 'today' | 'tomorrow' = date === today ? 'today' : date < today ? 'yesterday' : 'tomorrow';
  const [d, setD] = useState<NeedsData | null>(null);
  const [error, setError] = useState('');
  const [gone, setGone] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(() => {
    setError(''); setRefreshing(true);
    api<NeedsData>(`/needs${day === 'today' ? '' : `?date=${date}`}`).then((x) => { setD({ ...x, asked: date }); setGone([]); if (day === 'today') setCount('needs', x.counts.total); })
      .catch((e) => setError(e.message)).finally(() => setRefreshing(false));
  }, [day, date]);
  useEffect(() => { setD(null); load(); }, [load]);
  useLive(['needs', 'decisions'], load, { delayMs: 1_500 });
  const items = (d?.items ?? []).filter((i) => !gone.includes(i.key));
  useEffect(() => { if (d && day === 'today') setCount('needs', items.length); }, [d, day, items.length]);
  const pick = (ymd: string) => go(dayRoute(ymd));
  // From a notification: those items first and in view (once per tap, not on every live reload).
  const focus = day === 'today' ? focusKeys() : [];
  const focusSig = focus.join(',');
  const scrolled = useRef('');
  useEffect(() => {
    if (!focusSig || !d || d.asked !== date || scrolled.current === focusSig) return;
    scrolled.current = focusSig;
    const first = focusSig.split(',').find((k) => document.getElementById(`todo-${k}`));
    if (first) window.requestAnimationFrame(() => document.getElementById(`todo-${first}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  }, [focusSig, d, date]);

  const act = async (n: TodoItem, what: Act) => {
    setGone((g) => [...g, n.key]);
    const [kind, id] = n.key.split(':');
    try {
      const path = kind === 'ask' ? `/asks/${id}/${what === 'done' ? 'done' : 'snooze'}` : `/needs/issue/${id}/snooze`;
      await api(path, { body: what === 'done' ? {} : { until: what } });
    } catch (e) { setGone((g) => g.filter((x) => x !== n.key)); setError((e as Error).message); }
  };

  const refresh = <span className="hidden sm:block"><IconButton icon="refresh" label="Refresh" onClick={load} className={cx('border border-line bg-surface', refreshing && '[&_svg]:animate-spin')} /></span>;
  const refreshPhone = <button onClick={load} aria-label="Refresh" className="-my-2 -mr-2 grid h-11 w-11 shrink-0 place-items-center rounded-xl text-muted hover:bg-hover hover:text-fg sm:hidden"><Icon name="refresh" size={17} className={refreshing ? 'animate-spin' : undefined} /></button>;
  const title = 'To-do';
  const switcher = <DaySwitch date={date} onPick={pick} />;
  if (error && !d) return <><PageTitle title={title} right={refresh} />{switcher}<ErrorBox error={error} retry={load} /></>;
  if (!d || d.asked !== date) return <><PageTitle title={title} right={refresh} />{switcher}<PageSkeleton kind="list" /></>;

  const now = items.filter((i) => i.group === 'now');
  const later = items.filter((i) => i.group === 'later');
  const first = ((viewingAsMember() ? viewingAsWho().name : user.name) || '').split(' ')[0] || 'you';
  const kicker = day === 'yesterday' ? `${items.length ? `${items.length} thing${items.length === 1 ? '' : 's'}` : 'Nothing'} handled on ${dateLabel(d.date)}`
    : day === 'tomorrow' ? `${items.length ? `${items.length} thing${items.length === 1 ? '' : 's'}` : 'Nothing'} coming up on ${dateLabel(d.date)}`
      : items.length ? `${items.length} thing${items.length === 1 ? '' : 's'} for ${first} today` : 'Nothing on your list';
  const sub = day === 'yesterday' ? 'What you and the team finished, so nothing gets asked twice.'
    : day === 'tomorrow' ? 'What comes back from "Not now", and what is due.'
      : items.length ? 'What you need to do today for the business, most important first. Ada keeps the order.' : undefined;
  const warn = d.errors.length > 0 && (
    <div role="status" className="mb-4 flex items-start gap-2.5 rounded-xl border border-line bg-warn-soft px-4 py-3 text-sm text-warn">
      <Icon name="alert" size={16} className="mt-0.5" />
      <span className="min-w-0">Couldn't read {d.errors.join(' and ')}. The rest is up to date.</span>
    </div>
  );
  if (day !== 'today') {
    return (
      <div>
        <PageTitle title={title} right={refresh} kicker={<span className="flex items-center justify-between gap-2"><span>{kicker}</span>{refreshPhone}</span>} sub={sub} />
        {switcher}
        {error && <div className="mb-4"><ErrorBox error={error} /></div>}
        {warn}
        {!items.length ? (
          <div className="rounded-3xl border border-line bg-surface shadow-card">
            {day === 'yesterday'
              ? <Empty icon="history" title={`Nothing was handled ${d.day === 'yesterday' ? 'yesterday' : `on ${dateLabel(d.date)}`}`} sub="Decisions you made, asks you finished, Riley's fixes and the tasks the agents closed show up here." />
              : <Empty icon="clock" tone="good" title={`Nothing lined up for ${d.day === 'tomorrow' ? 'tomorrow' : dateLabel(d.date)}`} sub={'What you put off with "Not now" and what is due that day (your table tasks too) shows up here.'} />}
          </div>
        ) : day === 'yesterday' ? (
          <ul className="grid items-start gap-3 lg:grid-cols-2">{items.map((n) => <li key={n.key} className="min-w-0"><HandledCard n={n} /></li>)}</ul>
        ) : (
          <div className="grid items-start gap-8 lg:grid-cols-2 lg:gap-6">
            <Group title={d.day === 'tomorrow' ? 'Due tomorrow' : `Due ${dateLabel(d.date)}`} dot="bg-dot-warn" items={now} empty="Nothing due that day." onAct={act} />
            <Group title={d.day === 'tomorrow' ? 'Back tomorrow' : `Back on ${dateLabel(d.date)}`} dot="bg-dot-idle" items={later} empty="Nothing comes back that day." onAct={act} />
          </div>
        )}
        <ProjectTasks date={date} skip={items.map((i) => i.title)} className="mx-auto mt-8 max-w-3xl" />
      </div>
    );
  }
  return (
    <div>
      <PageTitle title={title} right={refresh}
        kicker={<span className="flex items-center justify-between gap-2"><span>{kicker}</span>{refreshPhone}</span>}
        sub={sub} />
      {switcher}
      {error && <div className="mb-4"><ErrorBox error={error} /></div>}
      {warn}

      {focus.length > 0 && <FocusNote focus={focus} items={items} />}
      {!items.length ? (
        <div className="rounded-3xl border border-line bg-surface shadow-card">
          <Empty icon="check" tone="good" title="Nothing on your list today" sub="The team is on it. When something needs your hands (a decision, a campaign to start, a check-in with an agent), it shows up here with what to do and why." />
        </div>
      ) : (() => {
        // The numbers stay Ada's order; the notification's items are shown first.
        const pos = new Map(items.map((n, i) => [n.key, i + 1]));
        const picked = items.filter((n) => focus.includes(n.key)).sort((a, b) => focus.indexOf(a.key) - focus.indexOf(b.key));
        const rest = picked.length ? items.filter((n) => !focus.includes(n.key)) : items;
        const card = (n: TodoItem, hot = false) => <li key={n.key} id={`todo-${n.key}`} className="scroll-mt-24"><TodoCard n={n} pos={pos.get(n.key)!} onAct={act} owner={user.role === 'owner'} focused={hot} /></li>;
        return (
          <>
            {picked.length > 0 && (
              <section aria-label="From your notification" className="mx-auto mb-6 max-w-3xl">
                <div className="mb-2 flex items-center justify-between gap-2 px-1">
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-fg"><Icon name="bell" size={15} className="text-accent-ink" />From your notification</h2>
                  <button onClick={() => go('needs')} className="min-h-9 rounded-lg px-2 text-sm font-medium text-accent-ink hover:bg-hover">Show the list in order</button>
                </div>
                <ol className="space-y-3">{picked.map((n) => card(n, true))}</ol>
              </section>
            )}
            {rest.length > 0 && (
              <ol aria-label="Your to-do, most important first" className="mx-auto max-w-3xl space-y-3">
                {rest.map((n) => card(n))}
              </ol>
            )}
          </>
        );
      })()}
      {/* Project tasks (Alex 2026-11-30): the PM tasks, a section of their own under the to-do. */}
      <ProjectTasks date={date} skip={items.map((i) => i.title)} className="mx-auto mt-8 max-w-3xl" />
    </div>
  );
}

type Act = 'done' | 'tomorrow' | 'monday';
const TRAILING = new Set(['arrowRight', 'external']);
/** Secondary buttons: outlined on the phone (so they read as buttons without icons), plain on a computer. */
const SECONDARY = 'border border-line sm:border-transparent';

/** One line of the card: a small label ("Do", "Why") and the text. */
function Line({ label, text, strong }: { label: string; text?: string; strong?: boolean }) {
  if (!text) return null;
  return (
    <div className="grid grid-cols-[2.75rem_minmax(0,1fr)] gap-2 text-sm leading-relaxed">
      <span className="pt-px text-[11px] font-semibold uppercase tracking-[0.08em] text-muted">{label}</span>
      <span className={cx('break-words', strong ? 'text-fg' : 'text-fg-2')}>{text}</span>
    </div>
  );
}

/** One to-do: Problem (the title) → Do → Why, one primary action, and Not now / Done where they apply. */
function TodoCard({ n, pos, onAct, owner, focused }: { n: TodoItem; pos: number; onAct: (n: TodoItem, what: Act) => void; owner?: boolean; focused?: boolean }) {
  // A failed run is a system problem: Riley can take it on his own list (owner only).
  const fixIt = owner && n.kind === 'checkin' && n.key.startsWith('checkin:failed:');
  const hasSteps = !!n.steps.trim();
  // Opened from a notification: its steps are shown straight away.
  const [open, setOpen] = useState(!!focused && hasSteps);
  useEffect(() => { if (focused && hasSteps) setOpen(true); }, [focused, hasSteps]);
  const [snoozing, setSnoozing] = useState(false);

  // The one primary action: the link; else "See steps"; else (steps open) the second link or Done.
  let primary: { label: string; icon: string; run: () => void } | null = null;
  if (n.action) primary = { label: n.action.label, icon: isExternal(n.action.href) ? 'external' : 'arrowRight', run: () => follow(n.action!) };
  else if (hasSteps && !open) primary = { label: 'See steps', icon: 'list', run: () => setOpen(true) };
  else if (n.link) primary = { label: n.link.label, icon: isExternal(n.link.href) ? 'external' : 'arrowRight', run: () => follow(n.link!) };
  else if (n.canDone) primary = { label: 'Done', icon: 'check', run: () => onAct(n, 'done') };
  const primaryIsDone = !n.action && !n.link && n.canDone && (!hasSteps || open);
  const primaryIsLink = !n.action && !!n.link && (!hasSteps || open);
  const toggleSteps = hasSteps && (n.action || open);
  const second = n.link && !primaryIsLink ? n.link : null;

  return (
    <article aria-label={`${pos}. ${whoLabel(n)}: ${n.title}`} aria-current={focused ? 'true' : undefined} className={cx('min-w-0 rounded-2xl border bg-surface p-4 shadow-card sm:p-5', focused ? 'border-accent ring-2 ring-accent/40' : pos === 1 ? 'border-line-strong' : 'border-line')}>
      <div className="flex items-start gap-3">
        <span className="relative shrink-0">
          <NeedFace n={n} />
          <span aria-hidden="true" className="tabular absolute -left-1.5 -top-1.5 grid h-5 min-w-5 place-items-center rounded-full bg-ink px-1 text-[11px] font-bold text-ink-fg ring-2 ring-surface">{pos}</span>
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-h-5 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted">
            <span className="font-semibold text-fg-2">{whoLabel(n)}</span>
            {n.at && <><span aria-hidden="true">·</span><span>{timeAgo(n.at)}</span></>}
            {n.group === 'now' && <Pill tone="bad" className="px-2 py-0">Do now</Pill>}
            <Tags n={n} />
          </div>
          <h3 className="mt-0.5 break-words text-base font-semibold leading-snug text-fg">{n.title}</h3>
          <div className="mt-2 space-y-1">
            <Line label="Do" text={n.todo} strong />
            <Line label="Why" text={n.why} />
          </div>
        </div>
        {typeof n.count === 'number' && n.count > 1 && (n.kind === 'decisions' || n.kind === 'campaigns' || n.kind === 'money') && (
          <span className="tabular shrink-0 rounded-full bg-sunken px-2.5 py-0.5 text-sm font-bold text-fg" aria-hidden="true">{n.count}</span>
        )}
      </div>

      {/* Deploy needed (owner only): who made what, the PRs, the command and Copy, instead of the usual buttons. */}
      {n.deploy ? <DeployDetails d={n.deploy} /> : <>
      {fixIt && <FixItButton agent="Riley" title={`Fix the failed run: ${n.title.replace(/^Check with [A-Za-z]+: /, '')}`} detail={n.why} className="mt-3 sm:justify-end" />}

      {open && hasSteps && (
        <div className="mt-4 rounded-xl border border-line bg-sunken px-4 py-3.5 anim-fade">
          <Label>Steps</Label>
          <Markdown small text={n.steps} className="mt-1" />
        </div>
      )}

      {snoozing ? (
        <div className="mt-4 anim-fade">
          <div className="mb-2 text-sm font-medium text-fg-2">Hide it until…</div>
          <div className="grid grid-cols-[1fr_1fr_auto] gap-2 sm:flex sm:justify-end">
            <Button onClick={() => onAct(n, 'tomorrow')} icon="clock">Tomorrow</Button>
            <Button onClick={() => onAct(n, 'monday')} icon="clock">Monday</Button>
            <IconButton icon="x" label="Cancel" onClick={() => setSnoozing(false)} className="border border-line" />
          </div>
        </div>
      ) : (
        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
          {(second || n.canSnooze || (n.canDone && !primaryIsDone) || toggleSteps) && (
            <div className="grid auto-cols-fr grid-flow-col gap-2 sm:flex">
              {toggleSteps && <Button tone="ghost" compact icon={open ? 'chevronDown' : 'list'} onClick={() => setOpen((v) => !v)} className={cx(SECONDARY, open && '[&_svg]:rotate-180')}>{open ? 'Hide steps' : 'Steps'}</Button>}
              {second && <Button tone="ghost" compact className={SECONDARY} icon={isExternal(second.href) ? 'external' : 'arrowRight'} onClick={() => follow(second)}>{second.label}</Button>}
              {n.canSnooze && <Button tone="ghost" compact className={SECONDARY} icon="clock" onClick={() => setSnoozing(true)}>Not now</Button>}
              {n.canDone && !primaryIsDone && <Button tone="ghost" compact className={SECONDARY} icon="check" onClick={() => onAct(n, 'done')}>Done</Button>}
            </div>
          )}
          {primary && (
            <Button tone={pos <= 3 ? 'accent' : 'quiet'} icon={TRAILING.has(primary.icon) ? undefined : primary.icon} onClick={primary.run} className="w-full sm:w-auto">
              {primary.label}{TRAILING.has(primary.icon) && <Icon name={primary.icon} size={17} strokeWidth={2.1} />}
            </Button>
          )}
        </div>
      )}
      </>}
    </article>
  );
}

/** A notification's item that is not on today's list any more (done, put off, or handled elsewhere). */
function FocusNote({ focus, items }: { focus: string[]; items: TodoItem[] }) {
  const missing = focus.filter((k) => !items.some((n) => n.key === k)).length;
  if (!missing) return null;
  const all = missing === focus.length;
  return (
    <div role="status" className="mx-auto mb-4 flex max-w-3xl items-start gap-2.5 rounded-xl border border-line bg-sunken px-4 py-3 text-sm text-fg-2">
      <Icon name="check" size={16} className="mt-0.5 text-good" />
      <span className="min-w-0 flex-1">{all ? (focus.length === 1 ? 'What that notification was about is no longer on your to-do: it was done, put off, or handled.' : 'What that notification was about is no longer on your to-do: done, put off, or handled.') : `${missing} of the ${focus.length} items from that notification are no longer on your to-do (done, put off, or handled).`}</span>
      {all && <button onClick={() => go('needs')} className="-my-1 min-h-9 shrink-0 rounded-lg px-2 font-medium text-accent-ink hover:bg-hover">OK</button>}
    </div>
  );
}

/** Tomorrow: the same card, read as "what comes back" (Not now and Done still work). */
function Group({ title, dot, items, empty, onAct }: { title: string; dot: string; items: TodoItem[]; empty: string; onAct: (n: TodoItem, what: Act) => void }) {
  return (
    <section aria-label={title} className="min-w-0">
      <div className="mb-3 flex items-center gap-2 px-1">
        <span aria-hidden="true" className={cx('h-2 w-2 rounded-full', dot)} />
        <h2 className="text-sm font-semibold text-fg">{title}</h2>
        <span className="tabular text-sm text-muted">{items.length}</span>
      </div>
      {items.length ? (
        <ul className="space-y-3">{items.map((n, i) => <li key={n.key}><TodoCard n={n} pos={i + 1} onAct={onAct} /></li>)}</ul>
      ) : (
        <div className="flex min-h-16 items-center gap-2 rounded-2xl border border-dashed border-line px-4 text-sm text-muted"><Icon name="check" size={15} />{empty}</div>
      )}
    </section>
  );
}

/** Yesterday: one thing that got handled (read only). Steps (an agent's closed tasks) fold open. */
function HandledCard({ n }: { n: TodoItem }) {
  const [open, setOpen] = useState(false);
  const hasSteps = !!n.steps.trim();
  return (
    <article aria-label={`${whoLabel(n)}: ${n.title}`} className="min-w-0 rounded-2xl border border-line bg-surface p-4 shadow-card sm:p-5">
      <div className="flex items-start gap-3">
        <NeedFace n={n} />
        <div className="min-w-0 flex-1">
          <div className="flex min-h-5 flex-wrap items-center gap-x-1.5 text-xs text-muted">
            <span className="font-semibold text-fg-2">{whoLabel(n)}</span>
            {n.when && <><span aria-hidden="true">·</span><span>{new Date(n.when).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })}</span></>}
          </div>
          <h3 className="mt-0.5 break-words text-base font-semibold leading-snug text-fg">{n.title}</h3>
          {n.why && <p className="mt-1 break-words text-sm leading-relaxed text-muted">{n.why}</p>}
          {n.outcome && <div className="mt-2"><Pill tone="good" icon="check">{n.outcome}</Pill></div>}
        </div>
      </div>
      {hasSteps && (
        <>
          {open && <div className="mt-4 rounded-xl border border-line bg-sunken px-4 py-3 anim-fade"><Markdown small text={n.steps} /></div>}
          <div className="mt-3 flex justify-end">
            <Button tone="ghost" compact icon="list" onClick={() => setOpen((v) => !v)} className={cx('border border-line sm:border-transparent', open && '[&_svg]:rotate-180')}>{open ? 'Hide' : 'See each one'}</Button>
          </div>
        </>
      )}
    </article>
  );
}
