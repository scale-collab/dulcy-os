// Reply in a thread (Alex 2026-11-30: "reply in threads, so we could keep things more organized"). "Reply" on a
// message opens its thread: a panel beside the chat on a computer, a sheet from the bottom on a phone. The agent
// answers inside the thread with that message as its context; the main chat shows "N replies" under the message.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, type ChatMessage, type ChatReplies, type User } from '../api';
import { AGENT_COLOR, Avatar, cx, ErrorBox, Icon, IconButton, Markdown, timeAgo } from '../ui';
import { MessageFiles } from './chatFiles';
import { cardsOf, ChatCard } from './chatCard';
import { SendCard, sendsOf } from './chatSend';
import { MessageActions, ReactionPills, toggleReaction, toggledLocally } from './chatReactions';

/** A computer-wide screen (the thread sits beside the chat); a phone or tablet gets the sheet. */
export function useWide(query = '(min-width: 1024px)'): boolean {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const m = window.matchMedia?.(query); if (!m) return;
    const f = () => setWide(m.matches); f();
    m.addEventListener('change', f); return () => m.removeEventListener('change', f);
  }, [query]);
  return wide;
}

/** "3 replies · 5 m ago" under a message in the main chat. */
export function RepliesLink({ m, onOpen, align = 'left' }: { m: ChatMessage; onOpen: () => void; align?: 'left' | 'right' }) {
  if (!m.replies) return null;
  return (
    <div className={cx('mt-1', align === 'right' && 'flex justify-end')}>
      <button type="button" onClick={onOpen} data-testid="replies-link"
        className="inline-flex min-h-9 items-center gap-1.5 rounded-lg px-1.5 text-sm font-semibold text-accent-ink transition hover:bg-hover">
        <Icon name="reply" size={14} />{m.replies} {m.replies === 1 ? 'reply' : 'replies'}
        {m.lastReply && <span className="font-normal text-muted">· {timeAgo(m.lastReply)}</span>}
      </button>
    </div>
  );
}

/** The thread: the message it hangs under, its replies, and a reply box. */
function ThreadBody({ chatId, agent, messageId, user, onClose, onChanged, header }: {
  chatId: number; agent: string; messageId: number; user: User; onClose: () => void; onChanged: () => void; header?: ReactNode;
}) {
  const owner = user.role === 'owner';
  const [data, setData] = useState<ChatReplies | null>(null);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const load = useCallback(async () => {
    try { setData(await api<ChatReplies>(`/chat/messages/${messageId}/replies`)); setError(''); } catch (e) { setError((e as Error).message); }
  }, [messageId]);
  useEffect(() => { setData(null); setText(''); void load(); }, [load]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [data?.replies.length, pending]);
  useLayoutEffect(() => { const el = input.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 160)}px`; }, [text]);
  const readOnly = !data || data.readOnly;

  const send = async () => {
    const msg = text.trim();
    if (!msg || pending || readOnly) return;
    setPending(msg); setText(''); setError('');
    try {
      await api('/chat', { body: { agent, threadId: chatId, replyTo: messageId, message: msg } });
      await load(); onChanged();
    } catch (e) { setError((e as Error).message); setText(msg); } finally { setPending(null); }
  };
  const react = async (m: ChatMessage, emoji: string) => {
    const patch = (id: number, rs: ChatMessage['reactions']) => setData((d) => d && ({ ...d, parent: d.parent.id === id ? { ...d.parent, reactions: rs } : d.parent, replies: d.replies.map((x) => (x.id === id ? { ...x, reactions: rs } : x)) }));
    patch(m.id, toggledLocally(m.reactions, emoji, user.name));
    try { patch(m.id, await toggleReaction(m.id, emoji)); if (m.id === messageId) onChanged(); } catch (e) { patch(m.id, m.reactions); setError((e as Error).message); }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line py-2 pl-4 pr-2">
        {header}
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold text-fg">Thread</div>
          <div className="truncate text-xs text-muted">with {agent}{data ? ` · ${data.replies.length} ${data.replies.length === 1 ? 'reply' : 'replies'}` : ''}</div>
        </div>
        <IconButton icon="x" label="Close thread" onClick={onClose} />
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pb-4 pt-5" aria-live="polite">
        {!data && !error && <div className="space-y-2" aria-label="Loading"><div className="skeleton h-3 w-1/3" /><div className="skeleton h-14 w-full" /></div>}
        {data && <ThreadMessage m={data.parent} owner={owner} mine={data.parent.role === 'user' && !readOnly} onReact={readOnly ? undefined : (e) => void react(data.parent, e)} />}
        {data && (
          <div className="flex items-center gap-2 text-xs font-medium text-muted">
            <span>{data.replies.length ? `${data.replies.length} ${data.replies.length === 1 ? 'reply' : 'replies'}` : 'No replies yet'}</span><span className="h-px flex-1 bg-line" />
          </div>
        )}
        {data?.replies.map((m) => <ThreadMessage key={m.id} m={m} owner={owner} mine={m.role === 'user' && !readOnly} onReact={readOnly ? undefined : (e) => void react(m, e)} />)}
        {pending && <ThreadMessage m={{ id: -1, role: 'user', author: user.name, text: pending, sources: [], tools: [], created: new Date().toISOString() }} owner={owner} mine />}
        {pending && (
          <div className="flex items-center gap-2 text-sm text-muted anim-fade">
            <Avatar name={agent} size="xs" />
            <span className="flex gap-1" aria-hidden="true">{[0, 1, 2].map((i) => <span key={i} className="typing-dot h-1.5 w-1.5 rounded-full" style={{ background: AGENT_COLOR[agent] }} />)}</span>
            {agent} is looking it up…
          </div>
        )}
        {error && <ErrorBox error={error} />}
        <div ref={end} />
      </div>
      {!readOnly && (
        <form onSubmit={(e) => { e.preventDefault(); void send(); }} className="safe-bottom shrink-0 border-t border-line bg-bg px-3 pb-3 pt-2">
          <div className="flex items-end gap-2 rounded-2xl border border-line-strong bg-surface p-1.5 pl-3 transition focus-within:border-accent focus-within:ring-4 focus-within:ring-accent-soft">
            <textarea ref={input} value={text} onChange={(e) => setText(e.target.value)} rows={1} maxLength={4000} placeholder="Reply in thread…" aria-label="Reply in thread"
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
              className="max-h-[160px] min-h-10 min-w-0 flex-1 resize-none bg-transparent py-2 text-[16px] leading-6 text-fg outline-none placeholder:text-muted" />
            <button type="submit" disabled={!!pending || !text.trim()} aria-label="Send reply"
              className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-ink text-ink-fg transition hover:bg-ink-hover active:scale-95 disabled:opacity-35">
              <Icon name="send" size={17} strokeWidth={2} />
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/** One message inside a thread: compact, with its files, cards and reactions. */
function ThreadMessage({ m, mine, owner, onReact }: { m: ChatMessage; mine: boolean; owner: boolean; onReact?: (emoji: string) => void }) {
  if (mine) {
    return (
      <MessageActions align="right" place="inside" onReact={m.id > 0 ? onReact : undefined} copy={m.text || undefined} label="your message" className="w-full">
        <div className="relative flex flex-col items-end anim-fade hover:z-30 focus-within:z-30">
          {m.text && <div className="max-w-[88%] rounded-2xl rounded-br-md bg-ink px-3.5 py-2 text-ink-fg shadow-card"><div data-copy-text className="select-text whitespace-pre-wrap break-words text-[15px] leading-6">{m.text}</div></div>}
          <div className="max-w-[88%]"><MessageFiles files={m.files} mine /></div>
          <ReactionPills items={m.reactions} onToggle={onReact} align="right" />
        </div>
      </MessageActions>
    );
  }
  const cards = owner ? cardsOf(m.tools) : [];
  const sends = owner ? sendsOf(m.tools) : [];
  return (
    <div className="relative flex items-start gap-2 anim-fade hover:z-30 focus-within:z-30">
      <Avatar name={m.author} size="xs" className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <MessageActions place="inside" onReact={onReact} copy={m.text || undefined} label={`${m.author}'s message`}
          head={<div className="mb-0.5 flex items-center gap-2 text-xs"><span className="font-semibold text-fg">{m.author}</span><span className="text-muted">{timeAgo(m.created)}</span></div>}>
          <div className="rounded-2xl rounded-tl-md border border-line bg-surface px-3.5 py-2.5 shadow-card"><div data-copy-text className="select-text"><Markdown text={m.text} small /></div></div>
        </MessageActions>
        <MessageFiles files={m.files} />
        {cards.map((rec) => <ChatCard key={rec} rec={rec} />)}
        {sends.map((id) => <SendCard key={`send-${id}`} id={id} />)}
        <ReactionPills items={m.reactions} onToggle={onReact} />
      </div>
    </div>
  );
}

export interface ThreadProps { chatId: number; agent: string; messageId: number; user: User; onClose: () => void; onChanged: () => void }

/** Beside the chat on a computer (a column of the Chat grid). */
export function ThreadPanel(p: ThreadProps) {
  const close = useRef(p.onClose); close.current = p.onClose;
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !(e.target as HTMLElement)?.closest?.('[role="toolbar"]')) close.current(); };
    window.addEventListener('keydown', key); return () => window.removeEventListener('keydown', key);
  }, []);
  return (
    <aside aria-label="Thread" data-testid="thread-panel" className="sticky top-10 flex h-[calc(100dvh-5rem)] min-h-0 flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-card anim-fade">
      <ThreadBody {...p} />
    </aside>
  );
}

/** A sheet from the bottom on a phone or tablet: swipe down or tap outside to close. */
export function ThreadSheet(p: ThreadProps) {
  const [drag, setDrag] = useState(0);
  const start = useRef<number | null>(null);
  const close = useRef(p.onClose); close.current = p.onClose;
  useEffect(() => {
    const was = document.body.style.overflow; document.body.style.overflow = 'hidden';
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !(e.target as HTMLElement)?.closest?.('[role="toolbar"]')) close.current(); };
    window.addEventListener('keydown', key);
    return () => { document.body.style.overflow = was; window.removeEventListener('keydown', key); };
  }, []);
  return createPortal(
    <div className="fixed inset-0 z-40">
      <button aria-label="Close thread" tabIndex={-1} onClick={p.onClose} className="absolute inset-0 h-full w-full cursor-default bg-black/40 anim-fade" />
      <div role="dialog" aria-modal="true" aria-label="Thread" data-testid="thread-sheet"
        style={drag ? { translate: `0 ${drag}px` } : undefined}
        className="sheet-panel absolute inset-x-0 bottom-0 flex h-[88dvh] flex-col rounded-t-3xl border border-line bg-bg shadow-pop outline-none">
        <div className="shrink-0 cursor-grab touch-none pb-1 pt-2" data-no-longpress
          onTouchStart={(e) => { start.current = e.touches[0].clientY; }}
          onTouchMove={(e) => { if (start.current !== null) setDrag(Math.max(0, e.touches[0].clientY - start.current)); }}
          onTouchEnd={() => { const d = drag; start.current = null; setDrag(0); if (d > 70) p.onClose(); }}>
          <div aria-hidden="true" className="mx-auto h-1.5 w-10 rounded-full bg-line-strong" />
        </div>
        <ThreadBody {...p} />
      </div>
    </div>,
    document.body,
  );
}
