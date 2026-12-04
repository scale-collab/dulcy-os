// Talk about a card in chat (Alex, 2026-11-30): "we talk about it in the chat and then it remembers that so when I hit
// approve it knows." A Decision card inside the chat (the agent's show_card / set_agreed): title, agent, client, the
// "Agreed in chat" line, and Approve / Request changes / Reject. The buttons call the same routes as Decisions
// (POST /decisions/<id>, /decisions/<id>/changes), as the person signed in: only this tap approves, never the agent.
// Owner only (the server refuses everyone else). An Echo reply draft is sent from Decisions, not from here.
// Request changes (2026-12-02): after "Send" the card is locked ("<agent> is making the changes…", a bar, time left) and
// the widget follows to the revised card when it replaces this one (the server follows old → new).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ChatCardView } from '../api';
import { Button, cx, ErrorBox, go, Icon, Pill, showToast, timeAgo } from '../ui';
import { DictateButton } from './dictate';
import { useLive } from '../live';
import { isLocked, RevisedNotes, RevisionLock, revisedNotes } from './revisionLock';

/** The tools whose card shows in the chat: show_card / set_agreed, start_list's "Start List Only" card (Alex 2026-12-02), and
 *  Cole's contract cards (resend / void / change and resend, Alex 2026-12-03). */
const CARD_TOOLS = ['show_card', 'set_agreed', 'start_list', 'resend_contract', 'void_contract', 'change_and_resend_contract'];
/** The cards an answer shows: one widget per card, in the order the agent showed or agreed them. */
export function cardsOf(tools: { name: string; card?: string; note: string }[]): string[] {
  const out: string[] = [];
  for (const t of tools) if (t.card && CARD_TOOLS.includes(t.name) && !t.note.startsWith('error') && !out.includes(t.card)) out.push(t.card);
  return out;
}

const CARD_CHANGED = 'hq-chat-card-changed';

export function ChatCard({ rec }: { rec: string }) {
  const [v, setV] = useState<ChatCardView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'idle' | 'changes' | 'reject'>('idle');
  const [notes, setNotes] = useState('');
  const [done, setDone] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  const load = useCallback(() => { api<ChatCardView>(`/chat/cards/${rec}`).then((x) => { setV(x); setError(''); }).catch((e) => setError(e.message)); }, [rec]);
  useEffect(load, [load]);
  // The same card can show twice (in the chat and in its reply thread): deciding one refreshes the other (Alex
  // 2026-12-04: rejected in the thread, the chat copy still said "Waiting on you").
  useEffect(() => { const f = (e: Event) => { if ((e as CustomEvent<string>).detail === rec) load(); }; window.addEventListener(CARD_CHANGED, f); return () => window.removeEventListener(CARD_CHANGED, f); }, [rec, load]);
  // While locked: follow the card (live, and a slow poll) until the revised card replaces it.
  const locked = isLocked(v?.revision);
  // Live while it can still change: locked (being revised) or waiting on a decision made somewhere else (Decisions page, Slack).
  useLive(['decisions'], load, { enabled: locked || !!v?.card.pending, delayMs: 1_000 });
  useEffect(() => { if (!locked) return; const t = window.setInterval(load, 10_000); return () => window.clearInterval(t); }, [locked, load]);
  // The card the buttons act on: the one shown (the revised card once the widget followed it).
  const id = v?.card.id ?? rec;
  useEffect(() => { setDone(''); }, [id]); // the revised card replaced this one: start clean
  useEffect(() => { if (mode === 'changes') window.setTimeout(() => box.current?.focus(), 30); }, [mode]);

  const act = async (what: 'approve' | 'reject' | 'changes') => {
    if (busy) return;
    if (what === 'changes' && notes.trim().length < 3) { setError('Write what should change first.'); box.current?.focus(); return; }
    setBusy(true); setError('');
    try {
      if (what === 'changes') {
        const r = await api<{ note: string }>(`/decisions/${id}/changes`, { body: { text: notes.trim() } });
        setDone(r.note || 'Sent back with your notes.'); setNotes('');
        showToast({ text: 'Sent back with your notes', tone: 'good' });
      } else {
        const r = await api<{ status: string; task?: { agent: string; id: number } }>(`/decisions/${id}`, { body: { verdict: what } });
        setDone(what === 'approve' ? (r.task ? `Approved. On ${r.task.agent}'s list (HQ task #${r.task.id})${v?.agreed ? ' with the Agreed line as the instruction' : ''}.` : `Approved${v?.agreed ? ': the Agreed line goes with it' : ''}.`) : 'Rejected. Nothing is done.');
        showToast({ text: what === 'approve' ? 'Approved' : 'Rejected', tone: what === 'approve' ? 'good' : 'plain' });
      }
      setMode('idle');
      load();
      window.dispatchEvent(new CustomEvent(CARD_CHANGED, { detail: rec }));
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  if (!v) {
    return error ? <div className="mt-2"><ErrorBox error={error} /></div>
      : <div className="mt-2 h-24 rounded-2xl border border-line bg-sunken skeleton" aria-label="Loading the card" />;
  }
  const c = v.card;
  const open = c.pending && !c.isReply && !locked;
  const statusTone = c.status === 'Approved' || c.status === 'Done' ? 'good' : c.status === 'Rejected' || c.status === 'Failed' ? 'bad' : 'info';
  return (
    <div className="mt-2 overflow-hidden rounded-2xl border-2 border-accent/40 bg-surface shadow-card anim-fade" data-testid="chat-card">
      <div className="flex items-center gap-2 border-b border-line bg-sunken px-4 py-2 text-xs font-semibold uppercase tracking-[0.08em] text-muted">
        <Icon name="check" size={14} />Decision card
        <Pill tone={locked ? 'info' : statusTone} className="ml-auto normal-case tracking-normal">{locked ? 'Making changes' : c.pending ? (v.revisedFrom ? 'Revised · waiting on you' : 'Waiting on you') : c.status || 'Decided'}</Pill>
      </div>
      <div className="px-4 py-3">
        <div className="break-words text-[15px] font-semibold leading-snug text-fg">{c.title}</div>
        <div className="mt-0.5 text-xs text-muted">{[c.agent, c.client].filter(Boolean).join(' · ')}{c.action && c.action !== 'None' ? ` · On approve: ${c.action}` : ''}</div>
        {/* A revised card: what changed / what could not be done, on top (Alex 2026-12-02). */}
        <RevisedNotes {...revisedNotes(c.issue)} compact />
        {c.fix && <div className="mt-2 line-clamp-4 whitespace-pre-wrap break-words text-sm leading-relaxed text-fg-2">{c.fix}</div>}
        {v.agreed ? (
          <div className="mt-3 rounded-xl border border-good/30 bg-good-soft px-3 py-2.5 text-sm">
            <div className="text-xs font-semibold text-good">Agreed in chat{v.agreed.versions > 1 ? ` (updated ${v.agreed.versions - 1}×)` : ''} · {timeAgo(v.agreed.at)}</div>
            <div className="mt-0.5 whitespace-pre-wrap break-words leading-relaxed text-fg">{v.agreed.text}</div>
          </div>
        ) : c.pending && !c.isReply ? <div className="mt-3 text-xs text-muted">Nothing agreed in chat yet: approving runs the card as it is.</div> : null}
        {v.revision && <RevisionLock r={v.revision} compact />}
        {done && !locked && <div role="status" className="mt-3 flex gap-2 rounded-xl bg-info-soft px-3 py-2 text-sm text-fg-2"><Icon name="check" size={15} className="mt-0.5 text-info" />{done}</div>}
        {c.isReply && c.pending && <div className="mt-3 text-sm text-fg-2">A reply draft is edited and sent from Decisions.</div>}
        {error && <p role="alert" className="mt-2 text-sm font-medium text-bad">{error}</p>}
      </div>

      {open && mode === 'changes' && (
        <div className="border-t border-line px-4 py-3">
          <label htmlFor={`chat-changes-${rec}`} className="block text-sm font-semibold text-fg">What should {c.agent || 'Ada'} change?</label>
          <textarea id={`chat-changes-${rec}`} ref={box} value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} maxLength={4000}
            className="mt-2 w-full resize-y rounded-xl border border-line-strong bg-surface px-3 py-2.5 text-base leading-relaxed text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft" />
          <div className="mt-2 flex flex-wrap items-center gap-2 sm:justify-end">
            <Button disabled={busy} onClick={() => { setMode('idle'); setNotes(''); setError(''); }}>Cancel</Button>
            <DictateButton box={box} value={notes} onChange={setNotes} disabled={busy} />
            <Button tone="primary" icon="send" disabled={busy || notes.trim().length < 3} onClick={() => void act('changes')}>{busy ? 'Sending…' : 'Send'}</Button>
          </div>
        </div>
      )}
      {open && mode === 'reject' && (
        <div className="border-t border-line px-4 py-3">
          <div className="text-sm text-fg">Reject this card? Nothing is done.</div>
          <div className="mt-2 grid grid-cols-2 gap-2 sm:flex sm:justify-end">
            <Button disabled={busy} onClick={() => setMode('idle')}>Cancel</Button>
            <Button tone="danger" icon="x" disabled={busy} onClick={() => void act('reject')}>{busy ? 'Saving…' : 'Reject'}</Button>
          </div>
        </div>
      )}
      {open && mode === 'idle' && (
        <div className="grid grid-cols-[1fr_1.25fr_1.25fr] gap-2 border-t border-line px-3 py-3">
          <Button tone="danger" compact icon="x" disabled={busy} onClick={() => setMode('reject')}>Reject</Button>
          <Button compact icon="pen" disabled={busy} onClick={() => { setMode('changes'); setError(''); }}>Changes</Button>
          <Button tone="accent" compact icon="check" disabled={busy} onClick={() => void act('approve')}>{busy ? 'Saving…' : 'Approve'}</Button>
        </div>
      )}
      <button onClick={() => go(`decisions/${id}`)} className={cx('flex min-h-10 w-full items-center gap-1 border-t border-line px-4 text-xs font-semibold text-accent-ink transition hover:bg-hover')}>
        Open in Decisions<Icon name="arrowRight" size={13} />
      </button>
    </div>
  );
}
