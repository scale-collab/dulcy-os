// Atlas's client report, drawn in color (Alex 2026-12-10: "make it visually pleasing like … campaigns, the colors and
// the text … I just want to be able to look at it and know what I need to do"). Reads hq_reports.data from
// engine/src/agents/atlasDaily.ts clientReportData: the to-do first, then one card per client, red first.
import { useState } from 'react';
import { Avatar, Card, cx, go, Icon, Pill, StatusDot } from '../ui';

type ItemTone = 'bad' | 'warn' | 'good' | 'plain' | 'early' | 'done' | 'ready' | 'failed' | 'building';
interface Item { tone: ItemTone; tag: string; name: string; detail: string; n: number; sub?: string; id?: string }
interface ClientView { client: string; light: 'red' | 'amber' | 'green'; focus: string; sending: number; finishing: number; full: { ok: boolean | null; text: string }; live: Item[]; next: Item[]; thoughts?: string[];
  capacity?: { ok: boolean | null; text: string; why: string; due: string }; stats?: string }
export interface ClientReportData { v: number; todo: { client: string; light: ClientView['light']; focus: string }[]; clients: ClientView[]; extra: string[] }

export const isClientReportData = (d: any): d is ClientReportData => !!d && d.v === 1 && Array.isArray(d.clients);

const DOT = { red: 'bad', amber: 'warn', green: 'good' } as const;
const LIGHT_WORD = { red: 'Needs you', amber: 'Watch', green: 'On track' } as const;
const PILL: Record<ItemTone, 'bad' | 'warn' | 'good' | 'plain' | 'info' | 'accent'> = {
  bad: 'bad', warn: 'warn', good: 'good', plain: 'plain', early: 'plain', done: 'info', ready: 'good', failed: 'bad', building: 'info',
};
const BAR = { red: 'border-l-dot-bad', amber: 'border-l-dot-warn', green: 'border-l-dot-good' } as const;

/** One campaign: its tag, the name (audience · offer), the targeting in small print, then the numbers or where it is. Tap = open it (2026-12-10). */
function Row({ it }: { it: Item }) {
  const body = (
    <>
      <span className="shrink-0 pt-0.5 sm:w-[118px]"><Pill tone={PILL[it.tone]}>{it.tag}</Pill></span>
      <span className="min-w-0 flex-1 max-sm:w-full">
        <span className="font-medium text-fg">{it.name}</span>
        {it.n > 1 && <span className="ml-1.5 text-xs font-semibold text-muted">×{it.n}</span>}
        {it.sub && <span className="block text-xs text-faint">{it.sub}</span>}
        {it.detail && <span className="mt-0.5 block text-sm text-fg-2">{it.detail}</span>}
      </span>
      {it.id && <Icon name="chevronRight" size={15} className="mt-1 shrink-0 text-faint max-sm:hidden" />}
    </>
  );
  return (
    <li>
      {it.id
        ? <button type="button" onClick={() => go(`campaigns/${it.id}`)} className="-mx-2 flex w-[calc(100%+1rem)] items-start gap-3 rounded-lg px-2 py-2 text-left hover:bg-hover max-sm:flex-col max-sm:gap-1">{body}</button>
        : <div className="flex items-start gap-3 py-2 max-sm:flex-col max-sm:gap-1">{body}</div>}
    </li>
  );
}

function Group({ title, items }: { title: string; items: Item[] }) {
  if (!items.length) return null;
  return (
    <div className="mt-4">
      <div className="text-xs font-semibold uppercase tracking-wide text-muted">{title}</div>
      <ul className="mt-1 divide-y divide-line">{items.map((it, i) => <Row key={i} it={it} />)}</ul>
    </div>
  );
}

/**
 * One client (Alex 2026-12-10, round 6): first "are we sending at full capacity, and if not why", then the client's
 * numbers and Atlas's thoughts, then what is sending and what is being worked on. A client on track is one line
 * (tap to open): "okay doesn't really need to pop up here".
 */
function ClientCard({ c, n }: { c: ClientView; n: number }) {
  const [open, setOpen] = useState(c.light !== 'green');
  const cap = c.capacity;
  const head = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <StatusDot tone={DOT[c.light]} className="h-2.5 w-2.5" />
      <div className="text-[17px] font-bold leading-tight">{c.client}</div>
      {n > 0 && <span title="Its line in Do first" className={cx('tabular grid h-5 w-5 place-items-center rounded-full text-[11px] font-bold text-white', c.light === 'red' ? 'bg-dot-bad' : c.light === 'amber' ? 'bg-dot-warn' : 'bg-dot-good')}>{n}</span>}
      <span className="text-xs font-semibold text-muted">{LIGHT_WORD[c.light]}</span>
      {!open && <span className="ml-auto flex items-center gap-1 text-sm text-fg-2">{cap?.text ?? c.full.text}<Icon name="chevronDown" size={15} className="text-faint" /></span>}
    </div>
  );
  if (!open) return <button type="button" onClick={() => setOpen(true)} className={cx('w-full rounded-2xl border border-l-4 border-line bg-surface px-5 py-3.5 text-left shadow-card hover:bg-hover', BAR[c.light])}>{head}</button>;
  return (
    <Card className={cx('border-l-4', BAR[c.light])}>
      {head}
      {/* 1. Full capacity? (yes / no and why) */}
      {cap ? (
        <div className={cx('mt-3 flex items-start gap-2.5 rounded-lg px-3 py-2.5', cap.ok === false ? 'bg-bad-soft/60' : cap.ok ? 'bg-good-soft/60' : 'bg-sunken/60')}>
          <Icon name={cap.ok === false ? 'alert' : cap.ok ? 'check' : 'clock'} size={16} className={cx('mt-0.5 shrink-0', cap.ok === false ? 'text-bad' : cap.ok ? 'text-good' : 'text-muted')} />
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold text-fg">{cap.ok ? 'Full capacity' : cap.ok === false ? 'Not at full capacity' : 'Capacity UNKNOWN'}<span className="font-normal text-fg-2"> · {cap.text}</span></div>
            {cap.why && <div className="text-sm text-fg-2">Why: {cap.why}</div>}
          </div>
          {cap.due && <span className="shrink-0"><Pill tone="info">Next due {cap.due}</Pill></span>}
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <Pill tone={c.full.ok === true ? 'good' : c.full.ok === false ? 'warn' : 'plain'}>{c.full.text}</Pill>
        </div>
      )}
      {/* 2. The client's numbers and what Atlas thinks */}
      {c.stats && <div className="mt-3 text-sm text-fg-2"><span className="font-semibold text-fg">Live campaigns:</span> {c.stats}</div>}
      {!!c.thoughts?.length && (
        <div className="mt-3 rounded-lg bg-sunken/60 px-3 py-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted"><Avatar name="Atlas" size="xs" round />Atlas thinks</div>
          <ul className="mt-1.5 space-y-1">{c.thoughts.map((t, i) => <li key={i} className="flex gap-2 text-sm leading-snug text-fg-2"><span className="text-faint">•</span><span className="min-w-0">{t}</span></li>)}</ul>
        </div>
      )}
      {/* 3. What is sending, what is being worked on */}
      <Group title={cap ? 'Sending' : 'Live'} items={c.live} />
      <Group title={cap ? 'Being worked on' : 'Next up'} items={c.next} />
      {!c.live.length && !c.next.length && <div className="mt-3 text-sm text-muted">Nothing sending and nothing being worked on.</div>}
      {c.light === 'green' && <button type="button" onClick={() => setOpen(false)} className="mt-3 text-xs font-semibold text-muted hover:text-fg">Close</button>}
    </Card>
  );
}

export function ClientReportView({ d }: { d: ClientReportData }) {
  return (
    <div className="space-y-4">
      <Card>
        <div className="font-semibold">Do first for clients</div>
        {!d.todo.length
          ? <div className="mt-2 flex items-center gap-2 text-[15px] text-good"><Icon name="check" size={16} />Nothing urgent: every client is sending at full volume and on pace.</div>
          : (
            <ol className="mt-3 space-y-2.5">
              {d.todo.map((t, i) => (
                <li key={i} className="flex items-start gap-3 text-[15px] leading-snug">
                  <span className={cx('tabular mt-px grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-bold text-white',
                    t.light === 'red' ? 'bg-dot-bad' : t.light === 'amber' ? 'bg-dot-warn' : 'bg-dot-good')}>{i + 1}</span>
                  <span className="min-w-0"><span className="font-semibold text-fg">{t.client}:</span> <span className="text-fg-2">{t.focus}</span></span>
                </li>
              ))}
            </ol>
          )}
      </Card>
      {d.clients.map((c) => <ClientCard key={c.client} c={c} n={d.todo.findIndex((t) => t.client === c.client) + 1} />)}
      {d.extra.length > 0 && (
        <Card>
          <div className="flex items-center gap-2 font-semibold"><Pill tone="warn">Check in Airtable</Pill></div>
          <ul className="mt-2 space-y-1.5">{d.extra.map((x, i) => <li key={i} className="text-sm text-fg-2">{x}</li>)}</ul>
        </Card>
      )}
    </div>
  );
}
