// Tab 1, Home: "How it's going" in one scroll (v3, 2026-11-26). One read: /portal/home.
// Round 1 (Alex's walkthrough, 2026-11-30): HQ's greeting ("Good morning, Pat."), a "Needs your review" card on
// top when a campaign waits for the client's approval, "Next meeting with Dulcy", and a period picker on the numbers.
// Round 2 (Alex's voice memo, 2026-11-30):
//   - Getting started on top while the client is new (until the first campaign is live), with the progress and next step;
//   - the results card: one compact row of channel pills (only the channels the client has; none with one) and the
//     period as a small pill on the same row;
//   - "Next meeting with Dulcy" shows both kinds of call (Talk with Alexander, Sales training), each with its own Book;
//     on a computer it heads the right column, on the phone it comes right after the results;
//   - "Needs you": one short line per item (details on tap); tasks keep Mark done;
//   - "Your inboxes" (send.dulcy.io) is one tap from Home (and in the header).
import { useState, type ReactNode } from 'react';
import { dayAndDate, greeting } from '../dates';
import { api } from '../api';
import { Button, Card, cx, ErrorBox, go, Icon, Markdown, Pill, Progress, SectionHeader, StatusDot } from '../ui';
import { StatePill } from './Results';
import { Files, niceDate, num, Page, Updated, useLoad, useReadOnly } from './kit';
import { DEFAULT_PERIOD, PeriodBody, PeriodExtra, PeriodPill, usePeriod, type PeriodChoice } from './Periods';
import type { Home as HomeT, NextMeeting, PathwayT, Session, Task, Win } from './types';

type Ch = 'email' | 'linkedin' | 'ai' | 'mail';
const CH_LABEL: Record<Ch, string> = { email: 'Email', linkedin: 'LinkedIn', ai: 'AI caller', mail: 'Direct mail' };

export function Home({ session, onChanged }: { session: Session; onChanged: () => void }) {
  const s = useLoad<HomeT>('/portal/home');
  // HQ Today's greeting (dates.ts greeting(), the viewer's local time) with the first name.
  const first = (session.user.name || '').trim().split(/\s+/)[0];
  return (
    <Page title={first ? `${greeting()}, ${first}.` : `${greeting()}.`} kicker={dayAndDate()} sub="Here's how it's going." state={s} kind="today" loading="Loading your numbers…">
      {(d) => (
        <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
          {d.pathway?.onHome && <div className="order-0 lg:col-span-2"><GettingStarted p={d.pathway} /></div>}
          {d.needs.review.length > 0 && <div className="order-0 lg:col-span-2"><NeedsReview items={d.needs.review} /></div>}
          {/* Phone: results, meetings with Dulcy, needs you, your inboxes, campaigns. Computer: results and campaigns left; meetings, needs you and the inboxes right. */}
          <div className="contents lg:flex lg:flex-col lg:gap-5">
            <div className="order-1 lg:order-none"><Results d={d} /></div>
            <div className="order-5 lg:order-none"><ActiveCampaigns d={d} /></div>
          </div>
          <div className="contents lg:flex lg:flex-col lg:gap-5">
            <div className="order-2 lg:order-none"><Meetings d={d} session={session} /></div>
            <div className="order-3 lg:order-none"><NeedsYou d={d} reload={() => { s.load(); onChanged(); }} /></div>
            {session.go.esp && <div className="order-4 lg:order-none"><Inboxes href={session.go.esp} /></div>}
          </div>
          <div className="order-6 lg:col-span-2"><Updated at={d.readAt} /></div>
        </div>
      )}
    </Page>
  );
}

/* ---------- Getting started (round 2: on Home while the client is new) ---------- */
function GettingStarted({ p }: { p: PathwayT }) {
  return (
    <Card className="border-accent/40">
      <div className="flex items-center gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-ink"><Icon name="flag" size={19} /></span>
        <h2 className="min-w-0 flex-1 text-lg font-bold tracking-tight text-fg">Getting started</h2>
        <button onClick={() => go('account/pathway')} className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded-lg px-2 text-sm font-semibold text-accent-ink hover:bg-hover">All steps<Icon name="chevronRight" size={15} /></button>
      </div>
      {p.next && <p className="mt-2 text-[15px] text-fg-2">Next: <span className="font-semibold text-fg">{p.next}</span></p>}
      <Progress done={p.done} total={p.steps.length} className="mt-4" />
      <ol className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5">
        {p.steps.map((x) => (
          <li key={x.step} className={cx('flex items-center gap-1.5 text-sm', x.done ? 'text-fg' : 'text-muted')}>
            <span className={cx('grid h-4 w-4 place-items-center rounded-full', x.done ? 'bg-accent text-accent-fg' : 'border border-line-strong')}>{x.done && <Icon name="check" size={11} strokeWidth={3} />}</span>{x.step}
          </li>
        ))}
      </ol>
    </Card>
  );
}

/* ---------- Is it working? + the numbers ---------- */
// The same sentence as the server's homeVerdict()/periodPhrase() (engine portal.ts), for a period picked here.
const plural = (k: number, one: string, many: string) => `${num(k)} ${k === 1 ? one : many}`;
function periodPhrase(label: string) {
  const l = label.trim();
  if (/^all time$/i.test(l)) return 'so far';
  if (/^this /i.test(l)) return l.toLowerCase();
  if (/^last /i.test(l)) return `in the ${l.toLowerCase()}`;
  return / to /.test(l) ? `from ${l}` : `in ${l}`;
}
function homeVerdict(t: { interested: number; booked: number; label: string }, live: number) {
  const when = periodPhrase(t.label);
  if (t.booked > 0) return `Yes. ${plural(t.booked, 'meeting', 'meetings')} booked for you ${when}.`;
  if (t.interested > 0) return `${plural(t.interested, 'interested reply', 'interested replies')} ${when}. Meetings come next.`;
  if (live > 0) return `Your ${live === 1 ? 'campaign is' : `${live} campaigns are`} live. New replies show up here as soon as they come in.`;
  return 'Your first campaign is being prepared.';
}
function Results({ d }: { d: HomeT }) {
  const r = d.results;
  const on = ([['email', r.email], ['linkedin', r.linkedin], ['ai', r.aiCaller], ['mail', r.directMail || null]] as const).filter(([, x]) => x).map(([k]) => k as Ch);
  const [ch, setCh] = useState<Ch>(on[0] ?? 'email');
  const cur = on.includes(ch) ? ch : on[0];
  // The period picker: Last 30 days (the numbers below) by default; another choice is read from /portal/period.
  const [period, setPeriod] = useState<PeriodChoice>(DEFAULT_PERIOD);
  const ps = usePeriod(period, cur === 'linkedin' ? 'linkedin' : cur === 'ai' ? 'ai' : 'email');
  const custom = period.p !== 'last30' && cur !== 'mail' && !!cur;
  const showPeriod = on.length > 0 && cur !== 'mail';
  // 2026-12-01: the headline follows the tiles. The server's verdict is for the default tiles (Last 30 days); when
  // another period's email numbers show, the headline is said from those same numbers.
  const pn = custom && cur === 'email' && ps.d?.available ? ps.d : null;
  const verdict = pn && pn.now?.interested != null && pn.now?.booked != null ? homeVerdict({ interested: pn.now.interested, booked: pn.now.booked, label: pn.cur.label }, d.month.live) : d.verdict;
  return (
    <Card className="relative overflow-hidden border-accent/30 bg-gradient-to-br from-accent-soft via-surface to-surface p-5 sm:p-7">
      <div className="text-xs font-semibold uppercase tracking-[0.08em] text-accent-ink">Is it working?</div>
      <p className="mt-2 text-xl font-bold leading-snug tracking-tight text-fg sm:text-2xl">{verdict}</p>
      {(on.length > 1 || showPeriod) && (
        // Round 2: one compact row: channel pills sized to their text (only when there are two or more), the period pill.
        <div className="mt-5 flex items-center gap-2">
          {on.length > 1 && (
            <div role="radiogroup" aria-label="Channel" className="no-scrollbar flex min-w-0 gap-1.5 overflow-x-auto">
              {on.map((k) => (
                <button key={k} role="radio" aria-checked={cur === k} onClick={() => setCh(k)}
                  className={cx('min-h-9 shrink-0 whitespace-nowrap rounded-full border px-3 text-sm font-semibold transition sm:px-3.5', cur === k ? 'border-accent bg-accent text-accent-fg shadow-card' : 'border-line-strong bg-surface text-fg-2 hover:bg-hover')}>{CH_LABEL[k]}</button>
              ))}
            </div>
          )}
          {showPeriod && <div className={cx(on.length > 1 && 'ml-auto')}><PeriodPill value={period} onChange={setPeriod} /></div>}
        </div>
      )}
      {showPeriod && <PeriodExtra value={period} onChange={setPeriod} />}
      <div className="mt-5">
        {custom && cur === 'email' && r.email && (
          <>
            <PeriodBody state={ps} rows={[['sent', 'Emails sent'], ['replies', 'Replies'], ['interested', 'Interested'], ['booked', 'Meetings booked']]} fallback={null} />
            <More onClick={() => go('email')}>All email numbers and campaigns</More>
          </>
        )}
        {!custom && cur === 'email' && r.email && (
          <>
            <Window label={r.email.label} before={!!r.email.before} />
            <Numbers now={r.email.now} before={r.email.before} rows={[['sent', 'Emails sent'], ['replies', 'Replies'], ['interested', 'Interested'], ['booked', 'Meetings booked']]} />
            {/* 2026-11-30: emails sent ÷ meetings booked, as HQ shows it; "—" with no meeting. */}
            <div className="mt-2.5 flex min-w-0 items-baseline gap-2 rounded-xl border border-line bg-surface/80 px-3 py-3 sm:px-4">
              <span className="tabular text-[22px] font-bold leading-none tracking-tight text-fg">{r.email.perMeeting ? `1 meeting per ${num(r.email.perMeeting)} emails` : '—'}</span>
              <span className="text-sm font-medium text-fg-2">Emails per meeting</span>
            </div>
            <div className="mt-4 flex items-start gap-2 text-sm text-fg-2"><StatusDot tone={r.email.health.status === 'healthy' ? 'good' : r.email.health.status === 'watching' ? 'warn' : 'bad'} className="mt-1.5 h-2 w-2" /><span>Inbox delivery: {r.email.health.text}</span></div>
            <More onClick={() => go('email')}>All email numbers and campaigns</More>
          </>
        )}
        {cur === 'linkedin' && r.linkedin && (custom ? <PeriodBody state={ps} rows={[]} fallback={<p className="text-sm text-muted">Showing the last 30 days below instead.</p>} /> : null)}
        {cur === 'linkedin' && r.linkedin && (
          <>
            <Window label={r.linkedin.label} before={!!r.linkedin.before} />
            <Numbers now={r.linkedin.now} before={r.linkedin.before} rows={[['sent', 'Connection requests'], ['accepted', 'Accepted'], ['replies', 'Replies'], ['booked', 'Meetings booked']]} />
            <More onClick={() => go('linkedin')}>All LinkedIn numbers and campaigns</More>
          </>
        )}
        {cur === 'ai' && r.aiCaller && custom && <PeriodBody state={ps} rows={[]} fallback={null} />}
        {cur === 'ai' && r.aiCaller && (
          <>
            <Window label="All time" before={false} />
            <Numbers now={{ calls: r.aiCaller.calls, answered: r.aiCaller.answered, interested: r.aiCaller.interested }} before={null} rows={[['calls', 'Calls made'], ['answered', 'Answered'], ['interested', 'Interested']]} />
            <More onClick={() => go('ai-caller')}>AI caller details</More>
          </>
        )}
        {cur === 'mail' && <p className="text-[15px] text-fg-2">Direct mail numbers are not in your portal yet. Ask your Dulcy team for the latest direct mail report.</p>}
        {!on.length && <p className="text-[15px] text-fg-2">Your numbers show up here as soon as your first campaign starts sending.</p>}
      </div>
    </Card>
  );
}
function Window({ label, before }: { label: string; before: boolean }) {
  return <div className="mb-2 text-sm text-muted"><span className="font-semibold text-fg-2">{label}</span>{before && ' · compared with the 30 days before'}</div>;
}
function Numbers({ now, before, rows }: { now: Win; before: Win | null; rows: [string, string][] }) {
  return (
    <div className={cx('grid gap-2.5', rows.length === 3 ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-4')}>
      {rows.map(([k, label]) => {
        const v = now[k] ?? 0; const b = before ? before[k] ?? 0 : null;
        const strong = k === 'booked' || (k === 'interested' && rows.length === 3);
        return (
          <div key={k} className="min-w-0 rounded-xl border border-line bg-surface/80 px-3 py-3 sm:px-4">
            <div className={cx('tabular text-[30px] font-bold leading-none tracking-tight sm:text-[34px]', strong ? 'text-accent-ink' : 'text-fg')}>{num(v)}</div>
            <div className="mt-1.5 text-sm font-medium text-fg-2">{label}</div>
            {b !== null && <Change now={v} before={b} />}
          </div>
        );
      })}
    </div>
  );
}
function Change({ now, before }: { now: number; before: number }) {
  if (now === before) return <div className="mt-0.5 text-xs text-muted">Same as before ({num(before)})</div>;
  const up = now > before;
  return (
    <div className={cx('mt-0.5 flex items-center gap-1 text-xs', up ? 'text-good' : 'text-muted')}>
      <Icon name={up ? 'trendUp' : 'trendDown'} size={13} strokeWidth={2.2} />{up ? 'Up' : 'Down'} from {num(before)}
    </div>
  );
}
const More = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => (
  <button onClick={onClick} className="-mx-2 mt-3 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-semibold text-accent-ink hover:bg-hover">{children}<Icon name="arrowRight" size={15} /></button>
);

/* ---------- Next meeting with Dulcy (round 2: both kinds of call, each with its own Book) ---------- */
/** "Thu, Dec 3 · 2:00 PM" (the time only when the meeting record has one). */
export function meetingWhen(n: { day: string; at?: string }) {
  const day = niceDate(n.day, { weekday: true });
  const t = n.at ? new Date(n.at) : null;
  return t && Number.isFinite(t.getTime()) ? `${day} · ${t.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : day;
}
const BookLink = ({ href, label }: { href: string; label: string }) => (
  <a href={href} target="_blank" rel="noopener noreferrer" aria-label={label}
    className="inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-accent px-3.5 text-sm font-semibold text-accent-fg shadow-card hover:bg-accent-hover"><Icon name="calendar" size={15} />Book</a>
);
/**
 * One kind of call with Dulcy (2026-11-30, Alex: not a task; clients book any time, as often as they want): booked =
 * "Next: <date time>" and a small "Book another"; none booked = just Book (no "not booked yet").
 */
function MeetingRow({ title, m, href, book }: { title: string; m: NextMeeting; href?: string; book: string }) {
  return (
    <li className="flex items-center gap-3 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-muted">{title}</div>
        {m && <div className="text-[16px] font-semibold text-fg">Next: {meetingWhen(m)}</div>}
      </div>
      {m && href && <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`${book} (another)`} className="inline-flex min-h-10 shrink-0 items-center whitespace-nowrap rounded-lg px-2 text-sm font-medium text-accent-ink hover:bg-hover">Book another</a>}
      {!m && href && <BookLink href={href} label={book} />}
    </li>
  );
}
function Meetings({ d, session }: { d: HomeT; session: Session }) {
  const m = d.meetings ?? { call: d.next, training: null, other: null };
  return (
    <Card>
      <SectionHeader title="Next meeting with Dulcy" icon="calendar" />
      <ul className="-my-2 divide-y divide-line">
        {m.other && (
          <li className="py-3"><div className="text-sm font-medium text-muted">Next meeting</div><div className="text-[16px] font-semibold text-fg">{meetingWhen(m.other)}</div><div className="text-sm text-muted [overflow-wrap:anywhere]">{m.other.title}</div></li>
        )}
        <MeetingRow title="Call with Alexander" m={m.call} href={session.go.meeting} book="Book a call with Alexander" />
        <MeetingRow title="Sales training" m={m.training} href={session.go.training} book="Book sales training" />
      </ul>
      <button onClick={() => go('our-meetings')} className="-mx-2 mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-muted hover:bg-hover hover:text-fg"><Icon name="history" size={15} />Past calls, summaries and recordings<Icon name="chevronRight" size={15} /></button>
    </Card>
  );
}

/* ---------- Your inboxes (round 2: send.dulcy.io one tap from Home) ---------- */
function Inboxes({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="flex min-h-14 items-center gap-3 rounded-2xl border border-line bg-surface px-4 py-3 shadow-card hover:bg-hover">
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-sunken text-fg-2"><Icon name="inbox" size={18} /></span>
      <span className="min-w-0 flex-1"><span className="block font-semibold text-fg">Your inboxes</span><span className="block text-sm text-muted">Your sending inboxes at send.dulcy.io (its own login)</span></span>
      <Icon name="external" size={16} className="shrink-0 text-faint" />
    </a>
  );
}

/* ---------- Needs your review (round 1: where the client approves campaigns) ---------- */
function NeedsReview({ items }: { items: { key: string; name: string }[] }) {
  return (
    <Card className="border-accent/60 bg-accent-soft/40">
      <div className="flex items-start gap-3">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-accent text-accent-fg"><Icon name="flag" size={20} /></span>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-bold tracking-tight text-fg">Needs your review</h2>
          <p className="text-sm text-fg-2">{items.length === 1 ? 'A new campaign is waiting for your approval.' : `${items.length} new campaigns are waiting for your approval.`} Read the plan and the emails, then approve or ask for changes.</p>
        </div>
      </div>
      <ul className="mt-3 grid gap-2 md:grid-cols-2">
        {items.map((c) => (
          <li key={c.key}>
            <button onClick={() => go(`campaign/${c.key}/review`)} className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2 text-left shadow-card hover:bg-hover">
              <span className="min-w-0 flex-1 font-semibold text-fg [overflow-wrap:anywhere]">{c.name}</span>
              <span className="flex shrink-0 items-center gap-0.5 text-sm font-semibold text-accent-ink">Review<Icon name="chevronRight" size={15} /></span>
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/* ---------- Needs you (round 2: one short line per item, details on tap) ---------- */
/** "11/19" (with the year when not this year). */
export const shortDate = (iso: string) => {
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T12:00:00` : iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: '2-digit' } : {}) });
};
function NeedsYou({ d, reload }: { d: HomeT; reload: () => void }) {
  const n = d.needs;
  const ro = useReadOnly();
  const [busy, setBusy] = useState(''); const [error, setError] = useState(''); const [done, setDone] = useState<string[]>([]);
  const markDone = async (t: Task) => {
    setBusy(t.key); setError('');
    try { await api(`/portal/task/${t.key}/done`, { body: {} }); setDone((x) => [...x, t.key]); reload(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const tasks = n.tasks.filter((t) => !done.includes(t.key));
  // Campaigns to review are in the "Needs your review" card at the top of Home (not listed twice).
  const count = n.count - n.review.length - (n.tasks.length - tasks.length);
  return (
    <Card className={cx(count > 0 && 'border-accent/50')}>
      <SectionHeader title={<>Needs you{count > 0 && <span className="tabular font-normal text-muted"> · {count}</span>}</>} icon="flag" />
      {error && <div className="mb-3"><ErrorBox error={error} /></div>}
      {count === 0 ? (
        <div className="flex items-center gap-3 rounded-xl bg-good-soft px-3 py-3 text-[15px] font-medium text-good"><Icon name="check" size={18} strokeWidth={2.4} />Nothing needs you right now.</div>
      ) : (
        <ul className="-mx-1 divide-y divide-line">
          {n.feedback.map((m) => <Line key={m.key} icon="star" text={`Call feedback: ${[m.name, m.company].filter(Boolean).join(', ')}`} meta={shortDate(m.bookedOn)} action="Tell us" onClick={() => go(`lead/${m.key}/feedback`)} />)}
          {n.onboarding && <Line icon="file" text="Finish your onboarding form" meta="" action="Open" onClick={() => go('account/onboarding')} />}
          {tasks.map((t) => <TaskLine key={t.key} t={t} busy={busy === t.key} disabled={ro} onDone={() => markDone(t)} />)}
        </ul>
      )}
      <button onClick={() => go('tasks')} className="-mx-2 mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-muted hover:bg-hover hover:text-fg">All tasks, with the finished ones<Icon name="chevronRight" size={15} /></button>
    </Card>
  );
}
/** One short line: what, a date, and where the tap goes. */
function Line({ icon, text, meta, action, onClick }: { icon: string; text: string; meta: string; action: string; onClick: () => void }) {
  return (
    <li>
      <button onClick={onClick} className="flex min-h-12 w-full items-center gap-2.5 rounded-xl px-1 py-2 text-left hover:bg-hover">
        <Icon name={icon} size={16} className="shrink-0 text-accent-ink" />
        <span className="min-w-0 flex-1 text-[15px] font-medium leading-snug text-fg line-clamp-2">{text}{meta && <span className="tabular font-normal text-muted"> · {meta}</span>}</span>
        <span className="flex shrink-0 items-center gap-0.5 text-sm font-semibold text-accent-ink"><span className="hidden sm:inline">{action}</span><Icon name="chevronRight" size={15} /></span>
      </button>
    </li>
  );
}
/** A client task: its name on one line (tap for the details and files) and Mark done. Client Tasks has no due-date field. */
function TaskLine({ t, busy, disabled, onDone }: { t: Task; busy: boolean; disabled: boolean; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const more = !!t.details || t.files.length > 0;
  return (
    <li className="py-2">
      <div className="flex min-h-10 items-center gap-2 px-1">
        <button onClick={() => more && setOpen(!open)} aria-expanded={more ? open : undefined} className={cx('flex min-h-10 min-w-0 flex-1 items-center gap-2.5 rounded-lg text-left', more && 'hover:bg-hover')}>
          <Icon name="list" size={16} className="shrink-0 text-accent-ink" />
          <span className="min-w-0 flex-1 text-[15px] font-medium leading-snug text-fg line-clamp-2">Task: {t.name}</span>
          {t.stage === 'blocked' && <Pill tone="warn">Blocked</Pill>}
          {more && <Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} className="shrink-0 text-muted" />}
        </button>
        <button type="button" aria-label="Mark done" disabled={busy || disabled} onClick={onDone}
          className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-xl border border-line-strong bg-surface px-3 text-sm font-semibold text-fg hover:bg-hover disabled:opacity-45">
          <Icon name="check" size={15} strokeWidth={2.2} />{busy ? 'Saving…' : <><span className="sm:hidden">Done</span><span className="hidden sm:inline">Mark done</span></>}
        </button>
      </div>
      {open && (
        <div className="ml-7 mt-1 pr-1">
          {t.details && <div className="text-sm"><Markdown text={t.details} small /></div>}
          <Files files={t.files} />
        </div>
      )}
    </li>
  );
}

/* ---------- Active campaigns ---------- */
function ActiveCampaigns({ d }: { d: HomeT }) {
  return (
    <section>
      <SectionHeader title={`Your campaigns · ${d.campaigns.length}`} icon="megaphone" />
      {!d.campaigns.length ? <Card><p className="text-[15px] text-muted">Your first campaign is being prepared. It shows up here as soon as it is ready for your review.</p></Card> : (
        <Card className="divide-y divide-line p-0">
          {d.campaigns.map((c) => (
            // A campaign waiting for the client opens its review page (Approve / Request changes).
            <button key={c.key} onClick={() => go(c.state === 'review' ? `campaign/${c.key}/review` : `campaign/${c.key}`)} className="flex w-full items-center gap-3 px-4 py-3.5 text-left hover:bg-hover sm:px-5">
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-fg [overflow-wrap:anywhere]">{c.name}</div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted"><StatePill c={c} />{c.sent > 0 && <span className="tabular">{num(c.booked)} booked · {num(c.interested)} interested · {num(c.sent)} sent</span>}</div>
              </div>
              <Icon name="chevronRight" className="shrink-0 text-faint" />
            </button>
          ))}
        </Card>
      )}
      <button onClick={() => go('campaigns')} className="-mx-2 mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-left text-sm font-medium text-muted hover:bg-hover hover:text-fg">
        All campaigns{d.finishedCampaigns > 0 ? ` (${d.finishedCampaigns} finished)` : ''} and the launch calendar<Icon name="chevronRight" size={15} />
      </button>
    </section>
  );
}
