// The period picker (Alex, 2026-11-30): "Last 30 days vs the 30 days before" stays the default; the client can
// choose other comparisons. The server does the date math and reads the numbers (engine portalPeriods.ts).
// The default asks nothing new: the page keeps the numbers it already has.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { cx, ErrorBox, Icon, Skeleton } from '../ui';
import { inputCls, num } from './kit';
import type { PeriodAnswer, PeriodPreset } from './types';

// Round 2 (Alex: "the dropdown is a little weird"): short labels on a small pill; the numbers below say what they are
// compared with.
export const PRESETS: { key: PeriodPreset; label: string }[] = [
  { key: 'last30', label: 'Last 30 days' },
  { key: 'last7', label: 'Last 7 days' },
  { key: 'last90', label: 'Last 90 days' },
  { key: 'this-month', label: 'This month' },
  { key: 'this-quarter', label: 'This quarter' },
  { key: 'quarter', label: 'Quarter vs quarter' },
  { key: 'half', label: 'Half vs half' },
  { key: 'this-year', label: 'This year' },
  { key: 'custom', label: 'Custom dates' },
];
export interface PeriodChoice { p: PeriodPreset; y?: string; q?: string; y2?: string; q2?: string; from?: string; to?: string; from2?: string; to2?: string; vs?: boolean }
export const DEFAULT_PERIOD: PeriodChoice = { p: 'last30' };
const isDay = (x?: string) => !!x && /^\d{4}-\d{2}-\d{2}$/.test(x);
/** The query for a choice, or null while it is not complete (custom dates still being typed). */
export function periodQuery(c: PeriodChoice, ch: 'email' | 'linkedin' | 'ai'): string | null {
  const q = new URLSearchParams({ ch, p: c.p });
  if (c.p === 'quarter') { for (const k of ['y', 'q', 'y2', 'q2'] as const) if (c[k]) q.set(k, c[k]!); }
  if (c.p === 'half' && c.y) q.set('y', c.y);
  if (c.p === 'custom') {
    if (!isDay(c.from) || !isDay(c.to)) return null;
    q.set('from', c.from!); q.set('to', c.to!);
    if (c.vs) { if (!isDay(c.from2) || !isDay(c.to2)) return null; q.set('from2', c.from2!); q.set('to2', c.to2!); }
  }
  return q.toString();
}

const selCls = 'min-h-11 rounded-xl border border-line-strong bg-surface px-3 text-[15px] text-fg';
/** Round 2: the period as a small pill (a native select: the phone's own picker), sized to its text. */
export function PeriodPill({ value, onChange }: { value: PeriodChoice; onChange: (c: PeriodChoice) => void }) {
  return (
    <label className="relative inline-flex min-h-9 shrink-0 items-center rounded-full border border-line-strong bg-surface whitespace-nowrap pl-2.5 pr-1.5 text-sm sm:pl-3 sm:pr-2 font-medium text-fg-2 shadow-card hover:bg-hover focus-within:ring-4 focus-within:ring-accent-soft">
      <Icon name="calendar" size={15} className="mr-1.5 hidden shrink-0 text-muted min-[400px]:block" />
      <span aria-hidden="true">{PRESETS.find((x) => x.key === value.p)?.label}</span>
      <Icon name="chevronDown" size={15} className="ml-1 shrink-0 text-muted" />
      <select aria-label="Compare" className="absolute inset-0 h-full w-full cursor-pointer appearance-none opacity-0" value={value.p} onChange={(e) => onChange({ p: e.target.value as PeriodPreset })}>
        {PRESETS.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
      </select>
    </label>
  );
}
/** The extra fields a choice needs (quarters, a year, custom dates), under the pill row. */
export function PeriodExtra({ value, onChange }: { value: PeriodChoice; onChange: (c: PeriodChoice) => void }) {
  if (!['quarter', 'half', 'custom'].includes(value.p)) return null;
  return <div className="mt-3"><PeriodFields value={value} onChange={onChange} /></div>;
}
/** The picker: the pill, and the extra fields a choice needs (the channel pages' Compare card). */
export function PeriodPicker({ value, onChange }: { value: PeriodChoice; onChange: (c: PeriodChoice) => void }) {
  return <div className="flex flex-col gap-2"><div><PeriodPill value={value} onChange={onChange} /></div><PeriodFields value={value} onChange={onChange} /></div>;
}
function PeriodFields({ value, onChange }: { value: PeriodChoice; onChange: (c: PeriodChoice) => void }) {
  const y = new Date().getFullYear();
  const years = Array.from({ length: 4 }, (_, i) => String(y - i));
  const set = (patch: Partial<PeriodChoice>) => onChange({ ...value, ...patch });
  return (
    <div className="flex flex-col gap-2">
      {value.p === 'quarter' && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <select aria-label="Quarter" className={selCls} value={value.q ?? ''} onChange={(e) => set({ q: e.target.value })}><option value="">This quarter</option>{[1, 2, 3, 4].map((n) => <option key={n} value={n}>Q{n}</option>)}</select>
          <select aria-label="Year" className={selCls} value={value.y ?? ''} onChange={(e) => set({ y: e.target.value })}><option value="">{y}</option>{years.slice(1).map((x) => <option key={x} value={x}>{x}</option>)}</select>
          <span>vs</span>
          <select aria-label="Compare with quarter" className={selCls} value={value.q2 ?? ''} onChange={(e) => set({ q2: e.target.value })}><option value="">The quarter before</option>{[1, 2, 3, 4].map((n) => <option key={n} value={n}>Q{n}</option>)}</select>
          {value.q2 && <select aria-label="Compare with year" className={selCls} value={value.y2 ?? ''} onChange={(e) => set({ y2: e.target.value })}><option value="">Year</option>{years.map((x) => <option key={x} value={x}>{x}</option>)}</select>}
        </div>
      )}
      {value.p === 'half' && (
        <select aria-label="Year" className={cx(selCls, 'self-start')} value={value.y ?? ''} onChange={(e) => set({ y: e.target.value })}><option value="">{y}</option>{years.slice(1).map((x) => <option key={x} value={x}>{x}</option>)}</select>
      )}
      {value.p === 'custom' && (
        <div className="grid gap-2 sm:grid-cols-2">
          <Dates label="From" a={value.from} b={value.to} onChange={(from, to) => set({ from, to })} />
          <label className="flex min-h-11 items-center gap-2 text-sm text-fg-2">
            <input type="checkbox" checked={!!value.vs} onChange={(e) => set({ vs: e.target.checked })} className="h-5 w-5 accent-[var(--accent)]" />
            Compare with other dates (else: the same number of days before)
          </label>
          {value.vs && <Dates label="Compare with" a={value.from2} b={value.to2} onChange={(from2, to2) => set({ from2, to2 })} />}
        </div>
      )}
    </div>
  );
}
function Dates({ label, a, b, onChange }: { label: string; a?: string; b?: string; onChange: (a: string, b: string) => void }) {
  return (
    <fieldset className="grid grid-cols-2 gap-2 sm:col-span-2">
      <legend className="mb-1 text-xs font-medium text-muted">{label}</legend>
      <input type="date" aria-label={`${label}: start`} className={cx(inputCls, 'mt-0')} value={a ?? ''} onChange={(e) => onChange(e.target.value, b ?? '')} />
      <input type="date" aria-label={`${label}: end`} className={cx(inputCls, 'mt-0')} value={b ?? ''} onChange={(e) => onChange(a ?? '', e.target.value)} />
    </fieldset>
  );
}

/** The numbers for a non-default choice (null = the default: the caller shows what it has). */
export function usePeriod(choice: PeriodChoice, ch: 'email' | 'linkedin' | 'ai') {
  const [d, setD] = useState<PeriodAnswer | null>(null);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const q = choice.p === 'last30' ? null : periodQuery(choice, ch);
  useEffect(() => {
    const n = ++seq.current;
    setD(null); setError('');
    if (!q) return;
    api<PeriodAnswer>(`/portal/period?${q}`).then((x) => { if (n === seq.current) setD(x); }).catch((e) => { if (n === seq.current) setError((e as Error).message); });
  }, [q]);
  return { d, error, waiting: !!q && !d && !error, incomplete: choice.p !== 'last30' && !q };
}

/** "Up from 12" / "Down from 12" / "Same as before (12)"; nothing when either side is UNKNOWN. */
export function Change({ now, before }: { now: number | null; before: number | null }) {
  if (now === null || before === null) return null;
  if (now === before) return <div className="mt-0.5 text-xs text-muted">Same as before ({num(before)})</div>;
  const up = now > before;
  return (
    <div className={cx('mt-0.5 flex items-center gap-1 text-xs', up ? 'text-good' : 'text-muted')}>
      <Icon name={up ? 'trendUp' : 'trendDown'} size={13} strokeWidth={2.2} />{up ? 'Up' : 'Down'} from {num(before)}
    </div>
  );
}
/** Number tiles for a period answer. */
export function PeriodNumbers({ a, rows }: { a: PeriodAnswer; rows: [string, string][] }) {
  return (
    <>
      <div className="mb-2 text-sm text-muted"><span className="font-semibold text-fg-2">{a.cur.label}</span> · compared with {a.prev.label}</div>
      <div className={cx('grid gap-2.5', rows.length === 3 ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-4')}>
        {rows.map(([k, label]) => {
          const v = a.now?.[k] ?? null; const b = a.before?.[k] ?? null;
          return (
            <div key={k} className="min-w-0 rounded-xl border border-line bg-surface/80 px-3 py-3 sm:px-4">
              <div className={cx('tabular text-[30px] font-bold leading-none tracking-tight sm:text-[34px]', k === 'booked' ? 'text-accent-ink' : 'text-fg', v === null && 'text-[20px] text-muted sm:text-[22px]')}>{v === null ? 'UNKNOWN' : num(v)}</div>
              <div className="mt-1.5 text-sm font-medium text-fg-2">{label}</div>
              <Change now={v} before={b} />
            </div>
          );
        })}
      </div>
      {a.notes.map((n) => <p key={n} className="mt-2 text-xs text-muted">{n}</p>)}
    </>
  );
}
/** Number tiles from plain numbers (the default "Last 30 days vs the 30 days before" from the rows the page has). */
export function PlainNumbers({ label, now, before, rows }: { label: string; now: Record<string, number>; before: Record<string, number> | null; rows: [string, string][] }) {
  return <PeriodNumbers a={{ channel: 'email', preset: 'last30', cur: { from: '', to: '', label }, prev: { from: '', to: '', label: before ? 'the 30 days before' : 'nothing before yet' }, available: true, now, before, notes: [] }} rows={rows} />;
}

/**
 * The "Compare periods" card on the Email / LinkedIn / AI caller pages (round 1): the same picker as Home. dflt = what
 * the default choice shows (the page's own Last 30 days numbers).
 */
export function ComparePanel({ ch, rows, dflt }: { ch: 'email' | 'linkedin' | 'ai'; rows: [string, string][]; dflt: ReactNode }) {
  const [c, setC] = useState<PeriodChoice>(DEFAULT_PERIOD);
  const st = usePeriod(c, ch);
  return (
    <section aria-label="Compare periods" className="rounded-2xl border border-line bg-surface p-4 shadow-card sm:p-5">
      <div className="mb-3 text-sm font-semibold text-fg">Compare periods</div>
      <PeriodPicker value={c} onChange={setC} />
      <div className="mt-4">{c.p === 'last30' ? dflt : <PeriodBody state={st} rows={rows} fallback={null} />}</div>
    </section>
  );
}

/** What a non-default choice shows: the numbers, a placeholder while they load, or why there are none. */
export function PeriodBody({ state, rows, fallback }: { state: ReturnType<typeof usePeriod>; rows: [string, string][]; fallback: ReactNode }) {
  if (state.error) return <ErrorBox error={state.error} />;
  if (state.incomplete) return <p className="text-sm text-muted">Pick the dates to compare.</p>;
  if (state.waiting) return <div role="status" aria-label="Loading" className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">{rows.map(([k]) => <Skeleton key={k} className="h-[84px] rounded-xl" />)}</div>;
  if (!state.d) return <>{fallback}</>;
  if (!state.d.available) return <>{state.d.notes.map((n) => <p key={n} className="mb-3 rounded-xl bg-sunken px-3 py-2 text-sm text-fg-2">{n}</p>)}{fallback}</>;
  return <PeriodNumbers a={state.d} rows={rows} />;
}
