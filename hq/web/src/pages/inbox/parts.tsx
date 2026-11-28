// Inbox redevelopment (2026-11-28): the pieces both Inbox views show (the VA queue and the full
// thread page): the plain-English summary, the conversation (Email 1 / 2 / 3, who sent, New York
// times), the client's AI replier settings that applied, the draft history and the approval trail.
// Everything is rendered as escaped text.
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { AppliedSettings, DraftVersion, InboxCategory, InboxRow, InboxThread, ReplierMode, ThreadMsg, TrailItem } from '../../api';
import { nyDateTime } from '../../dates';
import { Avatar, Button, Card, cx, go, Icon, Pill, timeAgo } from '../../ui';
import { diffWords } from './draftTools';

export const INBOX_FACE = 'Echo';
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Status names in plain English (one per thread; the counts add up). */
export const STATUS_LABEL: Record<string, string> = {
  approve: 'Draft ready', nodraft: 'No draft yet', waiting: 'Waiting on prospect', booked: 'Meeting booked', handed: 'Handed to client', closed: 'Closed',
};
const PRIORITY_TONE: Record<number, 'accent' | 'info' | 'warn' | 'plain'> = { 1: 'accent', 2: 'info', 3: 'warn', 4: 'plain' };
export function PriorityPill({ r }: { r: Pick<InboxRow, 'priority' | 'priorityLabel'> }) {
  return <Pill tone={PRIORITY_TONE[r.priority] ?? 'plain'} icon={r.priority === 1 ? 'star' : undefined}>{r.priorityLabel}</Pill>;
}
/** Alex's categories (2026-11-28, like the Airtable Inbox tabs). */
export const CATEGORY_LABEL: Record<InboxCategory, string> = {
  meeting: 'Meeting requested', interested: 'Interested', new: 'New replies', followups: 'Follow-ups', won: 'Won', lost: 'Lost', unsorted: 'Unsorted',
};
/** Unsorted only when no client could be determined (a known client with no campaign is in its normal category). */
export function HomePill({ r }: { r: Pick<InboxRow, 'home'> }) {
  if (r.home !== 'no-client') return null;
  return <Pill tone="warn" icon="folder">Unsorted: no client</Pill>;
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
      {s.clientId && <button onClick={() => go(`clients/${s.clientId}/replier`)} className="inline-flex min-h-9 items-center rounded-lg px-1.5 text-sm font-medium text-accent-ink underline-offset-2 hover:underline">{owner ? 'Edit' : 'See all'}</button>}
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
        <Row label="Client">{r.client}{!r.clientActive && <span className="text-muted"> (not active)</span>}{r.home === 'no-client' && <span className="text-warn"> · no client matched: tell Alex where it belongs</span>}</Row>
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
      {s.clientId && <Button icon="wrench" onClick={() => go(`clients/${s.clientId}/replier`)} className="mt-3 min-h-10 px-3 text-sm">{owner ? `Edit ${s.clientName || 'client'} settings` : 'See all settings'}</Button>}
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
