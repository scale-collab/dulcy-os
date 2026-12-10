// Today, round 2 (Alex, 2026-11-27 evening; desktop first). One decisions summary only: the decisions
// line in "Do now". Do now = the founder's to-do for today, the top of "Needs you" (the same ranked
// list). Then campaigns grouped by how they are doing (not by bounce alone), the weekly scorecard
// (this week vs the same days last week), Ada's brief, the team check (what each agent did in 24 h),
// Content (once a week, so under the team check) and the reports.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, viewingAsMember, viewingAsWho, type CampaignHow, type DeployView, type Need, type NeedCounts, type Report, type TeamLine, type TodayAgentDay, type TodayCampaigns, type TodayWeek, type User } from '../api';
import {
  Avatar, Button, Card, cleanLine, cx, ErrorBox, go, Icon, IconButton, Inline, LoadingBar, Markdown, PageSkeleton, PageTitle,
  Pill, setCount, SkeletonCard, StatusDot, teamTone, timeAgo, type Tone,
} from '../ui';
import { ReportList } from './Reports';
import { ClientReportView, isClientReportData, type ClientReportData } from './ClientReport';
import { NeedFace, whoLabel } from './Needs';
import { ProjectTasks } from './ProjectTasks';
import { ContentCard } from './Content';
import { FixItButton } from '../fixIt';
import { dayAndDate, greeting } from '../dates';
import { CallButton } from './VoiceMode';
import { useLive } from '../live';
import { LiveDeployBanner } from '../deploy';

interface TodayData {
  signups?: number;
  brief: { title: string; body: string; created: string; dryRun: boolean; agent?: string; id?: number } | null;
  /** Atlas's daily client report (owner only, 2026-12-10). */
  clientReport?: { title: string; body: string; created: string; dryRun: boolean; agent?: string; id?: number; data?: unknown } | null;
  team: TeamLine[];
  activity?: TodayAgentDay[] | null;
  decisions: Record<string, number>;
  /** null = not read yet (see pending). */
  needs: { top: Need[]; counts: NeedCounts; errors: string[] } | null;
  campaigns?: TodayCampaigns | null;
  week?: TodayWeek | null;
  blockErrors?: string[];
  reports: Report[];
  /** Deploy needed (owner only; null or absent = nothing waiting). The banner reads it itself (LiveDeployBanner). */
  deploy?: DeployView | null;
  /**
   * 2026-11-29 (Today took 30-45 s): the server answers within ~1 s. Parts still being read are listed here
   * (their section shows a skeleton, the page reloads when the server says they are ready); `stale` = an
   * older copy while a fresh read goes on.
   */
  pending?: TodayPart[];
  stale?: boolean;
  asOf?: string;
}
type TodayPart = 'decisions' | 'needs' | 'campaigns' | 'week' | 'activity';
const TODAY_PARTS = 5;
/** While parts are pending, look again this often in case the live stream is down (at most 20 times). */
const PENDING_POLL_MS = 2_500;
export const PILE_ICON: Record<string, string> = { Replies: 'reply', Campaigns: 'megaphone', Fixes: 'wrench', Money: 'dollar', Sales: 'trendUp', Content: 'film', Orchestrator: 'sparkles' };

export default function Today({ user }: { user: User }) {
  const [d, setD] = useState<TodayData | null>(null);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  // Only the newest answer counts: an older, slower one that arrives later never replaces it (2026-11-29).
  const seq = useRef(0);
  const polls = useRef(0);
  const load = useCallback(() => {
    const n = ++seq.current;
    setError(''); setRefreshing(true);
    api<TodayData>('/today').then((x) => {
      if (n !== seq.current) return;
      setD(x);
      if (!x.pending?.includes('decisions')) setCount('decisions', Object.values(x.decisions).reduce((a, b) => a + b, 0));
      if (x.needs) setCount('needs', x.needs.counts.total);
      if (x.signups !== undefined) setCount('signups', x.signups);
    }).catch((e) => { if (n === seq.current) setError(e.message); }).finally(() => { if (n === seq.current) setRefreshing(false); });
  }, []);
  useEffect(load, [load]);
  useLive(['today', 'decisions', 'needs'], load, { delayMs: 3_000 });
  // Parts still being read: the server tells the page (live "today"); this is the fallback if the stream is down.
  const sentLoading = !!d?.week && /still being read/i.test(d.week.sentNote);
  const pendingKey = [...(d?.pending ?? []), ...(sentLoading ? ['week-sent'] : [])].join(',');
  useEffect(() => {
    if (!pendingKey) { polls.current = 0; return; }
    if (polls.current >= 20) return;
    const t = window.setTimeout(() => { polls.current++; load(); }, PENDING_POLL_MS);
    return () => window.clearTimeout(t);
  }, [pendingKey, d, load]);
  const owner = user.role === 'owner' && !viewingAsMember();
  const hello = greeting();
  // QA 11/28: in "View as member" the page greets that person (it said "Good evening, Alex." while viewing as Josh).
  const who = viewingAsMember() ? viewingAsWho().name : user.name;
  const first = (who || '').split(' ')[0] || who;
  const actions = (
    <div className="flex items-center gap-2">
      <IconButton icon="refresh" label="Refresh" onClick={load} className={cx('border border-line bg-surface', refreshing && '[&_svg]:animate-spin')} />
      <span className="hidden sm:block"><Button icon="message" onClick={() => go('chat/Ada')}>Ask Ada</Button></span>
      <CallButton agent="Ada" />
    </div>
  );
  const head = <PageTitle kicker={dayAndDate()} title={`${hello}, ${first}.`} right={actions} />;

  // The header stays the same element while the page loads (a <div> with the header first, as below):
  // a Fragment here made React re-make the header, and the Call Ada button in it, when the data arrived
  // (the first-tap bug, 2026-11-29; the call itself now lives in VoiceHost anyway).
  // The deploy banner loads itself (owner only), so it shows even while the rest is still loading.
  const banner = <LiveDeployBanner owner={owner} />;
  if (error && !d) return <div>{head}{banner}<ErrorBox error={error} retry={load} /></div>;
  if (!d) return <div>{head}{banner}<PageSkeleton kind="today" /></div>;

  const reports = d.reports.filter((r) => r.kind !== 'brief' && r.kind !== 'client_report');
  const suggestions = suggestionsOf(d);
  const pending = new Set(d.pending ?? []);
  const needs = d.needs;

  return (
    <div>
      {head}
      {banner}
      {/* Parts still being read (2026-11-30): a centered bar with how many of Today's parts are in. */}
      {pending.size > 0 && <LoadingBar label="Reading the newest numbers" steps={{ done: TODAY_PARTS - pending.size, total: TODAY_PARTS }} className="mb-2" />}
      {error && <div className="mb-4"><ErrorBox error={error} retry={load} /></div>}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-8">
          <Block icon="bell" tone="ink" title="Do now" sub={needs?.counts.total ? `Top ${needs.top.length} of ${needs.counts.total} on your To-do` : 'Your to-do for today'}>
            {needs
              ? <DoNow items={needs.top} counts={needs.counts} piles={d.decisions} errors={needs.errors} more={pending.has('needs') && owner} />
              : <SectionLoading what="your to-do" lines={4} />}
          </Block>
          {/* Project tasks (Alex 2026-11-30: "Where did the project management tasks go?"): your Airtable PM tasks under Do now. */}
          <ProjectTasks date={new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })} skip={needs?.top.map((n) => n.title) ?? []} />
          <Block icon="megaphone" tone="accent" title="Campaigns" sub={d.campaigns ? `${d.campaigns.live} live, grouped by how they are doing` : 'How the live campaigns are doing'}>
            {pending.has('campaigns') ? <SectionLoading what="the campaigns" lines={3} /> : <CampaignsBlock c={d.campaigns ?? null} />}
          </Block>
          {/* Atlas's client report (Alex 2026-12-10): client by client, under the campaigns. */}
          {owner && (
            <Block icon="users" tone="accent" title="Atlas's client report" sub="Each client: what is live, full volume, how each campaign is doing, what is next">
              {isClientReportData(d.clientReport?.data)
                ? <AtlasReport r={d.clientReport!} data={d.clientReport!.data} />
                : <Brief brief={d.clientReport ?? null} agent="Atlas" empty="Atlas writes it every morning with Ada's brief." />}
            </Block>
          )}
          {/* A member's brief is Atlas's, about replies only (Alex 2026-12-01). */}
          <Block icon="sparkles" tone="accent" title={owner ? "Ada's morning brief" : "Atlas's brief: replies"} sub={owner ? 'Each area, what the agents did, and what needs you' : 'Replies waiting, follow-ups due, the oldest waits, meetings booked'}>
            <Brief brief={d.brief} />
          </Block>
          {suggestions.length > 0 && (
            <Block icon="wrench" tone="warn" title="Agent suggestions" sub="Hand it to the agent, or look yourself">
              <Suggestions items={suggestions} />
            </Block>
          )}
          {!!d.blockErrors?.length && <p className="text-xs text-muted">Could not read: {d.blockErrors.join(', ')}. The rest is up to date.</p>}
          {d.stale && <p className="text-xs text-muted">Showing the copy from {timeAgo(d.asOf ?? '')}; the newest numbers are being read and appear by themselves.</p>}
        </div>
        <div className="min-w-0 space-y-8">
          <Block icon="users" tone="good" title="Team check" sub="What each agent did in the last 24 hours">
            <TeamCheck team={d.team} activity={d.activity ?? null} reading={pending.has('activity')} />
          </Block>
          {/* Alex 2026-12-10 ("these reports are long"): the week's numbers and the reports sit here, under Team check, above Content. */}
          <Block icon="activity" tone="info" title="This week" sub={d.week ? `${d.week.thisWeek.label} vs last week (${d.week.lastWeek.label})` : 'This week vs last week'}>
            {pending.has('week') ? <SectionLoading what="this week's numbers" lines={2} /> : <WeekBlock w={d.week ?? null} />}
          </Block>
          <Block icon="file" tone="plain" title="Reports" sub="What the agents wrote" right={reports.length > 0 && <span className="text-xs text-muted">latest {reports.length}</span>}>
            <ReportList reports={reports} empty="No reports yet. They appear here as the agents write them." />
          </Block>
          {user.role === 'owner' && <ContentCard />}
        </div>
      </div>
    </div>
  );
}

const TONES: Record<'ink' | 'accent' | 'warn' | 'info' | 'good' | 'plain', string> = {
  ink: 'bg-ink text-ink-fg', accent: 'bg-accent-soft text-accent-ink', warn: 'bg-warn-soft text-warn', info: 'bg-info-soft text-info', good: 'bg-good-soft text-good', plain: 'border border-line bg-sunken text-fg',
};
/** One Today block: icon, heading and a short line, then its card. */
function Block({ icon, tone, title, sub, right, children }: { icon: string; tone: keyof typeof TONES; title: string; sub?: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section aria-label={title}>
      <div className="mb-3 flex items-center gap-3">
        <span aria-hidden="true" className={cx('grid h-9 w-9 shrink-0 place-items-center rounded-xl', TONES[tone])}><Icon name={icon} size={18} strokeWidth={2} /></span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[17px] font-semibold leading-tight tracking-tight text-fg">{title}</h2>
          {sub && <div className="text-xs text-muted sm:truncate">{sub}</div>}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

/** One section still being read (2026-11-29): its own skeleton; the rest of Today is already there. */
function SectionLoading({ what, lines }: { what: string; lines: number }) {
  return (
    <div role="status" aria-label={`Loading ${what}`}>
      <SkeletonCard lines={lines} />
      <span className="sr-only">Loading {what}…</span>
    </div>
  );
}

// ---------- Do now: the founder's to-do (the top of Needs you) ----------
function DoNow({ items, counts, piles, errors, more }: { items: Need[]; counts: NeedCounts; piles: Record<string, number>; errors: string[]; more?: boolean }) {
  const open = (n: Need) => (n.action && !/^https:\/\//i.test(n.action.href) ? go(n.action.href) : go('needs'));
  const pileChips = Object.entries(piles).filter(([, n]) => n);
  return (
    <Card className="p-0">
      {items.length ? (
        <ol className="divide-y divide-line">
          {items.map((n, i) => (
            <li key={n.key} className="flex gap-3 px-4 py-3.5 sm:px-5">
              <span className="tabular mt-1 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-ink text-xs font-bold text-ink-fg">{i + 1}</span>
              <NeedFace n={n} size="sm" />
              <div className="min-w-0 flex-1">
                <button onClick={() => open(n)} className="-my-2.5 block py-2.5 text-left text-[15px] font-semibold leading-snug text-fg hover:underline sm:my-0 sm:py-0">{n.title}</button>
                {(n as Need & { todo?: string }).todo && <div className="mt-0.5 text-sm leading-snug text-fg-2">{(n as Need & { todo?: string }).todo}</div>}
                <div className="mt-0.5 text-xs text-muted">{whoLabel(n)}{n.why ? ` · ${n.why}` : ''}</div>
                {n.kind === 'decisions' && pileChips.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {pileChips.map(([k, c]) => (
                      <button key={k} onClick={() => go(`decisions/${k}`)} className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-line bg-raised px-2.5 text-[13px] font-medium text-fg-2 transition hover:border-line-strong hover:text-fg">
                        <Icon name={PILE_ICON[k] ?? 'layers'} size={14} className="text-muted" />{k}<span className="tabular font-semibold text-fg">{c}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {n.kind === 'decisions'
                ? <span className="hidden shrink-0 self-center sm:block"><Button tone="accent" icon="play" onClick={() => go('decisions/all')}>Start deciding</Button></span>
                : n.action && <span className="hidden shrink-0 self-center sm:block"><Button onClick={() => open(n)}>{n.action.label}</Button></span>}
            </li>
          ))}
        </ol>
      ) : <div className="flex items-center gap-2 px-5 py-4 text-sm text-muted"><Icon name="check" size={15} />Nothing on your list right now.</div>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-3 sm:px-5">
        <span className="text-xs text-muted">{errors.length ? `Not read: ${errors.join(', ')}` : more ? 'Still reading sales calls and client health; they join the list by themselves.' : 'Most important first. Done items drop off.'}</span>
        <Button onClick={() => go('needs')} icon="bell">{counts.total > items.length ? `See all ${counts.total}` : 'Open To-do'}</Button>
      </div>
    </Card>
  );
}

// ---------- Campaigns, grouped by how they are doing ----------
const HOW_TONE: Record<CampaignHow, { dot: Tone; ring: string; icon: string }> = {
  look: { dot: 'bad', ring: 'hover:border-bad-line', icon: 'alert' },
  well: { dot: 'good', ring: 'hover:border-good/40', icon: 'trendUp' },
  pace: { dot: 'good', ring: 'hover:border-line-strong', icon: 'check' },
  time: { dot: 'idle', ring: 'hover:border-line-strong', icon: 'clock' },
};
const DISPLAY: CampaignHow[] = ['well', 'pace', 'time', 'look'];
/** Campaigns, filtered to one group (the Campaigns page reads ?how=). */
const howHref = (k: CampaignHow) => `campaigns/live?how=${k}`;
function CampaignsBlock({ c }: { c: TodayCampaigns | null }) {
  if (!c) return <Card><div className="text-sm text-muted">Campaigns could not be read just now. Refresh in a minute.</div></Card>;
  if (!c.live) return <Card><div className="text-sm text-muted">No live campaign right now.</div></Card>;
  const by = Object.fromEntries(c.groups.map((g) => [g.key, g]));
  const look = by.look?.campaigns ?? [];
  const well = by.well?.campaigns ?? [];
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {DISPLAY.map((k) => {
          const g = by[k];
          if (!g) return null;
          return (
            <button key={k} onClick={() => go(howHref(k))} title={g.sub}
              className={cx('min-w-0 rounded-2xl border border-line bg-surface p-4 text-left shadow-card transition', HOW_TONE[k].ring, k === 'look' && g.count > 0 && 'border-bad-line/60')}>
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted"><StatusDot tone={g.count ? HOW_TONE[k].dot : 'idle'} />{g.label}</div>
              <div className="tabular mt-1.5 text-[28px] font-bold leading-none tracking-tight text-fg">{g.count}</div>
              <div className="mt-1.5 text-xs leading-snug text-muted sm:line-clamp-2">{g.sub}</div>
            </button>
          );
        })}
      </div>
      {(look.length > 0 || well.length > 0) && (
        <Card className="p-0">
          <ul className="divide-y divide-line">
            {[...look.slice(0, 4), ...well.slice(0, 3)].map((x) => (
              <li key={x.id}>
                <button onClick={() => go(`campaigns/${x.id}`)} className="flex w-full items-start gap-3 px-4 py-3 text-left transition hover:bg-hover sm:px-5">
                  <Icon name={HOW_TONE[x.how].icon} size={16} className={cx('mt-0.5 shrink-0', x.how === 'look' ? 'text-bad' : 'text-good')} />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-[15px] font-semibold text-fg sm:truncate">{x.name}<span className="font-normal text-muted"> · {x.client || 'no client'}</span></span>
                    <span className="block text-sm leading-snug text-fg-2">{x.why}</span>
                    {/* Phone: the group pill sits with the signals, so the name and the signals get the full width. */}
                    <span className={cx('mt-1 flex flex-wrap gap-1.5', !x.signals.length && 'sm:hidden')}>
                      <span className="sm:hidden"><Pill tone={x.how === 'look' ? 'bad' : 'good'}>{x.how === 'look' ? 'Needs a look' : 'Performing well'}</Pill></span>
                      {x.signals.map((s) => <Pill key={s} tone="warn">{s}</Pill>)}
                    </span>
                  </span>
                  <span className="hidden shrink-0 sm:flex"><Pill tone={x.how === 'look' ? 'bad' : 'good'}>{x.how === 'look' ? 'Needs a look' : 'Performing well'}</Pill></span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <p className="text-xs text-muted">Judged on two numbers: emails per interested reply and emails per meeting{c.agencyPerInterested ? ` (agency: 1 interested per ${c.agencyPerInterested.toLocaleString('en-US')} emails${c.agencyPerMeeting ? `, 1 meeting per ${c.agencyPerMeeting.toLocaleString('en-US')}` : ''})` : ''}. Bounce over 4% always needs a look; 2.5–4% shows as a signal.</p>
    </div>
  );
}

// ---------- The weekly scorecard ----------
function WeekBlock({ w }: { w: TodayWeek | null }) {
  if (!w) return <Card><div className="text-sm text-muted">The scorecard could not be read just now. Refresh in a minute.</div></Card>;
  const tiles: { label: string; now: number | null; last: number | null }[] = [
    { label: 'Interested replies', now: w.thisWeek.interested, last: w.lastWeek.interested },
    { label: 'Meetings booked', now: w.thisWeek.booked, last: w.lastWeek.booked },
    { label: 'Emails sent', now: w.thisWeek.sent, last: w.lastWeek.sent },
  ];
  // "Still being read" from EmailBison: say so (not "?"); the page asks again by itself (Alex 2026-12-10).
  const loading = /still being read/i.test(w.sentNote);
  const n = (x: number | null) => (x === null ? (loading ? '…' : '?') : x.toLocaleString('en-US'));
  return (
    <div>
      {/* Side column (2026-12-10): one row per number, the number big on the right. */}
      <Card className="divide-y divide-line p-0">
        {tiles.map((t) => {
          const up = t.now !== null && t.last !== null && t.now > t.last, down = t.now !== null && t.last !== null && t.now < t.last;
          return (
            <div key={t.label} className="flex items-center gap-3 px-5 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-fg">{t.label}</div>
                <div className="mt-0.5 flex items-center gap-1 text-xs text-muted">
                  {(up || down) && <Icon name={up ? 'trendUp' : 'trendDown'} size={13} className={up ? 'text-good' : 'text-bad'} />}
                  <span>Last week: {n(t.last)}</span>
                </div>
              </div>
              <div className="tabular text-[24px] font-bold leading-none tracking-tight text-fg">{n(t.now)}</div>
            </div>
          );
        })}
      </Card>
      <p className="mt-2 text-xs text-muted">{w.sentNote}</p>
    </div>
  );
}

// ---------- Ada's brief (the parts Today does not already show) ----------
interface Suggestion { key: string; agent: string; title: string; detail: string; from: string }
/** What the agents flag: an agent whose runs failed (Riley fixes systems) and urgent reports (the writer fixes it). */
function suggestionsOf(d: TodayData): Suggestion[] {
  const failed = d.team.filter((t) => t.ok === false && teamTone(t.ok, t.line) === 'bad').map((t) => ({
    key: `team:${t.agent}`, agent: 'Riley', title: `${t.agent}'s runs failed: ${cleanLine(t.line)}`.slice(0, 200), detail: cleanLine(t.line), from: 'Team check',
  }));
  const urgent = d.reports.filter((r) => r.kind !== 'brief' && r.urgent).slice(0, 4).map((r) => ({
    key: `report:${r.id}`, agent: r.kind === 'account_health' ? 'Riley' : r.agent, title: r.title, detail: r.summary, from: `${r.agent}'s report · ${timeAgo(r.created)}`,
  }));
  return [...urgent, ...failed];
}

function Suggestions({ items }: { items: Suggestion[] }) {
  return (
    <Card className="divide-y divide-line p-0">
      {items.map((s) => (
        <div key={s.key} className="flex gap-3 px-5 py-4">
          <Avatar name={s.agent} size="sm" />
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold leading-snug text-fg">{s.title}</div>
            {s.detail && s.detail !== s.title && <div className="mt-0.5 line-clamp-2 text-sm text-fg-2">{s.detail}</div>}
            <div className="mt-0.5 text-xs text-muted">{s.from}</div>
            <FixItButton agent={s.agent} title={s.title} detail={s.detail} className="mt-3" />
          </div>
        </div>
      ))}
    </Card>
  );
}

interface BriefSection { title: string; text: string; items: string[]; ordered: boolean; sub?: boolean; /** "a · b · c" counts on the heading line: drawn as pills above the bullets (2026-12-10). */ pills?: string[] }
/** Ada's brief ("**Heading:** text" lines) → sections. "Top 3" becomes a numbered list; "a · b · c" becomes bullets. */
export function briefSections(body: string): BriefSection[] {
  const out: BriefSection[] = [];
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line || /^[─—-]{3,}$/.test(line)) continue;
    // Atlas's client report (2026-12-10): "_Live_" / "_Being built_" = a small heading inside a client's block.
    const sub = /^(?:_([^_]+)_|\*([^*]+)\*)$/.exec(line);
    if (sub) { out.push({ title: (sub[1] ?? sub[2]).trim(), text: '', items: [], ordered: false, sub: true }); continue; }
    const h = /^\*\*([^*]+?)\*\*\s*(.*)$/.exec(line);
    if (h) {
      const title = h[1].replace(/:\s*$/, '').trim();
      const rest = h[2].replace(/^:\s*/, '').trim();
      const ordered = /^Top \d/i.test(title) && /\d+\.\s/.test(rest);
      const items = ordered ? rest.split(/\s*(?:^|\s)\d+\.\s+/).map((s) => s.trim()).filter(Boolean)
        : rest.includes(' · ') ? rest.split(' · ').map((s) => s.trim()).filter(Boolean) : [];
      out.push({ title, text: items.length ? '' : rest, items: ordered ? items : [], ordered, pills: !ordered && items.length ? items : undefined });
      continue;
    }
    // "1️⃣ text" (the reports' to-do, 2026-12-10): a numbered item; HQ draws the number in a black circle.
    const keycap = /^(?:\d\uFE0F?\u20E3|🔟)\s*(.*)$/u.exec(line);
    if (keycap && out.length) { const l = out[out.length - 1]; if (!l.items.length || l.ordered) { l.ordered = true; l.items.push(keycap[1]); continue; } }
    const bullet = /^[•\-*]\s+(.*)$/.exec(line);
    const last = out[out.length - 1];
    if (bullet && last) { last.items.push(bullet[1]); continue; }
    if (last) last.text = [last.text, line].filter(Boolean).join('\n');
    else out.push({ title: '', text: line, items: [], ordered: false });
  }
  return out;
}
/**
 * Round 6 (Alex 2026-11-28: "the brief got short"): the whole brief shows again, in Ada's order, each
 * area with its detail (Round 2 had cut Waiting on you, Campaigns, What the agents did and the
 * scorecard because Today has blocks for them, and folded the rest). Only the per-agent team check
 * is left out: the Team check block beside it shows the same lines.
 */
const SHOWN_ELSEWHERE = /^Team check/i;

/** Atlas's client report in color: a slim header (who, when, Open full), then the cards. */
function AtlasReport({ r, data }: { r: NonNullable<TodayData['clientReport']>; data: ClientReportData }) {
  return (
    <div className="space-y-4">
      {/* The block heading already says "Atlas's client report" (Alex 2026-12-10: "this is doubled"): only when and Open full here. */}
      <div className="-mt-1 flex items-center gap-2">
        <div className="min-w-0 flex-1 text-xs text-muted">Written {timeAgo(r.created)}{r.dryRun ? ' · dry run' : ''}</div>
        {r.id && <button type="button" onClick={() => go(`report/${r.id}`)} className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg px-2 text-sm font-semibold text-accent-ink hover:bg-hover">Open full<Icon name="chevronRight" size={15} /></button>}
      </div>
      <ClientReportView d={data} />
    </div>
  );
}

export function Brief({ brief, empty, agent = 'Ada' }: { brief: TodayData['brief']; empty?: string; agent?: string }) {
  if (!brief) {
    return (
      <Card>
        <div className="flex items-start gap-3"><Avatar name={agent} /><div><div className="font-semibold">No report yet</div><div className="mt-0.5 text-sm text-muted">{empty ?? 'It shows here as soon as it is written.'}</div></div></div>
      </Card>
    );
  }
  const sections = briefSections(brief.body).filter((s) => !SHOWN_ELSEWHERE.test(s.title));
  const isKey = (s: BriefSection) => /^(Top \d|Overnight|Waiting on you|Do first)/i.test(s.title);
  // The block heading already names the brief (Alex 2026-12-10: "this is doubled"): only who, when and Open full here.
  return (
    <Card className="p-0">
      <div className="flex items-center gap-2.5 border-b border-line px-5 py-2.5">
        <Avatar name={brief.agent || agent} size="xs" />
        <div className="min-w-0 flex-1 text-xs text-muted">Written {timeAgo(brief.created)}{brief.dryRun ? ' · dry run' : ''}</div>
        {brief.id && <button type="button" onClick={() => go(`report/${brief.id}`)} className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg px-2 text-sm font-semibold text-accent-ink hover:bg-hover">Open full<Icon name="chevronRight" size={15} /></button>}
      </div>
      <div className="divide-y divide-line">
        {!sections.length && <div className="px-5 py-4"><Markdown text={brief.body} /></div>}
        {sections.map((s, i) => <div key={i} className={cx('px-5', s.sub ? 'pb-1 pt-4' : 'py-4', isKey(s) && 'bg-sunken/50')}><BriefBlock s={s} big={isKey(s)} /></div>)}
      </div>
    </Card>
  );
}

function BriefBlock({ s, big }: { s: BriefSection; big?: boolean }) {
  return (
    <div>
      {s.title && (s.sub
        ? <div className="-mt-3 text-xs font-semibold uppercase tracking-wide text-muted">{s.title}</div>
        : <div className={cx('font-semibold', big ? 'text-[15px] text-fg' : 'text-sm text-fg')}>{s.title}</div>)}
      {s.text && <div className={cx('mt-1 whitespace-pre-line leading-relaxed text-fg-2', big ? 'text-[15px]' : 'text-sm')}><Inline text={s.text} /></div>}
      {!!s.pills?.length && <div className="mt-2 flex flex-wrap gap-1.5">{s.pills.map((it, i) => <Pill key={i} tone={/^0\b|^nothing\b/i.test(it) ? 'plain' : 'accent'}>{cleanStat(it)}</Pill>)}</div>}
      {s.items.length > 0 && (s.ordered ? (
        <ol className="mt-2 space-y-2">
          {s.items.map((it, i) => (
            <li key={i} className="flex gap-3 text-[15px] leading-relaxed text-fg-2">
              <span className="tabular mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-ink text-xs font-bold text-ink-fg">{i + 1}</span>
              <span className="min-w-0"><Inline text={it} /></span>
            </li>
          ))}
        </ol>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {s.items.map((it, i) => <BriefItem key={i} text={it} big={big} />)}
        </ul>
      ))}
    </div>
  );
}

const BRIEF_AGENT = /^(Ada|Atlas|Scribe|Scout|Echo|Riley|Cole|Ledger|Sienna|Forge|Pixel|Lex|Harper):\s*(.*)$/;
// A leading emoji in Ada's lines → a colored tag (2026-12-10, like the client report).
const BRIEF_TAGS: [RegExp, 'bad' | 'warn' | 'good' | 'info' | 'plain'][] = [[/^(?:⚠️|⚠|🛑|❌)\s*/u, 'bad'], [/^👀\s*/u, 'warn'], [/^(?:✅|✓)\s*/u, 'good'], [/^(?:📈|🏁)\s*/u, 'info'], [/^(?:⏸️?|⏳)\s*/u, 'plain']];
const cleanStat = (x: string) => x.replace(/\*+/g, '');
/** One brief line: "Agent: text" with the agent's face, "⚠️ Over 4% bounce: X" as a red tag + X, else a plain bullet. */
function BriefItem({ text, big }: { text: string; big?: boolean }) {
  const size = big ? 'text-[15px]' : 'text-sm';
  const a = BRIEF_AGENT.exec(text);
  if (a) return <li className={cx('flex items-start gap-2.5 leading-relaxed text-fg-2', size)}><Avatar name={a[1]} size="xs" className="mt-0.5" /><span className="min-w-0"><span className="font-semibold text-fg">{a[1]}</span> <Inline text={a[2]} /></span></li>;
  for (const [re, tone] of BRIEF_TAGS) {
    if (!re.test(text)) continue;
    const rest = text.replace(re, '');
    const m = /^([^:]{2,40}):\s*(.*)$/.exec(rest);
    return <li className={cx('flex items-start gap-2.5 leading-relaxed text-fg-2', size)}><span className="shrink-0 pt-0.5"><Pill tone={tone}>{m ? m[1] : rest}</Pill></span>{m && <span className="min-w-0 pt-0.5"><Inline text={m[2]} /></span>}</li>;
  }
  return <li className={cx('flex gap-2 leading-relaxed text-fg-2', size)}><span aria-hidden="true" className="mt-[0.6em] h-1 w-1 shrink-0 rounded-full bg-faint" /><span className="min-w-0"><Inline text={text} /></span></li>;
}

// ---------- Team check: what each agent did in the last 24 h ----------
function TeamCheck({ team, activity, reading }: { team: TeamLine[]; activity: TodayAgentDay[] | null; reading?: boolean }) {
  const issues = team.filter((t) => t.ok === false);
  // QA 11/28: "all ran fine" showed when no agent had run at all (every line "No runs in the last 14 days").
  const ran = team.filter((t) => t.ok === true).length;
  const verdict = issues.length ? `${issues.length} failed` : !ran ? 'no runs yet' : ran < team.length ? `${ran} ran fine, ${team.length - ran} no runs` : 'all ran fine';
  const by = new Map((activity ?? []).map((a) => [a.agent, a]));
  return (
    <Card className="p-0">
      <div className="flex items-center justify-between gap-2 border-b border-line px-5 py-2.5">
        <span className="text-xs text-muted">{activity ? 'From the Activity Log and the agents’ runs' : reading ? 'Runs only for now (reading the Activity Log…)' : 'Runs only (the Activity Log could not be read)'}</span>
        <span className={cx('text-xs font-medium', issues.length ? 'text-bad' : ran ? 'text-good' : 'text-muted')}>{verdict}</span>
      </div>
      <ul className="divide-y divide-line">
        {team.map((t) => {
          const tone = teamTone(t.ok, t.line);
          const a = by.get(t.agent);
          const did = a?.count ? `${a.line}` : '';
          const line = tone === 'bad' ? cleanLine(t.line) : did || (tone === 'good' ? `Ran fine, nothing logged (${/\(([^)]+)\)/.exec(cleanLine(t.line))?.[1] ?? 'recently'})` : 'No runs in the last 14 days');
          return (
            <li key={t.agent}>
              <button onClick={() => go(`agents/${t.agent}`)} className="flex w-full items-start gap-3 px-4 py-2.5 text-left transition hover:bg-hover">
                <span className="relative shrink-0">
                  <Avatar name={t.agent} size="sm" />
                  <StatusDot tone={tone} className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 ring-2 ring-surface" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="text-sm font-semibold text-fg">{t.agent}</span>
                    {a && a.count > 0 && <span className="tabular shrink-0 text-xs text-muted">{a.count} {a.count === 1 ? "action" : "actions"}</span>}
                  </span>
                  <span className={cx('block text-[13px] leading-snug', tone === 'bad' ? 'text-bad' : 'text-fg-2')}>{line}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
