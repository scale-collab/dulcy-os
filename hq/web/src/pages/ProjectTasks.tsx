// "Project tasks" (Alex 2026-11-30: "Where did the tasks go underneath here? Never said to remove that. Where did the
// project management tasks go?"): the viewer's Airtable PM tasks for the selected day, a clearly visible section BELOW
// the to-do items on To-do and on Today: Overdue · Due that day · This week. Done / Not now (Tomorrow, Monday) / Not mine,
// each on every copy, written back to Airtable. A task that says the same as a to-do item on the page is not shown again
// (the server also leaves out the ones that match an open ask). Alerts the automations make fold into one line.
import { useCallback, useEffect, useState } from 'react';
import { api, type ProjectTaskRow, type ProjectTasksData } from '../api';
import { slashDate } from '../dates';
import { cx, ExtLink, go, Icon, showToast, SkeletonCard } from '../ui';
import { useLive } from '../live';

/** Same title (case, spaces and punctuation ignored), as the server's titleKey. Pure. */
export const titleKey = (t: string) => String(t ?? '').toLowerCase().replace(/[\s ]+/g, ' ').replace(/[^a-z0-9 ]/g, '').trim();
type Step = 'done' | 'tomorrow' | 'monday' | 'notmine';

export function ProjectTasks({ date, skip = [], className }: { date: string; skip?: string[]; className?: string }) {
  const [d, setD] = useState<ProjectTasksData | null>(null);
  const [error, setError] = useState('');
  const [gone, setGone] = useState<string[]>([]);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [olderOpen, setOlderOpen] = useState(false);
  const load = useCallback(() => {
    api<ProjectTasksData>(`/project-tasks?date=${date}`).then((x) => { setD(x); setGone([]); setError(''); }).catch((e) => setError((e as Error).message));
  }, [date]);
  useEffect(() => { setD(null); load(); }, [load]);
  useLive(['today', 'needs'], load, { delayMs: 2_000 });

  const act = async (r: ProjectTaskRow, what: Step) => {
    setGone((g) => [...g, ...r.ids]);
    try {
      const step = what === 'tomorrow' || what === 'monday' ? 'snooze' : what;
      for (const id of r.ids) await api(`/my-tasks/${id}/${step}`, { body: what === 'monday' ? { until: 'monday' } : {} });
      const copies = r.ids.length > 1 ? ` (${r.ids.length} copies)` : '';
      showToast({ text: what === 'done' ? `Marked done${copies}` : what === 'notmine' ? `Closed as not yours${copies}` : `Moved to ${what === 'monday' ? 'Monday' : 'tomorrow'}` });
    } catch (e) { setGone((g) => g.filter((x) => !r.ids.includes(x))); setError((e as Error).message); }
  };

  const today = d?.today ?? '';
  const isToday = !d || date === today;
  const dayWord = isToday ? 'today' : slashDate(date);
  if (!d && !error) return <section aria-label="Project tasks" className={className}><Head count={null} day={dayWord} /><SkeletonCard lines={3} /></section>;
  if (!d) return <section aria-label="Project tasks" className={className}><Head count={null} day={dayWord} /><p className="rounded-2xl border border-line bg-surface px-4 py-3.5 text-sm text-muted shadow-card">Couldn't read your project tasks: {error}</p></section>;

  const skipKeys = new Set(skip.map(titleKey));
  const live = (r: ProjectTaskRow) => !r.ids.some((id) => gone.includes(id)) && !skipKeys.has(titleKey(r.name));
  const groups: { key: string; label: string; tone: string; rows: ProjectTaskRow[] }[] = [
    { key: 'overdue', label: 'Overdue', tone: 'text-bad', rows: (d.overdue ?? []).filter(live) },
    { key: 'due', label: isToday ? 'Due today' : `Due ${slashDate(date)}`, tone: 'text-warn', rows: (d.due ?? []).filter(live) },
    { key: 'week', label: isToday ? 'This week' : `The week after ${slashDate(date)}`, tone: 'text-muted', rows: (d.week ?? []).filter(live) },
  ];
  const count = groups.reduce((n, g) => n + g.rows.length, 0);
  const alerts = (d.alerts ?? []).filter(live);
  const older = (d.older ?? []).filter(live);
  const byAgent = Object.entries(alerts.reduce<Record<string, number>>((m, a) => ({ ...m, [a.agent || 'Atlas']: (m[a.agent || 'Atlas'] ?? 0) + 1 }), {}));

  return (
    <section aria-label="Project tasks" data-testid="project-tasks" className={className}>
      <Head count={count} day={dayWord} />
      <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-card">
        {error && <div className="border-b border-line bg-bad-soft px-4 py-2 text-sm text-bad">{error}</div>}
        {!d.matched ? (
          <p className="px-4 py-3.5 text-sm text-muted">Your HQ login does not match anyone in the team list (Portal Users), so no project tasks can be shown.</p>
        ) : count ? groups.filter((g) => g.rows.length).map((g) => (
          <div key={g.key} className="border-b border-line last:border-b-0">
            <div className="flex items-center gap-2 bg-sunken/50 px-4 py-1.5 text-xs font-semibold uppercase tracking-[0.06em]">
              <span className={g.tone}>{g.label}</span><span className="tabular text-muted">{g.rows.length}</span>
            </div>
            <ul className="divide-y divide-line">{g.rows.map((r) => <Row key={r.ids[0]} r={r} late={g.key === 'overdue'} onAct={(w) => void act(r, w)} />)}</ul>
          </div>
        )) : <p className="px-4 py-3.5 text-sm text-muted">Nothing overdue, due {dayWord} or in the week after.{older.length ? ' Older and undated tasks are below.' : ''}</p>}
        {d.matched && older.length > 0 && (
          <div className="border-t border-line">
            <button onClick={() => setOlderOpen((x) => !x)} aria-expanded={olderOpen}
              className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left text-sm text-fg-2 hover:bg-hover">
              <Icon name="clock" size={15} className="text-muted" />
              <span className="min-w-0 flex-1">{older.length} older or undated task{older.length === 1 ? '' : 's'}: mark done, move or close</span>
              <Icon name="chevronDown" size={15} className={cx('text-muted transition', olderOpen && 'rotate-180')} />
            </button>
            {olderOpen && <ul className="divide-y divide-line border-t border-line">{older.map((r) => <Row key={r.ids[0]} r={r} late={r.daysLate > 0} onAct={(w) => void act(r, w)} />)}</ul>}
          </div>
        )}
        {alerts.length > 0 && (
          <div className="border-t border-line">
            <button onClick={() => setAlertsOpen((x) => !x)} aria-expanded={alertsOpen}
              className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left text-sm text-fg-2 hover:bg-hover">
              <Icon name="users" size={15} className="text-muted" />
              <span className="min-w-0 flex-1">{alerts.length} campaign alert{alerts.length === 1 ? '' : 's'}, not yours: {byAgent.map(([a, k]) => `${a} (Agent) ${k}`).join(', ')}</span>
              <Icon name="chevronDown" size={15} className={cx('text-muted transition', alertsOpen && 'rotate-180')} />
            </button>
            {alertsOpen && (
              <ul className="divide-y divide-line border-t border-line bg-sunken/40">
                {alerts.slice(0, 30).map((r) => (
                  <li key={r.ids[0]} className="flex items-center gap-2 px-4 py-2 text-sm">
                    <span className="min-w-0 flex-1 break-words text-fg-2">{r.name}{r.copies > 1 && <span className="ml-1 text-xs text-muted">×{r.copies}</span>}</span>
                    <button onClick={() => go(`agents/${r.agent || 'Atlas'}`)} className="min-h-9 shrink-0 rounded-lg px-2 text-xs font-medium text-accent-ink hover:bg-hover">{r.agent || 'Atlas'} (Agent)</button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line px-4 py-2.5 text-xs text-muted">
          <span>From the project tasks</span>

        </div>
      </div>
    </section>
  );
}

function Head({ count, day }: { count: number | null; day: string }) {
  return (
    <div className="mb-3 flex items-center gap-3">
      <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-warn-soft text-warn"><Icon name="check" size={18} strokeWidth={2} /></span>
      <div className="min-w-0 flex-1">
        <h2 className="text-[17px] font-semibold leading-tight tracking-tight text-fg">Project tasks{count ? <span className="tabular ml-2 rounded-full bg-accent px-2 py-0.5 align-middle text-xs font-semibold text-accent-fg">{count}</span> : null}</h2>
        <div className="text-xs text-muted">Your project tasks: overdue, due {day} and the week after</div>
      </div>
    </div>
  );
}

function Row({ r, late, onAct }: { r: ProjectTaskRow; late: boolean; onAct: (what: Step) => void }) {
  const [later, setLater] = useState(false);
  const btn = 'grid h-11 w-11 shrink-0 place-items-center rounded-xl transition';
  return (
    <li className="py-1.5 pl-4 pr-1.5" data-testid="project-task">
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1 py-1">
          <div className="break-words text-[15px] font-medium leading-snug text-fg">{r.name}{r.copies > 1 && <span className="ml-1.5 text-xs font-normal text-muted">×{r.copies}</span>}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
            <span className={cx('font-medium', late ? 'text-bad' : 'text-muted')}>{r.when}</span>
            {r.client && <span className="min-w-0 truncate text-muted">{r.client}</span>}
            {r.agent && <span className="text-muted">· {r.agent === 'Ledger' ? 'Ledger reminds you' : `${r.agent} can help`}</span>}
          </div>
        </div>
        <button onClick={() => setLater((x) => !x)} aria-label={`Not now: ${r.name}`} aria-expanded={later} title="Not now"
          className={cx(btn, 'text-muted hover:bg-hover hover:text-fg', later && 'bg-hover text-fg')}><Icon name="clock" size={18} /></button>
        <button onClick={() => onAct('notmine')} aria-label={`Not mine: ${r.name}`} title="Not mine (closes it with a note)"
          className={cx(btn, 'text-muted hover:bg-hover hover:text-fg')}><Icon name="x" size={18} /></button>
        <button onClick={() => onAct('done')} aria-label={`Done: ${r.name}`} title="Done"
          className={cx(btn, 'border border-line text-good hover:bg-good-soft')}><Icon name="check" size={18} strokeWidth={2.2} /></button>
      </div>
      {later && (
        <div className="mb-1 mr-1 mt-1 flex items-center justify-end gap-2 anim-fade">
          <span className="text-xs text-muted">Move it to</span>
          <button onClick={() => onAct('tomorrow')} className="min-h-10 rounded-xl border border-line px-3 text-sm font-medium text-fg hover:bg-hover">Tomorrow</button>
          <button onClick={() => onAct('monday')} className="min-h-10 rounded-xl border border-line px-3 text-sm font-medium text-fg hover:bg-hover">Monday</button>
        </div>
      )}
    </li>
  );
}
