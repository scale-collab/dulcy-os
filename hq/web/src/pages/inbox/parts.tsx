// Inbox redevelopment (2026-11-28): the pieces both Inbox views show (the VA queue and the full
// thread page): the plain-English summary, the conversation (Email 1 / 2 / 3, who sent, New York
// times), the client's AI replier settings that applied, the draft history and the approval trail.
// Everything is rendered as escaped text.
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { AppliedSettings, DraftVersion, InboxCategory, InboxRow, InboxThread, ReplierMode, ThreadMsg, TrailItem } from '../../api';
import { nyDateTime } from '../../dates';
import { Avatar, Button, Card, cx, go, Icon, Pill, timeAgo } from '../../ui';
import { diffWords } from './draftTools';
import { openReplier } from '../../replierNav';

export const INBOX_FACE = 'Echo';
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Status names in plain English (one per thread; the counts add up). */
export const STATUS_LABEL: Record<string, string> = {
  approve: 'Draft ready', nodraft: 'No draft yet', waiting: 'Waiting on prospect', booked: 'Meeting booked', handed: 'Handed to client', closed: 'Closed',
};
/**
 * Round 9 (Alex 2026-11-29: "a small legend of the tags, few tags only; tags styled so they don't blend in").
 * Every Inbox tag has one of four meanings, and its colour says which:
 *   you  = Needs you (amber, bold, outlined): someone must do something before it can go.
 *   wait = Waiting (blue): time is passing, or Echo / the sender is working on it.
 *   good = Good news (green): a meeting is booked or will be.
 *   info = Info (grey): what kind of reply (the reply type: Interested, Info request, … 2026-12-01) and other facts.
 *   client = Client (purple, 2026-12-01): which client, so it never blends in with the grey category tag.
 */
export type TagKind = 'you' | 'wait' | 'good' | 'info' | 'client';
const TAG_STYLE: Record<TagKind, string> = {
  you: 'bg-warn-soft text-warn ring-1 ring-inset ring-warn/45 font-semibold',
  wait: 'bg-info-soft text-info',
  good: 'bg-good-soft text-good',
  info: 'bg-sunken text-fg-2 border border-line',
  client: 'bg-accent-soft text-accent-ink',
};
/** Which client (purple, not the grey category tag). */
export function ClientTag({ name }: { name: string }) {
  return <Tag kind="client" icon="briefcase">{name}</Tag>;
}
export function Tag({ kind, icon, children, className }: { kind: TagKind; icon?: string; children: ReactNode; className?: string }) {
  const body = typeof children === 'string' || typeof children === 'number' ? <span className="max-sm:min-w-0 max-sm:truncate">{children}</span> : children;
  return <span data-tag={kind} className={cx('inline-flex max-w-full items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium', TAG_STYLE[kind], className)}>{icon && <Icon name={icon} size={12} strokeWidth={2.2} />}{body}</span>;
}

/**
 * The reply-type tag (grey, 2026-12-01): Interested, Info request, Meeting request, Cost objection, Process objection,
 * Not interested, Out of office, Follow up later, Referred, Unsubscribe. The five classifications stay in the AI replier
 * settings only. Our own follow-up says "Follow-up 2 due". Sorting stays biggest first.
 */
export function PriorityPill({ r }: { r: Pick<InboxRow, 'priority' | 'priorityLabel'> }) {
  return <Tag kind="info" icon={r.priority === 1 ? 'star' : undefined}>{r.priorityLabel}</Tag>;
}

/** Time since the prospect's last message: "25 min", "28 h", "3 d" ('' = unknown). */
export function waitedFor(at: string | null | undefined, now = Date.now()): string {
  const m = at ? Math.round((now - Date.parse(at)) / 60_000) : NaN;
  if (!Number.isFinite(m)) return '';
  if (m < 1) return 'a moment';
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h`;
  return `${Math.round(m / 1440)} d`;
}
/** Replies are answered within 1 hour (RULES 2026-11-25): after that the wait needs you. */
export const waitedLong = (at: string | null | undefined, now = Date.now()) => !!at && now - Date.parse(at) > 3_600_000;
/** "Waiting 28 h" since the prospect's last message (a follow-up: since we last heard from them). */
export function WaitTag({ r }: { r: Pick<InboxRow, 'at' | 'kind'> }) {
  const w = waitedFor(r.at);
  if (!w) return null;
  if (r.kind === 'followup') return <Tag kind="info" icon="clock">Last heard {w} ago</Tag>;
  return <Tag kind={waitedLong(r.at) ? 'you' : 'wait'} icon="clock">Waiting {w}</Tag>;
}

/** The "needs you / waiting" flags of a thread, in plain words (the same set everywhere). */
export function FlagTags({ r }: { r: InboxRow }) {
  return (
    <>
      {r.pressed && <Tag kind="wait" icon={r.pressed === 'Skip' ? 'x' : 'send'}>{r.pressed === 'Skip' ? 'Skipping…' : 'Sending…'}</Tag>}
      {!r.pressed && r.error && <Tag kind="you" icon="alert">Not sent: send failed</Tag>}
      {!r.pressed && !r.error && r.note && <Tag kind="info">Replier note</Tag>}
      {r.bookingLink && !r.pressed && <Tag kind="you" icon="link">Draft has link (not 2 times)</Tag>}
      {r.gap && !r.pressed && <Tag kind="you" icon="alert">Draft needs a fact</Tag>}
      {r.echoFailed && <Tag kind="you" icon="alert">Echo couldn't draft</Tag>}
      {r.home === 'no-client' && <Tag kind="you" icon="folder">Client unknown</Tag>}
      {r.booksAt && <Tag kind="good" icon="calendar">Send books {r.booksAt}</Tag>}
      {r.bookedLine && <Tag kind="good" icon="calendar">{r.bookedLine}</Tag>}
      {r.untracked && <Tag kind="info">From outside the campaign</Tag>}
      {r.scheduledLine && <Tag kind="wait" icon="clock">{r.scheduledLine}</Tag>}
    </>
  );
}

const LEGEND: { kind: TagKind; title: string; line: string; tags: [string, string][] }[] = [
  { kind: 'you', title: 'Amber = needs you', line: 'Do something before it can go.', tags: [
    ['Waiting 2 h', 'The prospect wrote over 1 hour ago. Answer it now (we answer within 1 hour).'],
    ['Draft has link (not 2 times)', "Echo's draft sends a calendar link instead of two specific times. Put two times in, or tap Rewrite → Offer two times."],
    ['Draft needs a fact', 'Echo left a gap it could not fill (for example a price). Fill it in, or ask the owner.'],
    ['Not sent: send failed', 'The draft was not sent: the last try to send it failed. Check it and press Send again.'],
    ["Echo couldn't draft", 'Echo tried 3 times and stopped. Write the answer yourself in EmailBison.'],
    ['Client unknown', 'The reply matched no client. Answer it if you can and tell the owner which client it is.'],
  ] },
  { kind: 'good', title: 'Green = good news', line: 'A meeting is booked, or Send will book it.', tags: [
    ['Send books Wed 5:00 PM', 'They agreed a time: Send books it on the client\'s calendar.'],
  ] },
  { kind: 'client', title: 'Purple = client', line: 'Which client the reply is for.', tags: [
    ['Acme Roofing', 'The client. Tap the thread to see that client\'s AI replier rules.'],
  ] },
  { kind: 'wait', title: 'Blue = waiting', line: 'Time is passing, or something is working on it.', tags: [
    ['Waiting 25 min', 'Time since the prospect\'s last message (under 1 hour).'],
    ['No draft yet', 'The prospect wrote and Echo is still writing the draft.'],
    ['Sending…', 'Someone pressed Send (or Skip). It finishes within a minute.'],
    ['Follow-up scheduled Fri, Jan 2 (back from OOO)', 'Out of office or "check back later": no reply was sent. Echo writes one follow-up that day.'],
  ] },
  { kind: 'info', title: 'Grey = kind of reply', line: 'What the prospect wrote. Nothing to do because of it.', tags: [
    ['Interested', 'They want to hear more.'],
    ['Info request', 'They ask a question or for details.'],
    ['Meeting request', 'They ask for a call or agreed a time.'],
    ['Cost objection', 'They push back on price.'],
    ['Process objection', 'They push back on how it works or the timing.'],
    ['Not interested', 'They say no.'],
    ['Out of office', 'An away message. No reply; one follow-up after they are back.'],
    ['Follow up later', 'Not now: they asked us to check back. No reply; one follow-up on that date.'],
    ['Referred', 'They point you to someone else.'],
    ['Unsubscribe', 'They asked us to stop. Never answered.'],
    ['Follow-up 2 due', 'Our next follow-up email. The prospect has not answered yet.'],
    ['From outside the campaign', 'Someone who is not in the campaign wrote to the client.'],
    ['Replier note', 'A note the old AI replier left (for example "Reply held" or "Out of office"). Nothing failed: read it, then Send, edit or Skip.'],
  ] },
];
/** "What the tags mean": one tap opens it (inline, so it never covers the conversation). */
export function TagLegend({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={className}>
      <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="inline-flex min-h-10 items-center gap-1.5 rounded-lg px-1.5 text-sm font-medium text-accent-ink hover:underline">
        <span aria-hidden="true" className="grid h-5 w-5 place-items-center rounded-full border border-current text-[11px] font-bold">?</span>What the tags mean
        <Icon name="chevronDown" size={14} className={cx('transition', open && 'rotate-180')} />
      </button>
      {open && (
        <Card className="mt-2 p-4 sm:p-5 anim-in">
          <div className="space-y-4">
            {LEGEND.map((g) => (
              <section key={g.kind} aria-label={g.title}>
                <h3 className="text-sm font-semibold text-fg">{g.title}</h3>
                <p className="text-sm text-muted">{g.line}</p>
                <ul className="mt-1.5 space-y-2">
                  {g.tags.map(([t, line]) => <li key={t} className="text-sm leading-snug text-fg-2"><Tag kind={g.kind}>{t}</Tag><div className="mt-1">{line}</div></li>)}
                </ul>
              </section>
            ))}
          </div>
          <button onClick={() => setOpen(false)} className="mt-4 inline-flex min-h-10 items-center rounded-lg px-1.5 text-sm font-medium text-accent-ink hover:underline">Close</button>
        </Card>
      )}
    </div>
  );
}
/** Alex's categories (2026-11-28, like the Airtable Inbox tabs). */
export const CATEGORY_LABEL: Record<InboxCategory, string> = {
  meeting: 'Meeting requested', interested: 'Interested', new: 'New replies', followups: 'Follow-ups', won: 'Won', lost: 'Lost', unsorted: 'Unsorted',
};
/** Unsorted only when no client could be determined (a known client with no campaign is in its normal category). */
export function HomePill({ r }: { r: Pick<InboxRow, 'home'> }) {
  if (r.home !== 'no-client') return null;
  return <Tag kind="you" icon="folder">Client unknown</Tag>;
}
/** The one status tag of a thread, coloured by meaning (Draft ready = needs you, No draft yet / waiting = waiting …). */
const STATUS_KIND: Record<string, TagKind> = { approve: 'you', nodraft: 'wait', waiting: 'wait', booked: 'good', handed: 'info', closed: 'info' };
export function StatusTag({ tab }: { tab: InboxRow['tab'] }) {
  if (!tab) return null;
  return <Tag kind={STATUS_KIND[tab] ?? 'info'}>{STATUS_LABEL[tab]}</Tag>;
}

/** "What happened" and "What happens next", big and plain, at the top of every conversation. */
export function SummaryBox({ r, className }: { r: InboxRow; className?: string }) {
  return (
    <div className={cx('grid gap-3 rounded-2xl border border-line bg-sunken/60 p-4 sm:grid-cols-2 sm:gap-5 sm:p-5', className)}>
      <div className="min-w-0">
        <div className="text-xs font-semibold uppercase tracking-wide text-muted">What happened</div>
        <p className="mt-1 text-[17px] font-semibold leading-snug text-fg">{r.summary.said}</p>
      </div>
      <div className="min-w-0">
        <div className="text-xs font-semibold uppercase tracking-wide text-muted">What happens next</div>
        <p className="mt-1 text-[15px] leading-snug text-fg-2">{r.summary.next}</p>
        {r.echoNote && <p className="mt-1 text-sm text-muted">{r.echoNote}</p>}
      </div>
    </div>
  );
}

/** One line: the client's tone and rules (VA view), with the link to the settings. */
export function RulesLine({ s, owner }: { s?: AppliedSettings; owner: boolean }) {
  if (!s) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <Icon name="wrench" size={15} className="text-muted" />
      <span className="font-medium text-fg-2">{s.clientName ? `${s.clientName} rules:` : 'Rules:'}</span>
      <span className="min-w-0 text-fg-2">{s.rulesLine}</span>
      {s.clientId && <button onClick={() => openReplier(s.clientId)} className="inline-flex min-h-9 items-center rounded-lg px-1.5 text-sm font-medium text-accent-ink underline-offset-2 hover:underline">Edit</button>}
    </div>
  );
}

/** The conversation, oldest first; long ones open scrolled to the newest message. */
export function Conversation({ msgs, campaign, fromCopy, threadUrl, maxH = 'max-h-[min(72vh,960px)]', title = true }: { msgs: ThreadMsg[]; campaign: string; fromCopy: boolean; threadUrl: string; maxH?: string; title?: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  const seq = msgs.filter((m) => m.kind === 'sequence');
  useLayoutEffect(() => { const s = scroller.current; if (s) s.scrollTop = s.scrollHeight; }, [msgs]);
  const byOrder = seq.some((m) => m.stepFrom === 'order');
  return (
    <section aria-label="Conversation">
      {title && (
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><Icon name="history" size={16} className="text-muted" />Conversation · {plural(msgs.length, 'message')}</h2>
          <span className="text-xs text-muted">Oldest at the top · times in New York (ET)</span>
        </div>
      )}
      {msgs.length ? (
        <div ref={scroller} tabIndex={0} aria-label="Messages, scroll up for older ones" className={cx(maxH, 'space-y-4 overflow-y-auto overscroll-contain rounded-2xl border border-line bg-sunken/50 p-3 outline-none focus-visible:ring-4 focus-visible:ring-accent-soft sm:p-4')}>
          {msgs.map((m, i) => <Message key={i} m={m} />)}
        </div>
      ) : <Card className="text-sm text-muted">No messages saved on this thread. {threadUrl ? 'Open it in EmailBison for the full history.' : ''}</Card>}
      {(campaign || seq.length > 0) && (
        <p className="mt-2 text-xs text-muted">
          {campaign && <>Campaign: {campaign}. </>}
          {seq.length > 0 && (byOrder ? 'Email numbers follow the order they were sent (the campaign copy could not be matched).' : fromCopy ? 'Email numbers come from the campaign\'s step copy.' : '')}
        </p>
      )}
    </section>
  );
}

export function Message({ m }: { m: ThreadMsg }) {
  const [open, setOpen] = useState(false);
  const us = m.who === 'us';
  const label = m.kind === 'sequence' ? (m.step ? `Email ${m.step}` : 'Our cold email') : us ? 'Our reply' : m.who === 'them' ? 'Prospect' : 'Message';
  const who = m.name || m.email || (us ? 'Us' : 'Prospect');
  return (
    <article className={cx('rounded-2xl border px-4 py-3.5 shadow-card', us ? 'border-accent/25 bg-accent-soft/40 sm:ml-12' : 'border-line bg-surface sm:mr-12', !us && 'border-l-4 border-l-info', m.latest && 'ring-2 ring-info/40')}>
      <header className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line/70 pb-2">
        <Avatar name={who} size="sm" round />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-sm font-semibold text-fg">{who}</span>
            <Pill tone={m.kind === 'sequence' ? 'accent' : us ? 'plain' : 'info'}>{label}</Pill>
            {m.latest && <Pill tone="info">Latest</Pill>}
            {us && m.by && m.kind !== 'sequence' && <Pill tone={m.by === 'AI auto' ? 'info' : 'good'} icon={m.by === 'AI auto' ? 'sparkles' : 'user'}>Sent by {m.by}</Pill>}
          </div>
          {m.email && m.name && <div className="truncate text-xs text-muted">{m.email}</div>}
        </div>
        <time dateTime={m.at || undefined} className="tabular shrink-0 text-xs text-muted" title={m.kind === 'sequence' && m.at ? 'From the quoted header (its time zone is not given)' : undefined}>{m.at ? nyDateTime(m.at) : 'Time unknown'}</time>
      </header>
      {m.body && <div className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-fg">{m.body}</div>}
      {m.quoted && (
        <>
          <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="mt-2 inline-flex min-h-9 items-center gap-1 rounded-lg px-1 text-xs font-medium text-muted hover:text-fg">{open ? 'Hide earlier quoted text' : 'Show earlier quoted text'}<Icon name="chevronDown" size={13} className={cx('transition', open && 'rotate-180')} /></button>
          {open && <div className="mt-1 max-h-96 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-line-strong pl-3 text-sm leading-relaxed text-muted">{m.quoted.replace(/^(?:[ \t]*[│>][ \t]?)+/gm, '').replace(/\n{3,}/g, '\n\n')}</div>}
        </>
      )}
    </article>
  );
}

/** A labelled row of the side cards. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 py-2.5 sm:grid-cols-[9.5rem_1fr] sm:gap-3">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-sm text-fg [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** Who, where from and what record: client, our inbox, campaign, lead. */
export function DetailsCard({ t }: { t: InboxThread }) {
  const r = t.row;
  return (
    <Card className="p-4 sm:p-5">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold"><Icon name="list" size={16} className="text-muted" />Details</h2>
      <dl className="divide-y divide-line">
        <Row label="Client">{r.client}{!r.clientActive && <span className="text-muted"> (not active)</span>}{r.home === 'no-client' && <span className="text-warn"> · no client matched: tell the owner where it belongs</span>}</Row>
        <Row label="From our inbox">{t.ourInbox ? <>{t.ourInbox.name && t.ourInbox.name !== t.ourInbox.email ? `${t.ourInbox.name} · ` : ''}{t.ourInbox.email}</> : <span className="text-muted">Not in the saved history</span>}</Row>
        <Row label="Campaign">{t.campaign || <span className="text-warn">No campaign (needs a home)</span>}</Row>
        <Row label="Prospect">{r.prospect}{r.email && <span className="text-muted"> · {r.email}</span>}</Row>
        {r.company && <Row label="Company">{r.company}</Row>}
        {t.subject && <Row label="Subject">“{t.subject}”</Row>}
        <Row label="Status">{STATUS_LABEL[r.tab ?? ''] ?? 'Unknown'}{t.lead?.lastSentBy && <span className="text-muted"> · last email by {t.lead.lastSentBy === 'Dulcy' ? 'us' : 'the prospect'}</span>}</Row>
        {(t.lead?.status || t.lead?.stage) && <Row label="Lead">{[t.lead?.status, t.lead?.stage].filter(Boolean).join(' · ')}{t.lead?.dnc && <span className="text-bad"> · Do not contact</span>}</Row>}
        <Row label="Latest message">{r.at ? `${nyDateTime(r.at)} (${timeAgo(r.at)})` : 'Unknown'}</Row>
        {r.tab === 'waiting' && <Row label="Next follow-up">{t.dueAt ? nyDateTime(t.dueAt) : 'Not set'}</Row>}
      </dl>
    </Card>
  );
}

const MODE_TONE: Record<ReplierMode['mode'], 'plain' | 'good' | 'warn' | 'info' | 'accent'> = { off: 'plain', 'draft-only': 'warn', approval: 'good', auto: 'info' };
/** The client's AI replier settings that applied to this reply, with the link to edit them. */
export function SettingsCard({ s, owner }: { s?: AppliedSettings; owner: boolean }) {
  if (!s) return null;
  const m = s.mode;
  return (
    <Card className="p-4 sm:p-5">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold"><Icon name="wrench" size={16} className="text-muted" />AI replier settings that applied</h2>
        {m && <Pill tone={MODE_TONE[m.mode]}>{m.label}</Pill>}
      </div>
      {m && <p className="mt-1 text-sm text-fg-2">{m.why}</p>}
      {!s.found ? <p className="mt-2 text-sm text-muted">No settings row for this client: Echo uses the default rules.</p> : (
        <dl className="mt-1 divide-y divide-line">
          <Row label="Send mode">{s.defaultMode || 'Approval Required'}{s.maxAuto !== null && s.defaultMode !== 'Approval Required' ? ` (max ${s.maxAuto} automatic a thread)` : ''}</Row>
          <Row label="Confidence">{s.echoConfidence !== null ? <>Echo was <b className="tabular">{s.echoConfidence}%</b> sure</> : 'Not recorded'}{s.minConfidence !== null && <span className="text-muted"> · sends by itself only at {s.minConfidence}%+ (and only in an auto mode)</span>}</Row>
          <Row label="Always a person">{s.alwaysReview.length ? s.alwaysReview.join(', ') : 'None'}{s.thisTypeAlwaysReview && <span className="font-medium text-warn"> · this reply's type is one of them</span>}</Row>
          <Row label="Tone · length">{[s.tone || 'Tone not set', s.length || 'Length not set'].join(' · ')}</Row>
          {s.officeHours && <Row label="Office hours">{s.officeHours}</Row>}
          <Row label="Calendar">{s.calendar}</Row>
          {s.why && <Row label="This draft">{s.auto ? 'Set to send by itself: ' : 'Waits for a person: '}{s.why}</Row>}
        </dl>
      )}
      {m?.lines?.length ? <p className="mt-2 text-xs text-muted">{m.lines.join(' ')}</p> : null}
      {s.clientId && <Button icon="wrench" onClick={() => openReplier(s.clientId)} className="mt-3 min-h-10 px-3 text-sm">{`Edit ${s.clientName || 'client'} settings`}</Button>}
    </Card>
  );
}

const HOW: Record<DraftVersion['how'], string> = { echo: "Echo's draft", rewrite: 'Echo rewrote it', edited: 'Edited and sent', sent: 'Sent', now: "Echo's draft" };
/** Every version of the draft and who changed what (newest first), each with the changes vs the one before. */
export function HistoryCard({ versions }: { versions: DraftVersion[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const [diffOf, setDiffOf] = useState<number | null>(null);
  if (!versions.length) return null;
  const list = [...versions].reverse();
  return (
    <Card className="p-4 sm:p-5">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><Icon name="layers" size={16} className="text-muted" />Draft versions · {versions.length}</h2>
      <ol className="space-y-2">
        {list.map((v) => {
          const prev = versions.find((x) => x.n === v.n - 1);
          const isOpen = open === v.n;
          return (
            <li key={v.n} className="rounded-xl border border-line bg-surface">
              <button onClick={() => setOpen(isOpen ? null : v.n)} aria-expanded={isOpen} className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm">
                <span className="tabular grid h-6 w-6 shrink-0 place-items-center rounded-full bg-sunken text-xs font-semibold text-fg-2">{v.n}</span>
                <span className="min-w-0 flex-1"><span className="font-medium text-fg">{HOW[v.how]}</span><span className="text-muted"> · {v.who}{v.at ? ` · ${nyDateTime(v.at)}` : v.how === 'now' ? ' · written before versions were kept' : ''}</span>{v.ask && <span className="block truncate text-xs text-muted">Asked: “{v.ask}”</span>}</span>
                <Icon name="chevronDown" size={14} className={cx('shrink-0 text-faint transition', isOpen && 'rotate-180')} />
              </button>
              {isOpen && (
                <div className="border-t border-line px-3 py-3">
                  {prev && diffOf === v.n ? <Diff before={prev.text} after={v.text} /> : <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-fg">{v.text}</div>}
                  {prev && (
                    <button onClick={() => setDiffOf(diffOf === v.n ? null : v.n)} className="mt-2 inline-flex min-h-9 items-center gap-1 rounded-lg px-1 text-xs font-medium text-accent-ink hover:underline">
                      {diffOf === v.n ? 'Show the text' : `Show what changed from version ${prev.n}`}
                    </button>
                  )}
                  {prev && diffOf === v.n && <p className="mt-1 text-xs text-muted">Green = added, red = removed.</p>}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </Card>
  );
}

/** Word changes, green added / red struck through. */
export function Diff({ before, after, className }: { before: string; after: string; className?: string }) {
  const parts = diffWords(before, after);
  return (
    <div className={cx('whitespace-pre-wrap break-words text-sm leading-relaxed text-fg', className)}>
      {parts.map((p, i) => p.kind === 'same' ? <span key={i}>{p.text}</span>
        : p.kind === 'add' ? <ins key={i} className="rounded bg-good-soft px-0.5 text-good no-underline">{p.text}</ins>
          : <del key={i} className="rounded bg-bad-soft px-0.5 text-bad">{p.text}</del>)}
    </div>
  );
}

const TRAIL_ICON: Record<TrailItem['tone'], string> = { echo: 'sparkles', person: 'user', sent: 'send', skip: 'x', fail: 'alert', plain: 'clock' };
/** What happened to this reply, oldest first: Echo's drafts, approvals, rewrites, sends and skips. */
export function TrailCard({ trail }: { trail: TrailItem[] }) {
  if (!trail.length) return null;
  return (
    <Card className="p-4 sm:p-5">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><Icon name="activity" size={16} className="text-muted" />What happened, step by step</h2>
      <ol className="space-y-0">
        {trail.map((x, i) => (
          <li key={i} className="flex gap-3 py-2">
            <span className={cx('mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full', x.tone === 'fail' ? 'bg-bad-soft text-bad' : x.tone === 'sent' ? 'bg-good-soft text-good' : x.tone === 'echo' ? 'bg-info-soft text-info' : 'bg-sunken text-fg-2')}><Icon name={TRAIL_ICON[x.tone]} size={14} /></span>
            <div className="min-w-0 text-sm"><div className="text-fg"><span className="font-medium">{x.who}</span> · {x.what}</div><div className="tabular text-xs text-muted">{nyDateTime(x.at)}</div></div>
          </li>
        ))}
      </ol>
    </Card>
  );
}
