// VA mode (Inbox redevelopment, Alex 2026-11-28: "very usable for a VA based in the Philippines").
// One conversation at a time, biggest first (wants to talk → has a question → has a concern → other),
// each with what happened in plain English at the top, the client and the inbox it came from, the
// client's rules in one line, the prospect's latest message, Echo's draft in an editable box and three
// big buttons: Send, Edit & send, Skip (plus Later, and "Ask Echo to rewrite"). Keyboard shortcuts on
// a computer; big buttons on a phone. Live: new replies join the end of the line; the one on screen
// never changes under someone's fingers. Sending goes through the same Inbox route as always (the
// Emails buttons / decide()); a Skip waits 6 seconds so Undo is free; nothing sends by itself.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, type InboxQueue, type InboxRow, type InboxThread } from '../../api';
import { nyDateTime } from '../../dates';
import { ClientPicker, rememberedClient } from '../../clientPicker';
import { Button, Card, cx, ErrorBox, go, Icon, Kbd, PageSkeleton, Pill, Progress, showToast, timeAgo } from '../../ui';
import { useLive } from '../../live';
import { Conversation, HomePill, PriorityPill, RulesLine, SummaryBox, plural } from './parts';
import { DraftEditor, toastSent, useDraft, type DraftEditorHandle } from './DraftEditor';

const UNDO_MS = 6000;
/** gone = sent or skipped by someone else while it was open (not counted as this person's). */
type Outcome = 'sent' | 'skipped' | 'gone';

export function Queue({ owner }: { owner: boolean }) {
  const [q, setQ] = useState<InboxQueue | null>(null);
  const [error, setError] = useState('');
  const [client, setClient] = useState(() => rememberedClient('inbox-queue', undefined));
  // This session: handled here, put off for later (in the order they were put off).
  const [handled, setHandled] = useState<Record<string, Outcome>>({});
  const [later, setLater] = useState<string[]>([]);
  const [current, setCurrent] = useState<string>('');
  const load = useCallback((refresh = false) => {
    api<InboxQueue>(`/inbox/queue?${new URLSearchParams({ ...(client ? { client } : {}), ...(refresh ? { refresh: '1' } : {}) })}`)
      .then((x) => { setQ(x); setError(''); }).catch((e) => setError(e.message));
  }, [client]);
  useEffect(() => load(), [load]);
  useEffect(() => { setHandled({}); setLater([]); setCurrent(''); }, [client]);

  // A Skip waits UNDO_MS before it is saved (Undo in the toast). Leaving the page saves it at once.
  const pending = useRef<{ id: string; timer: number; save: () => void } | null>(null);
  const flush = useCallback(() => { const p = pending.current; if (p) { window.clearTimeout(p.timer); pending.current = null; p.save(); } }, []);
  useEffect(() => { window.addEventListener('pagehide', flush); return () => { window.removeEventListener('pagehide', flush); flush(); }; }, [flush]);
  // Live: the line refreshes (new replies at the end); never while a Skip waits for its Undo.
  useLive(['inbox'], () => { if (!pending.current) load(); }, { delayMs: 1_200 });

  // The line: the server's order, minus what was handled here, with "later" ones moved to the end.
  const order = useMemo(() => {
    const items = (q?.items ?? []).filter((r) => !handled[r.id]);
    const now = items.filter((r) => !later.includes(r.id));
    const back = later.map((id) => items.find((r) => r.id === id)).filter((r): r is InboxRow => !!r);
    return [...now, ...back];
  }, [q, handled, later]);
  // The one on screen stays on screen until it is handled (a live reload never swaps it).
  useEffect(() => { if (!order.length) { if (current) setCurrent(''); return; } if (!current || !order.some((r) => r.id === current)) setCurrent(order[0].id); }, [order, current]);
  const row = order.find((r) => r.id === current) ?? null;
  const next = order.filter((r) => r.id !== current);
  const doneCount = Object.values(handled).filter((x) => x !== 'gone').length;
  const stats = { sent: Object.values(handled).filter((x) => x === 'sent').length, skipped: Object.values(handled).filter((x) => x === 'skipped').length };

  const leave = (id: string, o: Outcome) => { setHandled((h) => ({ ...h, [id]: o })); setLater((l) => l.filter((x) => x !== id)); setCurrent(''); };
  const comeBack = (id: string) => { setHandled((h) => { const c = { ...h }; delete c[id]; return c; }); setCurrent(id); };
  const putOff = (r: InboxRow) => {
    setLater((l) => [...l.filter((x) => x !== r.id), r.id]); setCurrent('');
    showToast({ text: `Kept ${r.prospect} for later. Nothing was sent.`, undo: () => { setLater((l) => l.filter((x) => x !== r.id)); setCurrent(r.id); } });
  };
  const skip = (r: InboxRow) => {
    flush();
    leave(r.id, 'skipped');
    const save = () => api(`/inbox/${r.id}`, { body: { verdict: 'reject' } }).catch((e) => { comeBack(r.id); showToast({ tone: 'bad', text: `Not skipped: ${(e as Error).message}` }); });
    const timer = window.setTimeout(() => { if (pending.current?.id === r.id) { pending.current = null; void save(); } }, UNDO_MS);
    pending.current = { id: r.id, timer, save: () => void save() };
    showToast({ text: `Skipped: nothing is sent to ${r.prospect}.`, ms: UNDO_MS, undo: () => { if (pending.current?.id === r.id) { window.clearTimeout(pending.current.timer); pending.current = null; } comeBack(r.id); } });
  };

  if (error && !q) return <ErrorBox error={error} retry={() => load()} />;
  if (!q) return <PageSkeleton kind="deck" />;
  const total = doneCount + order.length;
  const clients = q.clients.filter((c) => c.active || c.key === '_none').map((c) => ({ key: c.key, name: c.name, count: c.count }));

  return (
    <div>
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 text-sm text-fg-2">
          <span className="text-lg font-semibold text-fg tabular">{order.length}</span> to answer
          {q.noDraft.length > 0 && <> · <span className="font-semibold text-fg tabular">{q.noDraft.length}</span> waiting for Echo's draft</>}
          {q.sending > 0 && <> · {q.sending} sending</>}
          {doneCount > 0 && <> · done here: {stats.sent} sent{stats.skipped ? `, ${stats.skipped} skipped` : ''}</>}
        </div>
        <ClientPicker screen="inbox-queue" value={client} options={clients} onChange={setClient} allLabel="All clients" />
      </div>
      {total > 0 && <Progress done={doneCount} total={total} className="mb-4" />}
      {q.truncated && <p className="mb-4 rounded-xl bg-warn-soft px-4 py-3 text-sm text-warn">The list may be incomplete (Airtable gave the most it gives in one read). Pick a client to see all of theirs.</p>}

      {row ? <QueueItem key={row.id} r={row} owner={owner} remaining={order.length} next={next} onSent={(edited) => { toastSent(row.prospect, edited); leave(row.id, 'sent'); }} onSkip={() => skip(row)} onLater={() => putOff(row)} onGone={() => { leave(row.id, 'gone'); load(true); }} onPick={(id) => setCurrent(id)} />
        : <CaughtUp q={q} done={stats} />}

      {q.noDraft.length > 0 && <NoDraftList rows={q.noDraft} />}
    </div>
  );
}

/** Nothing to answer: "All caught up" only when there is truly nothing (no draft and nothing waiting for one). */
function CaughtUp({ q, done }: { q: InboxQueue; done: { sent: number; skipped: number } }) {
  const truly = q.caughtUp && !q.sending;
  return (
    <Card className="flex flex-col items-center gap-3 py-10 text-center anim-in">
      <span className={cx('grid h-14 w-14 place-items-center rounded-full', truly ? 'bg-good text-white' : 'bg-sunken text-fg-2')}><Icon name={truly ? 'check' : 'clock'} size={28} strokeWidth={2.4} /></span>
      <div className="text-xl font-semibold">{truly ? 'All caught up' : q.sending ? 'Nothing left to answer' : 'Nothing to send right now'}</div>
      <p className="max-w-md text-sm text-muted">
        {truly ? `No reply is waiting for anyone. Checked ${nyDateTime(q.readAt)}. New replies show up here by themselves.`
          : q.noDraft.length ? `${plural(q.noDraft.length, 'reply is', 'replies are')} waiting for Echo's draft (below). They show up here as soon as the draft is ready.`
            : q.sending ? `${plural(q.sending, 'reply is', 'replies are')} sending now.` : q.truncated ? 'The list may be incomplete: pick a client.' : ''}
      </p>
      {(done.sent > 0 || done.skipped > 0) && <p className="text-sm text-fg-2">This session: {done.sent} sent{done.skipped ? `, ${done.skipped} skipped` : ''}.</p>}
      <Button icon="list" onClick={() => go('inbox/all')} className="mt-1">See all conversations</Button>
    </Card>
  );
}

function NoDraftList({ rows }: { rows: InboxRow[] }) {
  return (
    <section aria-label="Waiting for Echo's draft" className="mt-6">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><Icon name="clock" size={16} className="text-muted" />Waiting for Echo's draft · {rows.length}</h2>
      <p className="mb-2 text-sm text-muted">The prospect wrote and Echo has not drafted an answer yet. Nothing is lost: each one moves up to the line when its draft lands.</p>
      <Card className="overflow-hidden p-0">
        <ul className="divide-y divide-line">
          {rows.slice(0, 20).map((r) => (
            <li key={r.id}>
              <button onClick={() => go(`thread/${r.id}`)} className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-hover sm:px-5">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5"><span className="truncate text-[15px] font-medium text-fg">{r.prospect}{r.company && <span className="font-normal text-muted"> · {r.company}</span>}</span>{r.echoFailed && <Pill tone="bad" icon="alert">Echo couldn't draft</Pill>}{r.untracked && <Pill tone="info">Untracked</Pill>}</div>
                  <div className="mt-0.5 truncate text-sm text-muted">{r.client} · {r.summary.said}{r.echoNote ? ` · ${r.echoNote}` : ''}</div>
                </div>
                <span className={cx('tabular shrink-0 text-xs', r.at && Date.now() - Date.parse(r.at) > 3_600_000 ? 'font-semibold text-warn' : 'text-muted')}>{timeAgo(r.at)}</span>
              </button>
            </li>
          ))}
        </ul>
      </Card>
      {rows.length > 20 && <p className="mt-2 text-xs text-muted">And {rows.length - 20} more: see them in All conversations → Everything → No draft yet.</p>}
    </section>
  );
}

function QueueItem({ r, owner, remaining, next, onSent, onSkip, onLater, onGone, onPick }: {
  r: InboxRow; owner: boolean; remaining: number; next: InboxRow[];
  onSent: (edited: boolean) => void; onSkip: () => void; onLater: () => void; onGone: () => void; onPick: (id: string) => void;
}) {
  const [t, setT] = useState<InboxThread | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [editing, setEditing] = useState(false);
  const editor = useRef<DraftEditorHandle>(null);
  const load = useCallback(() => { api<InboxThread>(`/inbox/${r.id}`).then((x) => { setT(x); setError(''); }).catch((e) => setError(e.message)); }, [r.id]);
  useEffect(load, [load]);
  // Live for this one thread (Echo's rewrite landing, someone else sending it).
  useLive(['inbox'], load, { id: r.id, delayMs: 600 });
  // While Echo rewrites, look every 4 s as well (in case the live channel is down), for at most 2 minutes.
  const [watch, setWatch] = useState(0);
  useEffect(() => {
    if (!watch && !t?.rewrite?.busy) return;
    const started = Date.now();
    const h = window.setInterval(() => { if (Date.now() - started > 120_000) { window.clearInterval(h); setWatch(0); return; } load(); }, 4_000);
    return () => window.clearInterval(h);
  }, [watch, t?.rewrite?.busy, load]);

  const s = useDraft(t?.draft ?? '');
  const act = !!t?.canAct;
  const gone = !!t && !t.canAct; // handled elsewhere (another tab, another person)

  const send = useCallback(async () => {
    if (!t || busy || !act || s.holes.length || !s.draft.trim()) return;
    setBusy(true); setSendError('');
    try {
      await api(`/inbox/${r.id}`, { body: s.edited ? { verdict: 'edited', text: s.draft } : { verdict: 'approve' } });
      onSent(s.edited);
    } catch (e) {
      const err = e as ApiError;
      setSendError(err.status === 409 ? `Already handled: ${err.message}` : err.message);
      if (err.status === 409) load();
    } finally { setBusy(false); }
  }, [t, busy, act, s, r.id, onSent, load]);
  const edit = () => { setEditing(true); editor.current?.focus(); };

  // Keyboard (computer): S send · E edit · X skip · L later · W rewrite · Esc stop typing. Ctrl/⌘+Enter sends while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && ['TEXTAREA', 'INPUT', 'SELECT'].includes(el.tagName)) { if (e.key === 'Escape') el.blur(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || !act) return;
      const k = e.key.toLowerCase();
      if (k === 's') { e.preventDefault(); void send(); }
      else if (k === 'e') { e.preventDefault(); edit(); }
      else if (k === 'x') { e.preventDefault(); onSkip(); }
      else if (k === 'l') { e.preventDefault(); onLater(); }
      else if (k === 'w') { e.preventDefault(); editor.current?.focusRewrite(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [send, onSkip, onLater, act]);

  const latest = t?.timeline?.filter((m) => m.who !== 'us').slice(-1)[0];
  const waitedLong = !!r.at && Date.now() - Date.parse(r.at) > 3_600_000;
  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="min-w-0 space-y-4">
        <Card className="p-0 anim-in">
          <div className="px-4 pt-4 sm:px-6 sm:pt-5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-muted tabular">{remaining === 1 ? 'Last one' : `${remaining} left`}</span>
              <PriorityPill r={r} />
              <Pill>{r.client}</Pill>
              {r.kind === 'followup' && <Pill tone="info">Follow-up {r.followup}</Pill>}
              <HomePill r={r} />
              {r.error && <Pill tone="bad" icon="alert">Not sent last time</Pill>}
              <span className={cx('text-xs', waitedLong ? 'font-semibold text-warn' : 'text-muted')}>waiting {timeAgo(r.at).replace(/ ago$/, '') || 'a moment'}</span>
            </div>
            <h2 className="mt-2 break-words text-xl font-semibold leading-snug tracking-tight text-fg sm:text-2xl">{r.prospect}{r.company && <span className="font-normal text-muted"> · {r.company}</span>}</h2>
            <div className="mt-1 break-words text-sm text-muted [overflow-wrap:anywhere]">
              {[r.email, t?.ourInbox?.email && `to our inbox ${t.ourInbox.email}`, r.campaign && `campaign ${r.campaign}`].filter(Boolean).join(' · ')}
            </div>
            <div className="mt-3"><RulesLine s={t?.settings} owner={owner} /></div>
          </div>
          <div className="px-4 pb-4 pt-3 sm:px-6 sm:pb-5"><SummaryBox r={r} /></div>
        </Card>

        {r.home === 'no-client' && <p className="rounded-xl bg-warn-soft px-4 py-3 text-sm text-warn">This reply matched no client. Answer it if you can, and tell Alex which client it belongs to.</p>}
        {error && <ErrorBox error={error} retry={load} />}
        {!t && !error && <PageSkeleton kind="deck" />}

        {t && (
          <>
            {latest && (
              <section aria-label="Their latest message" className="rounded-2xl border border-line border-l-4 border-l-info bg-surface p-4 shadow-card sm:p-5">
                <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2 text-sm"><span className="font-semibold text-fg">Their latest message</span><span className="tabular text-xs text-muted">{latest.at ? nyDateTime(latest.at) : ''}</span></div>
                <div className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-fg">{latest.body || r.theySaid}</div>
                <button onClick={() => setShowAll((v) => !v)} aria-expanded={showAll} className="mt-2 inline-flex min-h-10 items-center gap-1 rounded-lg px-1 text-sm font-medium text-accent-ink hover:underline">
                  {showAll ? 'Hide the whole conversation' : `Show the whole conversation (${plural(t.timeline.length, 'message')})`}<Icon name="chevronDown" size={14} className={cx('transition', showAll && 'rotate-180')} />
                </button>
                {showAll && <div className="mt-3"><Conversation msgs={t.timeline} campaign={t.campaign} fromCopy={t.stepsFromCopy} threadUrl={t.threadUrl} maxH="max-h-[60vh]" title={false} /></div>}
              </section>
            )}
            {t.notes.length > 0 && (
              <ul className="space-y-2">{t.notes.map((n) => <li key={n.problem} className="flex gap-2.5 rounded-xl border border-warn/25 bg-warn-soft px-4 py-3 text-sm leading-snug"><Icon name="alert" size={16} className="mt-0.5 text-warn" /><div><div className="font-semibold text-fg">{n.problem}</div><div className="mt-0.5 text-fg-2">{n.fix}</div></div></li>)}</ul>
            )}
            {t.question && <div className="flex gap-2.5 rounded-xl bg-warn-soft px-4 py-3 text-sm leading-relaxed text-fg-2"><Icon name="alert" size={16} className="mt-0.5 text-warn" /><div><span className="font-semibold text-warn">Echo needs from you: </span>{t.question}</div></div>}
            {gone && (
              <Card className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="text-sm"><div className="font-semibold text-fg">Already handled</div><div className="text-muted">Someone sent or skipped this one while it was open. Nothing more to do.</div></div>
                <Button tone="accent" onClick={onGone} icon="arrowRight">Next</Button>
              </Card>
            )}
            <DraftEditor ref={editor} t={t} s={s} act={act} busy={busy} onSend={() => void send()} onRewriting={() => setWatch((w) => w + 1)} />
            {sendError && <ErrorBox error={sendError} />}
          </>
        )}

        {t && act && (
          <>
            <div className="vv-shift sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-10 -mx-4 bg-bg/90 px-4 py-3 backdrop-blur-md sm:-mx-6 sm:px-6 md:bottom-0 md:mx-0 md:rounded-2xl md:px-0">
              <div className="grid grid-cols-3 gap-2 md:grid-cols-[1.6fr_1fr_1fr_auto]">
                <Button tone="accent" size="lg" disabled={busy || s.holes.length > 0 || !s.draft.trim()} onClick={() => void send()} icon="send" kbd="S" className="col-span-3 md:col-span-1">{busy ? 'Sending…' : s.edited ? 'Send my edit' : 'Send'}</Button>
                <Button size="lg" disabled={busy} onClick={edit} icon="pen" kbd="E" className={cx(editing && 'border-accent text-accent-ink')}><span>Edit<span className="hidden sm:inline"> &amp; send</span></span></Button>
                <Button tone="danger" size="lg" disabled={busy} onClick={onSkip} icon="x" kbd="X">Skip</Button>
                <Button tone="ghost" size="lg" disabled={busy} onClick={onLater} kbd="L">Later</Button>
              </div>
            </div>
            <p className="-mt-2 text-xs text-muted md:hidden">Skip = no reply is sent (you get 6 seconds to undo). Later = come back to it at the end.</p>
            <div className="hidden flex-wrap items-center justify-center gap-3 text-xs text-muted md:flex">
              <Icon name="keyboard" size={15} /><span className="flex items-center gap-1"><Kbd>S</Kbd> send</span><span className="flex items-center gap-1"><Kbd>E</Kbd> edit</span><span className="flex items-center gap-1"><Kbd>X</Kbd> skip (no reply)</span><span className="flex items-center gap-1"><Kbd>L</Kbd> later</span><span className="flex items-center gap-1"><Kbd>W</Kbd> rewrite</span><span className="flex items-center gap-1"><Kbd>Ctrl</Kbd>+<Kbd>Enter</Kbd> send while typing</span>
            </div>
          </>
        )}
      </div>

      <aside className="min-w-0 space-y-4">
        <Card className="p-4">
          <h3 className="mb-2 text-sm font-semibold text-fg">Up next</h3>
          {next.length ? (
            <ol className="space-y-1">
              {next.slice(0, 6).map((x) => (
                <li key={x.id}>
                  <button onClick={() => onPick(x.id)} className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm hover:bg-hover">
                    <span className={cx('h-2 w-2 shrink-0 rounded-full', x.priority === 1 ? 'bg-accent' : x.priority === 2 ? 'bg-info' : x.priority === 3 ? 'bg-warn' : 'bg-line-strong')} />
                    <span className="min-w-0 flex-1 truncate"><span className="font-medium text-fg">{x.prospect}</span><span className="text-muted"> · {x.client}</span></span>
                    <span className="tabular shrink-0 text-xs text-muted">{timeAgo(x.at).replace(/ ago$/, '')}</span>
                  </button>
                </li>
              ))}
            </ol>
          ) : <p className="text-sm text-muted">This is the last one.</p>}
          {next.length > 6 && <p className="mt-1 px-2 text-xs text-muted">+ {next.length - 6} more</p>}
        </Card>
        <Card className="p-4 text-sm">
          <h3 className="mb-1.5 font-semibold text-fg">How it works</h3>
          <ul className="space-y-1.5 text-fg-2">
            <li><b>Send</b>: Echo's reply goes out within a minute, from the right inbox.</li>
            <li><b>Edit &amp; send</b>: change the words in the box, then Send.</li>
            <li><b>Skip</b>: no reply is sent. 6 seconds to undo.</li>
            <li><b>Later</b>: moves it to the end of the line.</li>
            <li><b>Rewrite</b>: tell Echo what to change; the new version lands in the box. Nothing is sent by it.</li>
          </ul>
        </Card>
        <Button icon="external" onClick={() => go(`thread/${r.id}`)} className="w-full">Open full details</Button>
      </aside>
    </div>
  );
}
