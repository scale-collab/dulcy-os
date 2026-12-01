// Inbox → Stats (Alex 2026-11-30): reply numbers for the last 7 / 30 / 90 days, all clients or one. Read only.
// Opened by the small stats button next to the Inbox view switch (#/inbox/stats[/<client>]). Owner and members.
// Form (dataviz method): single headline numbers = stat tiles (no chart); who sent our replies = one sorted bar list
// (one hue, the title names it). Missing data reads UNKNOWN, never a guess.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, type EmailsPer, type InboxStats, type StatsPeriod } from '../../api';
import { ClientPicker, rememberedClient } from '../../clientPicker';
import { BarList } from '../../charts';
import { cx, ErrorBox, Icon, IconButton, LoadingBar, SkeletonCard, timeAgo } from '../../ui';
import { useLive } from '../../live';

const PERIODS: StatsPeriod[] = [7, 30, 90];
const PERIOD_KEY = 'hq.inbox.stats.period';
const savedPeriod = (): StatsPeriod => { try { const p = Number(localStorage.getItem(PERIOD_KEY)); return (PERIODS as number[]).includes(p) ? (p as StatsPeriod) : 30; } catch { return 30; } };

const n = (x: number) => x.toLocaleString('en-US');
/** 12 min · 3 h 20 min · 2.5 d. Pure. */
export function minutes(m: number | null): string {
  if (m === null || !Number.isFinite(m)) return 'UNKNOWN';
  if (m < 1) return 'under 1 min';
  if (m < 60) return `${Math.round(m)} min`;
  if (m < 48 * 60) { const h = Math.floor(m / 60), r = Math.round(m % 60); return r ? `${h} h ${r} min` : `${h} h`; }
  return `${Math.round((m / 1440) * 10) / 10} d`;
}
const pct = (x: number | null) => (x === null ? 'UNKNOWN' : `${x}%`);
/** 2026-11-24 → 11/24 (RULES: slashes, no weekday). */
const slash = (ymd: string) => (/^\d{4}-(\d{2})-(\d{2})$/.test(ymd) ? `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}` : ymd);

export function StatsView({ client, onClient }: { client?: string; onClient: (key: string) => void }) {
  const [period, setPeriod] = useState<StatsPeriod>(savedPeriod);
  const key = rememberedClient('inbox-stats', client);
  const [d, setD] = useState<InboxStats | null>(null);
  const [e, setE] = useState<EmailsPer | null>(null);
  const [eErr, setEErr] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const shown = useRef('');
  const load = useCallback((refresh = false) => {
    const mine = ++seq.current;
    setBusy(true); setError(''); setEErr('');
    const qs = new URLSearchParams({ period: String(period), ...(key ? { client: key } : {}), ...(refresh ? { refresh: '1' } : {}) });
    api<InboxStats>(`/inbox/stats?${qs}`).then((x) => { if (mine === seq.current) setD(x); })
      .catch((x) => { if (mine === seq.current) setError(x.message); }).finally(() => { if (mine === seq.current) setBusy(false); });
    // The EmailBison numbers fill in on their own; a background look keeps the ones on screen until the new ones come.
    const view = `${period}|${key}`;
    if (shown.current !== view) { setE(null); setD(null); shown.current = view; }
    api<EmailsPer>(`/inbox/stats/emails?${qs}`).then((x) => { if (mine === seq.current) setE(x); }).catch((x) => { if (mine === seq.current) setEErr(x.message); });
  }, [period, key]);
  useEffect(() => load(), [load]);
  useLive(['inbox'], () => load(), { delayMs: 5_000 });
  // The numbers are computed every 5 minutes on the server (a small database read here): look for the newer copy.
  useEffect(() => { const t = window.setInterval(() => load(), 60_000); return () => window.clearInterval(t); }, [load]);
  const pick = (p: StatsPeriod) => { setPeriod(p); try { localStorage.setItem(PERIOD_KEY, String(p)); } catch { /* private window */ } };

  const who = d ? d.sent.byWho.map((w) => ({
    key: `${w.who}|${w.by}`, n: w.count, share: d.sent.total ? w.count / d.sent.total : 0,
    label: w.who === 'auto' ? 'Echo, sent by itself' : w.who === 'approved' ? `Echo's draft, approved by ${w.by}` : `${w.by}, own words or edited`,
  })) : [];

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <div role="radiogroup" aria-label="Period" className="inline-grid grid-cols-3 gap-1 rounded-xl border border-line bg-sunken p-1">
          {PERIODS.map((p) => (
            <button key={p} role="radio" aria-checked={period === p} onClick={() => pick(p)}
              className={cx('min-h-9 rounded-lg px-3 text-sm font-semibold transition', period === p ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>
              {p} days
            </button>
          ))}
        </div>
        <IconButton icon="refresh" label="Refresh" onClick={() => load(true)} className={cx('ml-auto border border-line bg-surface sm:order-last sm:ml-0', busy && '[&_svg]:animate-spin')} />
        {/* Phone: the client dropdown gets its own full-width row under the period picker. */}
        <ClientPicker screen="inbox-stats" value={key} options={d?.clients ?? []} onChange={onClient} allLabel="All clients" className="w-full sm:w-auto" />
      </div>

      {error && <div className="mt-4"><ErrorBox error={error} retry={() => load()} /></div>}
      {!d && !error && (
        <div className="mt-5">
          <LoadingBar label="Reading the reply numbers" steps={{ done: (d ? 1 : 0) + (e || eErr ? 1 : 0), total: 2 }} />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{[0, 1, 2, 3].map((i) => <SkeletonCard key={i} lines={2} />)}</div>
        </div>
      )}
      {d && (
        <div className="mt-5 space-y-7">
          <Group title="Replies">
            <Tile label="Replies received" value={n(d.received.messages)} sub={`in ${n(d.received.conversations)} conversation${d.received.conversations === 1 ? '' : 's'}`} />
            <Tile label="Positive replies" value={n(d.positive.conversations)} sub={d.positive.pctOfConversations === null ? 'Interested, meeting or info request' : `${d.positive.pctOfConversations}% of conversations`} />
            <Tile label="Meetings booked" value={n(d.meetings.booked)} sub={d.meetings.fromDay ? `Booked ${slash(d.meetings.fromDay)} to ${slash(d.meetings.toDay ?? '')} (booking or call date; won rows)` : 'Booked in these days'} />
            <Tile label="Touches per meeting" value={d.meetings.touchesPerMeeting === null ? 'UNKNOWN' : String(d.meetings.touchesPerMeeting)}
              sub={d.meetings.booked ? `${n(d.meetings.touches)} of our replies + follow-ups before the booking ÷ ${n(d.meetings.booked)} meeting${d.meetings.booked === 1 ? '' : 's'}` : 'No meeting booked in these days'} />
          </Group>

          <Group title="Emails sent (campaigns)">
            {e ? (
              <>
                <Tile label="Emails per interested lead" value={e.perInterested === null ? 'UNKNOWN' : n(e.perInterested)} sub={e.sent === null ? 'EmailBison not read' : `${n(e.sent)} emails ÷ ${n(e.interested ?? 0)} interested`} />
                <Tile label="Emails per meeting booked" value={e.perMeeting === null ? 'UNKNOWN' : n(e.perMeeting)} sub={e.sent === null ? 'EmailBison not read' : `${n(e.sent)} emails ÷ ${n(e.meetings ?? 0)} meeting${e.meetings === 1 ? '' : 's'}`} />
              </>
            ) : eErr ? <div className="col-span-full"><ErrorBox error={`EmailBison numbers: ${eErr}`} /></div>
              : <><SkeletonCard lines={2} /><SkeletonCard lines={2} /></>}
          </Group>

          <Group title="Speed">
            <Tile label="Awaiting our first reply" value={n(d.awaiting.first)} tone={d.awaiting.first ? 'warn' : 'good'}
              sub={d.awaiting.oldestFirstMin !== null ? `Oldest waits ${minutes(d.awaiting.oldestFirstMin)}${d.awaiting.oldestProspect ? ` · ${d.awaiting.oldestProspect}, ${d.awaiting.oldestClient}` : ''}` : `Right now${d.awaiting.next ? ` · ${d.awaiting.next} more wait for our next reply` : ''}`} />
            <Tile label="Median to first reply" value={minutes(d.speed.medianMin)} sub={`Average ${minutes(d.speed.avgMin)}${d.threads ? ` · times from EmailBison (${n(d.threads.read)} of ${n(d.threads.of)} read)` : ''}`} />
            <Tile label="Answered within 15 min" value={pct(d.speed.pct15)} sub={d.speed.measured ? `${n(d.speed.within15)} of ${n(d.speed.measured)} conversations` : 'Nothing to measure yet'} />
            <Tile label="Answered within 1 hour" value={pct(d.speed.pct60)} sub={d.speed.measured ? `${n(d.speed.within60)} of ${n(d.speed.measured)}${d.speed.waiting ? ` · ${d.speed.waiting} still waiting` : ''}` : 'Nothing to measure yet'} />
          </Group>

          <section aria-label="Who sent our replies">
            <h2 className="mb-2 text-sm font-semibold text-fg-2">Who sent our replies</h2>
            <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
              <BarList title={`${n(d.sent.total)} replies and follow-ups sent through HQ`} rows={who} unit="sent" empty="Nothing sent through HQ in these days." />
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-1">
                <Mini label="Person" value={d.sent.person} sub="own words or edited" />
                <Mini label="Echo auto" value={d.sent.auto} sub="sent by itself" />
                <Mini label="Echo approved" value={d.sent.approved} sub="a person said send" />
                {d.sent.inBison !== undefined && <Mini label="In EmailBison" value={d.sent.inBison} sub="typed there (who: UNKNOWN)" />}
              </div>
            </div>
            {d.sent.byHand > 0 && <p className="mt-2 text-sm text-muted">Plus {n(d.sent.byHand)} conversation{d.sent.byHand === 1 ? '' : 's'} answered in EmailBison by hand (who and when: UNKNOWN).</p>}
          </section>

          {(d.unknown.length > 0 || (e?.unknown.length ?? 0) > 0) && (
            <section aria-label="What the numbers can't see" className="rounded-2xl border border-line bg-sunken px-4 py-3">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-fg"><Icon name="alert" size={15} className="text-muted" />What the numbers can't see</h2>
              <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-fg-2">
                {[...d.unknown, ...(e?.unknown ?? [])].map((u) => <li key={u}>{u}</li>)}
              </ul>
            </section>
          )}
          <p className="text-xs text-muted">
            The last {d.period} days. Replies and meetings: HQ's reply records. Reply times: EmailBison. Who pressed send: HQ's send log. Emails: EmailBison.
            {d.computedAt ? ` Computed ${timeAgo(d.computedAt) || 'just now'} (every 5 minutes).` : ` Read ${timeAgo(d.readAt) || 'just now'}.`} Times in New York (ET).
          </p>
        </div>
      )}
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-2 text-sm font-semibold text-fg-2">{title}</h2>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{children}</div>
    </section>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'warn' | 'good' }) {
  const unknown = value === 'UNKNOWN';
  return (
    <div className="min-w-0 rounded-2xl border border-line bg-surface p-4 shadow-card">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted">
        {tone && <span aria-hidden="true" className={cx('h-2 w-2 shrink-0 rounded-full', tone === 'warn' ? 'bg-dot-warn' : 'bg-dot-good')} />}
        <span className="min-w-0 break-words">{label}</span>
      </div>
      <div className={cx('tabular mt-1 font-semibold leading-tight tracking-tight', unknown ? 'text-base text-muted' : 'text-[26px] text-fg')}>{value}</div>
      {sub && <div className="mt-1 break-words text-xs leading-snug text-muted">{sub}</div>}
    </div>
  );
}

function Mini({ label, value, sub }: { label: string; value: number; sub: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-surface px-3 py-2.5">
      <div className="break-words text-xs font-medium leading-tight text-muted">{label}</div>
      <div className="tabular text-xl font-semibold text-fg">{n(value)}</div>
      <div className="break-words text-[11px] leading-tight text-muted">{sub}</div>
    </div>
  );
}
