import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type AgentTask, type AgentWork, type AutoApproveChange, type AutoApproveState, type Decision, type Report, type TeamLine } from '../api';
import { AutoApproveToggle } from './autoApprove';
import { Avatar, BackLink, Button, Card, cleanLine, cx, ErrorBox, ExtLink, go, Icon, PageSkeleton, Pill, SectionHeader, showToast, StatusDot, teamTone, timeAgo } from '../ui';
import { ReportList } from './Reports';
import { askForProgress, TaskList, TeamBoardView } from './AgentWork';
import AgentTalk from './AgentTalk';
import { useLive } from '../live';

interface Run { id: number; kind: string; status: string; at: string; message: string; dryRun: boolean }
interface Activity { id: string; event: string; when: string; type: string; details: string }
interface Detail {
  agent: { name: string; role: string; does: string; reportsTo: string; manages: string[] };
  status: TeamLine; lastOk: string | null; lastFail: string | null;
  runs: Run[]; decisions: Decision[]; activity: Activity[]; tasks: AgentTask[]; reports: Report[]; work?: AgentWork;
  starts?: Starts;
  /** Riley only (2026-11-30): "Riley watches n8n errors: last check <time>, N new today". */
  rileyWatch?: RileyWatch;
  /** Agents watch everything (2026-11-30): what this agent watches, how fast, on or off and why, and its importance rules. */
  watches?: { lines: WatchLine[]; rules: string[] };
  /** The Airtable PM alerts this agent handles (owner only, 2026-11-30): copies as one row. */
  alerts?: AgentAlert[]; alertsUrl?: string;
  /** Owner only (2026-11-30): the auto-approve toggle and its last changes. */
  autoApprove?: AutoApproveState & { log: AutoApproveChange[] };
}
interface AgentAlert { id: string; ids: string[]; name: string; client: string; due: string; created: string; copies: number; status: string; stage: string }

/**
 * Alerts from the Airtable Tasks table (n8n makes them: bounce, 60% review, reply rate, new campaign…). Alex 2026-11-30:
 * "they belong to Atlas/Echo, show them on the agent's page, not in Alex's due list". Remove = Done in Airtable with a note.
 */
function AlertsCard({ name, alerts, url, onRemoved }: { name: string; alerts: AgentAlert[]; url?: string; onRemoved: () => void }) {
  const [gone, setGone] = useState<string[]>([]);
  const [all, setAll] = useState(false);
  const [err, setErr] = useState('');
  const live = alerts.filter((x) => !gone.includes(x.id));
  const copies = live.reduce((a, x) => a + x.copies, 0);
  const remove = async (x: AgentAlert) => {
    setGone((g) => [...g, x.id]); setErr('');
    try { for (const id of x.ids) await api(`/my-tasks/${id}/notmine`, { body: {} }); showToast({ text: x.copies > 1 ? `Closed (${x.copies} copies)` : 'Closed' }); onRemoved(); }
    catch (e) { setGone((g) => g.filter((y) => y !== x.id)); setErr((e as Error).message); }
  };
  const cap = all ? live.length : 8;
  return (
    <section className="mt-6" data-testid="agent-alerts">
      <SectionHeader title={`Alerts · ${live.length}`} icon="bell" right={<span className="text-xs text-muted">{copies > live.length ? `${copies} rows, copies merged` : 'From the Tasks table'}</span>} />
      <Card className="p-0">
        {err && <div className="border-b border-line bg-bad-soft px-5 py-2 text-sm text-bad">{err}</div>}
        {live.length ? (
          <ul className="divide-y divide-line">
            {live.slice(0, cap).map((x) => (
              <li key={x.id} className="flex items-center gap-2 py-1.5 pl-5 pr-2">
                <div className="min-w-0 flex-1 py-1">
                  <div className="break-words text-[15px] font-medium leading-snug text-fg">{x.name}{x.copies > 1 && <span className="ml-1.5 text-xs font-normal text-muted">×{x.copies}</span>}</div>
                  <div className="text-xs text-muted">{[x.client, x.created ? `made ${timeAgo(x.created)}` : '', x.stage].filter(Boolean).join(' · ')}</div>
                </div>
                <Button tone="ghost" compact icon="x" onClick={() => void remove(x)} className="border border-line">Remove</Button>
              </li>
            ))}
          </ul>
        ) : <div className="px-5 py-4 text-sm text-muted">No open Alerts for {name}.</div>}
        {live.length > cap && <button onClick={() => setAll(true)} className="flex min-h-11 w-full items-center justify-center gap-1 border-t border-line text-sm font-medium text-accent-ink hover:bg-hover">Show {live.length - cap} more<Icon name="chevronDown" size={15} /></button>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-2.5 text-xs text-muted">
          <span>Not in your to-do any more. Remove = Marked done, with a note that {name} handles it.</span>

        </div>
      </Card>
    </section>
  );
}
interface WatchLine { id: string; source: string; does: string; speed: string; where: string; on: boolean; why: string; lastCheck: string | null; lastError: string }

/** "<Agent> watches": each source, how fast, where you hear it, on or off (and what is missing); then "Tells you only when". */
function WatchesCard({ name, w }: { name: string; w: { lines: WatchLine[]; rules: string[] } }) {
  return (
    <section className="mt-6" data-testid="agent-watches">
      <SectionHeader title={`${name} watches`} icon="activity" right={<span className="text-xs text-muted">{w.lines.filter((l) => l.on).length} of {w.lines.length} on</span>} />
      <Card className="divide-y divide-line p-0">
        {w.lines.map((l) => (
          <div key={l.id} className="flex items-start gap-3 px-5 py-3">
            <StatusDot tone={!l.on ? 'warn' : l.lastError ? 'bad' : 'good'} className="mt-1.5" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="break-words text-[15px] font-semibold text-fg">{l.source}</span>
                <Pill>{l.where}</Pill>
                <span className="text-xs text-muted">{l.speed}</span>
              </div>
              <div className="mt-0.5 break-words text-sm text-fg-2">{l.does}</div>
              <div className="mt-0.5 break-words text-xs text-muted">
                {!l.on ? `Off: ${l.why}` : l.lastError ? `Last look failed: ${l.lastError}` : l.lastCheck ? `Last look ${timeAgo(l.lastCheck)}` : 'On'}
              </div>
            </div>
          </div>
        ))}
        {!w.lines.length && <div className="px-5 py-4 text-sm text-muted">{name} has no watch of its own.</div>}
        {w.rules.length > 0 && (
          <div className="px-5 py-3">
            <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted">Tells you only when</div>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-fg-2">{w.rules.map((r, i) => <li key={i} className="break-words">{r}</li>)}</ul>
          </div>
        )}
      </Card>
    </section>
  );
}
interface RileyWatch { on: boolean; reason: string; lastCheck: string | null; newToday: number; runsToday: number; stale: boolean; staleMinutes: number | null }

/** Riley's n8n error watch: on or not, the last check, new error groups today; red when the check is 30+ minutes late. */
function RileyWatchLine({ w }: { w: RileyWatch }) {
  const tone = !w.on ? 'warn' : w.stale ? 'bad' : 'good';
  const text = !w.on ? `Riley does not watch n8n errors yet: ${w.reason}`
    : `Riley watches n8n errors: last check ${w.lastCheck ? timeAgo(w.lastCheck) : 'not yet'}, ${w.newToday} new today${w.runsToday ? ` (${w.runsToday} failed run${w.runsToday === 1 ? '' : 's'})` : ''}`;
  return (
    <div data-testid="riley-watch" className={cx('mt-3 flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-sm', tone === 'bad' ? 'border-bad-line bg-bad-soft text-fg' : tone === 'warn' ? 'border-warn/40 bg-warn-soft text-fg' : 'border-line bg-sunken text-fg-2')}>
      <StatusDot tone={tone} />
      <span className="min-w-0 flex-1 break-words">{text}{w.stale ? ` · late: no check for ${w.staleMinutes} minutes (Riley told you in chat)` : ''}</span>
    </div>
  );
}
/** A routine start (agents start instantly, 2026-11-28): when, why, and the session it opened. */
interface Start { id: number; at: string; status: string; reasons: string[]; sessionUrl: string; error: string }
interface Starts { configured: boolean; fires: Start[]; waiting: string[] }
const START_LABEL: Record<string, string> = { started: 'Started now', sending: 'Starting…', uncertain: 'Start not confirmed', waiting: 'Waiting (rate limit)', failed: 'Start failed' };
const startTone = (s: string) => (s === 'started' ? 'good' : s === 'failed' ? 'bad' : s === 'uncertain' || s === 'waiting' ? 'warn' : 'plain') as 'good' | 'bad' | 'warn' | 'plain';
const safeSession = (u: string) => (/^https:\/\/[^\s"'<>]+$/.test(u) ? u : '');

/** "Started now · session link": the agent's last routine starts, and reasons waiting for the next one. */
function StartsCard({ name, starts }: { name: string; starts?: Starts }) {
  if (!starts || (!starts.configured && !starts.fires.length)) return null;
  return (
    <section className="mt-6">
      <SectionHeader title="Instant starts" icon="activity" right={<span className="text-xs text-muted">{starts.configured ? `${name} starts as soon as there is work` : `${name} runs only when started by hand`}</span>} />
      <Card className="divide-y divide-line p-0">
        {starts.waiting.length > 0 && (
          <div className="px-5 py-3 text-sm text-fg-2"><Pill>Next start</Pill> <span className="ml-1">{starts.waiting.length} waiting: {starts.waiting.slice(0, 3).join(' · ')}</span></div>
        )}
        {starts.fires.map((f) => (
          <div key={f.id} className="px-5 py-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Pill tone={startTone(f.status)}>{START_LABEL[f.status] ?? f.status}</Pill>
              <span className="text-muted">{timeAgo(f.at)}</span>
              {safeSession(f.sessionUrl) && <a href={safeSession(f.sessionUrl)} target="_blank" rel="noopener noreferrer" className="font-semibold text-accent-ink hover:underline">Open the session</a>}
            </div>
            {f.reasons.length > 0 && <div className="mt-1 break-words text-sm text-fg-2">{f.reasons.slice(0, 3).join(' · ')}{f.reasons.length > 3 ? ` · +${f.reasons.length - 3} more` : ''}</div>}
            {f.error && f.status !== 'started' && <div className="mt-1 break-words text-xs text-muted">{f.error}</div>}
          </div>
        ))}
        {!starts.fires.length && !starts.waiting.length && <div className="px-5 py-4 text-sm text-muted">No starts yet.</div>}
      </Card>
    </section>
  );
}
const runTone = (s: string) => (s === 'succeeded' ? 'good' : s === 'failed' || s === 'needs_review' ? 'bad' : 'plain') as 'good' | 'bad' | 'plain';

/**
 * #/agents/<name>; #/agents/work is the Team board ("What everyone is working on").
 * From a notification (2026-12-02): #/agents/<name>/task/<id> scrolls to that task and highlights it;
 * #/agents/<name>/runs/<kind> opens the engine runs with that kind highlighted.
 */
export default function AgentPage({ name, task, runs }: { name: string; task?: number; runs?: string }) {
  if (name.toLowerCase() === 'work') return <TeamBoardView />;
  // Round 3: agent-to-agent conversations (read only).
  if (name.toLowerCase() === 'talk') return <AgentTalk />;
  return <AgentDetail name={name} task={task} runs={runs} />;
}

function AgentDetail({ name, task, runs }: { name: string; task?: number; runs?: string }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [showRuns, setShowRuns] = useState(runs !== undefined);
  const load = useCallback(() => { setError(''); api<Detail>(`/agents/${encodeURIComponent(name)}`).then(setD).catch((e) => setError(e.message)); }, [name]);
  useEffect(load, [load]);
  // From a notification: scroll to the task (or the runs) once per tap, not on every live reload.
  const target = task !== undefined ? `agent-task-${task}` : runs !== undefined ? 'agent-runs' : '';
  const scrolled = useRef('');
  useEffect(() => { if (runs !== undefined) setShowRuns(true); }, [runs]);
  useEffect(() => {
    if (!target || !d || scrolled.current === target) return;
    scrolled.current = target;
    window.requestAnimationFrame(() => (document.getElementById(target) ?? document.getElementById('agent-tasks'))?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  }, [target, d]);
  useLive(['team', 'needs'], load, { delayMs: 2_000 });
  const finish = async (id: number) => { await api(`/agent-tasks/${id}/done`, { body: {} }).catch(() => undefined); load(); };
  const back = <BackLink label="Team" onClick={() => go('agents')} />;
  if (error) return <>{back}<ErrorBox error={error} retry={load} /></>;
  if (!d) return <>{back}<PageSkeleton kind="list" /></>;
  const a = d.agent;
  const tone = teamTone(d.status.ok, d.status.line);
  const openTasks = d.tasks.filter((t) => t.status !== 'done');
  return (
    <div>
      {back}
      <Card className="relative overflow-hidden sm:p-7">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-start">
          <div className="flex min-w-0 flex-1 items-start gap-4">
            <Avatar name={a.name} size="xl" />
            <div className="min-w-0">
              <h1 className="text-[26px] font-bold leading-tight tracking-tight">{a.name}</h1>
              <div className="mt-0.5 text-sm text-muted">{a.role} · reports to {a.reportsTo}{a.manages.length ? ` · runs ${a.manages.join(', ')}` : ''}</div>
              <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-fg-2">{a.does}</p>
            </div>
          </div>
          <div className="flex flex-col gap-2 sm:items-end">
            <Button tone="primary" icon="message" onClick={() => go(`chat/${a.name}`)} className="w-full sm:w-auto">Talk to {a.name}</Button>
            <Button tone="ghost" icon="grid" onClick={() => go(`agents/work?agent=${a.name}`)} className="w-full sm:w-auto">{a.name}'s work on the board</Button>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-4 text-sm">
          <span className={cx('inline-flex items-center gap-2 font-medium', tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-fg-2')}><StatusDot tone={tone} />{cleanLine(d.status.line)}</span>
          <span className="text-xs text-muted">{d.lastOk ? `Last success ${timeAgo(d.lastOk)}` : 'No success yet'}{d.lastFail ? ` · last failure ${timeAgo(d.lastFail)}` : ''}</span>
          {/* Auto-approve (Alex 2026-11-30): owner only; the server sends it only to the owner. */}
          {d.autoApprove && <AutoApproveToggle agent={a.name} state={d.autoApprove} log={d.autoApprove.log} onChange={load} />}
        </div>
        {d.rileyWatch && <RileyWatchLine w={d.rileyWatch} />}
      </Card>

      {d.watches && <WatchesCard name={a.name} w={d.watches} />}
      {d.alerts && (d.alerts.length > 0 || ['Atlas', 'Echo'].includes(a.name)) && <AlertsCard name={a.name} alerts={d.alerts} url={d.alertsUrl} onRemoved={load} />}

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <section id="agent-tasks" className="min-w-0 scroll-mt-24">
          <SectionHeader title={`Tasks · ${openTasks.length} open`} icon="grid"
            right={<button onClick={() => askForProgress(a.name)} className="-my-2 -mr-2 inline-flex min-h-11 items-center gap-1.5 rounded-xl px-2 text-sm font-semibold text-accent-ink hover:bg-hover"><Icon name="message" size={15} />Ask for an update</button>} />
          {d.work && (d.work.overdue > 0 || d.work.stalled > 0) && (
            <div className="mb-3 flex flex-wrap gap-1.5">
              {d.work.overdue > 0 && <Pill tone="bad">{d.work.overdue} late</Pill>}
              {d.work.stalled > 0 && <Pill tone="warn">{d.work.stalled} stuck (no update for 2+ days)</Pill>}
            </div>
          )}
          {task !== undefined && !d.tasks.some((t) => t.id === task) && (
            <div role="status" className="mb-3 rounded-xl border border-line bg-sunken px-4 py-3 text-sm text-fg-2">That task is no longer on {a.name}'s list: it was finished more than 7 days ago, or closed.</div>
          )}
          <TaskList tasks={d.tasks} agent={a.name} onDone={(id) => void finish(id)} focus={task} />
        </section>

        <section className="min-w-0">
          <SectionHeader title={`Waiting on you · ${d.decisions.length}`} icon="inbox" />
          <Card className="p-0">
            {d.decisions.length ? (
              <ul className="divide-y divide-line">
                {d.decisions.slice(0, 5).map((x) => (
                  <li key={x.id}>
                    <button onClick={() => go(`decisions/${x.pile}`)} className="group flex min-h-12 w-full items-center gap-3 px-5 py-3 text-left transition hover:bg-hover">
                      <div className="min-w-0 flex-1"><div className="break-words text-[15px] font-medium text-fg sm:truncate">{x.title}</div><div className="text-xs text-muted">{[x.client, timeAgo(x.created)].filter(Boolean).join(' · ')}</div></div>
                      <Icon name="chevronRight" size={18} className="text-faint group-hover:text-muted" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : <div className="px-5 py-4 text-sm text-muted">No decisions waiting.</div>}
          </Card>
        </section>
      </div>

      <StartsCard name={a.name} starts={d.starts} />

      <section className="mt-6"><SectionHeader title="Reports" icon="file" /><ReportList reports={d.reports} empty={`No reports from ${a.name} yet.`} /></section>

      <section className="mt-6">
        <SectionHeader title={`What ${a.name} did`} icon="activity" right={<span className="text-xs text-muted">Activity Log</span>} />
        <Card className="p-0">
          {d.activity.length ? (
            <ol className="relative px-5 py-2">
              {d.activity.map((x, i) => (
                <li key={x.id} className="relative flex gap-3 py-2.5">
                  <span aria-hidden="true" className="relative flex w-3 justify-center">
                    <span className="mt-1.5 h-2 w-2 rounded-full bg-line-strong" />
                    {i < d.activity.length - 1 && <span className="absolute top-4 -bottom-3.5 w-px bg-line" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[15px] text-fg">{x.event}</div>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-muted"><span>{timeAgo(x.when)}</span>{x.type && <Pill>{x.type}</Pill>}</div>
                  </div>
                </li>
              ))}
            </ol>
          ) : <div className="px-5 py-4 text-sm text-muted">No activity rows.</div>}
        </Card>
      </section>

      <section id="agent-runs" className="mt-6 scroll-mt-24">
        <button onClick={() => setShowRuns((v) => !v)} aria-expanded={showRuns} className="mb-3 flex min-h-11 items-center gap-2 text-sm font-semibold text-fg">
          <Icon name="terminal" size={16} className="text-muted" />Engine runs · {d.runs.length}<Icon name="chevronDown" size={16} className={cx('text-muted transition', showRuns && 'rotate-180')} />
        </button>
        {showRuns && (
          <Card className="divide-y divide-line p-0 anim-fade">
            {runs && !d.runs.some((r) => r.kind === runs) && <div className="px-5 py-3 text-sm text-muted">No recent {runs} run in this list.</div>}
            {d.runs.map((r) => (
              <div key={r.id} className={cx('px-5 py-3', runs && r.kind === runs && (r.status === 'failed' || r.status === 'needs_review') && 'bg-accent-soft/40')}>
                <div className="flex flex-wrap items-center gap-2 text-xs"><Pill tone={runTone(r.status)}>{r.status}</Pill><span className="font-mono text-fg-2">{r.kind}</span><span className="text-muted">{timeAgo(r.at)}</span>{r.dryRun && <Pill>dry run</Pill>}</div>
                {r.message && <div className="mt-1 break-words text-sm text-fg-2">{r.message}</div>}
              </div>
            ))}
            {!d.runs.length && <div className="px-5 py-4 text-sm text-muted">No runs yet.</div>}
          </Card>
        )}
      </section>
    </div>
  );
}
