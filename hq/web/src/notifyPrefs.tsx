// Client notification settings (Alex, 2026-11-30): one switch per type, all on by default, per client (every login of
// the client shares them: its Slack channel and portal list follow them). Used by the portal (Account → Notifications,
// /portal/notify-prefs) and by the client's HQ page (/clients/<rec>/notify-prefs: members read, the owner changes).
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { cx, ErrorBox } from './ui';

export interface NotifyType { key: string; label: string; sub: string; on: boolean }
export interface NotifyPrefsAnswer { types: NotifyType[]; saved: boolean; updatedAt: string | null; canChange: boolean; updatedBy?: string; airtable?: string; field?: string | null }

function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: () => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={onChange} disabled={disabled}
      className={cx("relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition before:absolute before:-inset-2 before:content-[''] disabled:opacity-45", on ? 'border-accent bg-accent' : 'border-line-strong bg-sunken')}>
      <span aria-hidden="true" className={cx('inline-block h-5 w-5 rounded-full bg-surface shadow-card transition', on ? 'translate-x-6' : 'translate-x-1')} />
    </button>
  );
}

/** The list of switches. `path` is the API path; `staff` adds who changed it last and the Airtable copy state. */
export function NotifyPrefsList({ path, staff = false, onSaved }: { path: string; staff?: boolean; onSaved?: () => void }) {
  const [d, setD] = useState<NotifyPrefsAnswer | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const load = useCallback(() => { setError(''); api<NotifyPrefsAnswer>(path).then(setD).catch((e) => setError((e as Error).message)); }, [path]);
  useEffect(load, [load]);
  const flip = async (t: NotifyType) => {
    if (!d?.canChange || busy) return;
    setBusy(t.key); setError('');
    setD({ ...d, types: d.types.map((x) => (x.key === t.key ? { ...x, on: !t.on } : x)) });
    try { setD(await api<NotifyPrefsAnswer>(path, { body: { prefs: { [t.key]: !t.on } } })); onSaved?.(); }
    catch (e) { setError((e as Error).message); load(); }
    finally { setBusy(''); }
  };
  if (error && !d) return <ErrorBox error={error} retry={load} />;
  if (!d) return <div className="h-40 animate-pulse rounded-2xl bg-sunken" />;
  return (
    <div>
      {error && <div className="mb-3"><ErrorBox error={error} /></div>}
      <ul className="divide-y divide-line">
        {d.types.map((t) => (
          <li key={t.key} className="flex items-center gap-3 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-[15px] font-medium text-fg">{t.label}</div>
              <div className="text-sm text-muted">{t.sub}</div>
            </div>
            <Toggle on={t.on} label={t.label} disabled={!d.canChange || busy === t.key} onChange={() => flip(t)} />
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-muted">
        {staff
          ? [d.saved ? `Changed by ${d.updatedBy || 'someone'}${d.updatedAt ? ` on ${new Date(d.updatedAt).toLocaleDateString()}` : ''}` : 'Never changed: everything on (the default)',
            d.airtable && d.airtable !== 'saved' && d.airtable !== 'off' ? `Client record: ${d.airtable}` : '',
            !d.canChange ? 'Only the owner changes these' : ''].filter(Boolean).join(' · ')
          : 'These apply to everyone on your team: your Slack channel and this portal.'}
      </p>
    </div>
  );
}
