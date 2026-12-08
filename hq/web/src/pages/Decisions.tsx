import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type AutoApprovedCard, type AutoApproveState, type CardRevision, type Client, type Decision, type DecisionFeedback, type Pile, type User } from '../api';
import { AutoApproveBanner, AutoApprovedList } from './autoApprove';
import { ClientPicker, rememberedClient, type ClientOption } from '../clientPicker';
import { findPlaceholders } from '../placeholders';
import { Avatar, BackLink, Button, Card, clientKey, cx, Empty, ErrorBox, ExtLink, go, Icon, IconButton, Kbd, Label, Marked, PageSkeleton, PageTitle, Pill, Progress, setCount, showToast, timeAgo } from '../ui';
import { CardText, EmailBlock, Readable, ThesisView } from '../readable';
import { useLive } from '../live';
import { DictateButton } from './dictate';
import { approval1View, approval2View, copyChangeView, isApproval1, isApproval2, type Approval2View, type CopyChangeView } from '../cardText';
import { isLocked, RevisedNotes, RevisionLock, revisedNotes } from './revisionLock';

// The piles (Alex, 2026-11-27): no "Other". Money and Content are owner-only (the server leaves them out for members).
const PILES: { key: Pile; who: string; icon: string }[] = [
  // Same order as the team (Team / Chat).
  { key: 'Orchestrator', who: 'Ada', icon: 'sparkles' },
  { key: 'Campaigns', who: 'Atlas · Scribe · Scout', icon: 'megaphone' },
  { key: 'Replies', who: 'Echo', icon: 'reply' },
  { key: 'Fixes', who: 'Riley', icon: 'wrench' },
  { key: 'Sales', who: 'Cole', icon: 'trendUp' },
  { key: 'Money', who: 'Ledger', icon: 'dollar' },
  { key: 'Content', who: 'Sienna', icon: 'film' },
];
type Outcome = 'approved' | 'rejected' | 'skipped' | 'changes';
type Verdict = 'approve' | 'reject' | 'edited' | 'changes';
interface ChangesAnswer { ok: true; routed: 'plan' | 'copy' | 'task' | 'settings' | 'email' | 'revise'; note: string; closed: boolean; locked?: boolean; revision?: CardRevision | null; feedback: DecisionFeedback }
/** How long a Reject waits before it is saved, so Undo is free (nothing is sent by a reject). */
const UNDO_MS = 6000;

/** HQ is the one tool (RULES 2026-11-27): no Airtable record links on this screen. */
const noAirtable = (s: string) => s.split('\n').filter((l) => !/airtable\.com\//i.test(l)).join('\n').trim();

/** An example for "Request changes" that fits the agent (Alex 2026-11-30: the list-targeting example on a Riley fix read strangely). */
function changesExample(agent?: string): string {
  switch (agent) {
    case 'Riley': return 'e.g. Fix it in the workflow itself, not with a retry; keep the old step as a backup.';
    case 'Echo': return 'e.g. Shorter, offer two times this week, and don\'t mention pricing yet.';
    case 'Scribe': return 'e.g. Shorter first email; open with the missed-calls angle.';
    case 'Sienna': return 'e.g. Use the second hook and cut the last 10 seconds.';
    case 'Ledger': return 'e.g. Check last month\'s invoice before approving this.';
    case 'Cole': return 'e.g. Softer follow-up; ask for a call next week.';
    case 'Atlas': case 'Scout': return 'e.g. Only US companies with 11-50 staff; exclude anyone we emailed before.';
    default: return 'e.g. What to change, in a sentence or two.';
  }
}

export default function Decisions({ user: _user, pile, client }: { user: User; pile?: string; client?: string }) {
  const [data, setData] = useState<{ piles: Record<string, Decision[]>; order: Pile[]; autoApprove?: AutoApproveState[]; autoApproved?: AutoApprovedCard[]; inbox?: { waiting: number; followups: number; oldest: string } } | null>(null);
  const [error, setError] = useState('');
  // handled = decided in this deck (for the progress bar); later = put off, in the order they went to the back.
  const [handled, setHandled] = useState<string[]>([]);
  const [later, setLater] = useState<string[]>([]);
  const [cursor, setCursor] = useState(0);
  const [decided, setDecided] = useState<string[]>([]);
  const [stats, setStats] = useState({ approved: 0, rejected: 0, skipped: 0, changes: 0 });
  const [clients, setClients] = useState<ClientOption[]>([]);
  const [pick, setPick] = useState(() => rememberedClient('decisions', client));
  const load = useCallback(() => { setError(''); api<{ piles: Record<string, Decision[]>; order: Pile[]; autoApprove?: AutoApproveState[]; autoApproved?: AutoApprovedCard[]; inbox?: { waiting: number; followups: number; oldest: string } }>('/decisions').then((x) => { setData(x); setDecided([]); }).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);
  useEffect(() => { setHandled([]); setLater([]); setCursor(0); setStats({ approved: 0, rejected: 0, skipped: 0, changes: 0 }); }, [pile, client]);
  // The client dropdown: active clients only (the Clients API answers active ones).
  useEffect(() => { api<{ clients: Client[] }>('/clients').then((r) => setClients(r.clients.filter((c) => c.active).map((c) => ({ key: c.key, name: c.name })))).catch(() => setClients([])); }, []);
  useEffect(() => { if (pile) setPick(client ?? ''); }, [pile, client]);

  // A Reject waits UNDO_MS before it is saved (Undo in the toast). Leaving the page saves it at once.
  const pending = useRef<{ id: string; timer: number; save: () => void } | null>(null);
  const flush = useCallback(() => { const p = pending.current; if (p) { window.clearTimeout(p.timer); pending.current = null; p.save(); } }, []);
  useEffect(() => { window.addEventListener('pagehide', flush); return () => { window.removeEventListener('pagehide', flush); flush(); }; }, [flush]);
  // Live (2026-11-28): a new card or one decided elsewhere shows at once on the overview; never mid-undo.
  const liveLoad = useCallback(() => { if (!pending.current) load(); }, [load]);
  // Request changes (2026-12-02): while a card is locked the screen follows it (also inside a deck) until the revised card
  // replaces it; a slow poll covers a dropped live connection.
  const anyLocked = !!data && Object.values(data.piles).some((l) => l.some((d) => isLocked(d.revision)));
  useLive(['decisions'], liveLoad, { enabled: !pile || anyLocked, delayMs: 1_000 });
  useEffect(() => { if (!anyLocked) return; const t = window.setInterval(liveLoad, 15_000); return () => window.clearInterval(t); }, [anyLocked, liveLoad]);
  // The card on screen in a deck: when it is replaced by its revised card, the deck stays on the new one.
  const shownId = useRef('');

  // Cards approved or rejected here leave every pile until the next load.
  const piles = useMemo(() => {
    if (!data) return {} as Record<string, Decision[]>;
    return Object.fromEntries(Object.entries(data.piles).map(([k, v]) => [k, v.filter((d) => !decided.includes(d.id))]));
  }, [data, decided]);
  const all = useMemo(() => (data ? data.order.flatMap((p) => piles[p] ?? []) : []), [data, piles]);
  useEffect(() => { if (data) setCount('decisions', all.length); }, [data, all.length]);
  const options = useMemo(() => clients.map((c) => ({ ...c, count: all.filter((d) => clientKey(d.client) === c.key).length })), [clients, all]);
  const mine = (d: Decision, k: string) => !k || clientKey(d.client) === k;

  const picker = (onChange: (k: string) => void, value: string, opts = options) => clients.length > 0 && <ClientPicker screen="decisions" value={value} options={opts} onChange={onChange} />;

  if (error && !data) return <><PageTitle title="Decisions" /><ErrorBox error={error} retry={load} /></>;
  if (!data) return <><PageTitle title="Decisions" /><PageSkeleton kind={pile ? 'deck' : 'grid'} /></>;

  // #/decisions/<id> (a tapped phone notification, 2026-11-27): that card first, in its own pile.
  // undefined = not such a link; null = the card is not waiting any more.
  // A link to a card that was revised (Request changes) opens the card that replaced it.
  const focusPool = data.order.flatMap((p) => data.piles[p] ?? []);
  const focus = pile && /^rec[A-Za-z0-9]{14}$/.test(pile) ? focusPool.find((d) => d.id === pile) ?? focusPool.find((d) => d.revisedFrom?.id === pile) ?? null : undefined;
  const deck = focus === undefined ? pile : focus?.pile;

  if (!deck) {
    const shown = all.filter((d) => mine(d, pick));
    return (
      <div>
        <PageTitle title="Decisions" kicker={shown.length ? `${shown.length} waiting on you` : 'Nothing waiting'}
          right={shown.length > 0 && <Button tone="accent" icon="play" onClick={() => go(`decisions/all${pick ? `/${pick}` : ''}`)}>Go through all {shown.length}</Button>} />
        <AutoApproveBanner on={data.autoApprove ?? []} />
        {/* Replies are answered in the Inbox, not here (Alex 2026-12-01: reply cards in Decisions were redundant). */}
        {data.inbox && data.inbox.waiting + data.inbox.followups > 0 && (
          <Card onClick={() => go('inbox')} label="Open Inbox" className="mb-4 flex items-center gap-3 px-4 py-3">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-ink"><Icon name="inbox" size={19} /></span>
            <span className="min-w-0 flex-1 text-[15px] font-semibold text-fg" data-testid="inbox-line">{data.inbox.waiting + data.inbox.followups} {data.inbox.waiting + data.inbox.followups === 1 ? 'reply' : 'replies'} waiting in the Inbox</span>
            <span className="shrink-0 text-sm font-medium text-accent-ink">Open Inbox</span><Icon name="chevronRight" size={18} className="text-faint" />
          </Card>
        )}
        {clients.length > 0 && <div className="mb-4">{picker(setPick, pick)}</div>}
        {focus === null && <Card className="mb-4"><p className="text-sm text-muted">That decision is not waiting any more: it was decided or removed.</p></Card>}
        {!shown.length && <Card className="mb-6"><Empty icon="check" tone="good" title="All clear" sub={pick ? 'No decisions waiting for this client.' : 'No decisions waiting on you. New cards land here when an agent needs your OK.'} /></Card>}
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {PILES.filter((p) => data.order.includes(p.key)).map((p) => {
            const list = (piles[p.key] ?? []).filter((d) => mine(d, pick));
            const n = list.length;
            const body = (
              <>
                <div className="flex items-start gap-3">
                  <span className={cx('grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-line', n ? 'bg-sunken text-fg' : 'bg-sunken text-faint')}><Icon name={p.icon} size={19} /></span>
                  <div className="min-w-0 flex-1"><div className="font-semibold text-fg">{p.key}</div><div className="truncate text-xs text-muted">{p.who}</div></div>
                  <span className={cx('tabular rounded-full px-2.5 py-0.5 text-sm font-bold', n ? 'bg-ink text-ink-fg' : 'border border-line bg-sunken text-muted')}>{n}</span>
                </div>
                <div className="mt-4 min-h-10 space-y-1">
                  {list.slice(0, 2).map((d) => <div key={d.id} className="truncate text-sm text-fg-2">{d.title}</div>)}
                  {n > 2 && <div className="text-xs text-muted">+{n - 2} more</div>}
                  {!n && <div className="flex items-center gap-1.5 text-sm text-muted"><Icon name="check" size={14} />Clear</div>}
                </div>
              </>
            );
            return n ? <Card key={p.key} onClick={() => go(`decisions/${p.key}${pick ? `/${pick}` : ''}`)} label={`${p.key}: ${n} waiting`}>{body}</Card> : <Card key={p.key} className="opacity-70">{body}</Card>;
          })}
        </div>
        <AutoApprovedList cards={data.autoApproved ?? []} />
      </div>
    );
  }

  // decisions/<pile>/<client key>: only that client's cards.
  const inDeck = (deck === 'all' ? data.order.flatMap((p) => data.piles[p] ?? []) : data.piles[deck] ?? []).filter((d) => mine(d, client ?? ''));
  const source = focus ? [focus, ...inDeck.filter((d) => d.id !== focus.id)] : inDeck;
  // The queue: cards not decided yet, in pile order; "Later" ones go to the back (in the order put off).
  const open = source.filter((d) => !handled.includes(d.id) && !decided.includes(d.id));
  const queue = [...open.filter((d) => !later.includes(d.id)), ...later.map((id) => open.find((d) => d.id === id)).filter((d): d is Decision => !!d)];
  const total = source.filter((d) => !decided.includes(d.id) || handled.includes(d.id)).length;
  const done = total - queue.length;
  let at = queue.length ? Math.min(cursor, queue.length - 1) : 0;
  // The card on screen was replaced by its revised card (Request changes): stay on the new one.
  const replaced = shownId.current && !queue.some((d) => d.id === shownId.current) ? queue.findIndex((d) => d.revisedFrom?.id === shownId.current) : -1;
  if (replaced >= 0) { at = replaced; if (cursor !== replaced) setCursor(replaced); }
  const current = queue[at];
  shownId.current = current?.id ?? '';
  // ← → move between cards without deciding (Alex, 2026-11-27).
  const move = (step: number) => setCursor(queue.length ? (at + step + queue.length) % queue.length : 0);
  const clientName = client ? options.find((o) => o.key === client)?.name || source[0]?.client || client : '';
  const title = `${deck === 'all' ? 'All decisions' : deck}${client ? ` · ${clientName}` : ''}`;
  const back = <BackLink label="Piles" onClick={() => go('decisions')} />;
  const changeClient = (k: string) => go(`decisions/${deck}${k ? `/${k}` : ''}`);
  // QA 11/28: inside a pile the client counts are that pile's cards (they counted every pile, so a client
  // showing (1) in Replies could open an empty deck).
  const pool = deck === 'all' ? all : (piles[deck] ?? []);
  const deckOptions = clients.map((c) => ({ ...c, count: pool.filter((d) => clientKey(d.client) === c.key).length }));

  if (!current) {
    const any = stats.approved + stats.rejected + stats.skipped + stats.changes > 0;
    return (
      <div className="mx-auto max-w-2xl">
        {back}
        <Card className="mt-2 flex flex-col items-center px-6 py-12 text-center">
          <span className="anim-pop grid h-20 w-20 place-items-center rounded-full bg-accent text-accent-fg shadow-pop"><Icon name="check" size={40} strokeWidth={2.6} /></span>
          <h1 className="mt-6 text-2xl font-bold tracking-tight anim-in">{deck === 'all' ? 'All decisions cleared' : `${deck} cleared`}</h1>
          <p className="mt-1.5 text-[15px] text-muted anim-in">{any ? 'Nice work. The engine runs what you approved.' : 'Nothing left in this pile.'}</p>
          {any && (
            <div className="mt-5 flex flex-wrap justify-center gap-2 anim-in">
              <Pill tone="good" icon="check" className="px-3 py-1 text-sm">{stats.approved} approved</Pill>
              <Pill tone="bad" icon="x" className="px-3 py-1 text-sm">{stats.rejected} rejected</Pill>
              {stats.changes > 0 && <Pill tone="info" icon="pen" className="px-3 py-1 text-sm">{stats.changes} sent back with changes</Pill>}
              <Pill icon="clock" className="px-3 py-1 text-sm">{stats.skipped} later</Pill>
            </div>
          )}
          <div className="mt-8 grid w-full max-w-sm grid-cols-2 gap-2">
            <Button onClick={() => { go('decisions'); load(); }}>Back to piles</Button>
            <Button tone="primary" onClick={() => go('needs')} icon="bell">To-do</Button>
          </div>
        </Card>
      </div>
    );
  }

  const leave = (id: string, kind: Outcome) => {
    if (kind === 'skipped') {
      // Later: to the back of the queue; the next card takes this place (the last one wraps to the first).
      setLater((l) => [...l.filter((x) => x !== id), id]);
      if (at >= queue.length - 1) setCursor(0);
    } else {
      setHandled((h) => [...h, id]);
      setDecided((x) => [...x, id]);
      if (at >= queue.length - 1) setCursor(Math.max(0, queue.length - 2));
    }
    setStats((s) => ({ ...s, [kind]: s[kind] + 1 }));
  };
  const comeBack = (id: string, kind: Outcome) => {
    if (kind === 'skipped') setLater((l) => l.filter((x) => x !== id));
    setHandled((h) => h.filter((x) => x !== id));
    setDecided((x) => x.filter((y) => y !== id));
    setStats((s) => ({ ...s, [kind]: Math.max(0, s[kind] - 1) }));
  };
  /** Approve / send: saved now, the toast says what happens next. Reject: the card leaves at once and is saved after the Undo window. */
  const decide = async (d: Decision, verdict: Verdict | 'skip', text?: string, wiseLink?: string): Promise<boolean> => {
    flush();
    if (verdict === 'changes') {
      // Request changes (round 6; every card the same since 2026-12-02): Alex's notes go back to the agent and the card
      // stays here LOCKED ("<agent> is making the changes…") until the revised card replaces it.
      try {
        const r = await api<ChangesAnswer>(`/decisions/${d.id}/changes`, { body: { text } });
        if (r.locked && r.revision) {
          setData((x) => x && { ...x, piles: Object.fromEntries(Object.entries(x.piles).map(([k, v]) => [k, v.map((c) => (c.id === d.id ? { ...c, revision: r.revision!, feedback: [...(c.feedback ?? []), r.feedback] } : c))])) });
          setStats((s) => ({ ...s, changes: s.changes + 1 }));
        } else if (r.closed) leave(d.id, 'changes');
        else {
          setData((x) => x && { ...x, piles: Object.fromEntries(Object.entries(x.piles).map(([k, v]) => [k, v.map((c) => (c.id === d.id ? { ...c, feedback: [...(c.feedback ?? []), r.feedback] } : c))])) });
          setStats((s) => ({ ...s, changes: s.changes + 1 }));
        }
        showToast({ tone: 'good', text: r.note, ms: 8000 });
        return true;
      } catch (e) {
        showToast({ tone: 'bad', text: `Not sent: ${(e as Error).message}`, ms: 8000 });
        return false;
      }
    }
    if (verdict === 'skip') {
      leave(d.id, 'skipped');
      showToast({ text: queue.length > 1 ? 'Moved to the back of the queue. Nothing was decided.' : 'Kept for later. Nothing was decided.', undo: () => comeBack(d.id, 'skipped') });
      return true;
    }
    if (verdict === 'reject') {
      leave(d.id, 'rejected');
      const save = () => api(`/decisions/${d.id}`, { body: { verdict: 'reject' } }).catch((e) => {
        comeBack(d.id, 'rejected');
        showToast({ tone: 'bad', text: `Not rejected: ${(e as Error).message}` });
      });
      const timer = window.setTimeout(() => { if (pending.current?.id === d.id) { pending.current = null; void save(); } }, UNDO_MS);
      pending.current = { id: d.id, timer, save: () => void save() };
      showToast({
        text: d.isReply ? `Reply skipped: nothing is sent to ${d.title.replace(/^Reply to /, '')}.` : `Rejected: ${d.title}. Nothing runs.`,
        undo: () => { if (pending.current?.id === d.id) { window.clearTimeout(pending.current.timer); pending.current = null; } comeBack(d.id, 'rejected'); },
        ms: UNDO_MS,
      });
      return true;
    }
    try {
      await api(`/decisions/${d.id}`, { body: verdict === 'edited' ? { verdict, text } : { verdict, ...(wiseLink ? { wiseLink } : {}) } });
      leave(d.id, 'approved');
      showToast({ tone: 'good', text: d.isReply ? `${verdict === 'edited' ? 'Edited reply' : 'Reply'} approved: it goes out within a minute.` : `Approved: ${d.title}.${d.action && d.action !== 'None' ? ' The engine runs it now.' : ''}` });
      return true;
    } catch (e) {
      showToast({ tone: 'bad', text: `Not saved: ${(e as Error).message}`, ms: 8000 });
      return false;
    }
  };

  return (
    <div className="mx-auto max-w-2xl">
      <div className="flex flex-wrap items-center justify-between gap-3">{back}<span className="mb-3 text-sm font-semibold text-fg">{title}</span></div>
      {clients.length > 0 && <div className="mb-3">{picker(changeClient, client ?? '', deckOptions)}</div>}
      <Progress done={done} total={total} />
      <DecisionDeckCard key={current.id} d={current} decide={decide} position={`${at + 1} of ${queue.length} left`} onMove={queue.length > 1 ? move : undefined} />
    </div>
  );
}

function DecisionDeckCard({ d, decide, position, onMove }: { d: Decision; decide: (d: Decision, v: Verdict | 'skip', text?: string, wiseLink?: string) => Promise<boolean>; position: string; onMove?: (step: number) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [more, setMore] = useState(false);
  const [draft, setDraft] = useState(d.fix);
  const box = useRef<HTMLTextAreaElement>(null);
  // Request changes (2026-12-02): while the agent revises the card it is locked: no Approve / Reject / Later, no new notes.
  const locked = isLocked(d.revision);
  // Request changes (round 6): a text box on every card except Echo's replies (those have "Your reply").
  const canChange = !d.isReply && !locked;
  const [changing, setChanging] = useState(false);
  const [notes, setNotes] = useState('');
  // Wise clients' invoice card (Alex 2026-12-02): this invoice's Wise payment link, sent with Approve.
  const [wise, setWise] = useState('');
  const wiseOk = /^https:\/\/(?:www\.)?wise\.com\/pay\/[A-Za-z0-9/_.-]+$/.test(wise.trim());
  const needWise = !!d.needsWiseLink && !wiseOk;
  const notesBox = useRef<HTMLTextAreaElement>(null);
  const openChanges = useCallback(() => { setChanging(true); setError(''); window.setTimeout(() => { notesBox.current?.focus(); notesBox.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 30); }, []);
  const edited = d.isReply && draft.trim() !== d.fix.trim();
  // Placeholder guard: what would go out must have no "[link]", "{{first_name}}", "<insert …>".
  const sends = d.isReply || d.action === 'Send Reply';
  const holes = useMemo(() => (sends ? findPlaceholders(d.isReply && d.canEdit ? draft : d.fix) : []), [sends, d.isReply, d.canEdit, draft, d.fix]);
  const blocked = holes.length > 0;
  const details = noAirtable(d.details);
  const noAction = !d.isReply && (!d.action || d.action === 'None');
  // Approval 2 (Alex 2026-11-30): the leads, one shortfall line, the copy as emails; the rest is "Details for the team".
  const a2 = useMemo(() => (!d.isReply && isApproval2(d) ? approval2View(d.issue, d.checked, details) : null), [d, details]);
  // Approval 1 (Alex 2026-11-30 evening: "explain where it wants to go"): the plan's facts only; the brief echo, past
  // results and the SOP reasoning are "Details for the team" (older cards too).
  const a1 = useMemo(() => (!d.isReply && !a2 && isApproval1(d) ? approval1View(d.issue, d.checked, details) : null), [d, details, a2]);
  const team = a2?.team ?? a1?.team ?? null;
  // A card that changes campaign copy shows the emails like approval 2 (Alex 2026-12-08).
  const cc = useMemo(() => (!d.isReply && !a2 && !a1 ? copyChangeView(d.checked) : null), [d, a2, a1]);

  const send = useCallback(async (verdict: Verdict | 'skip') => {
    if (busy) return;
    if (locked) { setError(`${d.revision?.agent || d.agent || 'The agent'} is making the changes: the card updates when they are done.`); return; }
    if (verdict === 'changes') {
      if (notes.trim().length < 3) { setError('Write what should change first.'); notesBox.current?.focus(); return; }
      setBusy(true); setError('');
      const ok = await decide(d, 'changes', notes.trim());
      setBusy(false);
      if (ok) { setNotes(''); setChanging(false); }
      return;
    }
    if ((verdict === 'approve' || verdict === 'edited') && blocked) { setError(`Replace ${holes.length === 1 ? 'this' : 'these'} before sending: ${holes.join(', ')}`); return; }
    if (verdict === 'edited' && !draft.trim()) { setError('The reply is empty.'); return; }
    if (verdict === 'approve' && needWise) { setError('Paste the Wise payment link for this invoice first.'); return; }
    setBusy(true); setError('');
    const ok = await decide(d, verdict, verdict === 'edited' ? draft : undefined, d.needsWiseLink ? wise.trim() : undefined);
    if (!ok) setBusy(false);
  }, [busy, locked, blocked, holes, draft, decide, d, notes, needWise, wise]);

  const editNow = useCallback((select?: string) => {
    const t = box.current;
    if (!t) return;
    t.focus();
    const at = select ? t.value.indexOf(select) : -1;
    if (at >= 0) t.setSelectionRange(at, at + select!.length); else t.setSelectionRange(t.value.length, t.value.length);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') { if (e.key === 'Escape') el?.blur(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (e.key === 'ArrowLeft' && onMove) { e.preventDefault(); onMove(-1); return; }
      if (e.key === 'ArrowRight' && onMove) { e.preventDefault(); onMove(1); return; }
      const k = e.key.toLowerCase();
      if (k === 'r') void send('reject');
      else if (k === 's') void send('skip');
      else if (k === 'a') void send(edited ? 'edited' : 'approve');
      else if (k === 'e' && d.isReply && d.canEdit) { e.preventDefault(); editNow(holes[0]); }
      else if (k === 'c' && canChange) { e.preventDefault(); openChanges(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [send, edited, d.isReply, d.canEdit, editNow, holes, onMove, canChange, openChanges]);

  return (
    <>
      <Card className="mt-5 p-0 anim-in">
        {/* Phone: the card arrows get their own row under the agent and client (they squeezed the client name). */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5 border-b border-line px-5 py-4 sm:flex-nowrap sm:px-6">
          <Avatar name={d.agent || '?'} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm"><span className="font-semibold text-fg">{d.agent || 'Agent'}</span>{d.client && <Pill>{d.client}</Pill>}</div>
            <div className="text-xs text-muted">{d.pile} · {timeAgo(d.created)}</div>
          </div>
          <div className="flex w-full items-center justify-between gap-1 sm:w-auto sm:shrink-0 sm:justify-start">
            {onMove && <IconButton icon="arrowLeft" label="Previous card (←). Nothing is decided." onClick={() => onMove(-1)} className="border border-line" />}
            <span className="tabular min-w-[4.5rem] text-center text-xs font-medium text-muted">{position}</span>
            {onMove && <IconButton icon="arrowRight" label="Next card (→). Nothing is decided." onClick={() => onMove(1)} className="border border-line" />}
          </div>
        </div>

        <div className="px-5 pb-6 pt-5 sm:px-6">
          {d.revisedFrom && <div className="mb-2 flex items-start gap-2 rounded-xl bg-good-soft px-3 py-2 text-sm text-fg-2" data-testid="revised-from"><Icon name="check" size={15} className="mt-0.5 shrink-0 text-good" /><span className="min-w-0 break-words"><span className="font-semibold text-good">Revised with your notes: </span>{d.revisedFrom.notes}
            {/* What the agent changed, under the notes (Alex 2026-12-04). */}
            {d.revisedFrom.changes && <span className="mt-3 block border-t border-good/20 pt-2.5" data-testid="revised-changes"><span className="block font-semibold text-fg">What {d.agent || 'the agent'} changed:</span>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">{d.revisedFrom.changes.split('\n').filter(Boolean).map((l, i) => <li key={i}>{l}</li>)}</ul></span>}</span></div>}
          <h2 className="text-xl font-semibold leading-snug tracking-tight text-fg sm:text-2xl">{d.title}</h2>
          {d.autoHold && <div className="mt-2 flex items-start gap-2 rounded-xl border border-warn/30 bg-warn-soft px-3 py-2 text-sm text-fg-2" data-testid="auto-hold"><Icon name="alert" size={15} className="mt-0.5 shrink-0 text-warn" /><span className="min-w-0 break-words">{d.autoHold}</span></div>}
          {/* Request changes in progress: right under the title, above the issue (Alex 2026-12-06). */}
          {d.revision && <RevisionLock r={d.revision} />}

          {d.isReply ? (
            <>
              <div className="mt-5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <Label>{d.latestMessage ? 'They wrote' : 'They said'}</Label>
                  {d.threadUrl && <ExtLink href={d.threadUrl} className="inline-flex min-h-8 items-center gap-1 text-sm"><Icon name="external" size={14} />Open thread</ExtLink>}
                </div>
                <div className="rounded-2xl rounded-tl-md border border-line bg-sunken px-4 py-3.5 text-base leading-relaxed text-fg whitespace-pre-wrap break-words">{d.latestMessage || d.issue}</div>
              </div>

              {d.checked && (
                <div className="mt-4 flex gap-2.5 rounded-xl bg-info-soft px-4 py-3 text-sm leading-relaxed text-fg-2">
                  <Icon name="sparkles" size={16} className="mt-0.5 text-info" />
                  <div className="min-w-0"><span className="font-semibold text-info">Why this reply · </span><span className="whitespace-pre-wrap">{d.checked}</span></div>
                </div>
              )}

              <div className="mt-6">
                <div className="mb-2 flex min-h-9 items-center justify-between gap-2">
                  <div className="flex items-center gap-2"><Label>Your reply</Label>{edited && <Pill tone="accent" icon="pen">edited</Pill>}</div>
                  <div className="flex items-center gap-1">
                    {edited && <button onClick={() => setDraft(d.fix)} className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted hover:bg-hover hover:text-fg"><Icon name="undo" size={13} />Undo edits</button>}
                    {d.canEdit && <button onClick={() => editNow(holes[0])} className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-3 text-sm font-semibold text-fg hover:bg-hover"><Icon name="pen" size={14} />Edit</button>}
                  </div>
                </div>
                {blocked && <PlaceholderWarning holes={holes} onPick={d.canEdit ? editNow : undefined} canEdit={d.canEdit} />}
                {d.canEdit ? (
                  <div className="relative">
                    <textarea ref={box} value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Your reply (you can edit it)" aria-invalid={blocked || undefined}
                      rows={Math.min(14, Math.max(5, draft.split('\n').length + 1))}
                      className={cx('w-full resize-y rounded-2xl border-2 bg-surface px-4 pb-8 pt-3.5 text-base leading-relaxed text-fg shadow-card outline-none transition focus:ring-4',
                        blocked ? 'border-warn focus:ring-warn-soft' : 'border-line-strong hover:border-accent/60 focus:border-accent focus:ring-accent-soft')} />
                    <span aria-hidden="true" className="pointer-events-none absolute bottom-3 right-4 flex items-center gap-1 text-xs text-muted"><Icon name="pen" size={12} />Tap to edit</span>
                  </div>
                ) : <div className="whitespace-pre-wrap break-words rounded-2xl rounded-tr-md border-l-2 border-accent bg-accent-soft/40 px-4 py-3.5 text-base leading-relaxed text-fg"><Marked text={d.fix} marks={holes} /></div>}
              </div>
            </>
          ) : (
            <div className="mt-5 space-y-4">
              {a2 ? <CopyAndList v={a2} /> : a1 ? (
                <div className="space-y-4" data-testid="plan-card">
                  {/* The campaign thesis (Alex 2026-11-30: "your plan tells me nothing"): Atlas's WHY on top, then the case. */}
                  {a1.take && (
                    <div className="rounded-xl border border-accent/30 bg-accent-soft/40 px-4 py-3" data-testid="atlas-take">
                      <Label>Atlas's take</Label>
                      <p className="mt-1 break-words text-[15px] leading-relaxed text-fg">{a1.take}</p>
                    </div>
                  )}
                  <Block label={a1.take ? 'Campaign thesis' : 'The plan'} text={a1.plan} sections />
                  <Block label="Checked" text={a1.checked} />
                </div>
              ) : (
                <>
                  {/* A revised card says what changed, on top (Alex 2026-12-02). */}
                  <RevisedNotes {...revisedNotes(d.issue)} />
                  <Block label="Issue" text={revisedNotes(d.issue).rest} />
                  {cc ? <CopyChange v={cc} /> : <Block label="Checked" text={d.checked} />}
                </>
              )}
              <Block label="Proposed" text={d.fix} strong marks={holes} />
              {blocked && <PlaceholderWarning holes={holes} canEdit={false} />}
              {d.action && d.action !== 'None' && (
                <div className="flex gap-2.5 rounded-xl bg-info-soft px-4 py-3 text-sm text-fg-2"><Icon name="play" size={15} className="mt-0.5 text-info" /><div><span className="font-semibold text-info">On approve: </span>{d.action}</div></div>
              )}
              {noAction && d.fix && (
                <div className="flex gap-2.5 rounded-xl bg-info-soft px-4 py-3 text-sm text-fg-2"><Icon name="wrench" size={15} className="mt-0.5 text-info" /><div><span className="font-semibold text-info">On approve: </span>{d.agent || 'Ada'} does it (it goes on {d.agent || 'Ada'}'s list).</div></div>
              )}
            </div>
          )}

          {d.agreed && <AgreedLine d={d} />}
          {!!d.feedback?.length && <FeedbackList items={d.feedback} agent={d.agent || 'Ada'} />}

          {canChange && (
            <div className="mt-5">
              {!changing ? (
                <button onClick={openChanges} className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed border-line-strong px-4 text-[15px] font-semibold text-fg-2 transition hover:border-accent hover:text-fg sm:w-auto">
                  <Icon name="pen" size={16} />Request changes<span className="hidden md:inline-flex"><Kbd>C</Kbd></span>
                </button>
              ) : (
                <div className="rounded-2xl border-2 border-accent/50 bg-surface p-3 shadow-card anim-fade">
                  <label htmlFor={`changes-${d.id}`} className="block text-sm font-semibold text-fg">What should {d.agent || 'Ada'} change?</label>
                  <p className="mt-0.5 text-xs text-muted">{changesHint(d)}</p>
                  <textarea id={`changes-${d.id}`} ref={notesBox} value={notes} onChange={(e) => setNotes(e.target.value)} rows={4} maxLength={4000}
                    onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send('changes'); } }}
                    placeholder={changesExample(d.agent)}
                    className="mt-2 w-full resize-y rounded-xl border border-line-strong bg-surface px-3.5 py-3 text-base leading-relaxed text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft" />
                  <div className="mt-2 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                    <Button disabled={busy} onClick={() => { setChanging(false); setNotes(''); setError(''); }}>Cancel</Button>
                    {/* Dictate (Alex 2026-12-01): speak your notes (up to the server's limit, 5 min); the words go in the box, nothing is sent. */}
                    <DictateButton box={notesBox} value={notes} onChange={setNotes} disabled={busy} />
                    <Button tone="primary" icon="send" disabled={busy || notes.trim().length < 3} onClick={() => void send('changes')}>{busy ? 'Sending…' : `Send to ${d.agent || 'Ada'}`}</Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {d.needsWiseLink && (
            <div className="mt-5 rounded-2xl border-2 border-accent/50 bg-surface p-3 shadow-card" data-testid="wise-link">
              <label htmlFor={`wise-${d.id}`} className="block text-sm font-semibold text-fg">Wise payment link for this invoice</label>
              <p className="mt-0.5 text-xs text-muted">Make the payment request in Wise for the amount above, paste its link here, then Approve. It goes in the invoice email.</p>
              <input id={`wise-${d.id}`} type="url" inputMode="url" value={wise} onChange={(e) => { setWise(e.target.value); setError(''); }} placeholder="https://wise.com/pay/r/…"
                aria-invalid={(!!wise.trim() && !wiseOk) || undefined}
                className="mt-2 min-h-11 w-full rounded-xl border border-line-strong bg-surface px-3.5 text-base text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft" />
              {!!wise.trim() && !wiseOk && <p className="mt-1 text-xs font-medium text-bad">That isn't a Wise payment link (it starts with https://wise.com/pay/).</p>}
            </div>
          )}

          {team ? (!!team.length && (
            <>
              <button onClick={() => setMore((v) => !v)} aria-expanded={more} className="mt-4 inline-flex min-h-11 items-center gap-1 text-sm font-medium text-accent-ink">
                {a1 ? (more ? 'Hide full plan' : 'Show full plan') : more ? 'Hide details for the team' : `Details for the team${a2?.questions ? ` (${a2.questions} copy ${a2.questions === 1 ? 'question' : 'questions'})` : ''}`}<Icon name="chevronDown" size={15} className={cx('transition', more && 'rotate-180')} />
              </button>
              {more && <div className="mt-1 rounded-xl border border-line bg-sunken px-4 py-3 anim-fade" data-testid="team-details"><Readable text={team.join('\n')} className="text-sm leading-relaxed text-fg-2" /></div>}
            </>
          )) : details && (
            <>
              <button onClick={() => setMore((v) => !v)} aria-expanded={more} className="mt-4 inline-flex min-h-11 items-center gap-1 text-sm font-medium text-accent-ink">
                {more ? 'Hide details' : d.isReply ? 'Campaign and thread details' : 'More details'}<Icon name="chevronDown" size={15} className={cx('transition', more && 'rotate-180')} />
              </button>
              {more && <div className="mt-1 whitespace-pre-wrap break-words rounded-xl border border-line bg-sunken px-4 py-3 text-sm leading-relaxed text-fg-2 anim-fade">{details}</div>}
            </>
          )}
        </div>
      </Card>

      {/* Buttons and keyboard hints in the same order: Reject, Later, Approve. */}
      <div className="sticky bottom-0 z-10 -mx-4 mt-4 bg-bg/90 px-4 py-3 backdrop-blur-md sm:-mx-6 sm:px-6 md:bottom-0 md:mx-0 md:rounded-2xl md:px-0">
        {error && <p role="alert" className="mb-2 text-center text-sm font-medium text-bad">{error}</p>}
        <div className="grid grid-cols-[1fr_1fr_1.4fr] gap-2">
          <Button tone="danger" disabled={busy || locked} onClick={() => void send('reject')} icon="x" kbd="R" compact>{d.isReply ? 'Skip reply' : 'Reject'}</Button>
          <Button disabled={busy || locked} onClick={() => void send('skip')} icon="clock" kbd="S" compact title="Later: sends this card to the back of the queue. Nothing is decided.">Later</Button>
          <Button tone="accent" disabled={busy || locked || blocked || needWise} title={locked ? 'Locked while the changes are made' : blocked ? 'Replace the placeholder first' : needWise ? 'Paste the Wise link first' : undefined} onClick={() => void send(edited ? 'edited' : 'approve')} icon={d.isReply ? 'send' : 'check'} kbd="A" compact>
            {busy ? 'Saving…' : locked ? 'Making changes…' : blocked ? 'Fill it in first' : needWise ? 'Paste Wise link' : d.isReply ? (edited ? 'Send edited' : 'Send') : 'Approve'}
          </Button>
        </div>
      </div>
      <div className="mt-2 hidden items-center justify-center gap-3 text-xs text-muted md:flex">
        <Icon name="keyboard" size={15} />
        <span className="flex items-center gap-1"><Kbd>R</Kbd> {d.isReply ? 'skip reply' : 'reject'}</span>
        <span className="flex items-center gap-1"><Kbd>S</Kbd> later (to the back)</span>
        <span className="flex items-center gap-1"><Kbd>A</Kbd> {d.isReply ? 'send' : 'approve'}</span>
        {onMove && <span className="flex items-center gap-1"><Kbd>←</Kbd><Kbd>→</Kbd> move</span>}
        {d.isReply && d.canEdit && <span className="flex items-center gap-1"><Kbd>E</Kbd> edit</span>}
        {d.isReply && d.canEdit && <span className="flex items-center gap-1"><Kbd>Esc</Kbd> stop editing</span>}
        {canChange && <span className="flex items-center gap-1"><Kbd>C</Kbd> request changes</span>}
      </div>
      {d.isReply && <p className="mt-2 text-center text-xs text-muted">The engine sends it from the right inbox and closes this card. "Later" puts it at the back of the queue.</p>}
    </>
  );
}

/** The placeholder guard, as the person sees it: what to replace, one tap to jump to it. */
function PlaceholderWarning({ holes, onPick, canEdit }: { holes: string[]; onPick?: (h: string) => void; canEdit: boolean }) {
  return (
    <div role="alert" className="mb-3 rounded-xl border border-warn/40 bg-warn-soft px-4 py-3 text-sm text-fg">
      <div className="flex items-center gap-2 font-semibold text-warn"><Icon name="alert" size={16} />Replace this before sending</div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {holes.map((h) => onPick
          ? <button key={h} onClick={() => onPick(h)} className="min-h-9 max-w-full truncate rounded-lg border border-warn/40 bg-surface px-2.5 font-mono text-[13px] text-fg hover:border-warn">{h}</button>
          : <code key={h} className="max-w-full truncate rounded-lg border border-warn/40 bg-surface px-2.5 py-1.5 text-[13px] text-fg">{h}</code>)}
      </div>
      <div className="mt-2 text-xs text-fg-2">{canEdit ? 'Tap one to jump to it, type the real text, then Send.' : 'It cannot be sent like this. Reject it, or fix the draft in the Inbox.'}</div>
    </div>
  );
}

/** Issue / Checked / Proposed as short lines (round 6): bullets, bold labels, numbers stand out. */
function Block({ label, text, strong, marks = [], sections }: { label: string; text: string; strong?: boolean; marks?: string[]; sections?: boolean }) {
  if (!text) return null;
  return (
    <div className={cx('rounded-xl px-4 py-3', strong ? 'border border-accent/30 bg-accent-soft/40' : 'border border-line bg-sunken')}>
      <Label>{label}</Label>
      {/* Round 7: Atlas's plan (Move / ICP / Pain / Proof / Angles ...) as labelled sections. */}
      {/* 2026-11-30: short bullets (a long list collapses), email copy as one readable block. */}
      {sections ? <ThesisView text={text} className="mt-2" /> : marks.length ? <Readable text={text} marks={marks} className="mt-1 text-[15px] leading-relaxed text-fg-2" /> : <CardText text={text} className="mt-1 text-[15px] leading-relaxed text-fg-2" />}
    </div>
  );
}

/** Approval 2: the leads (with the sheet link), one shortfall line if short, then each email as its own block. */
function CopyAndList({ v }: { v: Approval2View }) {
  return (
    <div className="space-y-4" data-testid="copy-and-list">
      {/* Round 3 (Alex 2026-11-30): Atlas's take on the copy and the list, above the leads. */}
      {v.take && (
        <div className="rounded-xl border border-accent/30 bg-accent-soft/40 px-4 py-3" data-testid="atlas-take">
          <Label>Atlas's take</Label>
          <p className="mt-1 break-words text-[15px] leading-relaxed text-fg">{v.take}</p>
        </div>
      )}
      <div className="rounded-xl border border-line bg-sunken px-4 py-3">
        <Label>Leads</Label>
        {v.market && <p className="mt-1 break-words text-sm text-fg-2" data-testid="market-line">{v.market}</p>}
        {v.funnel.length ? (
          // Alex 2026-11-30 evening: the funnel with percentages and a one-word score, so he can judge the list.
          <ul className="mt-1 space-y-1 break-words text-[15px] leading-relaxed text-fg" data-testid="leads-funnel">
            {v.funnel.map((f) => (
              <li key={f.label} className="flex flex-wrap items-baseline gap-x-1.5" data-testid="funnel-line">
                <span className="font-semibold">{f.label}:</span>
                <span className="tabular min-w-0">{f.text}</span>
                {f.label === 'Final leads' && v.sheet && <span>· <ExtLink href={v.sheet}>Sheet</ExtLink></span>}
                {f.score && <Pill tone={f.score === 'Good' ? 'good' : f.score === 'OK' ? 'warn' : 'bad'} className="self-center" >{f.score}</Pill>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 break-words text-[15px] leading-relaxed text-fg" data-testid="leads-line">
            {v.leads || 'Leads: UNKNOWN'}
            {v.sheet && <> · <ExtLink href={v.sheet}>Sheet</ExtLink></>}
          </p>
        )}
        {v.goal && <p className="mt-2 text-sm text-fg-2" data-testid="goal-line">{v.goal}</p>}
        {v.shortfall &&<p role="note" className="mt-2 rounded-lg bg-warn-soft px-3 py-2 text-sm font-medium text-fg" data-testid="shortfall">{v.shortfall}</p>}
        {v.signals && <p className="mt-2 break-words text-sm text-fg-2" data-testid="signals-line">{v.signals}</p>}
      </div>
      <div>
        <Label>The copy</Label>
        <div className="mt-2 space-y-3">
          {v.emails.map((e, i) => <EmailBlock key={i} email={e} />)}
        </div>
      </div>
    </div>
  );
}

/** The copy a change card saves, one campaign at a time, in the same email blocks as approval 2. */
function CopyChange({ v }: { v: CopyChangeView }) {
  return (
    <div className="space-y-4" data-testid="copy-change">
      {v.rest && <Block label="Checked" text={v.rest} />}
      {v.campaigns.map((c, k) => (
        <div key={k}>
          <Label>{`The copy · ${c.name}`}</Label>
          <div className="mt-2 space-y-3">
            {c.emails.map((e, i) => <EmailBlock key={i} email={e} />)}
          </div>
        </div>
      ))}
    </div>
  );
}

/** What a Request changes note does on this card (so Alex knows before sending). */
function changesHint(d: Decision): string {
  if (d.action === 'Approve Campaign Plan') return 'Atlas re-plans with your notes (a new first-100 sample) and sends the revised plan back as a new card. This card closes.';
  if (/campaign copy/i.test(d.action) || /^Approve copy \+ list/i.test(d.title)) return 'Atlas has Scribe rewrite the copy with your notes and brings approval 2 back as a new card. This card closes.';
  return `It goes on ${d.agent || 'Ada'}'s list${d.agent === 'Riley' || d.agent === 'Sienna' ? ' and starts them now' : ''}. This card stays here with your notes until you approve or reject the revised version.`;
}

/** Talk about a card in chat (2026-11-30): what Alex and the agent agreed in chat; Approve hands it over as the instruction. */
function AgreedLine({ d }: { d: Decision }) {
  const a = d.agreed!;
  return (
    <div className="mt-5 rounded-xl border border-good/30 bg-good-soft px-4 py-3" data-testid="agreed-line">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold text-good">
        <Icon name="message" size={15} />Agreed in chat
        <span className="text-xs font-normal text-muted">{a.agent || d.agent} · {timeAgo(a.at)}{a.versions > 1 ? ` · updated ${a.versions - 1}×` : ''}</span>
      </div>
      <div className="mt-1 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-fg">{a.text}</div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        <span>On approve, {d.agent || 'the agent'}'s next step gets this as the instruction.</span>
        {a.threadId && <button onClick={() => go(`chat/${a.agent || d.agent}/${a.threadId}`)} className="inline-flex min-h-9 items-center gap-1 font-semibold text-accent-ink">Open the chat<Icon name="arrowRight" size={13} /></button>}
      </div>
    </div>
  );
}

/** Alex's Request changes notes on the card, newest last, with where each went. */
function FeedbackList({ items, agent }: { items: DecisionFeedback[]; agent: string }) {
  return (
    <div className="mt-5 rounded-xl border border-info/30 bg-info-soft px-4 py-3">
      <div className="flex items-center gap-2 text-sm font-semibold text-info"><Icon name="pen" size={15} />Changes requested{items.length > 1 ? ` (${items.length})` : ''}</div>
      <ol className="mt-2 space-y-2.5">
        {items.map((f, i) => (
          <li key={i} className="text-sm">
            <div className="text-xs text-muted">{f.by || 'You'} · {timeAgo(f.at)} · {f.routed === 'task' ? `sent to ${agent}` : f.routed === 'plan' ? 'Atlas re-plans' : f.routed === 'copy' ? 'Atlas → Scribe rewrites' : 'sent'}</div>
            <div className="mt-0.5 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-fg">{f.text}</div>
          </li>
        ))}
      </ol>
    </div>
  );
}
