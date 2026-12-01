// The reply box (Inbox redevelopment, 2026-11-28): Echo's draft, editable in place, with
//   - unfilled placeholders highlighted in the box and Send blocked while one remains (placeholders.ts;
//     the server refuses them too);
//   - "See changes" (word diff vs Echo's draft) once it is edited;
//   - length / tone hints (never a block);
//   - "Ask Echo to rewrite": one-tap changes or a typed one, through Echo's own drafting stage. Nothing
//     is sent by a rewrite: the new draft lands in this box.
// useDraft() never overwrites what someone is typing: a new Echo version that arrives live replaces an
// untouched box at once, and waits behind "Use Echo's new version / Keep mine" when the box was edited.
import { forwardRef, useEffect, useMemo, useRef, useState, useImperativeHandle } from 'react';
import { api, type InboxThread } from '../../api';
import { findPlaceholders } from '../../placeholders';
import { Avatar, Button, cx, Icon, Pill, showToast } from '../../ui';
import { Diff, INBOX_FACE } from './parts';
import { draftHints } from './draftTools';

export interface DraftState {
  draft: string; setDraft: (s: string) => void;
  /** The Echo draft the box compares with (the newest one taken in). */
  base: string; edited: boolean; holes: string[];
  /** A new Echo version that arrived while the box was edited ('' = none). */
  incoming: string; takeIncoming: () => void; keepMine: () => void; reset: () => void;
  /** CC / BCC typed for this one reply (Alex 2026-12-01), added to the client's own defaults. Comma separated. */
  cc: string; setCc: (s: string) => void; bcc: string; setBcc: (s: string) => void;
}
/** The send body: the verdict, the edited text and this reply's CC / BCC (both views). */
export function sendBody(s: DraftState): Record<string, unknown> {
  const copies = { ...(s.cc.trim() ? { cc: s.cc } : {}), ...(s.bcc.trim() ? { bcc: s.bcc } : {}) };
  return s.edited ? { verdict: 'edited', text: s.draft, ...copies } : { verdict: 'approve', ...copies };
}
const EMAIL = /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/;
/** '' = fine, else what is wrong with a typed CC / BCC list. */
export const copiesProblem = (x: string) => { const p = x.split(/[;,\s]+/).map((e) => e.trim()).filter(Boolean); return p.some((e) => !EMAIL.test(e)) ? 'Not a valid email address' : p.length > 5 ? 'At most 5 addresses' : ''; };

export function useDraft(serverDraft: string): DraftState {
  const [draft, setDraft] = useState(serverDraft);
  const [base, setBase] = useState(serverDraft);
  const [incoming, setIncoming] = useState('');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const latest = useRef({ draft, base }); latest.current = { draft, base };
  useEffect(() => {
    const { draft: d, base: b } = latest.current;
    if (serverDraft === b) return;
    if (d.trim() === b.trim()) { setBase(serverDraft); setDraft(serverDraft); setIncoming(''); }
    else setIncoming(serverDraft);
  }, [serverDraft]);
  const holes = useMemo(() => findPlaceholders(draft), [draft]);
  return {
    draft, setDraft, base, edited: draft.trim() !== base.trim(), holes, incoming,
    takeIncoming: () => { setBase(incoming); setDraft(incoming); setIncoming(''); },
    keepMine: () => { setBase(incoming); setIncoming(''); },
    reset: () => setDraft(base),
    cc, setCc, bcc, setBcc,
  };
}

export interface DraftEditorHandle { focus: () => void; focusRewrite: () => void }

/** Text with the placeholders marked, drawn behind the (transparent) textarea so they show in the box. */
function Backdrop({ text, holes }: { text: string; holes: string[] }) {
  if (!holes.length) return null;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = `${text}\n`.split(new RegExp(`(${holes.map(esc).join('|')})`, 'g'));
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words rounded-xl border border-transparent px-4 py-3.5 text-base leading-relaxed text-transparent">
      {parts.map((p, i) => (holes.includes(p) ? <mark key={i} className="rounded bg-warn/30 text-transparent ring-2 ring-warn/60">{p}</mark> : <span key={i}>{p}</span>))}
    </div>
  );
}

export const DraftEditor = forwardRef<DraftEditorHandle, {
  t: InboxThread; s: DraftState; act: boolean; busy?: boolean; onSend?: () => void; compact?: boolean;
  /** Called after a rewrite was queued (the caller watches for the new draft). */
  onRewriting?: () => void;
}>(function DraftEditor({ t, s, act, busy, onSend, onRewriting }, ref) {
  const box = useRef<HTMLTextAreaElement>(null);
  const askBox = useRef<HTMLInputElement>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [ask, setAsk] = useState('');
  const [asking, setAsking] = useState('');
  const [askMsg, setAskMsg] = useState<{ tone: 'good' | 'bad' | 'plain'; text: string } | null>(null);
  useImperativeHandle(ref, () => ({
    focus: () => { const b = box.current; if (b) { b.focus(); b.setSelectionRange(b.value.length, b.value.length); } },
    focusRewrite: () => askBox.current?.focus(),
  }), []);
  // The box grows with the text (no inner scroll on a phone).
  useEffect(() => { const b = box.current; if (b) { b.style.height = 'auto'; b.style.height = `${Math.min(b.scrollHeight + 2, 900)}px`; } }, [s.draft, act]);
  const hints = useMemo(() => draftHints(s.draft, { length: t.settings?.length }), [s.draft, t.settings?.length]);
  const rw = t.rewrite;
  const busyRewrite = !!asking || !!rw?.busy;

  const rewrite = async (body: { quick?: string; ask?: string }, label: string) => {
    if (busyRewrite) return;
    setAsking(label); setAskMsg(null);
    try {
      const r = await api<{ ok: true; dryRun: boolean }>(`/inbox/${t.row.id}/rewrite`, { body });
      setAsk('');
      setAskMsg(r.dryRun ? { tone: 'plain', text: 'Asked. Echo is not switched live yet (dry run), so no new draft will be written.' } : { tone: 'good', text: `Echo is rewriting it (“${label}”). The new version appears in this box in a moment. Nothing is sent.` });
      onRewriting?.();
    } catch (e) {
      setAskMsg({ tone: 'bad', text: (e as Error).message });
    } finally { setAsking(''); }
  };
  const last = rw?.last;
  // 2026-12-01: a rewrite that changed nothing (or could not be made) says why, never "Rewritten".
  const why = (n: string) => n.replace(/^Not (?:redone|rewritten):\s*/i, '').replace(/^Echo couldn't make that change:\s*/i, '');
  const lastLine = !last ? '' : last.outcome === 'working' ? `Echo is rewriting it (“${last.ask}”, asked by ${last.by})…` : last.outcome === 'failed' ? `Echo couldn't make that change (“${last.ask}”): ${why(last.note)}` : last.outcome === 'done' ? `Rewritten (“${last.ask}”, asked by ${last.by}).` : '';

  return (
    <section aria-label="Echo's draft" className="rounded-2xl border-2 border-dashed border-accent/50 bg-surface p-4 shadow-card sm:p-5">
      <div className="mb-3 flex min-h-8 flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Avatar name={INBOX_FACE} size="sm" />
          <div><div className="text-sm font-semibold text-fg">{act ? 'Your reply (Echo wrote it)' : "Echo's draft"}</div><div className="text-xs text-muted">{act ? 'Not sent yet. Change anything you like, then send.' : 'Not waiting for approval.'}</div></div>
          {s.edited && <Pill tone="accent" icon="pen">edited</Pill>}
        </div>
        {s.edited && act && (
          <div className="flex items-center gap-1">
            <button onClick={() => setShowDiff((v) => !v)} aria-expanded={showDiff} className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-sm font-medium text-muted hover:bg-hover hover:text-fg"><Icon name="layers" size={14} />{showDiff ? 'Hide changes' : 'See changes'}</button>
            <button onClick={s.reset} className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-sm font-medium text-muted hover:bg-hover hover:text-fg"><Icon name="undo" size={14} />Undo edits</button>
          </div>
        )}
      </div>

      {s.incoming && act && (
        <div role="status" className="mb-3 flex flex-col gap-2 rounded-xl border border-info/30 bg-info-soft px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
          <span className="font-medium text-info">Echo wrote a new version while you were editing.</span>
          <div className="flex gap-2"><Button tone="accent" onClick={s.takeIncoming} className="min-h-10 px-3 text-sm">Use Echo's new version</Button><Button onClick={s.keepMine} className="min-h-10 px-3 text-sm">Keep mine</Button></div>
        </div>
      )}

      {t.offeredTimes.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5 text-sm"><span className="font-medium text-fg-2">Times from the calendar:</span>{t.offeredTimes.map((x) => <Pill key={x} tone="good" icon="clock">{x}</Pill>)}</div>
      )}

      {act ? (
        <div className="relative">
          <Backdrop text={s.draft} holes={s.holes} />
          <textarea ref={box} value={s.draft} onChange={(e) => s.setDraft(e.target.value)} aria-label="Reply" data-unsaved={s.edited ? 'true' : undefined} rows={Math.min(16, Math.max(5, s.draft.split('\n').length + 1))}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && onSend) { e.preventDefault(); onSend(); } }}
            className={cx('relative w-full resize-y rounded-xl border px-4 py-3.5 text-base leading-relaxed text-fg outline-none transition focus:border-accent focus:ring-4 focus:ring-accent-soft', s.holes.length ? 'border-warn/60 bg-transparent' : 'border-accent/40 bg-accent-soft/40 focus:bg-surface')} />
        </div>
      ) : <div className="whitespace-pre-wrap break-words rounded-xl border-l-2 border-accent bg-accent-soft/40 px-4 py-3.5 text-base leading-relaxed text-fg">{s.draft || '(no draft)'}</div>}

      {act && <Copies t={t} s={s} />}
      {act && s.holes.length > 0 && <p role="alert" className="mt-2 flex items-start gap-1.5 text-sm font-medium text-warn"><Icon name="alert" size={15} className="mt-0.5" />Replace the highlighted part before sending: {s.holes.slice(0, 3).join(', ')}. Send stays off until then.</p>}
      {act && showDiff && s.edited && <div className="mt-3 rounded-xl border border-line bg-sunken/60 p-3"><div className="mb-1 text-xs font-semibold text-muted">Your changes vs Echo's draft</div><Diff before={s.base} after={s.draft} /></div>}
      {act && hints.length > 0 && (
        <ul aria-label="Hints" className="mt-3 flex flex-wrap gap-1.5">
          {hints.map((h) => <li key={h.text} className={cx('inline-flex min-w-0 max-w-full items-start gap-1 rounded-2xl px-2.5 py-1 text-xs font-medium leading-snug', h.tone === 'good' ? 'bg-good-soft text-good' : 'bg-warn-soft text-warn')}><Icon name={h.tone === 'good' ? 'check' : 'alert'} size={12} strokeWidth={2.2} className="mt-0.5 shrink-0" /><span className="min-w-0">{h.text}</span></li>)}
        </ul>
      )}

      {act && rw && (
        <div className="mt-4 border-t border-line pt-4">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-sm"><Icon name="sparkles" size={15} className="text-accent-ink" /><span className="font-semibold text-fg">Don't like it? Ask Echo to rewrite</span>{!rw.live && <Pill>Echo not live yet: dry run</Pill>}<span className="text-xs text-muted">{rw.left} of {rw.perDay ?? 5} left today for this conversation{rw.leftThisHour !== undefined ? ` · you have ${rw.leftThisHour} of ${rw.perHour ?? 30} left this hour` : ''}</span></div>
          <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1 [scrollbar-width:none] sm:flex-wrap">
            {rw.quick.map((q) => (
              <button key={q.key} disabled={busyRewrite || rw.left <= 0 || rw.leftThisHour === 0 || busy} onClick={() => void rewrite({ quick: q.key }, q.label)}
                className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface px-3.5 text-sm font-medium text-fg-2 transition hover:bg-hover disabled:opacity-45">
                {asking === q.label ? 'Asking…' : q.label}
              </button>
            ))}
          </div>
          <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (ask.trim()) void rewrite({ ask }, ask.trim()); }}>
            <label className="min-w-0 flex-1"><span className="sr-only">What should Echo change?</span>
              <input ref={askBox} value={ask} onChange={(e) => setAsk(e.target.value)} maxLength={300} placeholder='Or say what to change, e.g. "offer Tuesday"'
                onKeyDown={(e) => { if (e.key === 'Escape') (e.target as HTMLInputElement).blur(); }}
                className="min-h-11 w-full rounded-xl border border-line bg-surface px-3.5 text-[15px] text-fg outline-none placeholder:text-faint focus:border-accent focus:ring-4 focus:ring-accent-soft" />
            </label>
            <Button type="submit" icon="sparkles" disabled={!ask.trim() || busyRewrite || rw.left <= 0 || rw.leftThisHour === 0 || busy} className="min-h-11 shrink-0 px-3 text-sm">Rewrite</Button>
          </form>
          {!askMsg && (rw.left <= 0 || rw.leftThisHour === 0) && (
            <p role="status" className="mt-2 text-sm text-warn">{rw.left <= 0 ? `This conversation was rewritten ${rw.perDay ?? 5} times today (the limit is ${rw.perDay ?? 5} per conversation per day): edit it by hand.` : `You used ${rw.perHour ?? 30} rewrites in the last hour (the limit is ${rw.perHour ?? 30} per person per hour): edit by hand, or try again later.`}</p>
          )}
          {(askMsg || lastLine || rw.busy) && (
            <p role="status" className={cx('mt-2 text-sm', askMsg?.tone === 'bad' ? 'text-bad' : askMsg?.tone === 'good' || rw.busy ? 'text-info' : 'text-muted')}>
              {rw.busy && !askMsg ? <><span className="mr-1.5 inline-block h-2 w-2 animate-pulse rounded-full bg-info align-middle" />Echo is rewriting it… the new version appears here.</> : askMsg?.text || lastLine}
            </p>
          )}
        </div>
      )}
    </section>
  );
});

/** CC / BCC on this reply: the client's defaults (its replier settings) and what you add here. */
function Copies({ t, s }: { t: InboxThread; s: DraftState }) {
  const [open, setOpen] = useState(!!(s.cc || s.bcc));
  const d = t.copies;
  const defaults = [d?.cc.length ? `CC ${d.cc.join(', ')}` : '', d?.bcc.length ? `BCC ${d.bcc.join(', ')}` : ''].filter(Boolean).join(' · ');
  const input = 'min-h-10 w-full rounded-xl border bg-surface px-3 text-sm text-fg outline-none placeholder:text-faint focus:border-accent focus:ring-4 focus:ring-accent-soft';
  return (
    <div className="mt-2 text-sm" data-testid="copies">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-muted">CC / BCC: <span className="text-fg-2">{defaults || (s.cc || s.bcc ? '' : 'none')}{defaults && (s.cc || s.bcc) ? ' · ' : ''}{[s.cc && `CC ${s.cc}`, s.bcc && `BCC ${s.bcc}`].filter(Boolean).join(' · ')}</span>{defaults ? <span className="text-faint"> (client default)</span> : null}</span>
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="inline-flex min-h-9 items-center rounded-lg px-1.5 font-medium text-accent-ink hover:underline">{open ? 'Hide' : 'Add CC / BCC'}</button>
      </div>
      {d?.problem && <p className="mt-1 text-warn">{d.problem}</p>}
      {open && (
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {([['CC', s.cc, s.setCc], ['BCC', s.bcc, s.setBcc]] as const).map(([label, v, set]) => {
            const bad = v.trim() ? copiesProblem(v) : '';
            return (
              <label key={label} className="block"><span className="text-xs font-medium text-muted">{label} (this reply only)</span>
                <input type="text" inputMode="email" value={v} onChange={(e) => set(e.target.value)} placeholder="name@company.com, other@company.com" maxLength={600}
                  className={cx(input, bad ? 'border-bad' : 'border-line')} aria-invalid={!!bad} />
                {bad && <span className="text-xs text-bad">{bad}</span>}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Toast after a press (the same words in both views). */
export function toastSent(prospect: string, edited: boolean) {
  showToast({ tone: 'good', text: `${edited ? 'Your edit' : 'Reply'} to ${prospect} goes out within a minute.` });
}
