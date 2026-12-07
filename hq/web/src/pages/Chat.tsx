// Chat like Slack (Batch 4b, Alex 2026-11-27): several chats per agent; Chat opens on the chat you
// had open last; keep asking in the same chat (no need to reopen history); "New chat"; archive old
// chats (hidden, restorable). Suggested questions per agent change daily (from the server).
// Links: #/chat/<agent> (your last chat), #/chat/<agent>/<id>, #/chat/<agent>/new, and
// #/chat/<agent>?ask=<question> (a new chat with the question typed in, not sent).
// The "… is looking it up" line belongs to the question in flight: its agent, its chat only
// (chatState.ts; it used to follow whichever agent was on screen).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { api, type ChatFile, type ChatMessage, type ChatSuggestions, type ChatThread, type ChatThreadFull, type User } from '../api';
// Chat files (Alex 2026-11-29): 📎 / paste / drop to attach (owner only); files on messages with Open + Download.
import { AttachmentChips, CHAT_FILE_ACCEPT, MessageFiles, useAttachments } from './chatFiles';
import { AGENT_COLOR, Avatar, cx, ErrorBox, go, Icon, Label, Markdown, Pill, timeAgo, useCounts, useRoute } from '../ui';
import { useKeyboardDock } from '../keyboardDock';
import { afterReply, parseChatHash, pendingFor, threadOfHash, typingIn, type ChatView, type PendingAsk } from './chatState';
import { TalkButton } from './VoiceMode';
import { DictateButton } from './dictate';
import { useChatPresence } from '../presence';
// Talk about a card in chat (Alex 2026-11-30): the card the agent showed or agreed, with Approve / Request changes / Reject (owner only).
import { cardsOf, ChatCard } from './chatCard';
import { SendCard, sendsOf } from './chatSend';
// Agents message you in chat (Alex 2026-11-30): unread badges per agent and chat; their own messages are marked.
import { refreshChatUnread } from '../chatUnread';
import { useLive } from '../live';
// Reactions and reply threads (Alex 2026-11-30: "react to chats with emojis and reply in threads ... yes, no, maybe so").
import { MessageActions, ReactionPills, toggleReaction, toggledLocally } from './chatReactions';
import { RepliesLink, ThreadPanel, ThreadSheet, useWide } from './chatThread';
import { useStickToBottom } from './chatScroll';

const AGENTS = ['Ada', 'Atlas', 'Scribe', 'Scout', 'Echo', 'Riley', 'Cole', 'Ledger', 'Sienna'];
const ROLE: Record<string, string> = { Ada: 'COO', Atlas: 'Clients + campaigns', Scribe: 'Copy and offers', Scout: 'Lead lists', Echo: 'Inbox', Riley: 'Automation', Cole: 'Sales', Ledger: 'Money', Sienna: 'Content' };
/** Replace the address without a new history step (and without reloading the view). */
const replaceHash = (path: string) => window.history.replaceState(null, '', `#/${path}`);

export default function Chat({ user }: { user: User; agent?: string; threadId?: number }) {
  const agents = AGENTS.filter((a) => user.role === 'owner' || (a !== 'Ledger' && a !== 'Sienna'));
  const route = useRoute();
  const hash = typeof window === 'undefined' ? '' : window.location.hash;
  const [view, setView] = useState<ChatView | null>(null);
  const [thread, setThread] = useState<ChatThreadFull | null>(null);
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [archived, setArchived] = useState<ChatThread[] | null>(null);
  // One question in flight per chat; other agents can be asked meanwhile (Alex 2026-12-02).
  const [pendings, setPendings] = useState<PendingAsk[]>([]);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [showList, setShowList] = useState(false);
  // The reply thread open beside the chat (a message id), from #/chat/<agent>/<id>?thread=<message id>.
  const [replyOpen, setReplyOpen] = useState<number | null>(null);
  // The side thread panel needs room next to the messages (Alex 2026-12-04: "squeezed on desktop"): below 1280 px it opens as a sheet.
  const wide = useWide('(min-width: 1280px)');
  // Alex 2026-11-29: the agent and the chats stay reachable at the top however long the conversation is
  // (a pinned bar under the top menu); tap the agent to switch.
  const [showAgents, setShowAgents] = useState(false);
  useEffect(() => {
    if (!showAgents && !showList) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setShowAgents(false); setShowList(false); } };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [showAgents, showList]);
  const [showArchived, setShowArchived] = useState(false);
  // Round 6 (Alex 2026-11-28): archived chats older than 30 days stay hidden until "Show older".
  const [showOlder, setShowOlder] = useState(false);
  const [questions, setQuestions] = useState<string[]>([]);
  const owner = user.role === 'owner';
  const att = useAttachments(owner);
  const [pendingFiles, setPendingFiles] = useState<ChatFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const msgs = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const viewRef = useRef<ChatView | null>(null);
  const pendingsRef = useRef<PendingAsk[]>([]);
  // Phone: the reply box stays on top of the keyboard while typing (Alex 2026-12-02).
  const composerRef = useRef<HTMLFormElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  pendingsRef.current = pendings;
  viewRef.current = view;
  const threadRef = useRef<ChatThreadFull | null>(null);
  threadRef.current = thread;

  // Unsent text is kept per chat, so backing out and coming back keeps it (Alex 2026-12-03).
  const composeKey = view ? `hq:compose:${view.agent}:${view.threadId ?? 'new'}` : '';
  useEffect(() => {
    if (!composeKey) return;
    let saved = '';
    try { saved = localStorage.getItem(composeKey) ?? ''; } catch { /* private mode */ }
    if (saved) setText((cur) => cur || saved);
  }, [composeKey]);
  const typed = (v: string) => {
    setText(v);
    const k = viewRef.current ? `hq:compose:${viewRef.current.agent}:${viewRef.current.threadId ?? 'new'}` : '';
    try { if (k) { if (v.trim()) localStorage.setItem(k, v); else localStorage.removeItem(k); } } catch { /* private mode */ }
  };

  // The address → what is on screen. `route` is a new array on every hashchange (a click or a link),
  // never on our own replaceHash, so this runs once per navigation.
  useEffect(() => {
    // Chat with no agent in the link (the Chat tab): open the agent you were last talking to, not always Ada (Alex, 2026-12-07).
    if (/^#?\/?chat\/?(\?.*)?$/.test(window.location.hash)) {
      let last = '';
      try { last = localStorage.getItem('hq:chat-agent') ?? ''; } catch { /* private mode */ }
      if (agents.includes(last)) replaceHash(`chat/${last}${window.location.hash.includes('?') ? window.location.hash.slice(window.location.hash.indexOf('?')) : ''}`);
    }
    const r = parseChatHash(window.location.hash, agents);
    setError(''); setShowList(false); setReplyOpen(r.threadId ? threadOfHash(window.location.hash) : null);
    // "Ask for an update" (Team) used to leave a draft here: still read once.
    let draft = '';
    try { draft = sessionStorage.getItem('hq:chat-draft') ?? ''; sessionStorage.removeItem('hq:chat-draft'); } catch { /* private mode */ }
    if (r.ask || r.fresh) {
      setView({ agent: r.agent, threadId: null }); setThread(null); setText(r.ask || draft);
      if (r.ask) replaceHash(`chat/${r.agent}/new`);
      return;
    }
    if (r.threadId) { setView({ agent: r.agent, threadId: r.threadId }); setText(draft); return; }
    // No chat in the link: open the one you had open last (or a new chat).
    setView(null); setThread(null); setText(draft);
    let live = true;
    api<{ threadId: number | null }>(`/chat/latest?agent=${r.agent}`)
      .then((x) => { if (!live) return; if (x.threadId) replaceHash(`chat/${r.agent}/${x.threadId}`); setView({ agent: r.agent, threadId: x.threadId }); })
      .catch(() => { if (live) setView({ agent: r.agent, threadId: null }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route]);

  const name = view?.agent ?? parseChatHash(hash, agents).agent;
  useEffect(() => { if (view?.agent) { try { localStorage.setItem('hq:chat-agent', view.agent); } catch { /* private mode */ } } }, [view?.agent]);
  const loadThreads = useCallback(() => {
    api<{ threads: ChatThread[] }>(`/chat/threads?agent=${name}`).then((r) => setThreads(r.threads)).catch(() => undefined);
    if (showArchived) api<{ threads: ChatThread[] }>(`/chat/threads?agent=${name}&archived=1`).then((r) => setArchived(r.threads)).catch(() => undefined);
  }, [name, showArchived]);
  useEffect(() => { setArchived(null); }, [name]);
  useEffect(loadThreads, [loadThreads]);
  const counts = useCounts();
  const unreadOf = (a: string) => counts[`chat:${a}`] ?? 0;
  useEffect(() => {
    setQuestions([]);
    let live = true;
    api<ChatSuggestions>(`/chat/suggestions?agent=${name}`).then((r) => { if (live) setQuestions(r.questions); }).catch(() => undefined);
    return () => { live = false; };
  }, [name]);
  // The chat on screen.
  useEffect(() => {
    if (!view?.threadId) { setThread(null); return; }
    if (threadRef.current?.id === view.threadId && threadRef.current.agent === view.agent) return; // just loaded by send()
    let live = true;
    api<{ thread: ChatThreadFull }>(`/chat/threads/${view.threadId}`).then((r) => { if (live) { setThread(r.thread); if (r.thread.messages.some((m) => m.unread)) { void refreshChatUnread(); loadThreads(); } } }).catch((e) => { if (live) setError(e.message); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view?.agent, view?.threadId]);
  // An agent's new message (agentMessages.ts): the chat on screen and the chat list reload (opening it reads it).
  useLive(['chat'], () => {
    loadThreads();
    const v = viewRef.current;
    if (!v?.threadId || pendingFor(v, pendingsRef.current).here) return;
    api<{ thread: ChatThreadFull }>(`/chat/threads/${v.threadId}`).then((r) => {
      const now = viewRef.current;
      if (now?.threadId === r.thread.id && r.thread.messages.length !== threadRef.current?.messages.length) { setThread(r.thread); if (r.thread.messages.some((m) => m.unread)) void refreshChatUnread(); }
    }).catch(() => undefined);
  }, { delayMs: 700, fallbackMs: 0 });

  // This chat is on screen: its answers are not pushed to the phone while you look at it (presence.ts).
  useChatPresence(view ? { agent: view.agent, conversationId: view.threadId } : null);

  const { here: pending, elsewhere } = pendingFor(view, pendings);
  const typing = view ? typingIn(view, pending) : null;
  // Phone (Alex 2026-12-01): a chat opens at the newest message (the bottom), like iMessage, and stays there as messages,
  // cards and images arrive, unless you scrolled up to read; then "↓ New messages" brings you back (chatScroll.ts).
  const stick = useStickToBottom(msgs, `${view?.agent ?? ''}/${view?.threadId ?? 'new'}/${thread ? thread.id : '-'}`);
  useLayoutEffect(() => { const el = input.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 200)}px`; }, [text]);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const msg = text.trim();
    const files = att.ready;
    if ((!msg && !files.length) || pending || !view || att.busy) return;
    // The question remembers who was asked and in which chat (the bug: it used whatever was on screen).
    const asked: PendingAsk = { agent: view.agent, threadId: view.threadId, text: msg };
    setPendings((ps) => [...ps, asked]); setPendingFiles(files); setError(''); setText(''); att.clear();
    try { localStorage.removeItem(`hq:compose:${asked.agent}:${asked.threadId ?? 'new'}`); } catch { /* private mode */ }
    stick.toBottom(); // your own message: always back to the newest
    try {
      const r = await api<{ threadId: number; agent: string }>('/chat', { body: { agent: asked.agent, message: msg, threadId: asked.threadId ?? undefined, ...(files.length ? { files: files.map((f) => f.id) } : {}) } });
      const now = viewRef.current;
      if (now) {
        const next = afterReply(now, asked, r.threadId);
        if (next.threadId === r.threadId && next.agent === asked.agent) {
          const t = await api<{ thread: ChatThreadFull }>(`/chat/threads/${r.threadId}`);
          if (now.threadId !== r.threadId) replaceHash(`chat/${asked.agent}/${r.threadId}`);
          setView(next); setThread(t.thread);
        }
      }
      loadThreads();
    } catch (err) {
      const v = viewRef.current;
      if (v && v.agent === asked.agent && v.threadId === asked.threadId) { setError((err as Error).message); setText(msg); }
      // Not sent: the files go back into the box (they are still waiting on the server).
      att.restore(files);
    } finally { setPendings((ps) => ps.filter((p) => p !== asked)); setPendingFiles([]); }
  };

  // Voice mode talked into this chat (or started one): show what was said.
  const afterVoice = async (agent: string, id: number | null) => {
    if (!id) return;
    try {
      const t = await api<{ thread: ChatThreadFull }>(`/chat/threads/${id}`);
      const now = viewRef.current;
      if (now && now.agent === agent) {
        if (now.threadId !== id) replaceHash(`chat/${agent}/${id}`);
        setView({ agent, threadId: id }); setThread(t.thread);
      }
      loadThreads();
    } catch (e) { setError((e as Error).message); }
  };

  // Reply threads: open / close keep the address (so a link or a push opens the same thread).
  const openReplies = (id: number) => { if (!view?.threadId) return; setReplyOpen(id); replaceHash(`chat/${view.agent}/${view.threadId}?thread=${id}`); };
  const closeReplies = () => { setReplyOpen(null); const v = viewRef.current; if (v?.threadId) replaceHash(`chat/${v.agent}/${v.threadId}`); };
  const reloadThread = () => {
    const v = viewRef.current; if (!v?.threadId) return;
    api<{ thread: ChatThreadFull }>(`/chat/threads/${v.threadId}`).then((r) => { if (viewRef.current?.threadId === r.thread.id) setThread(r.thread); }).catch(() => undefined);
    loadThreads();
  };
  // A reaction shows at once, then the server's count replaces it (a failure puts it back).
  const reactOn = async (m: ChatMessage, emoji: string) => {
    const patch = (rs: ChatMessage['reactions']) => setThread((t) => t && ({ ...t, messages: t.messages.map((x) => (x.id === m.id ? { ...x, reactions: rs } : x)) }));
    patch(toggledLocally(m.reactions, emoji, user.name));
    try { patch(await toggleReaction(m.id, emoji)); } catch (e) { patch(m.reactions); setError((e as Error).message); }
  };

  const archive = async (t: { id: number }, on: boolean) => {
    try {
      await api(`/chat/threads/${t.id}/archive`, { body: { archived: on } });
      if (on && view?.threadId === t.id) go(`chat/${name}`); // opens the next chat you had open
      if (!on) go(`chat/${name}/${t.id}`);
      loadThreads();
    } catch (e) { setError((e as Error).message); }
  };

  const mine = threads.filter((t) => t.askedBy === 'user' && t.mine !== false);
  const adaAsks = threads.filter((t) => t.askedBy !== 'user');
  const readOnly = !!thread && (thread.askedBy !== 'user' || thread.mine === false);
  useKeyboardDock(composerRef, !readOnly && !!view, msgs, columnRef);
  const shownAgent = readOnly ? thread!.agent : name;
  const empty = !thread?.messages.length && !typing;
  const current = view?.threadId ? mine.find((t) => t.id === view.threadId) ?? null : null;
  const title = readOnly ? (thread!.askedBy !== 'user' ? `${thread!.askedBy} asked ${thread!.agent}` : thread!.title || 'Chat') : view?.threadId ? (thread?.title || current?.title || 'Chat') : 'New chat';
  const pick = (t: ChatThread) => { setShowList(false); go(`chat/${t.agent}/${t.id}`); };

  const chatList = (
    <div className="space-y-4">
      <button onClick={() => { setShowList(false); go(`chat/${name}/new`); }} className="flex min-h-11 w-full items-center gap-2 rounded-xl border border-dashed border-line-strong px-3 text-sm font-semibold text-accent-ink transition hover:bg-hover">
        <Icon name="plus" size={16} />New chat with {name}
      </button>
      <div>
        <Label className="mb-1 px-1">Chats with {name}</Label>
        {mine.length ? <ThreadLinks threads={mine} active={view?.threadId ?? null} onPick={pick} onArchive={(t) => void archive(t, true)} />
          : <div className="px-1 py-2 text-sm text-muted">No chats yet.</div>}
      </div>
      {adaAsks.length > 0 && <div><Label className="mb-1 px-1">{name === 'Ada' ? "Ada's conversations with the team" : `Asked by the team`}</Label><ThreadLinks threads={adaAsks} active={view?.threadId ?? null} onPick={pick} prefix /></div>}
      <div>
        <button onClick={() => setShowArchived((v) => !v)} aria-expanded={showArchived} className="flex min-h-10 w-full items-center justify-between gap-2 rounded-lg px-1 text-xs font-semibold uppercase tracking-[0.08em] text-muted transition hover:text-fg">
          <span className="inline-flex items-center gap-1.5"><Icon name="folder" size={14} />Archived</span><Icon name="chevronDown" size={14} className={cx('transition', showArchived && 'rotate-180')} />
        </button>
        {showArchived && (archived === null ? <div className="px-1 py-2 text-sm text-muted">Loading…</div>
          : archived.length ? (() => {
            const { recent, older } = splitArchived(archived);
            const shown = showOlder ? archived : recent;
            return (
              <>
                {shown.length ? <ThreadLinks threads={shown} active={view?.threadId ?? null} onPick={pick} onRestore={(t) => void archive(t, false)} />
                  : <div className="px-1 py-2 text-sm text-muted">Nothing archived in the last 30 days.</div>}
                {older.length > 0 && (
                  <button onClick={() => setShowOlder((v) => !v)} aria-expanded={showOlder} className="mt-1 inline-flex min-h-10 items-center gap-1 px-1 text-sm font-semibold text-accent-ink">
                    {showOlder ? 'Hide older' : `Show older (${older.length})`}<Icon name="chevronDown" size={14} className={cx('transition', showOlder && 'rotate-180')} />
                  </button>
                )}
              </>
            );
          })()
            : <div className="px-1 py-2 text-sm text-muted">Nothing archived.</div>)}
      </div>
    </div>
  );

  return (
    <div className={cx('lg:grid lg:gap-8', replyOpen && wide && view?.threadId ? 'lg:grid-cols-[minmax(0,1fr)_minmax(320px,380px)] 2xl:grid-cols-[248px_minmax(0,1fr)_400px]' : 'mx-auto max-w-[1072px] lg:grid-cols-[248px_minmax(0,1fr)]')}>
      {/* Agents and their chats: a rail on desktop; on the phone a strip plus the Chats panel. With a thread open the
          rail makes room for it (it comes back on a very wide screen). */}
      <aside className={cx('hidden', replyOpen && wide && view?.threadId ? '2xl:block' : 'lg:block')}>
        <div className="sticky top-10 max-h-[calc(100dvh-5rem)] overflow-y-auto pb-6">
          <Label className="mb-2 px-2">Talk to</Label>
          <nav aria-label="Agents" className="space-y-0.5">
            {agents.map((a) => (
              <button key={a} onClick={() => go(`chat/${a}`)} aria-current={a === name ? 'page' : undefined}
                className={cx('flex min-h-11 w-full items-center gap-3 rounded-xl px-2 text-left transition', a === name ? 'bg-hover' : 'hover:bg-hover')}>
                <Avatar name={a} size="sm" />
                <span className="min-w-0 flex-1"><span className={cx('block text-sm leading-tight', a === name ? 'font-semibold text-fg' : 'font-medium text-fg-2')}>{a}</span><span className="block truncate text-xs text-muted">{ROLE[a]}</span></span>
                {pendings.some((p) => p.agent === a) && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: AGENT_COLOR[a] }} aria-label={`${a} is answering`} />}
                <UnreadBadge n={unreadOf(a)} agent={a} />
              </button>
            ))}
          </nav>
          <div className="mt-6 border-t border-line pt-4">{chatList}</div>
        </div>
      </aside>

      {/* Phone (Alex 2026-11-29: the reply box rose as he scrolled to the end): the page's bottom padding is swapped
          for exactly the bottom bar's height, so at the end of the chat the pinned reply box sits where it always does.
          Phone (Alex 2026-11-30: a new chat had a gap above the agent row and under the reply box): the column cancels the
          page's top padding and is at least the screen minus the top menu, so the agent row sits under the menu and the
          reply box sits on the bottom bar even before the first message. */}
      <div ref={columnRef} className="-mb-[calc(6.5rem+env(safe-area-inset-bottom))] -mt-5 flex min-h-[calc(100dvh-3.5rem-env(safe-area-inset-top))] min-w-0 flex-col pb-[calc(4rem+env(safe-area-inset-bottom))] md:mb-0 md:mt-0 md:min-h-[calc(100dvh-6rem)] md:pb-0"
        onDragOver={owner && !readOnly ? (e) => { if (Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); setDragging(true); } } : undefined}
        onDragLeave={owner ? (e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); } : undefined}
        onDrop={owner && !readOnly ? (e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); setDragging(false); void att.add(e.dataTransfer.files); input.current?.focus(); } : undefined}>
        {/* Phone and tablet (Alex 2026-11-29; the computer keeps its side rail and this row as before): pinned under the top menu: who you are talking to, the
            agent picker, Chats, Archive and New stay one tap away however far down the conversation is. */}
        <div className="sticky top-[calc(3.5rem+env(safe-area-inset-top))] z-40 -mx-4 mb-4 border-b border-line bg-bg/90 px-4 py-2 backdrop-blur-md sm:-mx-6 sm:px-6 md:top-0 lg:static lg:mx-0 lg:bg-transparent lg:px-0 lg:pb-4 lg:pt-0 lg:backdrop-blur-none">
          <div className="flex items-center justify-between gap-2">
            <button onClick={() => { setShowAgents((v) => !v); setShowList(false); }} aria-haspopup="listbox" aria-expanded={showAgents}
              aria-label={`Talking to ${shownAgent}. Switch agent`}
              className="-ml-1 flex min-h-12 min-w-0 items-center gap-3 rounded-xl px-1 py-1 text-left transition hover:bg-hover lg:pointer-events-none">
              <Avatar name={shownAgent} />
              <span className="min-w-0">
                <span className="flex items-center gap-1">
                  <span className="truncate text-lg font-semibold tracking-tight text-fg">{readOnly ? title : name}</span>
                  <Icon name="chevronDown" size={16} className={cx('shrink-0 text-muted transition lg:hidden', showAgents && 'rotate-180')} />
                  {agents.some((a) => a !== name && unreadOf(a) > 0) && <span className="h-2 w-2 shrink-0 rounded-full bg-accent lg:hidden" aria-label="Unread messages from other agents" />}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
                  {readOnly ? <><Icon name="lock" size={12} /><span className="truncate">Saved conversation · read only</span></>
                    : <span className="truncate">{title}{thread?.archived ? ' · archived' : ''} · {ROLE[name]}</span>}
                </span>
              </span>
            </button>
            <div className="flex shrink-0 items-center gap-1">
              <button onClick={() => { setShowList((v) => !v); setShowAgents(false); }} aria-expanded={showList} className={cx('inline-flex min-h-11 items-center gap-1.5 rounded-xl px-3 text-sm font-medium transition hover:bg-hover lg:hidden', showList ? 'bg-hover text-fg' : 'text-fg-2')}>
                <Icon name="history" size={16} />Chats
              </button>
              {!readOnly && view?.threadId && !thread?.archived && (
                <button onClick={() => void archive({ id: view.threadId! }, true)} title="Archive this chat" aria-label="Archive this chat" className="inline-flex min-h-11 items-center gap-1.5 rounded-xl px-3 text-sm font-medium text-fg-2 transition hover:bg-hover">
                  <Icon name="folder" size={16} /><span className="hidden sm:inline">Archive</span>
                </button>
              )}
              {(view?.threadId || readOnly) && <button onClick={() => { setShowAgents(false); setShowList(false); go(`chat/${name}/new`); }} className="inline-flex min-h-11 items-center gap-1.5 rounded-xl px-3 text-sm font-semibold text-accent-ink transition hover:bg-hover"><Icon name="plus" size={16} /><span className="hidden sm:inline">New chat</span><span className="sm:hidden">New</span></button>}
            </div>
          </div>
          {(showAgents || showList) && (
            <>
              <button aria-label="Close" tabIndex={-1} onClick={() => { setShowAgents(false); setShowList(false); }} className="fixed inset-0 -z-10 cursor-default lg:hidden" />
              <div className="absolute inset-x-4 top-full mt-2 max-h-[min(70dvh,560px)] overflow-y-auto overscroll-contain rounded-2xl border border-line bg-surface p-2 shadow-pop anim-fade sm:inset-x-6 lg:hidden">
                {showAgents ? (
                  <nav aria-label="Agents" role="listbox">
                    {agents.map((a) => (
                      <button key={a} role="option" aria-selected={a === name} onClick={() => { setShowAgents(false); go(`chat/${a}`); }}
                        className={cx('flex min-h-12 w-full items-center gap-3 rounded-xl px-2 text-left transition', a === name ? 'bg-hover' : 'hover:bg-hover')}>
                        <Avatar name={a} size="sm" />
                        <span className="min-w-0 flex-1"><span className={cx('block text-[15px] leading-tight', a === name ? 'font-semibold text-fg' : 'font-medium text-fg-2')}>{a}</span><span className="block truncate text-xs text-muted">{ROLE[a]}</span></span>
                        {pendings.some((p) => p.agent === a) && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: AGENT_COLOR[a] }} aria-label={`${a} is answering`} />}
                        <UnreadBadge n={unreadOf(a)} agent={a} />
                        {a === name && <Icon name="check" size={16} className="shrink-0 text-accent-ink" />}
                      </button>
                    ))}
                  </nav>
                ) : <div className="p-2">{chatList}</div>}
              </div>
            </>
          )}
        </div>

        {/* Hovered messages rise to z-30 (reaction menu); the top bar and reply box sit at z-40 so a message never
            covers them while scrolling (Alex 2026-12-07 screenshot). */}
        <div ref={msgs} className="flex-1 space-y-5" aria-live="polite" data-testid="chat-messages">
          {!view && <div className="space-y-3 py-6" aria-label="Opening your last chat"><div className="skeleton h-4 w-1/3" /><div className="skeleton h-16 w-2/3" /><div className="skeleton ml-auto h-10 w-1/2" /></div>}
          {view && empty && (
            <div className="flex flex-col items-center py-10 text-center anim-in">
              <Avatar name={name} size="xl" />
              <div className="mt-4 text-lg font-semibold tracking-tight">Ask {name} anything</div>
              <div className="mx-auto mt-1 max-w-sm text-sm text-muted">{name === 'Ada' ? 'Ada looks it up, asks the right agent for you, and tells you where the answer came from.' : `${name} answers from the data and says where it came from. Read only: nothing is sent or changed from chat.`}</div>
            </div>
          )}
          {view && !readOnly && questions.length > 0 && empty && (
            <div className="mx-auto -mt-2 flex max-w-xl flex-wrap justify-center gap-2">
              <span className="w-full text-xs font-medium text-muted">Ideas for today</span>
              {questions.map((q) => (
                <button key={q} onClick={() => { setText(q); input.current?.focus(); }} className="min-h-10 rounded-full border border-line bg-surface px-3.5 text-left text-sm text-fg-2 shadow-card transition hover:border-line-strong hover:text-fg">{q}</button>
              ))}
            </div>
          )}
          {thread?.parentId && <button onClick={() => go(`chat/Ada/${thread.parentId}`)} className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-accent-ink"><Icon name="arrowLeft" size={15} />Back to Ada's chat</button>}
          {thread?.messages.map((m) => <Bubble key={m.id} m={m} mine={m.role === 'user' && !readOnly} owner={owner}
            onReact={readOnly ? undefined : (e) => void reactOn(m, e)} onReply={readOnly ? undefined : () => openReplies(m.id)} onOpenReplies={() => openReplies(m.id)} replyActive={replyOpen === m.id} />)}
          {typing && pending && !(thread?.messages.at(-1)?.role === 'user' && thread.messages.at(-1)?.text === pending.text) && <Bubble m={{ id: -1, role: 'user', author: user.name, text: pending.text, sources: [], tools: [], created: new Date().toISOString(), files: pendingFiles }} mine />}
          {typing && (
            <div className="flex items-end gap-2.5 anim-fade">
              <Avatar name={typing} size="sm" />
              <div className="rounded-2xl rounded-bl-md border border-line bg-surface px-4 py-3 shadow-card">
                <div className="flex items-center gap-2 text-sm text-muted">
                  <span className="flex gap-1" aria-hidden="true">{[0, 1, 2].map((i) => <span key={i} className="typing-dot h-1.5 w-1.5 rounded-full" style={{ background: AGENT_COLOR[typing] }} />)}</span>
                  {typing} is looking it up…
                </div>
              </div>
            </div>
          )}
          {elsewhere.map((p) => (
            <div key={`${p.agent}/${p.threadId ?? 'new'}/${p.text.slice(0, 20)}`} className="flex items-center gap-2 rounded-xl border border-line bg-sunken px-3 py-2 text-xs text-muted anim-fade">
              <Avatar name={p.agent} size="xs" />{p.agent} is answering in another chat. You can keep talking here.
              <button onClick={() => go(p.threadId ? `chat/${p.agent}/${p.threadId}` : `chat/${p.agent}/new`)} className="ml-auto font-semibold text-accent-ink">Open</button>
            </div>
          ))}
          {error && <ErrorBox error={error} />}
        </div>
        {stick.unseen && (readOnly || !view) && <NewMessagesButton onClick={() => stick.toBottom(true)} className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom))] left-1/2 z-20 -translate-x-1/2 md:bottom-8" />}

        {!readOnly && view && (
          <form ref={composerRef} onSubmit={send} data-testid="chat-composer" className="vv-shift vv-kb sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-40 -mx-4 mt-6 bg-gradient-to-t from-bg from-70% to-transparent px-4 pb-3 pt-4 sm:-mx-6 sm:px-6 md:bottom-0 md:mx-0 md:px-0 md:pb-5">
            {stick.unseen && <NewMessagesButton onClick={() => stick.toBottom(true)} className="absolute bottom-full left-1/2 -translate-x-1/2" />}
            <div className={cx('rounded-2xl border border-line-strong bg-surface p-1.5 shadow-pop transition focus-within:border-accent focus-within:ring-4 focus-within:ring-accent-soft', owner ? 'pl-1.5' : 'pl-4', dragging && 'border-accent ring-4 ring-accent-soft')}>
              {owner && <AttachmentChips items={att.items} onRemove={att.remove} />}
              {dragging && <div className="px-2 pb-1 text-xs font-medium text-accent-ink">Drop to attach (up to {att.limits.perMessage} files)</div>}
              <div className="flex items-end gap-2">
                {owner && (
                  <>
                    <input ref={fileInput} type="file" multiple accept={CHAT_FILE_ACCEPT} className="sr-only" tabIndex={-1} aria-hidden="true" data-testid="chat-file-input"
                      onChange={(e) => { void att.add(e.target.files); e.target.value = ''; }} />
                    <button type="button" onClick={() => fileInput.current?.click()} disabled={!!pending} aria-label="Attach files" title="Attach photos, PDFs, Word, Excel, CSV or text"
                      className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-fg-2 transition hover:bg-hover hover:text-fg disabled:opacity-35">
                      <Icon name="paperclip" size={18} />
                    </button>
                  </>
                )}
                <textarea ref={input} value={text} onChange={(e) => typed(e.target.value)} rows={1} maxLength={4000} placeholder={view.threadId ? `Reply to ${name}…` : `Message ${name}…`} aria-label={`Message ${name}`}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
                  onPaste={owner ? (e) => { const fs = e.clipboardData?.files; if (fs && fs.length) { e.preventDefault(); void att.add(fs); } } : undefined}
                  className="max-h-[200px] min-h-11 min-w-0 flex-1 resize-none bg-transparent py-2.5 text-[16px] leading-6 text-fg outline-none placeholder:text-muted focus-visible:outline-none" />
                <TalkButton agent={name} threadId={view.threadId} disabled={!!pending} onClosed={(id) => void afterVoice(name, id)} />
                {/* Dictate (Alex 2026-11-30): speak, the words go in the box above, not sent. Hidden without speech to text. */}
                <DictateButton box={input} value={text} onChange={setText} disabled={!!pending} />
                <button type="submit" disabled={!!pending || att.busy || (!text.trim() && !att.ready.length)} aria-label="Send"
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-ink text-ink-fg transition hover:bg-ink-hover active:scale-95 disabled:opacity-35">
                  <Icon name="send" size={18} strokeWidth={2} />
                </button>
              </div>
            </div>
            <div className="mt-1.5 hidden px-1 text-xs text-muted md:block">Enter to send · Shift + Enter for a new line{owner ? ' · 📎, paste or drop files' : ''} · Talk to speak with {name} · 🎤 to dictate{view.threadId ? ' · this chat keeps going: no need to start over' : ''}</div>
          </form>
        )}
      </div>
      {replyOpen && view?.threadId && (wide
        ? <ThreadPanel key={replyOpen} chatId={view.threadId} agent={thread?.agent ?? name} messageId={replyOpen} user={user} onClose={closeReplies} onChanged={reloadThread} />
        : <ThreadSheet key={replyOpen} chatId={view.threadId} agent={thread?.agent ?? name} messageId={replyOpen} user={user} onClose={closeReplies} onChanged={reloadThread} />)}
    </div>
  );
}

/** Archived chats: last 30 days (by last activity) vs older. A chat with no date counts as recent. */
export function splitArchived<T extends { updated?: string }>(threads: T[], now = Date.now()): { recent: T[]; older: T[] } {
  const cut = now - 30 * 86_400_000;
  const old = (t: T) => { const x = Date.parse(t.updated ?? ''); return Number.isFinite(x) && x < cut; };
  return { recent: threads.filter((t) => !old(t)), older: threads.filter(old) };
}

function ThreadLinks({ threads, active, onPick, prefix, onArchive, onRestore }: {
  threads: ChatThread[]; active: number | null; onPick: (t: ChatThread) => void; prefix?: boolean;
  onArchive?: (t: ChatThread) => void; onRestore?: (t: ChatThread) => void;
}) {
  return (
    <ul className="space-y-0.5">
      {threads.slice(0, 30).map((t) => (
        <li key={t.id} className={cx('group flex items-center rounded-lg transition', t.id === active ? 'bg-hover' : 'hover:bg-hover')}>
          <button onClick={() => onPick(t)} aria-current={t.id === active ? 'true' : undefined} className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-sm">
            {prefix && <Avatar name={t.agent} size="xs" />}
            <span className="min-w-0 flex-1">
              <span className={cx('block truncate', t.id === active ? 'font-semibold text-fg' : 'text-fg-2')}>{prefix ? <span className="font-medium text-fg">{t.agent}: </span> : null}{t.title || 'Chat'}</span>
              <span className="block text-xs text-muted">{timeAgo(t.updated)}{typeof t.messages === 'number' ? ` · ${t.messages} message${t.messages === 1 ? '' : 's'}` : ''}</span>
            </span>
            {!!t.unread && <span className="tabular shrink-0 rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-accent-fg" aria-label={`${t.unread} unread`}>{t.unread}</span>}
          </button>
          {onArchive && <button onClick={() => onArchive(t)} aria-label={`Archive "${t.title || 'Chat'}"`} title="Archive" className="grid h-11 w-10 shrink-0 place-items-center rounded-lg text-faint transition hover:text-fg sm:opacity-0 sm:group-hover:opacity-100 sm:focus:opacity-100"><Icon name="folder" size={15} /></button>}
          {onRestore && <button onClick={() => onRestore(t)} aria-label={`Restore "${t.title || 'Chat'}"`} className="mr-1 inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-semibold text-accent-ink transition hover:bg-surface"><Icon name="undo" size={13} />Restore</button>}
        </li>
      ))}
    </ul>
  );
}

function Bubble({ m, mine, owner = false, onReact, onReply, onOpenReplies, replyActive }: {
  m: ChatMessage; mine: boolean; owner?: boolean;
  /** Reactions and reply threads (2026-11-30): left out on a question still in flight and in read-only chats. */
  onReact?: (emoji: string) => void; onReply?: () => void; onOpenReplies?: () => void; replyActive?: boolean;
}) {
  const asks = m.tools.filter((t) => t.name === 'ask_agent' && t.threadId);
  const cards = owner ? cardsOf(m.tools) : [];
  const sends = owner ? sendsOf(m.tools) : [];
  const live = m.id > 0;
  if (mine) {
    return (
      <div className={cx('relative flex flex-col items-end rounded-2xl anim-fade hover:z-30 focus-within:z-30', replyActive && 'bg-accent-soft/40 ring-1 ring-accent-soft')}>
        <MessageActions align="right" onReact={live ? onReact : undefined} onReply={live ? onReply : undefined} copy={m.text || undefined} label="your message" className="max-w-[85%] sm:max-w-[75%]">
          {m.text && (
            <div className="rounded-2xl rounded-br-md bg-ink px-4 py-2.5 text-ink-fg shadow-card">
              <div data-copy-text className="select-text whitespace-pre-wrap break-words text-[15px] leading-6">{m.text}</div>
            </div>
          )}
        </MessageActions>
        <div className="max-w-[85%] sm:max-w-[75%]"><MessageFiles files={m.files} mine /></div>
        <ReactionPills items={m.reactions} onToggle={onReact} align="right" />
        {onOpenReplies && <RepliesLink m={m} onOpen={onOpenReplies} align="right" />}
      </div>
    );
  }
  return (
    <div className={cx('relative flex items-start gap-2.5 rounded-2xl anim-fade hover:z-30 focus-within:z-30', replyActive && 'bg-accent-soft/40 ring-1 ring-accent-soft')}>
      <Avatar name={m.author} size="sm" className="mt-0.5" />
      <div className="min-w-0 max-w-[92%] sm:max-w-[85%]">
        <MessageActions onReact={live ? onReact : undefined} onReply={live ? onReply : undefined} copy={m.text || undefined} label={`${m.author}'s message`} head={(
        <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-fg">{m.author}</span><span className="text-muted">{timeAgo(m.created)}</span>
          {/* 2026-11-30: the "Update" label on every agent-started message said nothing (and sat under the old hover bar): only Needs you / Question are labelled. */}
          {m.proactive && (m.kind === 'needs_you' || m.kind === 'question') && <Pill tone={m.kind === 'needs_you' ? 'warn' : 'info'}>{m.kind === 'needs_you' ? 'Needs you' : 'Question'}</Pill>}
          {m.unread && <span data-testid="unread-mark" className="font-semibold text-accent-ink">New</span>}
        </div>
        )}>
        <div className={cx('rounded-2xl rounded-tl-md border bg-surface px-4 py-3 shadow-card', m.unread ? 'border-accent' : 'border-line')} data-proactive={m.proactive ? 'true' : undefined}>
          <div data-copy-text className="select-text"><Markdown text={m.text} /></div>
          {m.proactive && m.link && <button onClick={() => go(m.link!)} className="mt-2 inline-flex min-h-10 items-center gap-1 text-sm font-semibold text-accent-ink">Open in HQ<Icon name="arrowRight" size={14} /></button>}
        </div>
        </MessageActions>
        <MessageFiles files={m.files} />
        {cards.map((rec) => <ChatCard key={rec} rec={rec} />)}
        {sends.map((id) => <SendCard key={`send-${id}`} id={id} />)}
        {asks.map((t, i) => <AskThread key={i} asker={m.author || 'Ada'} agent={String(t.input?.agent ?? '')} threadId={t.threadId!} />)}
        {m.sources.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted">Sources</span>
            {m.sources.map((s, i) => <Pill key={i} icon="database" className="max-w-[16rem] truncate">{s}</Pill>)}
          </div>
        )}
        <ReactionPills items={m.reactions} onToggle={onReact} />
        {onOpenReplies && <RepliesLink m={m} onOpen={onOpenReplies} />}
      </div>
    </div>
  );
}

/** "Atlas asked Riley": collapsed by default; opening it reads that saved conversation. The asker is the agent who asked (Alex 2026-12-03: it always said Ada). */
function AskThread({ asker, agent, threadId }: { asker: string; agent: string; threadId: number }) {
  const [open, setOpen] = useState(false);
  const [t, setT] = useState<ChatThreadFull | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open || t) return;
    api<{ thread: ChatThreadFull }>(`/chat/threads/${threadId}`).then((r) => setT(r.thread)).catch((e) => setError(e.message));
  }, [open, t, threadId]);
  return (
    <div className="mt-2 overflow-hidden rounded-xl border border-line bg-sunken">
      <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex min-h-11 w-full items-center gap-2.5 px-3 text-left text-sm transition hover:bg-hover">
        <span className="flex -space-x-1.5"><Avatar name={asker} size="xs" className="ring-2 ring-sunken" /><Avatar name={agent} size="xs" className="ring-2 ring-sunken" /></span>
        <span className="min-w-0 flex-1 truncate font-medium text-fg-2">{asker} asked {agent}</span>
        <Icon name="chevronDown" size={16} className={cx('text-muted transition', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="space-y-3 border-t border-line px-3 py-3 anim-fade">
          {error && <ErrorBox error={error} />}
          {!t && !error && <div className="space-y-2" aria-label="Loading"><div className="skeleton h-3 w-2/3" /><div className="skeleton h-3 w-full" /><div className="skeleton h-3 w-1/2" /></div>}
          {t?.messages.map((x) => (
            <div key={x.id} className="flex gap-2">
              <Avatar name={x.role === 'user' ? (t.askedBy && t.askedBy !== 'user' ? t.askedBy : asker) : x.author} size="xs" className="mt-0.5" />
              <div className="min-w-0 flex-1"><div className="text-xs font-semibold text-fg">{x.role === 'user' ? (t.askedBy && t.askedBy !== 'user' ? t.askedBy : asker) : x.author}</div><Markdown text={x.text} small /></div>
            </div>
          ))}
          {t && <button onClick={() => go(`chat/${agent}/${threadId}`)} className="inline-flex min-h-9 items-center gap-1 text-xs font-semibold text-accent-ink">Open the full conversation<Icon name="arrowRight" size={13} /></button>}
        </div>
      )}
    </div>
  );
}

/** Scrolled up and something new came in: one tap back to the newest message. */
function NewMessagesButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return (
    <button type="button" onClick={onClick} data-testid="new-messages"
      className={cx('inline-flex min-h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-line bg-surface px-3.5 text-sm font-semibold text-fg shadow-pop transition anim-fade hover:bg-hover active:scale-95', className)}>
      <Icon name="arrowDown" size={15} />New messages
    </button>
  );
}

/** Unread agent messages for one agent (agentMessages.ts). */
function UnreadBadge({ n, agent }: { n: number; agent: string }) {
  if (!n) return null;
  return <span className="tabular shrink-0 rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-accent-fg" aria-label={`${n} unread from ${agent}`}>{n > 99 ? '99+' : n}</span>;
}
