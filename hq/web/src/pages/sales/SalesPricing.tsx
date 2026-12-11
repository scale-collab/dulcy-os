// Pricing tab, round 9 (Alex 2026-11-29): the old P&L workbook calculator, rebuilt in HQ, to walk a
// prospect through it on a call. ONE main input (meetings a month, or new clients a month) plus cost
// per service, average LTV, business net profit rate and owner take-home rate; it works backwards to
// the emails, inboxes and domains it takes, what the client pays and makes, and what Dulcy makes.
// Same look as the sheet: grey = averages (live from the engine's own data, or a fixed default),
// regular = the live numbers worked out from them. Nothing here reads or names a sheet.
// 2026-11-29 (Alex): new clients = meetings × show × close with one decimal (7 × 80% × 30% = 1.7); reply
// handling = Echo's own measured AI cost per reply (Live), UNKNOWN until it is measured (never a made-up price).
// engine/src/hq/pricingCalc.ts has the formulas.
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { Button, Card, cx, ErrorBox, PageSkeleton, Pill, SectionHeader, usd } from '../../ui';
import type { CalcAverage, CalcLine, CalcResult } from './types';

const money = (v: number): string => (v < 0 ? `-${money(-v)}` : Math.abs(v) < 1 && v ? `$${v.toFixed(4).replace(/0+$/, '')}` : Math.abs(v) < 100 && v % 1 ? `$${v.toFixed(2)}` : usd(v));
const num = (v: number) => (Math.abs(v) >= 100 || Number.isInteger(v) ? Math.round(v).toLocaleString('en-US') : String(Math.round(v * 10) / 10));
const show = (l: Pick<CalcLine, 'value' | 'kind'>) => (l.value === null ? 'n/a' : l.kind === 'pct' ? `${Math.round(l.value * 1000) / 10}%` : l.kind === 'money' ? money(l.value) : num(l.value));
/** A typed rate: "60" or "60%" = 0.6 (a value at or under 1 is taken as a fraction). */
const rateIn = (t: string) => { const x = Number(t.replace(/[%\s]/g, '')); return Number.isFinite(x) ? (x > 1 ? x / 100 : x) : NaN; };
const pctOut = (x: number) => String(Math.round(x * 1000) / 10);
const SOURCE: Record<CalcAverage['source'], { word: string; tone: 'good' | 'plain' | 'info' }> = { live: { word: 'Live', tone: 'good' }, default: { word: 'Default', tone: 'plain' }, changed: { word: 'Changed', tone: 'info' } };
/** Which average sits under which funnel step. */
const STEP_RATE: Record<string, string> = { opened: 'openRate', replies: 'replyRate', interested: 'interestedRate', meetings: 'bookedRate', shows: 'showRate', clients: 'closeRate' };

type Fields = { mode: 'meetings' | 'clients'; amount: string; costPerService: string; ltvMonths: string; businessNetRate: string; ownerTakeRate: string };
const START: Fields = { mode: 'meetings', amount: '7', costPerService: '1338', ltvMonths: '12', businessNetRate: '60', ownerTakeRate: '30' };

export default function SalesPricing() {
  const [r, setR] = useState<CalcResult | null>(null);
  const [error, setError] = useState('');
  const [f, setF] = useState<Fields>(START);
  const [avg, setAvg] = useState<Record<string, string>>({});
  const timer = useRef<number | undefined>(undefined);
  // Only the newest answer is shown (typing asks again every 250 ms).
  const seq = useRef(0);
  const ask = (next: Fields, nextAvg: Record<string, string>, base?: CalcResult | null) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const averages: Record<string, number> = {};
      for (const [k, t] of Object.entries(nextAvg)) {
        const a = (base ?? r)?.averages.find((x) => x.key === k);
        const v = a?.kind === 'pct' ? rateIn(t) : Number(t.replace(/[$,\s]/g, ''));
        if (t.trim() !== '' && Number.isFinite(v)) averages[k] = v;
      }
      const inputs = { mode: next.mode, amount: Number(next.amount), costPerService: Number(next.costPerService.replace(/[$,\s]/g, '')), ltvMonths: Number(next.ltvMonths), businessNetRate: rateIn(next.businessNetRate), ownerTakeRate: rateIn(next.ownerTakeRate) };
      const mine = ++seq.current;
      setError('');
      api<CalcResult>('/sales/pricing', { body: { inputs, averages } }).then((x) => { if (mine === seq.current) setR(x); }).catch((e) => { if (mine === seq.current) setError(e.message); });
    }, base === undefined ? 250 : 0);
  };
  useEffect(() => { ask(START, {}, null); return () => window.clearTimeout(timer.current); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k: keyof Fields, v: string) => { const next = { ...f, [k]: v } as Fields; setF(next); ask(next, avg); };
  const setA = (k: string, v: string) => { const next = { ...avg, [k]: v }; setAvg(next); ask(f, next); };
  const reset = () => { setF(START); setAvg({}); ask(START, {}, null); };
  if (error && !r) return <ErrorBox error={error} retry={reset} />;
  if (!r) return <PageSkeleton kind="list" />;
  const A = (k: string) => r.averages.find((a) => a.key === k);
  const head = [r.client.find((x) => x.key === 'pays')!, r.dulcy.find((x) => x.key === 'take')!, r.client.find((x) => x.key === 'revenue')!, r.client.find((x) => x.key === 'net')!];
  return (
    <div className="space-y-5">
      {/* The one main input, then the four next to it (the sheet's yellow cells). */}
      <Card className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div role="radiogroup" aria-label="Start from" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-sunken p-1">
            {(['meetings', 'clients'] as const).map((m) => (
              <button key={m} role="radio" aria-checked={f.mode === m} onClick={() => set('mode', m)}
                className={cx('min-h-10 rounded-lg px-3.5 text-sm font-semibold transition', f.mode === m ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>{m === 'meetings' ? 'Meetings a month' : 'New clients a month'}</button>
            ))}
          </div>
          <Button onClick={reset} icon="refresh">Reset</Button>
        </div>
        <label className="block">
          <span className="text-sm font-semibold text-fg">{f.mode === 'meetings' ? 'How many meetings a month?' : 'How many new clients a month?'}</span>
          <input inputMode="decimal" value={f.amount} onChange={(e) => set('amount', e.target.value)} aria-describedby="calc-main-help"
            className="tabular mt-1 block min-h-14 w-full rounded-2xl border border-line-strong bg-surface px-4 text-[28px] font-bold text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft sm:w-56" />
          <span id="calc-main-help" className="mt-1 block text-xs text-muted">Everything below is worked out from this number.</span>
        </label>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Field label="Cost per service" help="What one client pays the prospect a month" prefix="$" value={f.costPerService} onChange={(v) => set('costPerService', v)} />
          <Field label="Average LTV" help="How many months a client stays" suffix="months" value={f.ltvMonths} onChange={(v) => set('ltvMonths', v)} />
          <Field label="Business net profit rate" help="Kept by the business" suffix="%" value={f.businessNetRate} onChange={(v) => set('businessNetRate', v)} />
          <Field label="Owner take-home rate" help="Paid to the owner" suffix="%" value={f.ownerTakeRate} onChange={(v) => set('ownerTakeRate', v)} />
        </div>
      </Card>
      {r.problem && <p role="alert" className="rounded-xl border border-bad-line bg-bad-soft px-4 py-2.5 text-sm text-bad">{r.problem}</p>}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {head.map((o) => (
          <div key={o.key} className={cx('min-w-0 rounded-2xl border p-4 shadow-card', o.key === 'take' ? 'border-accent/30 bg-accent-soft' : 'border-line bg-surface')}>
            <div className="text-xs font-medium text-muted max-sm:leading-snug">{o.label}</div>
            <div className={cx('tabular mt-1 text-[24px] font-bold leading-none tracking-tight sm:text-[26px]', (o.value ?? 0) < 0 ? 'text-bad' : 'text-fg')}>{show(o)}</div>
          </div>
        ))}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <section className="min-w-0">
          <SectionHeader title="What it takes" icon="layers" />
          <Card className="p-0">
            <ol className="divide-y divide-line">
              {r.funnel.map((l) => {
                const a = STEP_RATE[l.key] ? A(STEP_RATE[l.key]) : undefined;
                const main = (f.mode === 'meetings' && l.key === 'meetings') || (f.mode === 'clients' && l.key === 'clients');
                return (
                  <li key={l.key} className={cx('flex items-center gap-3 px-4 py-2.5 sm:px-5', main && 'bg-accent-soft/60')}>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[15px] text-fg">{l.label}{main && <span className="text-xs font-semibold text-accent-ink"> · your number</span>}</span>
                      {a && <span className="mt-0.5 inline-flex items-center gap-1 rounded-md bg-sunken px-1.5 py-0.5 text-xs text-muted">{a.label} {show(a)} · {SOURCE[a.source].word.toLowerCase()}</span>}
                      {l.note && <span className="block text-[11px] text-muted max-sm:text-xs">{l.note}</span>}
                    </span>
                    <span className="tabular shrink-0 text-[17px] font-bold text-fg">{show(l)}</span>
                  </li>
                );
              })}
            </ol>
          </Card>
          <Lines title="Inboxes and domains" lines={r.volume} />
        </section>
        <section className="min-w-0">
          <Lines title="What the client pays and makes" icon="trendUp" lines={r.client} first />
          <Lines title="What Dulcy makes" icon="target" lines={r.dulcy} />
        </section>
      </div>

      {/* Grey = the averages behind the numbers. Live = the engine's own data; Default = a fixed number until the engine has its own. */}
      <section>
        <SectionHeader title="Averages used" icon="activity" right={<span className="text-xs text-muted">grey = averages · tap one to change it here</span>} />
        <Card className="bg-sunken p-0">
          <ul className="divide-y divide-line">
            {r.averages.map((a) => (
              <li key={a.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 sm:flex-nowrap sm:px-5">
                <label htmlFor={`avg-${a.key}`} className="min-w-0 flex-1 basis-full sm:basis-0">
                  <span className="flex flex-wrap items-center gap-1.5 text-[15px] text-fg-2">{a.label}{a.unknown ? <Pill tone="warn">UNKNOWN</Pill> : <Pill tone={SOURCE[a.source].tone}>{SOURCE[a.source].word}</Pill>}</span>
                  <span className="block text-xs leading-snug text-muted">{a.note}</span>
                </label>
                <span className="relative ml-auto shrink-0">
                  {a.kind === 'money' && <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted">$</span>}
                  <input id={`avg-${a.key}`} inputMode="decimal" placeholder={a.unknown ? '?' : undefined} value={avg[a.key] ?? (a.unknown ? '' : a.kind === 'pct' ? pctOut(a.value) : String(a.value))} onChange={(e) => setA(a.key, e.target.value)}
                    className={cx('tabular min-h-10 w-28 rounded-xl border border-line bg-surface/70 px-3 text-right text-[15px] text-muted outline-none focus:border-accent focus:text-fg focus:ring-4 focus:ring-accent-soft', a.kind === 'money' && 'pl-6', a.kind === 'pct' && 'pr-7')} />
                  {a.kind === 'pct' && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-muted">%</span>}
                </span>
              </li>
            ))}
          </ul>
        </Card>
        <p className="mt-2 text-xs text-muted">Only cold email is counted (the one channel working today). A change here is for this screen only; Reset puts the averages back.</p>
      </section>
    </div>
  );
}

function Field({ label, help, value, onChange, prefix, suffix }: { label: string; help: string; value: string; onChange: (v: string) => void; prefix?: string; suffix?: string }) {
  const id = `calc-${label.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <label htmlFor={id} className="min-w-0 text-sm">
      <span className="block font-semibold leading-snug text-fg">{label}</span>
      <span className="block text-xs leading-snug text-muted">{help}</span>
      <span className="relative mt-1 block">
        {prefix && <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted">{prefix}</span>}
        <input id={id} inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)}
          className={cx('tabular min-h-11 w-full rounded-xl border border-line-strong bg-surface px-3 text-[15px] text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft', prefix && 'pl-6', suffix && (suffix === '%' ? 'pr-7' : 'pr-16'))} />
        {suffix && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-muted">{suffix}</span>}
      </span>
    </label>
  );
}

function Lines({ title, lines, icon, first }: { title: string; lines: CalcLine[]; icon?: string; first?: boolean }) {
  return (
    <div className={first ? '' : 'mt-5'}>
      <SectionHeader title={title} icon={icon} />
      <Card className="p-0">
        <ul className="divide-y divide-line">
          {lines.map((l) => (
            <li key={l.key} className="flex items-center gap-3 px-4 py-2.5 sm:px-5">
              <span className="min-w-0 flex-1"><span className="block text-[15px] text-fg">{l.label}</span>{l.note && <span className="block text-[11px] leading-snug text-muted max-sm:text-xs">{l.note}</span>}</span>
              <span className={cx('tabular shrink-0 text-[17px] font-bold', (l.value ?? 0) < 0 ? 'text-bad' : 'text-fg')}>{show(l)}</span>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
