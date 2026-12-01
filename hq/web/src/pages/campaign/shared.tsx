// Round 2 campaigns (2026-11-27): the pieces the Campaign Center and Lead List Center pages share.
// Buttons: every press opens a sheet that says what it does and what it spends, then needs a confirm;
// a button that cannot be pressed says why; a button with no engine path yet says "comes next".
// The server decides who may press (owner only) and checks everything again.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, type ActionR2, type AutomationR2, type PhonePreviewR, type PressR2 } from '../../api';
import { Button, cx, Icon, IconButton, Pill, showToast } from '../../ui';

/** Dates in HQ use slashes (Round 2 rule): 11/27. */
export const slash = (iso: string) => { if (!iso) return ''; const d = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso); return Number.isNaN(d.getTime()) ? '' : `${d.getMonth() + 1}/${d.getDate()}`; };
export const slashTime = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : `${slash(iso)} ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`; };
export const num = (x: number) => x.toLocaleString('en-US');
export const rate = (n: number, d: number) => (d > 0 ? `${Math.round((n / d) * 1000) / 10}%` : '–');

/** A panel: from the bottom on the phone, from the right on a computer. Esc or ✕ closes. */
export function Sheet({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  // Keep the latest onClose without re-running the effect: callers pass a new arrow on every render,
  // and re-running it re-focused the panel on each keystroke (the phone keyboard closed while typing).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const was = document.body.style.overflow; document.body.style.overflow = 'hidden';
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') closeRef.current(); };
    window.addEventListener('keydown', key);
    return () => { document.body.style.overflow = was; window.removeEventListener('keydown', key); before?.focus?.(); };
  }, []);
  return createPortal(
    <div className="fixed inset-0 z-40">
      <button aria-label="Close" tabIndex={-1} onClick={onClose} className="absolute inset-0 h-full w-full cursor-default bg-black/40 anim-fade" />
      <div ref={panel} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}
        className="sheet-panel absolute inset-x-0 bottom-0 flex max-h-[92dvh] flex-col rounded-t-3xl border border-line bg-bg shadow-pop outline-none md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:w-[min(560px,100%)] md:rounded-none md:rounded-l-3xl">
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2 sm:px-6">
          <span className="flex-1 truncate pt-1 text-sm font-semibold text-muted">{label}</span>
          <IconButton icon="x" label="Close" onClick={onClose} />
        </div>
        <div className="safe-bottom min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6 pt-5 sm:px-6">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/** The confirm sheet: what the button does, what it spends, dry run, optional notes; then Confirm. */
export function ConfirmSheet({ a, what, endpoint, extra, onClose, onDone }: { a: ActionR2; what: string; endpoint: string; extra?: Record<string, unknown>; onClose: () => void; onDone: (r: PressR2) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState('');
  // A press that spends per item shows the exact count and the most it can cost first (e.g. Get phone numbers).
  const [pv, setPv] = useState<PhonePreviewR | null>(null);
  const [pvError, setPvError] = useState('');
  useEffect(() => {
    if (!a.preview) return;
    api<PhonePreviewR>(a.preview).then(setPv).catch((e) => setPvError((e as Error).message));
  }, [a.preview]);
  const waitingPreview = !!a.preview && !pv;
  const press = async () => {
    setBusy(true); setError('');
    try {
      const r = await api<PressR2>(endpoint, { body: { action: a.key, confirm: true, ...(a.needsNotes ? { notes } : {}), ...extra } });
      showToast({ text: r.message, tone: 'good', ms: 7000 });
      onDone(r); onClose();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Sheet label={a.label} onClose={onClose}>
      <h2 className="text-[20px] font-bold leading-tight text-fg">{a.label}</h2>
      <div className="mt-1 text-sm text-muted">{what}</div>
      <dl className="mt-5 space-y-4 text-[15px] leading-6">
        <div><dt className="text-xs font-semibold uppercase tracking-wide text-muted">What it does</dt><dd className="mt-1 text-fg-2">{a.does}</dd></div>
        <div><dt className="text-xs font-semibold uppercase tracking-wide text-muted">Spends or changes</dt><dd className="mt-1 text-fg-2">{a.spends || 'Nothing: free, no outside change.'}</dd></div>
        {a.preview && (
          <div><dt className="text-xs font-semibold uppercase tracking-wide text-muted">Preview</dt>
            <dd className="mt-1 text-fg-2">{pv ? <PhonePreviewLines pv={pv} /> : pvError ? <span className="text-bad">{pvError}</span> : 'Counting…'}</dd>
          </div>
        )}
        {a.dryRun && <div className="rounded-xl bg-info-soft px-3.5 py-2.5 text-sm text-info">Dry run on the server: the engine runs every check but spends nothing and changes nothing outside until this stage is switched on (LIVE_STAGES).</div>}
      </dl>
      {a.needsNotes && (
        <label className="mt-5 block">
          <span className="text-xs font-semibold uppercase tracking-wide text-muted">What to change</span>
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={5} maxLength={4000} placeholder="e.g. Shorter Email 1; lead with the missed-calls number"
            className="mt-1.5 w-full rounded-xl border border-line bg-surface px-3.5 py-2.5 text-[15px] text-fg outline-none placeholder:text-faint focus:border-accent focus:ring-4 focus:ring-accent-soft" />
        </label>
      )}
      {error && <div role="alert" className="mt-4 rounded-xl bg-bad-soft px-3.5 py-2.5 text-sm text-bad">{error}</div>}
      <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button onClick={onClose}>Cancel</Button>
        <Button tone={a.tone === 'danger' ? 'danger' : 'primary'} disabled={busy || waitingPreview || (a.needsNotes && notes.trim().length < 3)} onClick={press} icon="check">{busy ? 'Sending…' : `Confirm: ${a.label}`}</Button>
      </div>
    </Sheet>
  );
}

/**
 * Round 4 (Alex 2026-11-28: the campaign page "could look easier, it's so elongated"): one small row of
 * buttons. A button that cannot be pressed stays visible, greyed; tapping it says why (a toast, so it
 * works on the phone too). Pause acts at once; every other press opens its confirm sheet.
 */
export function CompactActions({ actions, what, endpoint, onDone, className, extra }: { actions: ActionR2[]; what: string; endpoint: string; onDone: () => void; className?: string; extra?: Record<string, unknown> }) {
  const [open, setOpen] = useState<ActionR2 | null>(null);
  const pauseNow = async (a: ActionR2) => {
    try {
      const r = await api<PressR2>(endpoint, { body: { action: a.key, confirm: true, ...extra } });
      showToast({ text: r.message, tone: 'good', ms: 7000 }); onDone();
    } catch (e) { showToast({ text: (e as Error).message, tone: 'bad', ms: 8000 }); }
  };
  const live = actions.filter((a) => !a.comesNext);
  const next = actions.filter((a) => a.comesNext);
  if (!actions.length) return null;
  return (
    <div className={cx('flex flex-wrap items-center gap-1.5', className)} role="toolbar" aria-label="Campaign actions">
      {live.map((a) => (
        <button key={a.key} type="button" aria-disabled={!a.enabled} title={a.enabled ? `${a.does}${a.spends ? ` Spends: ${a.spends}${a.dryRun ? ' (dry run)' : ''}` : ''}` : a.why}
          onClick={() => (!a.enabled ? showToast({ text: `${a.label}: ${a.why}`, tone: 'plain', ms: 6000 }) : a.key === 'pause' ? void pauseNow(a) : setOpen(a))}
          className={cx('inline-flex min-h-10 items-center rounded-lg px-3 text-sm font-semibold transition sm:min-h-9',
            !a.enabled ? 'cursor-default border border-line bg-surface text-faint'
              : a.tone === 'primary' ? 'bg-ink text-ink-fg shadow-card hover:bg-ink-hover'
                : a.tone === 'danger' ? 'border border-bad-line bg-surface text-bad hover:bg-bad-soft' : 'border border-line-strong bg-surface text-fg hover:bg-hover')}>
          {a.label}{a.enabled && a.dryRun && <span className="ml-1.5 text-[11px] font-medium opacity-70">dry run</span>}
        </button>
      ))}
      {next.length > 0 && <span className="px-1 text-xs text-faint" title={next.map((a) => `${a.label}: ${a.does}`).join('\n')}>+{next.length} coming ({next.map((a) => a.label).join(', ')})</span>}
      {open && <ConfirmSheet a={open} what={what} endpoint={endpoint} extra={extra} onClose={() => setOpen(null)} onDone={onDone} />}
    </div>
  );
}

/** A row of buttons. Disabled buttons show why underneath (on a computer, also on hover). */
export function ActionBar({ actions, what, endpoint, onDone, className, extra }: { actions: ActionR2[]; what: string; endpoint: string; onDone: () => void; className?: string; extra?: Record<string, unknown> }) {
  const [open, setOpen] = useState<ActionR2 | null>(null);
  // Alex 2026-11-27: Pause acts at once (no "are you sure"); Launch keeps one last confirm.
  const pauseNow = async (a: ActionR2) => {
    try {
      const r = await api<PressR2>(endpoint, { body: { action: a.key, confirm: true, ...extra } });
      showToast({ text: r.message, tone: 'good', ms: 7000 }); onDone();
    } catch (e) { showToast({ text: (e as Error).message, tone: 'bad', ms: 8000 }); }
  };
  const live = actions.filter((a) => !a.comesNext);
  const next = actions.filter((a) => a.comesNext);
  if (!actions.length) return null;
  return (
    <div className={className}>
      {live.length > 0 && (
        <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {live.map((a) => (
            <li key={a.key} className="min-w-0">
              <Button tone={!a.enabled ? 'quiet' : a.tone === 'primary' ? 'primary' : a.tone === 'danger' ? 'danger' : 'quiet'} disabled={!a.enabled} onClick={() => (a.key === 'pause' ? void pauseNow(a) : setOpen(a))} title={a.enabled ? a.does : a.why} className="w-full">{a.label}</Button>
              <div className={cx('mt-1 px-1 text-xs leading-snug', a.enabled ? 'text-muted' : 'text-faint')}>{a.enabled ? (a.spends ? `Spends: ${a.spends}${a.dryRun ? ' (dry run)' : ''}` : 'Free') : a.why}</div>
            </li>
          ))}
        </ul>
      )}
      {next.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs text-muted">
          <span>Comes next in HQ:</span>
          {next.map((a) => <span key={a.key} title={a.does}><Pill>{a.label}</Pill></span>)}
        </div>
      )}
      {open && <ConfirmSheet a={open} what={what} endpoint={endpoint} extra={extra} onClose={() => setOpen(null)} onDone={onDone} />}
    </div>
  );
}

/** "Automation status": what the engine is doing on this record (Engine Status / Message). */
export function AutomationStatus({ a, className }: { a: AutomationR2; className?: string }) {
  const st = a.engineAction ? 'Pressed' : a.engineStatus || a.processing || 'Not started';
  const tone = /fail|needs review/i.test(st) ? 'bad' : /done|completed/i.test(st) ? 'good' : /queued|running|waiting|pressed/i.test(st) ? 'info' : 'plain';
  const msg = a.engineAction ? `${a.engineAction}: sent to the engine, it starts within about 30 seconds.` : a.engineMessage || a.workflowMessage || '';
  return (
    <div className={cx('rounded-2xl border px-4 py-3', tone === 'bad' ? 'border-bad-line bg-bad-soft' : tone === 'info' ? 'border-line bg-info-soft' : 'border-line bg-sunken', className)}>
      <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-fg">
        <Icon name={tone === 'info' ? 'refresh' : tone === 'bad' ? 'alert' : 'activity'} size={16} className={cx(tone === 'info' && 'animate-spin')} />
        Automation status <Pill tone={tone as 'bad' | 'good' | 'info' | 'plain'}>{st}</Pill>
      </div>
      {msg && <div className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-6 text-fg-2">{msg}</div>}
      {a.error && <div className="mt-1.5 whitespace-pre-wrap break-words text-sm text-bad">{a.error}</div>}
      {a.topupStatus && <div className="mt-1.5 text-sm text-fg-2">Top-up: {a.topupStatus}{a.topupMessage ? ` · ${a.topupMessage}` : ''}</div>}
    </div>
  );
}

export function Stat({ label, v, sub, tone }: { label: string; v: string; sub?: string; tone?: 'bad' | 'warn' | 'good' }) {
  return (
    <div className="min-w-0 rounded-2xl border border-line bg-surface p-4 shadow-card">
      <div className="text-xs font-medium text-muted max-sm:leading-snug sm:truncate">{label}</div>
      <div className={cx('tabular mt-1 text-[22px] font-bold leading-none tracking-tight', tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : tone === 'good' ? 'text-good' : 'text-fg')}>{v}</div>
      {sub && <div className="mt-1.5 text-xs text-muted max-sm:leading-snug sm:truncate">{sub}</div>}
    </div>
  );
}

/** Tabs as a segmented control (phone: scrolls inside itself, never the page). */
export function Tabs<K extends string>({ tabs, value, onChange, label }: { tabs: { key: K; label: string; count?: number }[]; value: K; onChange: (k: K) => void; label: string }) {
  return (
    <div role="tablist" aria-label={label} className="flex max-w-full gap-1 overflow-x-auto rounded-xl border border-line bg-sunken p-1">
      {tabs.map((t) => (
        <button key={t.key} role="tab" aria-selected={value === t.key} onClick={() => onChange(t.key)}
          className={cx('min-h-9 shrink-0 whitespace-nowrap rounded-lg px-3.5 text-sm font-semibold transition', value === t.key ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>
          {t.label}{typeof t.count === 'number' && <span className="tabular ml-1.5 text-xs text-muted">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** "Get phone numbers" preview (2026-11-30): leads, already have LinkedIn, will search for LinkedIn (cost), phone lookups (max cost). */
function PhonePreviewLines({ pv }: { pv: PhonePreviewR }) {
  const n = (x: number) => (x ?? 0).toLocaleString('en-US');
  const usd = (x: number) => `$${x >= 1 ? x.toFixed(2) : String(Math.round(x * 1000) / 1000)}`;
  const skipped = (pv.skippedNoKey ?? 0) + (pv.skippedNoName ?? 0) + (pv.searchedNone ?? 0);
  const rows: [string, string][] = [
    ['Leads', n(pv.contacts)],
    ['Already have LinkedIn', n(pv.haveLinkedIn)],
    ['Will search for LinkedIn', pv.searchOn ? `${n(pv.toSearch)} · about ${usd(pv.searchCost)}` : '0 · SERPER_API_KEY not set'],
    ['Phone lookups', `at most ${n(pv.toLookUp)} · at most ${n(pv.maxCredits)} credits`],
  ];
  return (
    <>
      <dl data-testid="phone-preview" className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 rounded-xl border border-line bg-sunken px-3.5 py-2.5 text-sm">
        {rows.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted">{k}</dt><dd className="tabular text-right font-semibold text-fg">{v}</dd></div>)}
      </dl>
      {skipped > 0 && <div className="mt-1.5 text-xs text-muted">{n(skipped)} without LinkedIn are skipped (no phone lookup).</div>}
      <div className="mt-1.5 text-sm">{pv.text}</div>
    </>
  );
}
