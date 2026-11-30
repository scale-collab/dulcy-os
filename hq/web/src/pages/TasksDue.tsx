// "Tasks due" (Alex 2026-11-30: "not an entire new page"): the viewer's own open Airtable PM tasks that are due
// (overdue, today, this week), one compact block on Today and on Needs you. Done / Snooze (to tomorrow) in one tap,
// written back to Airtable. Old and undated tasks are not listed here: a count and a link to the Airtable table.
// Campaign alerts and other tasks an agent watches fold into one line (tap to see them).
import { useCallback, useEffect, useState } from 'react';
import { api, type MyTask, type MyTasksData } from '../api';
import { cx, dueLabel, ExtLink, Icon, showToast, SkeletonCard } from '../ui';
import { useLive } from '../live';

const own = (t: MyTask) => !t.agent || t.money;
const DUE = ['overdue', 'today', 'week'] as const;
/** Copies of one task (same name and due date, e.g. two "Submit Payroll" rows) as one row. Pure. */
export function mergeCopies(ts: MyTask[]): { t: MyTask; ids: string[] }[] {
  const m = new Map<string, { t: MyTask; ids: string[] }>();
  for (const t of ts) {
    const k = `${t.name.toLowerCase().replace(/\s+/g, ' ').trim()}|${t.due}`;
    const g = m.get(k);
    if (g) g.ids.push(t.id); else m.set(k, { t, ids: [t.id] });
  }
  return [...m.values()];
}

export function TasksDue({ className }: { className?: string }) {
  const [d, setD] = useState<MyTasksData | null>(null);
  const [error, setError] = useState('');
  const [gone, setGone] = useState<string[]>([]);
  const [all, setAll] = useState(false);
  const [agents, setAgents] = useState(false);
  const load = useCallback(() => { api<MyTasksData>('/my-tasks').then((x) => { setD(x); setGone([]); setError(''); }).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);
  useLive(['today', 'needs'], load, { delayMs: 2_000 });

  const act = async (ids: string[], what: 'done' | 'snooze') => {
    setGone((g) => [...g, ...ids]);
    try {
      for (const id of ids) await api(`/my-tasks/${id}/${what}`, { body: {} });
      showToast({ text: what === 'done' ? (ids.length > 1 ? `Done in Airtable (${ids.length} copies)` : 'Done in Airtable') : 'Moved to tomorrow in Airtable' });
    } catch (e) { setGone((g) => g.filter((x) => !ids.includes(x))); setError((e as Error).message); }
  };

  if (!d && !error) return <section aria-label="Tasks due" className={className}><Head count={null} /><SkeletonCard lines={2} /></section>;
  if (!d) return <section aria-label="Tasks due" className={className}><Head count={null} /><p className="text-sm text-muted">Couldn't read your Airtable tasks: {error}</p></section>;
  if (!d.matched) return null; // no Airtable login is this person: nothing to show

  const live = (t: MyTask) => !gone.includes(t.id);
  const due = DUE.flatMap((g) => d.groups[g]).filter(live);
  const mine = mergeCopies(due.filter(own));
  const theirs = mergeCopies(due.filter((t) => !own(t)));
  const hidden = d.groups.later.length + d.old.length;
  const byAgent = Object.entries(theirs.reduce<Record<string, number>>((m, x) => ({ ...m, [x.t.agent]: (m[x.t.agent] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1]);
  const cap = all ? 40 : 6;

  return (
    <section aria-label="Tasks due" className={className}>
      <Head count={mine.length} />
      <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-card">
        {error && <div className="border-b border-line bg-bad-soft px-4 py-2 text-sm text-bad">{error}</div>}
        {mine.length ? (
          <ul className="divide-y divide-line">
            {mine.slice(0, cap).map((x) => <Row key={x.ids[0]} t={x.t} copies={x.ids.length} onAct={(w) => void act(x.ids, w)} />)}
          </ul>
        ) : <p className="px-4 py-3.5 text-sm text-muted">Nothing of yours is due this week.</p>}
        {mine.length > cap && (
          <button onClick={() => setAll(true)} className="flex min-h-11 w-full items-center justify-center gap-1 border-t border-line text-sm font-medium text-accent-ink hover:bg-hover">
            Show {mine.length - cap} more<Icon name="chevronDown" size={15} />
          </button>
        )}
        {theirs.length > 0 && (
          <div className="border-t border-line">
            <button onClick={() => setAgents((x) => !x)} aria-expanded={agents}
              className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left text-sm text-fg-2 hover:bg-hover">
              <Icon name="users" size={15} className="text-muted" />
              <span className="min-w-0 flex-1">{theirs.length} alert{theirs.length === 1 ? '' : 's'} the agents watch <span className="text-muted">({byAgent.map(([a, k]) => `${a} ${k}`).join(', ')})</span></span>
              <Icon name="chevronDown" size={15} className={cx('text-muted transition', agents && 'rotate-180')} />
            </button>
            {agents && <ul className="divide-y divide-line border-t border-line bg-sunken/40">{theirs.slice(0, 40).map((x) => <Row key={x.ids[0]} t={x.t} copies={x.ids.length} onAct={(w) => void act(x.ids, w)} />)}</ul>}
            {agents && theirs.length > 40 && <div className="border-t border-line px-4 py-2 text-xs text-muted">+{theirs.length - 40} more in Airtable</div>}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line px-4 py-2.5 text-xs text-muted">
          <span>{hidden ? `${hidden} later, undated or old task${hidden === 1 ? '' : 's'} not shown` : 'From the Airtable Tasks table'}</span>
          <ExtLink href={d.airtableUrl}>All tasks in Airtable ↗</ExtLink>
        </div>
      </div>
    </section>
  );
}

function Head({ count }: { count: number | null }) {
  return (
    <div className="mb-3 flex items-center gap-3">
      <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-warn-soft text-warn"><Icon name="check" size={18} strokeWidth={2} /></span>
      <div className="min-w-0 flex-1">
        <h2 className="text-[17px] font-semibold leading-tight tracking-tight text-fg">Tasks due{count ? <span className="tabular ml-2 rounded-full bg-accent px-2 py-0.5 align-middle text-xs font-semibold text-accent-fg">{count}</span> : null}</h2>
        <div className="text-xs text-muted">Your Airtable tasks: overdue, today and this week</div>
      </div>
    </div>
  );
}

function Row({ t, copies, onAct }: { t: MyTask; copies: number; onAct: (what: 'done' | 'snooze') => void }) {
  const late = t.group === 'overdue';
  return (
    <li className="flex items-center gap-2 py-1.5 pl-4 pr-1.5">
      <div className="min-w-0 flex-1 py-1">
        <div className="break-words text-[15px] font-medium leading-snug text-fg">{t.name}{copies > 1 && <span className="ml-1.5 text-xs font-normal text-muted">×{copies}</span>}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span className={cx('font-medium', late ? 'text-bad' : t.group === 'today' ? 'text-warn' : 'text-muted')}>{dueLabel(t.due)}</span>
          {t.client && <span className="min-w-0 truncate text-muted">{t.client}</span>}
          {t.agent && <span className="text-muted">· {t.agent === 'Ledger' ? 'Ledger reminds you' : `${t.agent} watches`}</span>}
        </div>
      </div>
      <button onClick={() => onAct('snooze')} aria-label={`Snooze to tomorrow: ${t.name}`} title="Snooze to tomorrow"
        className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-muted transition hover:bg-hover hover:text-fg"><Icon name="clock" size={18} /></button>
      <button onClick={() => onAct('done')} aria-label={`Done: ${t.name}`} title="Done"
        className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-line text-good transition hover:bg-good-soft"><Icon name="check" size={18} strokeWidth={2.2} /></button>
    </li>
  );
}
