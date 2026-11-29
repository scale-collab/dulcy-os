// The campaign list, laid out like the old Airtable Campaign Center (Alex 2026-11-29: "our old Campaign
// Center looked so nice and now the new one is too blah and can't read anything properly").
//   Computer (xl and up): one row per campaign. Name on its own (2 lines at most, full name on hover and on
//   its page) with small chips under it (stage, one short issue chip, the sending inboxes); then the old
//   columns: Progress · Total leads · Contacted · Emails sent · Emails / positive reply · Emails / meeting ·
//   Replies · Bounces · Interested · Meetings (count, its % under it, its pill) · Actions.
//   Phone / tablet: one card per campaign, the same numbers in a 2-column grid, progress bar full width.
// The pills (Good / Ideal / Average / Not ideal / Bad) come from the engine (hq/campaignKpi.ts: the old
// interface's own thresholds); "—" = unknown, never a guess. The long issue text is in a tap/hover popover.
// Actions: Pause and Launch are the same engine path as the campaign page's buttons (POST
// /campaigns/:id/action; the server checks everything again). Pause acts at once; Launch asks once more
// (the existing confirm sheet). Owner only; members see no Actions.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, type ActionR2, type CampaignCenterR2, type CampaignRowR2, type KpiCell, type KpiRating, type NeedKind, type PressR2, type SendingSummaryB3 } from '../../api';
import { cx, go, Icon, Pill, showToast } from '../../ui';
import { ConfirmSheet, num, slash } from './shared';
import { NEED, Steps } from './bits';

const DASH = '—';
const pct2 = (x: number) => `${Number.isInteger(x) ? x : x.toFixed(2)}%`;
const per = (x: number | null | undefined) => (x === null || x === undefined ? DASH : `1 / ${num(x)}`);
const RATING_CLS: Record<KpiRating, string> = {
  Good: 'bg-good-soft text-good', Ideal: 'bg-info-soft text-info', Average: 'bg-sunken text-fg-2 border border-line',
  'Not ideal': 'bg-warn-soft text-warn', Bad: 'bg-bad-soft text-bad',
};

export function KpiPill({ rating }: { rating: KpiRating | null | undefined }) {
  if (!rating) return null;
  return <span className={cx('inline-flex whitespace-nowrap rounded-full px-1.5 py-px text-[11px] font-semibold leading-4', RATING_CLS[rating])}>{rating}</span>;
}

/** A count with its rate under it and its pill: "263" / "(8.06%)" / Good. */
function RateCell({ c, big, on = true }: { c: KpiCell | undefined; big?: boolean; /** false = nothing sent yet: every part is "—". */ on?: boolean }) {
  if (!on) return <span className={cx('tabular font-semibold leading-tight text-faint', big ? 'text-lg' : 'text-[15px]')}>{DASH}</span>;
  return (
    <div className="flex flex-col items-start gap-1">
      <span className={cx('tabular font-semibold leading-tight text-fg', big ? 'text-lg' : 'text-[15px]')}>{c?.count === null || c?.count === undefined ? DASH : num(c.count)}</span>
      <span className="tabular text-xs leading-none text-muted">{c?.rate === null || c?.rate === undefined ? DASH : `(${pct2(c.rate)})`}</span>
      <KpiPill rating={c?.rating} />
    </div>
  );
}

/** "12 inboxes" with small coloured counts (spam, resting, at risk, warm-up off), each a chip. */
export function InboxChips({ n, s, live }: { n: number; s: SendingSummaryB3 | null; live: boolean }) {
  if (!n) return <span className={cx('text-xs', live ? 'font-semibold text-warn' : 'text-muted')}>{live ? 'No inboxes' : 'No inboxes yet'}</span>;
  const chips = s ? [
    s.spam ? { t: `${s.spam} spam`, c: 'bg-bad-soft text-bad' } : null,
    s.warmupOff ? { t: `${s.warmupOff} warm-up off`, c: 'bg-bad-soft text-bad' } : null,
    s.risk ? { t: `${s.risk} at risk`, c: 'bg-warn-soft text-warn' } : null,
    s.resting ? { t: `${s.resting} resting`, c: 'bg-info-soft text-info' } : null,
  ].filter((x): x is { t: string; c: string } => !!x) : [];
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <span className="inline-flex items-center gap-1 text-xs text-muted"><Icon name="mail" size={13} /><span className="tabular font-semibold text-fg-2">{num(n)}</span> inbox{n === 1 ? '' : 'es'}</span>
      {chips.map((x) => <span key={x.t} className={cx('tabular whitespace-nowrap rounded-full px-1.5 py-px text-[11px] font-semibold leading-4', x.c)}>{x.t}</span>)}
    </span>
  );
}

/** One short issue chip; the long text opens in a popover (tap) and shows on hover. */
export function IssueChip({ r }: { r: CampaignRowR2 }) {
  const need = r.needs[0];
  const btn = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ top: number; left: number; width: number } | null>(null);
  const close = () => setAt(null);
  useEffect(() => {
    if (!at) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { close(); btn.current?.focus(); } };
    const away = (e: PointerEvent) => { const t = e.target as Node; if (!btn.current?.contains(t) && !document.getElementById(`issue-${r.id}`)?.contains(t)) close(); };
    window.addEventListener('keydown', key); window.addEventListener('pointerdown', away); window.addEventListener('resize', close); window.addEventListener('scroll', close, true);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('pointerdown', away); window.removeEventListener('resize', close); window.removeEventListener('scroll', close, true); };
  }, [at, r.id]);
  if (!need) return null;
  const n = NEED[need.kind as NeedKind];
  const open = () => {
    const b = btn.current?.getBoundingClientRect(); if (!b) return;
    const width = Math.min(300, window.innerWidth - 16);
    setAt({ top: b.bottom + 6, left: Math.max(8, Math.min(b.left, window.innerWidth - width - 8)), width });
  };
  const more = r.needs.length - 1;
  return (
    <>
      <button ref={btn} type="button" aria-expanded={!!at} aria-controls={`issue-${r.id}`} title={need.text}
        onClick={(e) => { e.stopPropagation(); if (at) close(); else open(); }}
        className={cx('inline-flex min-h-6 items-center gap-1 whitespace-nowrap rounded-full px-2 text-[11px] font-semibold leading-4 transition hover:brightness-95 max-sm:min-h-7',
          n.tone === 'bad' ? 'bg-bad-soft text-bad' : n.tone === 'warn' ? 'bg-warn-soft text-warn' : n.tone === 'info' ? 'bg-info-soft text-info' : 'bg-accent-soft text-accent-ink')}>
        {n.label}{more > 0 && <span className="opacity-75">+{more}</span>}<Icon name="chevronDown" size={12} />
      </button>
      {at && createPortal(
        <div id={`issue-${r.id}`} role="dialog" aria-label={`${n.label}: ${r.name}`} style={{ top: at.top, left: at.left, width: at.width }}
          className="fixed z-50 rounded-xl border border-line bg-raised p-3.5 text-left shadow-pop anim-fade" onClick={(e) => e.stopPropagation()}>
          <ul className="space-y-2.5">
            {r.needs.map((x, i) => (
              <li key={i} className="text-sm leading-5 text-fg-2">
                <div className="flex items-center gap-2"><Pill tone={NEED[x.kind as NeedKind].tone}>{NEED[x.kind as NeedKind].label}</Pill><span className="text-xs text-muted">{x.agent}</span></div>
                <p className="mt-1 break-words">{x.text}</p>
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => { close(); go(`campaigns/${r.id}`); }} className="mt-3 inline-flex min-h-9 items-center gap-1 text-sm font-semibold text-accent-ink hover:underline">Open the campaign <Icon name="chevronRight" size={14} /></button>
        </div>,
        document.body,
      )}
    </>
  );
}

/** Small chips under the name: client, stage, status (when it says something the section does not), one issue, test. */
function Chips({ r, showClient, past }: { r: CampaignRowR2; showClient: boolean; past?: boolean }) {
  // The stage chip, unless the section or the issue chip already says it (Live; "Client review").
  const stage = r.stage && !(r.group === 'live' && r.stage === 'Live') && !(r.needs[0] && NEED[r.needs[0].kind as NeedKind].label.toLowerCase() === r.stage.toLowerCase()) ? r.stage : '';
  const status = past ? r.status : r.group === 'building' && r.status && r.status !== 'Draft' ? r.status : '';
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1">
      {showClient && r.client && <span className="mr-0.5 max-w-full truncate text-xs text-muted">{r.client}</span>}
      {stage && !past && <span className="inline-flex whitespace-nowrap rounded-full border border-accent/25 bg-accent-soft px-2 py-px text-[11px] font-semibold leading-4 text-accent-ink">{stage}</span>}
      {status && <span className={cx('inline-flex whitespace-nowrap rounded-full px-2 py-px text-[11px] font-semibold leading-4', /pause/i.test(status) ? 'bg-warn-soft text-warn' : 'border border-line bg-sunken text-fg-2')}>{status}</span>}
      {past && r.ended && <span className="text-xs text-muted">ended {slash(r.ended)}</span>}
      {!past && <IssueChip r={r} />}
      {r.test && <span className="inline-flex rounded-full border border-line bg-sunken px-2 py-px text-[11px] font-medium leading-4 text-muted">test</span>}
    </div>
  );
}

function ProgressBar({ v }: { v: number }) {
  const p = Math.max(0, Math.min(100, Math.round(v * 100)));
  return <div className="h-1.5 w-full overflow-hidden rounded-full bg-line" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={p} aria-label="Progress"><div className="h-full rounded-full bg-accent" style={{ width: `${p}%` }} /></div>;
}
const sends = (r: CampaignRowR2) => r.group !== 'building' || r.sent > 0;

// ---------- Pause / Launch (the campaign page's engine path) ----------
const LAUNCHABLE = new Set(['Approved', 'Spintax in Progress', 'Build Ready', 'Launch Ready', 'Live']);
function RowActions({ r, onDone, labels }: { r: CampaignRowR2; onDone: () => void; labels?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [launch, setLaunch] = useState<ActionR2 | null>(null);
  const press = async (key: 'pause' | 'launch') => {
    setBusy(true);
    try {
      // Fresh buttons first: the same checks the campaign page shows (the server checks again on press).
      const c = await api<CampaignCenterR2>(`/campaigns/${encodeURIComponent(r.id)}/center`);
      const a = c.actions.find((x) => x.key === key);
      if (!a) throw new Error('This button is not on the campaign.');
      if (!a.enabled) { showToast({ text: `${a.label}: ${a.why}`, tone: 'plain', ms: 6000 }); return; }
      if (key === 'launch') { setLaunch(a); return; }
      const res = await api<PressR2>(`/campaigns/${encodeURIComponent(r.id)}/action`, { body: { action: 'pause', confirm: true } });
      showToast({ text: res.message, tone: 'good', ms: 7000 }); onDone();
    } catch (e) { showToast({ text: (e as Error).message, tone: 'bad', ms: 8000 }); } finally { setBusy(false); }
  };
  const live = r.group === 'live';
  const canLaunch = !live && (LAUNCHABLE.has(r.stage) || /paused|uploaded/i.test(r.status));
  const btn = (key: 'pause' | 'launch', on: boolean, off: string) => (
    <button type="button" aria-disabled={!on || busy} disabled={busy}
      title={on ? (key === 'pause' ? 'Pause in EmailBison (acts at once)' : 'Launch or resume in EmailBison (asks once more)') : off}
      onClick={(e) => { e.stopPropagation(); if (on) void press(key); else showToast({ text: `${key === 'pause' ? 'Pause' : 'Launch'}: ${off}`, tone: 'plain', ms: 5000 }); }}
      className={cx('inline-flex items-center justify-center gap-1.5 rounded-lg transition', labels ? 'min-h-10 flex-1 border px-3 text-sm font-semibold' : 'h-9 w-9',
        !on ? cx('text-faint', labels && 'border-line') : key === 'pause' ? cx('text-fg-2 hover:bg-bad-soft hover:text-bad', labels && 'border-line') : cx('text-good hover:bg-good-soft', labels && 'border-good/30'))}>
      <Icon name={key === 'pause' ? 'pause' : 'play'} size={labels ? 16 : 17} />{labels ? (key === 'pause' ? 'Pause' : 'Launch') : <span className="sr-only">{key === 'pause' ? 'Pause' : 'Launch'} {r.name}</span>}
    </button>
  );
  return (
    <div className={cx('flex items-center', labels ? 'gap-2' : 'gap-0.5')} onClick={(e) => e.stopPropagation()}>
      {btn('pause', live, 'Not live.')}
      {btn('launch', canLaunch, live ? 'Already live.' : 'Not ready to launch yet: it needs approved copy, a built campaign and a Ready lead list.')}
      {launch && <ConfirmSheet a={launch} what={r.name} endpoint={`/campaigns/${encodeURIComponent(r.id)}/action`} onClose={() => setLaunch(null)} onDone={() => onDone()} />}
    </div>
  );
}

// ---------- computer: the table ----------
const TH = 'px-2 py-3 text-left align-bottom text-[10px] font-semibold uppercase leading-[1.3] tracking-[0.03em] text-muted';
const TD = 'px-2 py-4 align-top';
const NUM = 'tabular text-[15px] font-semibold text-fg';

export function CampaignTable({ rows, showClient, canAct, past, onChanged }: { rows: CampaignRowR2[]; showClient: boolean; canAct: boolean; past?: boolean; onChanged: () => void }) {
  const actions = canAct && !past;
  return (
    <div className="hidden overflow-hidden rounded-2xl border border-line bg-surface shadow-card xl:block">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1040px] table-fixed border-collapse">
          <colgroup>
            <col /><col className="w-[78px]" /><col className="w-[62px]" /><col className="w-[80px]" /><col className="w-[66px]" />
            <col className="w-[78px]" /><col className="w-[78px]" /><col className="w-[74px]" /><col className="w-[74px]" /><col className="w-[84px]" /><col className={actions ? 'w-[72px]' : 'w-[84px]'} />
            {actions && <col className="w-[76px]" />}
          </colgroup>
          <thead className="border-b border-line bg-sunken">
            <tr>
              <th className={cx(TH, 'pl-5')}>Campaign</th><th className={TH}>Progress</th><th className={TH}>Total leads</th><th className={TH}>Contacted</th><th className={TH}>Emails sent</th>
              <th className={TH}>Emails / positive reply</th><th className={TH}>Emails / meeting</th><th className={TH}>Replies · %</th><th className={TH}>Bounces · %</th>
              <th className={TH}>Interested · %</th><th className={cx(TH, !actions && 'pr-5')}>Meetings · %</th>{actions && <th className={cx(TH, 'pr-5')}>Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((r) => {
              const on = sends(r);
              return (
                <tr key={r.id} onClick={() => go(`campaigns/${r.id}`)} className="cursor-pointer transition hover:bg-hover">
                  <td className={cx(TD, 'pl-5')}>
                    <a href={`#/campaigns/${r.id}`} title={r.name} onClick={(e) => e.stopPropagation()} className="line-clamp-2 break-words text-[15px] font-semibold leading-snug text-fg hover:underline">{r.name}</a>
                    <Chips r={r} showClient={showClient} past={past} />
                    {!past && <div className="mt-1.5"><InboxChips n={r.accounts} s={r.sending} live={r.group === 'live'} /></div>}
                  </td>
                  <td className={TD}>{on
                    ? <><div className={NUM}>{Math.round(r.progress * 100)}%</div><div className="mt-2"><ProgressBar v={r.progress} /></div></>
                    : <><Steps steps={r.steps} small bare className="mt-1.5" /><div className="mt-1.5 line-clamp-2 text-xs leading-4 text-muted" title={r.now?.note || r.now?.label}>{r.now ? r.now.label : DASH}</div></>}</td>
                  <td className={cx(TD, NUM)}>{r.totalLeads ? num(r.totalLeads) : DASH}</td>
                  <td className={cx(TD, NUM)}>{on || r.contacted ? num(r.contacted) : DASH}</td>
                  <td className={cx(TD, NUM)}>{on || r.sent ? num(r.sent) : DASH}</td>
                  <td className={cx(TD, 'tabular whitespace-nowrap text-[14px] font-semibold text-fg')}>{per(r.kpi?.perPositive)}</td>
                  <td className={cx(TD, 'tabular whitespace-nowrap text-[14px] font-semibold text-fg')}>{per(r.kpi?.perMeeting)}</td>
                  <td className={TD}><RateCell c={r.kpi?.replies} on={on} /></td>
                  <td className={TD}><RateCell c={r.kpi?.bounces} on={on} /></td>
                  <td className={TD}><RateCell c={r.kpi?.interested} on={on} /></td>
                  <td className={cx(TD, !actions && 'pr-5')}><RateCell c={r.kpi?.meetings} on={on} /></td>
                  {actions && <td className={cx(TD, 'pr-5')}><RowActions r={r} onDone={onChanged} /></td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------- phone / tablet: a card per campaign ----------
function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[10.5px] font-semibold uppercase leading-tight tracking-[0.06em] text-muted">{label}</div>
      <div className="mt-1">{children}</div>
    </div>
  );
}
const Big = ({ children }: { children: ReactNode }) => <span className="tabular block text-lg font-semibold leading-tight text-fg">{children}</span>;

export function CampaignCards({ rows, showClient, canAct, past, onChanged }: { rows: CampaignRowR2[]; showClient: boolean; canAct: boolean; past?: boolean; onChanged: () => void }) {
  return (
    <ul className="grid gap-3 md:grid-cols-2 xl:hidden">
      {rows.map((r) => {
        const on = sends(r);
        return (
          <li key={r.id} onClick={() => go(`campaigns/${r.id}`)} className="min-w-0 cursor-pointer rounded-2xl border border-line bg-surface p-4 shadow-card transition hover:border-line-strong">
            <a href={`#/campaigns/${r.id}`} title={r.name} onClick={(e) => e.stopPropagation()} className="line-clamp-2 break-words text-base font-semibold leading-snug text-fg">{r.name}</a>
            <Chips r={r} showClient={showClient} past={past} />
            {on ? (
              <>
                <div className="mt-3.5 flex items-baseline justify-between gap-2"><span className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted">Progress</span><span className="tabular text-base font-semibold text-fg">{Math.round(r.progress * 100)}%</span></div>
                <div className="mt-1.5"><ProgressBar v={r.progress} /></div>
                <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-4">
                  <Metric label="Total leads"><Big>{r.totalLeads ? num(r.totalLeads) : DASH}</Big></Metric>
                  <Metric label="Contacted"><Big>{num(r.contacted)}</Big></Metric>
                  <Metric label="Emails sent"><Big>{num(r.sent)}</Big></Metric>
                  <Metric label="Replies · %"><RateCell c={r.kpi?.replies} big /></Metric>
                  <Metric label="Bounces · %"><RateCell c={r.kpi?.bounces} big /></Metric>
                  <Metric label="Interested · %"><RateCell c={r.kpi?.interested} big /></Metric>
                  <Metric label="Meetings · %"><RateCell c={r.kpi?.meetings} big /></Metric>
                  <Metric label="Emails / positive reply"><Big>{per(r.kpi?.perPositive)}</Big></Metric>
                  <Metric label="Emails / meeting"><Big>{per(r.kpi?.perMeeting)}</Big></Metric>
                  {!past && <Metric label="Sending inboxes"><InboxChips n={r.accounts} s={r.sending} live={r.group === 'live'} /></Metric>}
                </div>
              </>
            ) : (
              <>
                <Steps steps={r.steps} small className="mt-3.5" />
                <div className="mt-2 text-sm text-fg-2">{r.now ? <><span className="font-semibold">{r.now.label}</span>{r.now.note && <span className="text-muted">: {r.now.note}</span>}</> : DASH}</div>
                {!past && <div className="mt-2.5"><InboxChips n={r.accounts} s={r.sending} live={false} /></div>}
              </>
            )}
            {canAct && !past && <div className="mt-4 border-t border-line pt-3"><RowActions r={r} onDone={onChanged} labels /></div>}
          </li>
        );
      })}
    </ul>
  );
}
