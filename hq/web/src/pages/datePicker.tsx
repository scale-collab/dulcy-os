// The To-do's date button and mini calendar (Alex 2026-11-30: "make the date label clickable: it opens a mini calendar to
// jump to any date; it must work well on phone too"). Computer: a small month card under the button. Phone: a sheet from
// the bottom with big day cells (44 px). Days outside min..max (the server reads 60 days back and ahead) are off.
// Keys: arrows move a day / a week, Enter picks, Escape closes. Dates are YYYY-MM-DD (New York days).
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cx, Icon } from '../ui';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEK = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const add = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const monthOf = (ymd: string) => ymd.slice(0, 7);
const addMonth = (ym: string, n: number) => { const d = new Date(`${ym}-15T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
/** The 6 × 7 days shown for a month (Sunday first), as YYYY-MM-DD. Pure. */
export function monthGrid(ym: string): string[] {
  const first = `${ym}-01`;
  const start = add(first, -new Date(`${first}T12:00:00Z`).getUTCDay());
  return Array.from({ length: 42 }, (_, i) => add(start, i));
}
/** "Tuesday 12/1/2026" for screen readers (slashes, never a weekday next to a month name: RULES 2026-11-27). */
const longLabel = (ymd: string) => `${new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })} ${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}/${ymd.slice(0, 4)}`;
const isPhone = () => typeof window !== 'undefined' && !window.matchMedia?.('(min-width: 640px)').matches;

export function DatePicker({ value, today, min, max, onPick, label }: { value: string; today: string; min: string; max: string; onPick: (ymd: string) => void; label: string }) {
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const toggle = () => { setPhone(isPhone()); setOpen((o) => !o); };
  const close = (refocus = true) => { setOpen(false); if (refocus) btn.current?.focus(); };
  const pick = (ymd: string) => { close(false); if (ymd !== value) onPick(ymd); };
  const panel = open && <Calendar value={value} today={today} min={min} max={max} onPick={pick} onClose={close} phone={phone} anchor={btn} />;
  return (
    <span className="relative inline-flex">
      <button ref={btn} type="button" onClick={toggle} aria-haspopup="dialog" aria-expanded={open} aria-label={`${label}: pick a date`} title="Pick a date"
        className={cx('inline-flex min-h-9 items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3 py-1 font-semibold text-fg shadow-card transition hover:bg-hover', open && 'bg-hover')}>
        <Icon name="calendar" size={15} className="text-muted" />{label}<Icon name="chevronDown" size={14} className={cx('text-muted transition', open && 'rotate-180')} />
      </button>
      {panel && (phone ? createPortal(panel, document.body) : panel)}
    </span>
  );
}

function Calendar({ value, today, min, max, onPick, onClose, phone, anchor }: {
  value: string; today: string; min: string; max: string; onPick: (ymd: string) => void; onClose: (refocus?: boolean) => void; phone: boolean;
  anchor: React.RefObject<HTMLButtonElement | null>;
}) {
  const [ym, setYm] = useState(monthOf(value));
  const [focus, setFocus] = useState(value);
  const box = useRef<HTMLDivElement>(null);
  const ok = (d: string) => d >= min && d <= max;
  useEffect(() => { box.current?.querySelector<HTMLButtonElement>(`[data-day="${focus}"]`)?.focus(); }, [focus, ym]);
  useEffect(() => {
    const away = (e: PointerEvent) => { const t = e.target as Node; if (!box.current?.contains(t) && !anchor.current?.contains(t)) onClose(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } };
    document.addEventListener('pointerdown', away); window.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', away); window.removeEventListener('keydown', key); };
  }, [onClose, anchor]);
  const move = (n: number) => { const d = add(focus, n); if (!ok(d)) return; setFocus(d); if (monthOf(d) !== ym) setYm(monthOf(d)); };
  const onKey = (e: React.KeyboardEvent) => {
    const step = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[e.key];
    if (step) { e.preventDefault(); move(step); }
  };
  const days = monthGrid(ym);
  const [y, m] = ym.split('-').map(Number);
  const canBack = addMonth(ym, -1) >= monthOf(min), canNext = addMonth(ym, 1) <= monthOf(max);
  const cell = phone ? 'h-11 text-[16px]' : 'h-9 text-sm';
  const card = (
    <div ref={box} role="dialog" aria-label="Pick a date" data-testid="date-picker" onKeyDown={onKey}
      className={cx('border border-line bg-surface shadow-pop anim-fade',
        phone ? 'sheet-panel safe-bottom absolute inset-x-0 bottom-0 rounded-t-3xl px-4 pb-5 pt-2' : 'absolute left-1/2 top-full z-40 mt-2 w-[19rem] -translate-x-1/2 rounded-2xl p-3')}>
      {phone && <div aria-hidden="true" className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-line-strong" />}
      <div className="mb-2 flex items-center justify-between gap-2">
        <button type="button" onClick={() => setYm(addMonth(ym, -1))} disabled={!canBack} aria-label="Previous month"
          className="grid h-10 w-10 place-items-center rounded-xl text-fg-2 hover:bg-hover disabled:opacity-30"><Icon name="chevronRight" size={17} className="rotate-180" /></button>
        <div className="text-[15px] font-semibold text-fg" aria-live="polite">{MONTHS[m - 1]} {y}</div>
        <button type="button" onClick={() => setYm(addMonth(ym, 1))} disabled={!canNext} aria-label="Next month"
          className="grid h-10 w-10 place-items-center rounded-xl text-fg-2 hover:bg-hover disabled:opacity-30"><Icon name="chevronRight" size={17} /></button>
      </div>
      <div className="grid grid-cols-7 gap-1 text-center" role="grid" aria-label={`${MONTHS[m - 1]} ${y}`}>
        {WEEK.map((w, i) => <div key={i} aria-hidden="true" className="pb-1 text-[11px] font-semibold uppercase text-muted">{w}</div>)}
        {days.map((d) => {
          const inMonth = monthOf(d) === ym, sel = d === value, isToday = d === today, on = ok(d);
          return (
            <button key={d} type="button" data-day={d} disabled={!on} onClick={() => onPick(d)} tabIndex={d === focus ? 0 : -1}
              aria-label={`${longLabel(d)}${isToday ? ', today' : ''}`} aria-pressed={sel} aria-current={isToday ? 'date' : undefined}
              className={cx('tabular rounded-xl font-medium transition disabled:cursor-default disabled:opacity-25', cell,
                sel ? 'bg-ink text-ink-fg' : isToday ? 'text-accent-ink ring-1 ring-inset ring-accent' : inMonth ? 'text-fg hover:bg-hover' : 'text-muted/60 hover:bg-hover')}>
              {Number(d.slice(8))}
            </button>
          );
        })}
      </div>
      <div className="mt-2 flex items-center justify-between gap-2 border-t border-line pt-2">
        <button type="button" onClick={() => onPick(today)} className="min-h-10 rounded-xl px-3 text-sm font-medium text-accent-ink hover:bg-hover">Today</button>
        <button type="button" onClick={() => onClose()} className="min-h-10 rounded-xl px-3 text-sm text-muted hover:bg-hover hover:text-fg">Close</button>
      </div>
    </div>
  );
  if (!phone) return card;
  return (
    <div className="fixed inset-0 z-50" data-testid="date-sheet">
      <div aria-hidden="true" className="absolute inset-0 bg-black/30 anim-fade" />
      {card}
    </div>
  );
}
