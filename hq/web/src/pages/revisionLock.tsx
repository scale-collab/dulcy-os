// Request changes (Alex, 2026-12-02): "if you request changes, it takes away the ability to approve or reject". While a
// card's revision is working, the card shows "<agent> is making the changes…", a simple bar and an estimated time left
// (from how long that kind of revision took before; it need not be exact). After a timeout or a failure the card is
// unlocked again with one line saying so. Decisions and the chat card both use this.
import { useEffect, useState } from 'react';
import type { CardRevision } from '../api';
import { Icon } from '../ui';

/** Is the card locked (no Approve / Reject / Later)? */
export const isLocked = (r?: CardRevision | null) => !!r && r.state === 'working';

/** "about 2 min left" / "under a minute left" / "taking a little longer than usual". Pure. */
export function timeLeft(startedAt: string, expectedMs: number, now = Date.now()): { pct: number; text: string } {
  const elapsed = Math.max(0, now - Date.parse(startedAt));
  const exp = Math.max(10_000, expectedMs || 60_000);
  const pct = Math.min(95, Math.round((elapsed / exp) * 100));
  const left = exp - elapsed;
  if (left <= 0) return { pct, text: 'Taking a little longer than usual…' };
  if (left < 60_000) return { pct, text: 'Under a minute left' };
  return { pct, text: `About ${Math.ceil(left / 60_000)} min left` };
}

export function RevisionLock({ r, compact }: { r: CardRevision; compact?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  const working = r.state === 'working';
  useEffect(() => { if (!working) return; const t = window.setInterval(() => setNow(Date.now()), 1_000); return () => window.clearInterval(t); }, [working]);
  if (!working) {
    return (
      <div role="status" className="mt-4 flex items-start gap-2 rounded-xl border border-warn/30 bg-warn-soft px-3 py-2.5 text-sm text-fg-2" data-testid="revision-ended">
        <Icon name="alert" size={15} className="mt-0.5 shrink-0 text-warn" /><span className="min-w-0 break-words">{r.note}</span>
      </div>
    );
  }
  const t = timeLeft(r.startedAt, r.expectedMs, now);
  return (
    <div role="status" aria-live="polite" className={compact ? 'mt-3 rounded-xl border border-accent/30 bg-accent-soft/40 px-3 py-2.5' : 'mt-5 rounded-2xl border-2 border-accent/40 bg-accent-soft/40 px-4 py-3'} data-testid="revision-lock">
      <div className="flex items-center gap-2 text-sm font-semibold text-fg"><Icon name="pen" size={15} className="text-accent-ink" />{r.note}</div>
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-line" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={t.pct} aria-label="Revision progress">
        <div className="h-full rounded-full bg-accent transition-[width] duration-700 ease-out" style={{ width: `${t.pct}%` }} />
      </div>
      <div className="mt-1.5 flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-xs text-muted">
        <span className="tabular">{t.text}</span>
        <span>Locked: the revised card replaces this one.</span>
      </div>
      {r.notes && !compact && <div className="mt-2 line-clamp-3 whitespace-pre-wrap break-words text-xs text-fg-2"><span className="font-semibold">Your notes: </span>{r.notes}</div>}
    </div>
  );
}
