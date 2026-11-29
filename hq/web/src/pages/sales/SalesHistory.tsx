// Round 9 (Alex 2026-11-29): sales history, 3-4 years back, from Close (engine/src/hq/salesHistory.ts).
// The period picker works on it (quarter vs last, year vs last, custom up to 4 years): meetings booked,
// show rate, close rate, days to close, this period vs the previous one, and every year in a table.
// Reading Close is a background engine job the engine starts by itself (never on page load; a quiet "Read again" /
// "Try again" link is the only fallback). Nothing read = no
// number (UNKNOWN), never a guess. Calendly's own history is not read by the engine: UNKNOWN.
// Under it: "Mark past deals Won" (Cole, you confirm). Since 2026-11-29 (Alex: signed contract = Won in Close
// and Airtable, always the same) it is the catch-up that makes both sides match: deals Won on one side only.
// Ticking and pressing sets Won on the missing side: the four Won fields of the Sales Data row, and / or the
// Close opportunity's status (checked again in Close first). New signings are done by the engine itself.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { Avatar, Button, Card, cx, ErrorBox, PageSkeleton, Pill, SectionHeader, timeAgo } from '../../ui';
import { slashDate } from '../../dates';
import { periodQuery, periodReady, type PeriodState } from './period';
import type { HistSide, SalesHistoryView, WonCandidate } from './types';

const pct = (x: number | null) => (x === null ? 'UNKNOWN' : `${x % 1 ? x.toFixed(1) : x}%`);
const dd = (x: number | null) => (x === null ? 'UNKNOWN' : `${Math.round(x)} days`);

/** The period comes from the Numbers tab's one picker (month / quarter / year vs the one before, or custom up to 4 years). */
export default function SalesHistory({ period }: { period: PeriodState }) {
  const [d, setD] = useState<SalesHistoryView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    if (!periodReady(period)) return;
    setError('');
    api<SalesHistoryView>(`/sales/history?${periodQuery(period)}`).then(setD).catch((e) => setError(e.message));
  }, [period]);
  useEffect(load, [load]);
  // The engine reads Close by itself (Alex 2026-11-29: "I don't need a button"). While it reads (or is about to
  // start), look again every 5 seconds (15 before it starts).
  const status = d?.state.status;
  const connected = !!d && d.source.close !== 'not_connected';
  useEffect(() => {
    if (!connected || (status !== 'running' && status !== 'partial' && status !== 'never')) return;
    const t = window.setTimeout(load, status === 'never' ? 15_000 : 5_000); return () => window.clearTimeout(t);
  }, [d, load, status, connected]);
  const read = (restart = false) => {
    setBusy(true); setMsg('');
    api<{ message: string }>('/sales/history', { body: { restart } }).then((r) => { setMsg(r.message); load(); }).catch((e) => setMsg(e.message)).finally(() => setBusy(false));
  };
  const st = d?.state;
  const reading = status === 'running' || status === 'partial' || status === 'never';
  // A quiet fallback only: "Read again" once it is done (to bring it up to date), "Try again" when it stopped.
  const fallback = connected && !reading ? (status === 'done' ? 'Read again' : 'Try again') : '';
  return (
    <section className="space-y-3">
      <SectionHeader title="Sales history (Close)" icon="history" />
      {d?.period && <div className="text-xs text-muted">{d.period.now.label} vs {d.period.prev.label} (the period picked above)</div>}
      {error && !d ? <ErrorBox error={error} retry={load} /> : !d ? <PageSkeleton kind="grid" /> : (
        <>
          <p className={cx('flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl px-4 py-2.5 text-sm', st?.status === 'failed' ? 'border border-bad-line bg-bad-soft text-bad' : d.now ? 'text-muted' : 'border border-warn/30 bg-warn-soft text-fg-2')}>
            {reading && connected && <span aria-hidden="true" className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-accent" />}
            <span className="min-w-0">{d.text}{st?.finishedAt && st.status === 'done' ? ` Read ${timeAgo(st.finishedAt) || 'just now'}.` : ''}{msg ? ` ${msg}` : ''}</span>
            {fallback && <button type="button" onClick={() => read(status === 'done')} disabled={busy} className="min-h-9 font-medium text-accent-ink underline-offset-2 hover:underline disabled:opacity-60">{busy ? 'Starting…' : fallback}</button>}
          </p>
          {d.now && d.prev ? <Compare now={d.now} prev={d.prev} airtable={d.airtableBooked} /> : null}
          {d.years.length > 0 && <Years years={d.years} />}
          <p className="text-xs text-muted">
            Meetings booked = Close opportunities booked in the dates (each booking makes one). Show rate = showed of the calls with an outcome (no-shows count, canceled and no outcome are left out).
            Close rate = won of the ones that showed. Days to close = booked → won, for deals won in the dates. Calendly: UNKNOWN (the engine does not read Calendly's past meetings).
          </p>
        </>
      )}
      <BulkWon onDone={load} />
    </section>
  );
}

function Compare({ now, prev, airtable }: { now: HistSide; prev: HistSide; airtable: { now: number; prev: number } | null }) {
  const tiles: { label: string; v: string; sub: string; up: number | null }[] = [
    { label: 'Meetings booked', v: String(now.booked), up: now.booked - prev.booked, sub: `previous period ${prev.booked}${airtable ? ` · Sales Data ${airtable.now}` : ''}` },
    { label: 'Show rate', v: pct(now.showRate.pct), up: now.showRate.pct !== null && prev.showRate.pct !== null ? now.showRate.pct - prev.showRate.pct : null, sub: `${now.showRate.n} of ${now.showRate.of} · previous ${pct(prev.showRate.pct)}` },
    { label: 'Close rate', v: pct(now.closeRate.pct), up: now.closeRate.pct !== null && prev.closeRate.pct !== null ? now.closeRate.pct - prev.closeRate.pct : null, sub: `${now.closeRate.n} won of ${now.closeRate.of} shows · previous ${pct(prev.closeRate.pct)}` },
    { label: 'Days to close', v: dd(now.daysToClose.median), up: null, sub: now.daysToClose.n ? `middle of ${now.daysToClose.n} won · previous ${dd(prev.daysToClose.median)}` : `no deal won in these dates · previous ${dd(prev.daysToClose.median)}` },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {tiles.map((t) => (
        <div key={t.label} className="min-w-0 rounded-2xl border border-line bg-surface p-4 shadow-card">
          <div className="text-xs font-medium text-muted max-sm:leading-snug">{t.label}</div>
          <div className={cx('tabular mt-1 text-[22px] font-bold leading-none tracking-tight sm:text-[26px]', t.v === 'UNKNOWN' ? 'text-muted' : 'text-fg')}>{t.v}</div>
          <div className="mt-1.5 text-xs leading-snug text-muted">{t.sub}</div>
        </div>
      ))}
      <div className="col-span-2 text-xs text-muted lg:col-span-4">{now.label}: {now.showed} showed, {now.noShow} no-show, {now.canceled} canceled, {now.noOutcome} with no outcome in Close, {now.won} won.</div>
    </div>
  );
}

function Years({ years }: { years: HistSide[] }) {
  return (
    <Card className="overflow-x-auto p-0">
      <table className="w-full min-w-[34rem] text-sm">
        <caption className="sr-only">Every year from Close</caption>
        <thead><tr className="border-b border-line text-xs text-muted"><th className="px-4 py-2.5 text-left font-medium sm:px-5">Year</th><th className="px-3 py-2.5 text-right font-medium">Booked</th><th className="px-3 py-2.5 text-right font-medium">Show rate</th><th className="px-3 py-2.5 text-right font-medium">Close rate</th><th className="px-3 py-2.5 text-right font-medium">Won</th><th className="px-4 py-2.5 text-right font-medium sm:px-5">Days to close</th></tr></thead>
        <tbody className="divide-y divide-line">
          {years.map((y) => (
            <tr key={y.label}>
              <td className="px-4 py-2.5 font-semibold text-fg sm:px-5">{y.label}</td>
              <td className="tabular px-3 py-2.5 text-right">{y.booked}</td>
              <td className="tabular px-3 py-2.5 text-right">{pct(y.showRate.pct)}</td>
              <td className="tabular px-3 py-2.5 text-right">{pct(y.closeRate.pct)}</td>
              <td className="tabular px-3 py-2.5 text-right">{y.wonInPeriod}</td>
              <td className="tabular px-4 py-2.5 text-right sm:px-5">{dd(y.daysToClose.median)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

const SIDE: Record<WonCandidate['side'], string> = { airtable: 'Sales Data', close: 'Close', both: 'Close + Sales Data' };
/** Cole's list of deals Won on one side only; you tick them and confirm. Sets Won on the missing side. */
function BulkWon({ onDone }: { onDone: () => void }) {
  const [list, setList] = useState<WonCandidate[] | null>(null);
  const [error, setError] = useState('');
  const [pick, setPick] = useState<Record<string, boolean>>({});
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [open, setOpen] = useState(false);
  const load = useCallback(() => { setError(''); api<{ candidates: WonCandidate[] }>('/sales/won-bulk').then((r) => setList(r.candidates)).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);
  const ok = (list ?? []).filter((c) => !c.blocked);
  const blocked = (list ?? []).filter((c) => c.blocked);
  const ids = ok.filter((c) => pick[c.key]).map((c) => c.key);
  const mark = () => {
    setBusy(true); setMsg('');
    api<{ marked: { recordId: string }[]; refused: { why: string }[]; failed: { why: string }[] }>('/sales/won-bulk', { body: { ids, confirm: true } })
      .then((r) => { setMsg(`${r.marked.length} marked Won${r.refused.length ? `, ${r.refused.length} not marked (${r.refused[0].why})` : ''}${r.failed.length ? `, ${r.failed.length} failed (${r.failed[0].why})` : ''}.`); setPick({}); setConfirm(false); load(); onDone(); })
      .catch((e) => setMsg(e.message)).finally(() => setBusy(false));
  };
  if (error && !list) return <ErrorBox error={error} retry={load} />;
  if (!list) return null;
  return (
    <Card className="p-0">
      <div className="flex items-start gap-3 px-4 py-3.5 sm:px-5">
        <Avatar name="Cole" size="sm" className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold text-fg">{ok.length ? `${ok.length} deal${ok.length === 1 ? ' is' : 's are'} Won on one side only (Close or Sales Data)` : 'Close and Sales Data match: every won deal is Won on both'}</div>
          <div className="text-sm text-fg-2">{ok.length ? 'Tick the ones that really are won, then confirm. Won is set on the side that is missing it: in Sales Data only Stage, Deal Closed?, Deal Closed Date and an empty Offer Amount; in Close only the opportunity\'s status (checked in Close again first).' : blocked.length ? `${blocked.length} not clear which record (below).` : 'Nothing to do. New signed contracts are marked Won on both sides by the engine.'}</div>
        </div>
        {(ok.length > 0 || blocked.length > 0) && <Button onClick={() => setOpen(!open)} className="min-h-10 shrink-0 px-3 text-sm">{open ? 'Hide' : 'Show'}</Button>}
      </div>
      {open && (
        <>
          {ok.length > 0 && (
            <ul className="divide-y divide-line border-t border-line">
              <li className="flex items-center gap-3 px-4 py-2 sm:px-5">
                <label className="flex min-h-10 items-center gap-2 text-sm font-semibold text-fg-2"><input type="checkbox" className="h-5 w-5 accent-[var(--accent)]" checked={ids.length === ok.length} onChange={(e) => setPick(Object.fromEntries(ok.map((c) => [c.key, e.target.checked])))} />Tick all {ok.length}</label>
              </li>
              {ok.map((c) => (
                <li key={c.key} className="px-4 py-2.5 sm:px-5">
                  <label className="flex cursor-pointer items-start gap-3">
                    <input type="checkbox" className="mt-1 h-5 w-5 shrink-0 accent-[var(--accent)]" checked={!!pick[c.key]} onChange={(e) => setPick({ ...pick, [c.key]: e.target.checked })} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5"><span className="break-words text-[15px] font-medium text-fg">{c.label}</span><Pill tone={c.source === 'close' ? 'good' : 'info'}>{c.source === 'close' ? 'Won in Close' : c.source === 'signed' ? 'Signed in HQ' : 'Won in Sales Data'}</Pill><Pill tone="accent">Sets Won in {SIDE[c.side]}</Pill>{c.wonDay && <span className="text-xs text-muted">{slashDate(c.wonDay)}</span>}</span>
                      <span className="block break-words text-xs text-muted">{c.why}</span>
                      {c.changes.length > 0 && <span className="block break-words text-xs text-fg-2">{c.changes.map((x) => `${x.field}: ${x.from || 'empty'} → ${x.to}`).join(' · ')}</span>}
                      {c.side !== 'airtable' && <span className="block break-words text-xs text-fg-2">Close: the opportunity's status → Won</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {blocked.length > 0 && (
            <div className="border-t border-line px-4 py-3 text-sm sm:px-5">
              <div className="font-semibold text-fg">{blocked.length} won on one side, not clear which record on the other</div>
              <ul className="mt-1 space-y-1 text-xs text-muted">{blocked.slice(0, 8).map((c) => <li key={c.key} className="break-words"><span className="font-medium text-fg-2">{c.label}</span> · {c.blocked}</li>)}</ul>
              <div className="mt-1 text-xs text-muted">Cole fixes the record first (the card under the goals has "Have Cole fix it").</div>
            </div>
          )}
          {ok.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 sm:px-5">
              {!confirm
                ? <Button tone="accent" icon="check" disabled={!ids.length || busy} onClick={() => setConfirm(true)}>{ids.length ? `Mark ${ids.length} Won` : 'Tick deals to mark Won'}</Button>
                : <><Button tone="accent" icon="check" disabled={busy} onClick={mark}>{busy ? 'Marking…' : `Yes, mark ${ids.length} Won (Close and Sales Data)`}</Button><Button onClick={() => setConfirm(false)} disabled={busy}>Cancel</Button></>}
              {ids.length > 25 && <span className="text-xs text-muted">25 at a time; press again for the rest.</span>}
            </div>
          )}
        </>
      )}
      {msg && <div role="status" className="border-t border-line px-4 py-2.5 text-sm text-fg-2 sm:px-5">{msg}</div>}
    </Card>
  );
}
