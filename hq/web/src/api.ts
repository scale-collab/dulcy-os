// Calls to the HQ API (/hq/api, same origin). The session is an httpOnly cookie the page never sees.
export class ApiError extends Error { constructor(public status: number, message: string, public data: any = null) { super(message); } }

/**
 * "View as" (owner only, per browser tab), started from Users → a person → "View as member": every
 * call says so; the server answers as for that role (member), read only. The person's name is only
 * a label for the banner ("Viewing as Josh (member)").
 */
const VIEW_KEY = 'hq.viewAs';
const WHO_KEY = 'hq.viewAsWho';
export interface ViewAsWho { name: string; role: string; id?: number }
export function viewingAsMember(): boolean { try { return sessionStorage.getItem(VIEW_KEY) === 'member'; } catch { return false; } }
export function viewingAsWho(): ViewAsWho { try { const w = JSON.parse(sessionStorage.getItem(WHO_KEY) ?? 'null'); if (w && typeof w.name === 'string') return { name: w.name.slice(0, 80), role: String(w.role ?? 'member'), ...(Number.isInteger(w.id) && w.id > 0 ? { id: w.id } : {}) }; } catch { /* none */ } return { name: 'a member', role: 'member' }; }
export function setViewAsMember(on: boolean, who?: ViewAsWho) {
  try {
    if (on) { sessionStorage.setItem(VIEW_KEY, 'member'); if (who) sessionStorage.setItem(WHO_KEY, JSON.stringify(who)); }
    else { sessionStorage.removeItem(VIEW_KEY); sessionStorage.removeItem(WHO_KEY); }
  } catch { /* private window */ }
}
/** The view header: "member:<id>" when the person is known (their own tasks show), else "member". */
export const viewHeader = () => { const id = viewingAsWho().id; return id ? `member:${id}` : 'member'; };
/** Start or stop it, then reload so every screen reads as that role. */
export function switchViewAsMember(on: boolean, who?: ViewAsWho) { setViewAsMember(on, who); window.location.hash = on ? '#/today' : '#/users'; window.location.reload(); }

/**
 * Client portal, owner only (round 2, 2026-11-30): "View as client" = a client's key, per browser tab. Every portal call
 * sends it; the server reads it for the owner only (a client's session ignores it) and answers read only.
 */
const PORTAL_VIEW_KEY = 'portal.viewClient';
export function portalViewClient(): string { try { const k = sessionStorage.getItem(PORTAL_VIEW_KEY) ?? ''; return /^[A-Za-z0-9_-]{12}$/.test(k) ? k : ''; } catch { return ''; } }
export function setPortalViewClient(key: string) { try { if (key) sessionStorage.setItem(PORTAL_VIEW_KEY, key); else sessionStorage.removeItem(PORTAL_VIEW_KEY); } catch { /* private window */ } }

/** Calls in flight (the client portal's slim top progress bar listens, 2026-11-30). */
let inFlight = 0;
const busyListeners = new Set<(n: number) => void>();
export function onApiBusy(f: (n: number) => void): () => void { busyListeners.add(f); f(inFlight); return () => { busyListeners.delete(f); }; }
/**
 * Real loading progress (Alex 2026-11-30: "a centered loading bar with real progress where known, not only a
 * spinner"): the calls of the current wave (from the first call after an idle moment until all are back): how many
 * came back of how many were asked. Pages with known steps pass their own (Today's parts, Stats' two reads).
 */
export interface ApiProgress { done: number; total: number }
let wave: ApiProgress = { done: 0, total: 0 };
const progressListeners = new Set<(p: ApiProgress) => void>();
export function onApiProgress(f: (p: ApiProgress) => void): () => void { progressListeners.add(f); f(wave); return () => { progressListeners.delete(f); }; }
const busy = (d: number) => {
  if (d > 0) wave = inFlight === 0 ? { done: 0, total: 1 } : { ...wave, total: wave.total + 1 };
  else wave = { ...wave, done: Math.min(wave.total, wave.done + 1) };
  inFlight = Math.max(0, inFlight + d);
  for (const f of busyListeners) f(inFlight);
  for (const f of progressListeners) f(wave);
};

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  busy(1);
  try { return await apiCall<T>(path, opts); } finally { busy(-1); }
}
async function apiCall<T>(path: string, opts: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(`/hq/api${path}`, {
    method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
    credentials: 'same-origin',
    headers: { ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }), ...(viewingAsMember() ? { 'x-hq-view': viewHeader() } : {}), ...(path.startsWith('/portal/') && portalViewClient() ? { 'x-portal-client': portalViewClient() } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (res.status === 401 && path !== '/auth/login') window.dispatchEvent(new Event('hq:signed-out'));
  // Money needs Google sign-in (MONEY_REQUIRES_GOOGLE): tell the app so the money pages show the Google card.
  if (res.status === 403 && (data?.moneyLock === 'google' || data?.moneyLock === 'google-off')) window.dispatchEvent(new CustomEvent('hq:money-lock', { detail: data.moneyLock }));
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, data);
  return data as T;
}

/** Why the owner cannot see money now (MONEY_REQUIRES_GOOGLE): a password session, or Google sign-in not set up. */
export type MoneyLock = 'google' | 'google-off';
export interface User { email: string; name: string; role: 'owner' | 'member' | 'client'; moneyLock?: MoneyLock }
export type Pile = 'Replies' | 'Campaigns' | 'Fixes' | 'Money' | 'Sales' | 'Content' | 'Orchestrator';
export interface Decision {
  id: string; title: string; agent: string; client: string; pile: Pile; status: string; isReply: boolean; canEdit: boolean;
  issue: string; checked: string; fix: string; details: string; action: string; created: string; threadUrl: string; latestMessage: string;
  /** Unfilled placeholders in the reply draft (the server refuses to send them). */
  placeholders?: string[];
  /** Ledger's pay-per-call card for a Wise client (2026-12-02): Approve needs this invoice's Wise payment link. */
  needsWiseLink?: boolean;
  /** Alex's Request changes notes on this card (round 6), oldest first. */
  feedback?: DecisionFeedback[];
  /** Talk about a card in chat (2026-11-30, owner only): the newest "Agreed:" line and the chat it came from. */
  agreed?: DecisionAgreed | null;
  /** Auto-approve (2026-11-30, owner only): why this card still waits although its agent's auto-approve is on. */
  autoHold?: string;
  /** Request changes (2026-12-02): locked while state is 'working' (no Approve / Reject / Later); 'timeout' / 'failed' = unlocked again with a note. */
  revision?: CardRevision;
  /** This card replaced one Alex sent back with notes. */
  revisedFrom?: { id: string; notes: string; changes?: string };
}
/** A card's Request changes in progress (or just ended): the bar runs from startedAt over expectedMs (an estimate). */
export interface CardRevision { id: number; kind: string; state: 'working' | 'done' | 'timeout' | 'failed' | string; agent: string; startedAt: string; expectedMs: number; note: string; notes: string }
/** An agent's auto-approve toggle (owner only, 2026-11-30). label: "until Tue 6 pm" / "until you turn it off" / "" when off. */
export interface AutoApproveState { agent: string; on: boolean; until: string | null; setBy: string; setAt: string; label: string; banner?: string }
export interface AutoApproveChange { on: boolean; until: string | null; by: string; note: string; at: string }
/** A card the toggle approved (decided by "Auto-approve (Alex)"). */
export interface AutoApprovedCard { id: string; agent: string; title: string; client: string; action: string; taskId: number | null; at: string }
export interface DecisionAgreed { text: string; at: string; agent: string; threadId: number | null; versions: number }
/** GET /chat/cards/<rec> (owner only): a Decision card as the chat shows it, with its Agreed line. */
export interface ChatCardView {
  card: { id: string; title: string; agent: string; client: string; pile: Pile; status: string; pending: boolean; action: string; isReply: boolean; issue: string; fix: string };
  agreed: DecisionAgreed | null;
  chats: { threadId: number; agent: string }[];
  /** Request changes (2026-12-02): the card's revision in progress (locked) or its note after a timeout / failure. */
  revision?: CardRevision | null;
  /** The card shown replaced this one (the widget followed old → new). */
  revisedFrom?: string | null;
}
export interface DecisionFeedback { text: string; by: string; at: string; routed: string; note: string }
export interface Task { id: string; name: string; client: string; stage: string; due: string; priority: string; status: string; notes: string; clientFacing: boolean; overdue: boolean; box: Box; stale: boolean }
export type Box = 'doNow' | 'schedule' | 'delegate' | 'later';
/** One thing an agent needs from you (GET /needs). The server builds it; text is shown escaped. */
export interface NeedLink { label: string; href: string }
/** Deploy needed (owner only): merged on GitHub main, not running on the server yet (engine deployNeeded.ts). */
export interface DeployChange { who: 'Riley' | 'Sienna' | 'Claude' | 'Other'; title: string; pr: number | null; url: string; sha: string; at: string }
export interface DeployView {
  running: string; main: string; aheadBy: number; changes: number; summary: string;
  groups: { who: DeployChange['who']; count: number; label: string }[];
  items: DeployChange[]; more: number; command: string; compareUrl: string; since: string; checkedAt: string;
}
export interface Need {
  key: string; kind: 'decisions' | 'campaigns' | 'money' | 'checkin' | 'issue' | 'signups' | 'ask' | 'task' | 'handled' | 'calls' | 'clients' | 'deploy' | 'inbox'; group: 'now' | 'later';
  agent: string; icon?: string; title: string; why: string; steps: string;
  action: NeedLink | null; link: NeedLink | null; canDone: boolean; canSnooze: boolean; count?: number; at: string;
  /** Today's order: money and client-facing first. */
  money?: boolean; clientFacing?: boolean;
  /** Yesterday: what happened. Tomorrow: "Back tomorrow" / "Due tomorrow". */
  outcome?: string; when?: string;
  /** Deploy needed (owner only). */
  deploy?: DeployView;
}
/** Project tasks (2026-11-30): the viewer's Airtable PM tasks for one day, the section under the to-do. */
export interface ProjectTaskRow { ids: string[]; name: string; due: string; client: string; copies: number; money: boolean; agent: string; priority: string; notes: string; daysLate: number; when: string }
export interface ProjectTasksData {
  date: string; today: string; matched: boolean; who: string; airtableUrl: string; readAt: string; hidden: number;
  overdue: ProjectTaskRow[]; due: ProjectTaskRow[]; week: ProjectTaskRow[]; alerts: ProjectTaskRow[];
  /** Undated or 30+ days late, folded (Alex 2026-12-10). */
  older?: ProjectTaskRow[];
}
export interface NeedCounts { total: number; now: number; later: number }
export type NeedDay = 'yesterday' | 'today' | 'tomorrow';
export interface Report { id: number; agent: string; kind: string; title: string; summary: string; link: string | null; urgent: boolean; dryRun: boolean; created: string; data: any; body?: string }
export interface TeamLine { agent: string; ok: boolean | null; line: string }
/** Per agent: tasks not done, in progress, waiting on you, overdue, stalled (no update for 2+ days). */
export interface AgentWork { open: number; inProgress: number; waitingAlex: number; overdue: number; stalled: number }
export interface AgentCard {
  name: string; role: string; does: string; reportsTo: string; manages: string[]; status?: TeamLine; waiting: number; openTasks: number; lastOk: string | null; lastFail: string | null;
  work?: AgentWork;
  /** Owner only: the agent's auto-approve toggle. */
  autoApprove?: AutoApproveState | null;
}
export type AgentTaskStatus = 'open' | 'in_progress' | 'waiting_alex' | 'done';
/** New-client onboarding (Atlas, 2026-11-29): the checklist on a client's page. Prices only for the owner. */
export interface OnboardingChecklist {
  id: number; client: string; state: 'open' | 'done' | 'duplicate' | string; step: number; total: number; next: string;
  items: { key: string; label: string; status: 'done' | 'waiting' | 'missing' | 'unknown' | 'failed'; text: string }[];
  package: { domains: number; inboxes: number; source: string; isDefault: boolean } | null;
  quote: { dpr: string; status: string; domains: number | null; inboxes: number | null; total?: number | null; monthly?: number | null; at: string; expires: string; names: string[]; error: string; approved: boolean; fresh: boolean } | null;
  warmupEnd: string; decision: string; emails: { thanks: string; portal: string } | null; slackChannel: boolean;
  reminders: { n: number; due: string; status: 'ready' | 'later' | 'stopped'; text: string; sentAt?: string; messageId?: string }[];
  duplicate: unknown; notes: string[]; updated: string; passwordSet: boolean;
}
export interface AgentTask {
  id: number; agent: string; title: string; due: string | null; status: AgentTaskStatus; client: string; notes: string;
  /** One line: where it is now. */
  note: string; link: string | null; priority: 'high' | 'normal' | 'low'; created: string; updated: string; done: string | null;
  overdue: boolean; stalled: boolean; daysLate: number; daysQuiet: number;
  /** Task progress and estimates (2026-11-29). The bar fills from real steps or the status stage, never an invented share. */
  started?: string;
  progress?: TaskProgressView;
  eta?: TaskEta;
  /**
   * Not waiting on you but on something else (2026-11-30): a deploy, the agent (or Riley working it for an agent with
   * no routine), someone else, or no worker. waitingLabel is what the status pill says instead ("Waiting on deploy").
   */
  waitingOn?: 'deploy' | 'agent' | 'other' | 'no_worker' | 'failed' | null;
  /** The agent's own estimate (ISO), when it gave one. */
  etaAt?: string | null;
  waitingLabel?: string | null;
}
export type TaskProgressView =
  | { mode: 'steps'; step: number; total: number; label: string; filled: number; of: number; text: string; pct?: number }
  | { mode: 'stage'; stage: AgentTaskStatus; filled: number; of: number; text: string; pct?: number | null };
/** "Usually ~2 h · expected by 4:30 PM ET", "No estimate yet", "Taking longer than usual (usually ~2 h)", "Done in 1 h 20 m". */
export interface TaskEta { text: string; tone: 'muted' | 'warn' | 'good'; late: boolean; medianMs: number | null; samples: number; basis: 'kind' | 'agent' | 'stated' | 'steps' | 'default' | null; expectedAt: string | null }
export interface ChatMessage {
  id: number; role: 'user' | 'assistant'; author: string; text: string; sources: string[]; tools: { name: string; input: any; note: string; threadId?: number; card?: string }[]; created: string; files?: ChatFile[];
  /** An agent's own message (not an answer), 2026-11-30: its kind, the HQ route it is about, new when the chat was opened. */
  proactive?: boolean; kind?: 'question' | 'update' | 'needs_you'; link?: string; unread?: boolean;
  /** Reactions and reply threads (Alex 2026-11-30): emojis with counts (mine = this person's), the message a thread
   *  reply hangs under, and on a top message how many replies it has. */
  reactions?: ChatReaction[]; replyTo?: number; replies?: number; lastReply?: string;
}
export interface ChatReaction { emoji: string; count: number; mine: boolean; by: string[] }
/** GET /chat/messages/<id>/replies: one reply thread. */
export interface ChatReplies { threadId: number; agent: string; mine: boolean; readOnly: boolean; parent: ChatMessage; replies: ChatMessage[] }
/** Unread agent messages (the Chat tab and each agent), 2026-11-30. */
export interface ChatUnread { total: number; byAgent: Record<string, number> }
/** A file on a chat message (Alex 2026-11-29): 'in' = Alex attached it, 'out' = the agent sent it. Owner only. */
export interface ChatFile { id: number; name: string; mime: string; kind: 'image' | 'pdf' | 'docx' | 'xlsx' | 'csv' | 'txt' | 'md'; size: number; direction: 'in' | 'out'; uploader: string; created: string }
export interface ChatFileLimits { maxBytes: number; perMessage: number; extensions: string[] }
export const chatFileUrl = (id: number, inline = false) => `/hq/api/chat/files/${id}${inline ? '?inline=1' : ''}`;
/** One upload: the raw bytes (not JSON), same origin, owner only. The server decides the type from the content. */
export async function uploadChatFile(file: Blob, name: string): Promise<ChatFile> {
  const res = await fetch(`/hq/api/chat/files?name=${encodeURIComponent(name)}`, {
    method: 'POST', credentials: 'same-origin', body: file,
    headers: { 'content-type': 'application/octet-stream', ...(viewingAsMember() ? { 'x-hq-view': viewHeader() } : {}) },
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (res.status === 401) window.dispatchEvent(new Event('hq:signed-out'));
  if (!res.ok) throw new ApiError(res.status, data?.error ?? (res.status === 413 ? 'The file is too large.' : `Upload failed (${res.status})`), data);
  return data.file as ChatFile;
}
export type Light = 'red' | 'yellow' | 'green' | 'inactive';
/** Results in Alex's three numbers (2026-11-30): emails per interested reply, emails per meeting (meetingsKnown false = UNKNOWN), interested % of replies. */
export interface ClientCampaign { id: string; name: string; progress: number; bounce: number; sent: number; interested: number; perInterested: number | null; perMeeting: number | null; meetingsKnown: boolean; ofReplies: number | null; flag: 'pause' | 'watch' | null; next: boolean; planExists: boolean }
/** Only in the owner's answers: the server leaves it out for members. */
export interface ClientMoney {
  /** Monthly retainer (all retainer lines); 0 = pay per call only; null = UNKNOWN. */
  fee: number | null; perCall: number | null; dealType: DealType; dealLines: { label: string; monthly: number; perCall: number }[]; dealSource: string;
  ltv: number | null; ltvSource: 'deal' | 'recorded' | null; ltvNote: string; recorded: number | null;
  /** Open invoices: coming up (not due yet) or late. */
  receivables: number | null; invoices: { amount: number; due: string; late: boolean }[]; invoicesSource: string;
  months: number | null; feeNote: string;
}
export interface Client {
  id: string; key: string; name: string; workspaces: { id: string; name: string; status: string; bisonId: string }[];
  active: boolean; internal: boolean; type: string; typeSource: string; startDate: string; endDate: string; inactiveReason: string;
  health: ClientHealth; healthLabel: string; light: Light; insight: ClientInsight | null; pace: number | null;
  kpi: number | null; kpiSource: string; meetings30: number; results: ClientResults | null; dealType: DealType; dealLabel: string;
  /** 2026-12-01: what the client is judged on, and the one line to show ("Interested leads: 12 of 50 target", "Target 30–40"). */
  kpiMode?: 'meetings' | 'interested' | 'dulcy' | 'none'; kpiLine?: string; interestedTarget?: number | null; selfReply?: boolean;
  /** How the target is worked out, set by hand or computed (2026-12-01). */
  kpiCalc?: KpiCalc;
  /** The card's numbers, every one over the last 30 days (2026-12-01). */
  card?: CardKpis;
  interested7: number; interestedPrev7: number; interested30: number; booked7: number; bookedPrev7: number; booked30: number;
  waitingApproval: number; seanWaiting: number; campaigns: ClientCampaign[]; note: string[]; money?: ClientMoney;
}
export interface ClientsSummary { active: number; internal: number; inactive: number; attention: number; atRisk: number; safe: number; unknown: number; mrr?: number; readAt: string }
export interface HqUserRow { id: number; email: string; name: string; role: 'owner' | 'member' | 'client'; clientName?: string; status: 'pending' | 'active' | 'disabled'; google: boolean; hasPassword: boolean; lastSeen: string | null; created: string; requested: string | null;
  /** A sign-up from the client portal: linked to a client, never approved as member/owner. */
  portalRequest?: boolean; resetAsked?: string | null; suggest?: { id: string; name: string } | null }
/** A Softr portal user (Airtable Portal Users) and whether it has an HQ portal login yet. */
export interface SoftrUser { rec: string; name: string; email: string; client: string; clientActive: boolean; lastSeen: string; hq: 'none' | 'client' | 'other' | 'pending'; hqId: number | null }
export interface UserEvent { id: number; actor: string; action: string; target: string; detail: string; created: string }
export interface Thread { id: number; agent: string; askedBy: string; parentId: number | null; title: string; updated?: string; messages?: number }

/* ---------- Inbox (Step 3) ---------- */
/** A thread's status (each thread has exactly one; the counts add up). */
export type InboxTab = 'approve' | 'nodraft' | 'waiting' | 'booked' | 'handed' | 'closed';
/** Alex's categories (2026-11-28, like the Airtable Inbox tabs): each thread is in exactly one; Unsorted = no client. */
export type InboxCategory = 'meeting' | 'interested' | 'new' | 'followups' | 'won' | 'lost' | 'unsorted';
/** The full view's filter: a category, Unsorted, everything, or (old links) a status. */
export type InboxFilter = InboxCategory | 'all' | InboxTab | 'needs';
export type InboxWhen = '' | 'today' | '7d' | '30d';
/** A short status line written by the server: Problem → Data → Fix. */
export interface Note { problem: string; data: string; fix: string }
export interface InboxRow {
  id: string; tab: InboxTab | null; prospect: string; email: string; company: string; client: string; clientKey: string; wsRec: string;
  intent: string; at: string; theySaid: string; followup: number; followupType: string; nextFollowUp: string | null; bookedAt: string;
  /** "Follow-up scheduled Tue, Jan 2 (back from OOO)" ('' = none). */
  scheduledLine?: string;
  state: string; pressed: string; error: string; note?: string; bookingLink: boolean; gap: boolean;
  /** "Booked: Wed Dec 3, 5:00 PM ET (Google Meet)" + its link, when Echo booked it. */
  bookedLine: string; bookedUrl: string;
  /** "Wed Dec 3, 5:00 PM ET": Send books this time first. */
  booksAt: string;
  kind: 'reply' | 'followup'; lastSentByUs: boolean;
  /** A pending draft with a booking link instead of two specific times. */
  linkDraft: { links: string[]; times: number; noTimesThen: boolean; askedForLink: boolean } | null;
  /** Round 8: the campaign, Unsorted ("needs a home"), the client still active, priority and the plain summary. */
  campaign: string; home: '' | 'no-client'; clientActive: boolean;
  priority: 1 | 2 | 3 | 4; priorityLabel: string; summary: { said: string; next: string }; echoNote: string;
  /** 2026-11-28: the category, "No draft yet", an untracked reply, whether Echo drafts this type, Echo gave up (3 tries). */
  category: InboxCategory; noDraft: boolean; untracked: boolean; echoDrafts: boolean; echoFailed: boolean;
}
export interface InboxList {
  /** When a reply was last sent by hand from EmailBison (null = none in 7 days). */
  lastManualSend?: string | null;
  tab: InboxFilter; nodraft: boolean; when: InboxWhen; client: string; rows: InboxRow[]; total: number; page: number; pages: number; counts: Record<InboxTab, number>;
  /** Per category (they add up to the total) and "No draft yet" inside each. */
  categories: Record<InboxCategory, number>; noDraftBy: Record<InboxCategory, number>;
  /** Every category count adds up to the total; the client counts add up to the filter's total. */
  check: { total: number; sum: number; ok: boolean; statusSum: number; clientsSum: number; clientsTotal: number };
  unsorted: { total: number; noClient: number };
  truncated: boolean;
  clients: { key: string; name: string; count: number; active: boolean }[]; notes: Note[]; readAt: string;
  /** Every client with threads: its workspace record opens #/clients/<wsRec>/replier. */
  replierClients: { key: string; name: string; wsRec: string }[];
  /** Pending drafts with a booking link (the "Old drafts with a link" filter). */
  linkDrafts: number;
}
export interface InboxMsg { who: 'them' | 'us' | 'unknown'; head: string; body: string; quoted: string }
/** One message of the thread, oldest first. */
export interface ThreadMsg {
  who: 'them' | 'us' | 'unknown'; name: string; email: string; at: string; body: string; quoted: string;
  kind: 'sequence' | 'reply' | 'message'; step: number | null; stepFrom: 'copy' | 'order' | null; latest: boolean;
  /** Who sent one of ours: "AI auto", "Josh (VA)", "Alex", "Campaign" ('' = not known). */
  by?: string;
}
export interface DraftVersion { n: number; text: string; who: string; at: string; how: 'echo' | 'rewrite' | 'edited' | 'sent' | 'now'; ask: string }
export interface TrailItem { at: string; who: string; what: string; tone: 'echo' | 'person' | 'sent' | 'skip' | 'fail' | 'plain' }
export interface AppliedSettings {
  found: boolean; clientId: string; clientName: string; rulesLine: string; mode: ReplierMode | null;
  defaultMode: string; minConfidence: number | null; maxAuto: number | null; alwaysReview: string[]; replyTypes: string[];
  tone: string; length: string; handoff: string; enabled: boolean | null; officeHours: string; calendar: string;
  echoConfidence: number | null; why: string; auto: boolean; thisTypeAlwaysReview: boolean;
}
export interface RewriteState {
  busy: boolean; busyDryRun: boolean; live: boolean; left: number;
  /** Alex 2026-11-28: 5 per conversation per day, 30 per person per hour. */
  leftThisHour?: number; perDay?: number; perHour?: number;
  last: { ask: string; by: string; at: string; outcome: 'done' | 'failed' | 'working' | 'unknown'; note: string } | null;
  quick: { key: string; label: string }[];
}
export interface InboxQueue {
  /** When a reply was last sent by hand from EmailBison (null = none in 7 days). */
  lastManualSend?: string | null;
  client: string; items: InboxRow[]; noDraft: InboxRow[]; sending: number; byPriority: Record<1 | 2 | 3 | 4, number>;
  caughtUp: boolean; clients: { key: string; name: string; count: number; active: boolean }[]; unsorted: number; truncated: boolean; readAt: string;
}
export interface ReplierMode { mode: 'off' | 'draft-only' | 'approval' | 'auto'; label: string; why: string; lines: string[]; clientId: string; clientName: string; found: boolean }
export interface InboxThread {
  /** The client's default CC / BCC for this reply (replier settings) and a settings problem ('' = none). */
  copies?: { cc: string[]; bcc: string[]; problem: string };
  row: InboxRow; subject: string; campaign: string; latest: string; messages: InboxMsg[]; timeline: ThreadMsg[]; stepsFromCopy: boolean; draft: string; reason: string; question: string;
  offeredTimes: string[]; bookingLinks: string[]; threadUrl: string; decisionId: string; canAct: boolean; canEdit: boolean; sentAt: string; dueAt: string; notes: Note[];
  replier: ReplierMode | null;
  /** Round 8: the lead's record, Echo's send check, the last edit that went out, the history and the settings. */
  lead?: { status: string; stage: string; dnc: boolean; lastSentBy: string };
  policy?: { confidence: number | null; auto: boolean; why: string; action: string };
  customReply?: string; updatedAt?: string;
  versions?: DraftVersion[]; trail?: TrailItem[]; settings?: AppliedSettings; ourInbox?: { name: string; email: string } | null; rewrite?: RewriteState;
}
export interface LinkDraftRow {
  id: string; prospect: string; company: string; client: string; clientKey: string; wsRec: string; at: string; kind: 'reply' | 'followup';
  links: string[]; times: number; noTimesThen: boolean; askedForLink: boolean; gap: boolean; blocked: string;
  task: { status: string; note: string; updated: string } | null;
}
export interface LinkDraftsReport { total: number; pending: number; byClient: { name: string; count: number }[]; rows: LinkDraftRow[]; readAt: string }
export interface RedoResult { queued: { id: string; jobId: number; dryRun: boolean; task: number }[]; skipped: { id: string; why: string }[] }
export interface EchoLive {
  since: string; waiting: number; waitingOldest: string | null; readAt: string;
  counts: { drafted: number; needInput: number; noReply: number; leftToClient: number; other: number; dryRun: number; redone: number };
  recent: { id: string; at: string; action: string; kind: string; prospect: string; client: string; waiting: boolean; reason: string }[];
  lastRuns: { kind: string; status: string; dryRun: boolean; at: string; message: string }[];
}

/* ---------- Client hub → AI replier ---------- */
export interface ReplierValues {
  enabled: boolean; handoff: string; replyTypes: string[]; defaultMode: string; oooMode: string; minConfidence: number; maxAuto: number;
  alwaysReview: string[]; nudge: boolean; tone: string; length: string; firstName: string; lastName: string; companyName: string; companyUrl: string;
  context: string; followupInstructions: string; calendarLink: string; timezone: string; officeStart: string; officeEnd: string; noWeekends: boolean; noHolidays: boolean;
}
export interface ReplierSummaries {
  routing: string[]; copies: string; plan: string; templates: string[]; assets: number; goal: string; language: string;
  calendar: { provider: string; status: string; jsonStatus: string; timesOff: boolean; linksOff: boolean; lastRequest: { provider: string; email: string; at: string } | null; lastResult: { status: string; expiresAt: string } | null };
}
export interface ReplierChange { field: string; from: unknown; to: unknown }
/** Auto-send / Draft for approval / Skip, per reply type (engine replier.ts categoriesOf: what Echo really does). */
export type ReplyCategory = 'auto' | 'draft' | 'skip';
/** The rest of Alex's Airtable Dulcy Reply Agent controls (engine/src/hq/replierMore.ts; JSON keys of the settings row). */
export interface ReplierCalendarPrefs {
  disableTimes: boolean; disableLinks: boolean; autoBookProspectLink: boolean; bookingOnBehalfName: string; bookingOnBehalfTitle: string;
  customFormat: boolean; day: string; date: string; joiner: string; ampm: string; timezoneStyle: string; omitZero: boolean;
}
export interface ReplierFollowupStep { delay: number; unit: 'hours' | 'days'; calendar: boolean; slots: boolean; message: string }
export interface ReplierMore {
  calendar: ReplierCalendarPrefs;
  sameDay: { sameDayAlerts: boolean; alertOwner: string };
  limits: { autoDeactivateGeneration: number };
  followups: { enabled: boolean; skipWeekends: boolean; skipHolidays: boolean; steps: ReplierFollowupStep[] };
  notInterested: { mode: string; instructions: string; aggressiveness: number; finalCourtesyNudge: boolean };
  copies: { ccEnabled: boolean; cc: string[]; ccScope: 'all' | 'selected'; ccTypes: string[]; bccEnabled: boolean; bcc: string[]; bccScope: 'all' | 'selected'; bccTypes: string[]; delegatedEnabled: boolean; disableDelegatedOOO: boolean };
  objective: { goal: string; customGoal: string; language: string };
  shareAssets: boolean;
  /** The client's Google Sheet stop-response list (Echo never answers an address on it). */
  stopList: { enabled: boolean; url: string; column: string };
}
export interface ReplierExtras extends ReplierMore { categories: Record<string, ReplyCategory>; templates: Record<string, string>; assets: { description: string; url: string }[] }
export interface ReplierFixed { roundRobin: boolean; alertOwnerResolved: string; requiredFields: string[]; planSaved: boolean }
export interface OnboardingKnowledge { found: boolean; recordId: string; sections: { heading: string; rows: { q: string; a: string }[] }[]; text: string }
export interface ReplierDetail {
  client: { id: string; name: string }; found: boolean; rowId: string; workspaceRecordId: string; workspaceName: string; lastUpdated: string;
  values: ReplierValues | null; extras?: ReplierExtras | null; summaries: ReplierSummaries | null; canEdit: boolean; notes: Note[];
  /** 2026-11-29: what happens right now (the Inbox panel's line) and the settings check, one item per setting. */
  mode?: Omit<ReplierMode, 'clientId' | 'clientName'>; check?: { setting: string; level: 'missing' | 'invalid' | 'warning'; text: string }[];
  options: { handoff: string[]; defaultMode: string[]; oooMode: string[]; tone: string[]; length: string[]; replyTypes: string[] };
  /** 2026-12-01: read-only switches, the extra blocks' choices, Alex's five classifications, the onboarding answers Echo reads. */
  fixed?: ReplierFixed | null;
  /** "Fill from client record": suggestions for the empty agent / company fields (null = all filled). */
  fill?: { firstName: string; lastName: string; companyName: string; companyUrl: string; from: string[] } | null;
  moreOptions?: { day: string[]; date: string[]; joiner: string[]; ampm: string[]; timezoneStyle: string[]; goal: string[]; language: string[]; notInterestedMode: string[]; copyTypes: string[] };
  classes?: { name: string; intents: string[] }[];
  onboarding?: OnboardingKnowledge;
  history: { by: string; action: string; at: string; changes: ReplierChange[] | { provider: string; email: string; expiresAt: string } }[];
  invite: { ready: boolean; why: string; provider: CalendarProvider; email: string };
  /** The calendar service's live answer (null = could not ask). */
  calendarLive?: { status: string; label: string; provider: string | null } | null;
}
/** Calendars a client can connect (engine/src/hq/replier.ts CALENDAR_PROVIDERS), in dropdown order. */
export const CALENDAR_PROVIDERS = [
  ['google', 'Google Calendar'], ['microsoft', 'Outlook / Microsoft 365'], ['calendly', 'Calendly'],
  ['calcom', 'Cal.com'], ['ghl', 'GoHighLevel'], ['hubspot', 'HubSpot Meetings'],
] as const;
export type CalendarProvider = typeof CALENDAR_PROVIDERS[number][0];

/* ---------- Campaigns (Step 3) ---------- */
export type CampaignGroup = 'live' | 'building' | 'done';
export type StepKey = 'list' | 'copy' | 'review' | 'launch' | 'live' | 'sixty' | 'next';
export type StepState = 'done' | 'now' | 'todo' | 'bad';
export interface CampaignStep { key: StepKey; label: string; state: StepState; note: string }
export type NeedKind = 'pause' | 'failed' | 'stuck' | 'watch' | 'next' | 'review' | 'low';
export interface CampaignNeed { kind: NeedKind; agent: string; text: string }
export interface CampaignRow {
  id: string; name: string; client: string; clientKey: string; clientRec: string; clientActive: boolean | null;
  status: string; stage: string; group: CampaignGroup; old: boolean;
  progress: number; sent: number; replies: number; interested: number; booked: number; bounce: number; contacted: number; totalLeads: number; bookedKnown?: boolean;
  flag: 'pause' | 'watch' | null; planned: boolean; steps: CampaignStep[]; now: { key: StepKey; label: string; note: string; state: StepState } | null;
  lastChange: string | null; needs: CampaignNeed[]; owner: string | null; listIds: string[];
  /** 2026-11-29 (the old Campaign Center's columns): the Bounced count (null = empty) and each rate with its pill (engine hq/campaignKpi.ts). Optional: an older engine has none. */
  bounced?: number | null; kpi?: CampaignKpis;
}
/** The old Airtable Campaign Center's pills (its own thresholds, engine hq/campaignKpi.ts). */
export type KpiRating = 'Bad' | 'Not ideal' | 'Average' | 'Ideal' | 'Good';
/** One rate cell: the count, its rate in percent points (null = unknown, "—") and its pill (null = none). */
export interface KpiCell { count: number | null; rate: number | null; rating: KpiRating | null }
export interface CampaignKpis { replies: KpiCell; bounces: KpiCell; interested: KpiCell; meetings: KpiCell; perPositive: number | null; perMeeting: number | null }
export interface Channel { key: 'email' | 'linkedin' | 'caller'; label: string; live: boolean; reason: string }
export interface CampaignList {
  rows: CampaignRow[]; counts: { action: number; live: number; building: number }; client: string;
  clients: { key: string; name: string; count: number; action: number }[]; notes: Note[]; channels: Channel[];
  limits: { watch: number; pause: number; next: number; stuckDays: number; oldDays: number; lowShare: number; minSentToJudge: number };
  /** The agency's emails per interested reply and per meeting (500+ sent; Alex 2026-11-30). */
  agencyPerInterested: number | null; agencyPerMeeting: number | null; readAt: string;
}
export interface CampaignLeadList { id: string; name: string; stage: string; qa: string; processing: string; leads: number; engineStatus: string; message: string; airtableUrl: string }
export interface CampaignPlanRef { id: number; state: string; label: string; client: string; campaignRec: string; error: string; created: string; updated: string }
export interface CampaignDetail {
  campaign: CampaignRow;
  detail: { approvalSource: string; approvalException: boolean; approvalDecision: string; reviewSubmitted: string; autoApprove: string; engineStatus: string; engineMessage: string; workflowError: string; processing: string; skipBouncePause: boolean };
  lists: CampaignLeadList[]; plan: CampaignPlanRef | null; next: CampaignPlanRef | null;
  history: { at: string; source: 'engine' | 'plan'; what: string; status: string; message: string; dryRun: boolean }[];
  activity: { id: string; when: string; agent: string; type: string; event: string; details: string; on: 'campaign' | 'list' }[];
  links: { airtable: string; bison: string }; readAt: string;
}

/* ---------- Client portal (Step 4): what a client login gets. The server builds each field; nothing internal. ---------- */
export type PortalHealth = 'healthy' | 'watching' | 'fixing';
export interface PortalMe { user: User; client: { name: string } }
export interface PortalCampaign { name: string; sent: number; replies: number; interested: number; booked: number; deliverability: PortalHealth }
export interface PortalOverview {
  client: { name: string }; results: { interested7: number; interested30: number; booked7: number; booked30: number };
  campaigns: PortalCampaign[]; health: { status: PortalHealth; text: string }; readAt: string;
}
export interface PortalLead { key: string; name: string; company: string; email: string; message: string; date: string; status: 'booked' | 'sent'; bookedOn: string }
export interface PortalMeeting { key: string; name: string; company: string; bookedOn: string }

/* ---------- Content (Step 3, owner only) ---------- */
export type ContentStage = 'idea' | 'approved' | 'script' | 'recorded' | 'editing' | 'review' | 'final' | 'posted';
export interface ContentNote { problem: string; data: string; fix: string; why: string; owner: string }
export interface ContentIdea {
  id: string; title: string; score: number | null; decision: string; proposed: string; recordFor: string; by: string; source: string; sourceUrl: string;
  angle: string; hook: string; why: string; airtable: string;
  /** Learning-funnel level (Beginner / Intermediate / Expert), '' on older ideas. */
  level?: string;
  /** Real Dulcy examples the video shows, and every source with its signal (2026-12-04). */
  examples: string[]; sources: { url: string; signal: string }[];
}
export interface ContentFinal { parentId: string; title: string; channel: string; airtable: string; clips: { id: string; name: string; score: number | null; qa: string; hook: string; caption: string; watchUrl: string; airtable: string }[] }
export interface ContentNext { title: string; who: string; how: 'hq' | 'engine' | 'field' | 'button' | 'manual'; automation: string; detail: string }
export interface FridayIdea {
  id: string; title: string; recordingDate: string; publishDate: string; late: boolean; scriptReady: boolean; script: string; angle: string; ideaHook: string;
  titles: string[]; hooks: string[]; thumbnail: string; gamma: string; gammaUrl: string; youtube: string; checks: string[]; airtable: string;
  /** Round 5: the video's Raw folder in Frame.io ('' = not set up yet). */
  rawFolderUrl: string;
}
export interface ContentPipelineRow { id: string; title: string; channel: string; key: string; stage: ContentStage; recordingDate: string; publishDate: string; status: string; productionStage: string; next: ContentNext | null; flags: string[]; airtable: string }
export interface ContentView {
  readAt: string;
  needs: { ideas: { channel: string; key: string; label: string; count: number; items: ContentIdea[] }[]; finals: ContentFinal[]; alexSteps: { id: string; title: string; channel: string; step: string; how: string; airtable: string }[]; waitingForSienna: number };
  friday: { date: string; week: { start: string; end: string }; channels: { channel: string; key: string; label: string; target: number; approved: number; ready: number; items: FridayIdea[] }[] };
  pipeline: { stages: { key: ContentStage; label: string }[]; rows: ContentPipelineRow[]; leftOut: number };
  week: { start: string; end: string; channels: { channel: string; key: string; label: string; target: number; ideaTarget: number; proposed: number; bySienna: number; approved: number; recorded: number; posted: number }[] };
  counts: { ideas: number; finals: number; steps: number; total: number };
  notes: ContentNote[]; overlaps: string[]; links: { contentCenter: string };
  log: { by: string; action: string; record: string; title: string; changes: { field: string; from: unknown; to: unknown }[]; at: string }[];
}
export interface ContentSummary { counts: ContentView['counts']; friday: { date: string; channels: { key: string; label: string; ready: number; approved: number; target: number }[] } }

// ---------- Sales (owner only; the server answers 403 to members) ----------
export type SalesStage = 'booked' | 'showed' | 'qualified' | 'sent' | 'signed' | 'paid' | 'onboarded';
export type SalesActionKind = 'call_today' | 'call_tomorrow' | 'no_outcome' | 'sign' | 'unsigned' | 'draft' | 'unpaid' | 'onboard' | 'rebook';
export type SalesOwner = 'Cole' | 'Alex' | 'Ledger' | 'Atlas';
export interface SalesAction { kind: SalesActionKind; owner: SalesOwner; text: string; link?: string }
export type AgreementState = 'draft' | 'sent' | 'viewed' | 'signed' | 'declined' | 'expired' | 'error' | 'none';
export interface SalesDealLite {
  id: string; name: string; company: string; stage: SalesStage; stageLabel: string; airtableStage: string; callDate: string; lost: boolean; signedDay: string;
  agreementState: AgreementState | null; client: string; needs: SalesAction[]; monthly?: number | null;
}
export interface SalesRate { n: number; of: number; text: string; pct?: number | null }
export interface SalesConversion { from: string; to: string; n: number; of: number; pct: number | null }
export interface SalesMonth {
  month: string; label: string; booked: number; showed: number; closed: number; showRate?: SalesRate; closeRate?: SalesRate; mrr?: number; mrrUnknown?: number;
  /** 2026-12-01 (Alex's funnel): scheduled minus canceled / unqualified; showed and pitched (Offer Made?); null = no data ("—"). */
  qualifiedRate?: SalesRate; pitchRate?: SalesRate | null; noShows?: number;
}
export interface SalesNote { problem: string; data: string; fix: string; why: string; owner: string }
export interface SalesView {
  today: string; top: { thisMonth: SalesMonth; lastMonth: SalesMonth }; action: SalesDealLite[];
  pipeline: { days: number; from: string; deals: number; canceled: number; upcoming: number; stages: { key: SalesStage; label: string; count: number; deals: SalesDealLite[] }[]; showRate: SalesRate; qualifiedRate: SalesRate; closeRate: SalesRate; conversions?: SalesConversion[]; overall?: SalesRate };
  notes: SalesNote[]; counts: { action: number; deals: number }; readAt: string; limits: { unsignedDays: number; callDays: number; contractDays: number };
}
export interface SalesAgreement {
  id: string; table: 'intake' | 'contract'; tool: string; title: string; company: string; email: string; signer: string; state: AgreementState; review: string;
  created: string; sentAt: string; viewedAt: string; signedAt: string; clientSignedAt: string; forwardedAt: string; error: string; monthly?: number | null; perCall?: number | null; type: string; currency: string;
}
export interface SalesDeal {
  id: string; salesRec: string; name: string; company: string; email: string; source: string; rep: string; campaign: string; airtableStage: string; lossReason: string; notes: string;
  callDate: string; heldDate: string; bookedAt: string; stage: SalesStage; stageLabel: string; lost: boolean; inactiveClient: boolean; signedDay: string;
  stageList: { key: SalesStage; label: string; done: boolean }[]; agreements: SalesAgreement[]; agreement: SalesAgreement | null;
  client: { id: string; name: string; status: string; paid: boolean; formDone: boolean; onboardingLinked: boolean; start: string } | null; clientMatch: 'link' | 'name' | null;
  paidKnown: boolean; paidVia: string; onboardingStarted: boolean;
  feedback: { id: string; status: string; rating: number | null; notes: string; link: string; newDate: string; created: string }[];
  reviews: { id: number; kind: string; title: string; summary: string; link: string; score: number | null; created: string }[];
  prep: { id: number; title: string; created: string } | null; needs: SalesAction[];
  money?: { monthly: number | null; perCall: number | null; forecast: number | null; offer: number | null; cash: number | null; currency: string; paidTotal: number | null };
}
export interface SalesDetail {
  deal: SalesDeal; calls: { what: string; day: string; link: string }[]; onboarding: { step: string; done: boolean; note: string }[]; tasks: { id: string; task: string; stage: string }[];
  links: { airtable: string; close: string; client: string; feedback: string[]; agreements: { id: string; tool: string; title: string; state: AgreementState; url: string; reviewDoc: string; airtable: string }[] };
  notes: SalesNote[]; readAt: string;
}

/* ---------- Clients, Batch 2 (2026-11-27): health on the KPI, results, deals, owner money ---------- */
export type ClientHealth = 'safe' | 'at_risk' | 'attention' | 'unknown' | 'inactive';
export type DealType = 'retainer' | 'per_call' | 'both' | 'unknown';
/** Problem → Decision → what supports it. */
export interface ClientInsight { problem: string; decision: string; support: string }
export type ResultsWindow = '10' | '30' | '60' | '120' | 'all';
export interface ClientResults {
  window: ResultsWindow | 'custom'; sent: number; replies: number; interested: number; meetings: number;
  /** People contacted: unique leads emailed (EmailBison total_leads_contacted); null when not on record. */
  contacted: number | null;
  emailsPerMeeting: number | null; emailsPerPositive: number | null; interestedToBooked: number | null; stale: boolean;
}
export interface ClientFeedback { calls: number; qualified: number; unqualified: number; noShow: number; rated: number; avgStars: number | null; recent: { status: string; stars: number | null; notes: string; when: string }[] }
export interface KpiCalc {
  mode: 'meetings' | 'interested' | 'dulcy' | 'none'; meetings: number | null; meetingsFrom: 'hand' | 'onboarding' | 'internal' | 'target' | 'none';
  interested: number | null; interestedFrom: 'computed' | 'hand' | 'none'; computedInterested: number | null; bookRate: number; line: string;
}
export interface CardKpis { window: '30'; sent: number | null; interested: number; meetings: number; emailsPerMeeting: number | null; bookRate: number | null; bookRateNote: string }
export interface ClientNotes { key: string; text: string; source: 'atlas' | 'owner'; atlasText: string; atlasAt: string | null; editedBy: string; updatedAt: string | null }
export interface ClientDetailResults {
  windows: ClientResults[]; feedback: ClientFeedback;
  /** total and roi only for the owner. */
  deals: { count: number; total?: number; roi?: number | null; list: { lead: string; value?: number | null; date: string; type: string; why: string }[] };
  onboarding: { linked: boolean; answers: { label: string; question?: string; section?: string; text: string }[] };
}
export type ClientPeriod = 'this-month' | 'last-month' | '3m' | '6m' | '12m' | 'this-year';
export interface ClientRangeNumbers { label: string; from: string; to: string; newClients: number; lost: number; net: number; activeAtStart: number; churnRate: number | null; newNames: string[]; lostNames: string[] }
/** Owner only (members get 403). */
export interface AgencyNumbers { period: ClientPeriod | 'custom'; mrr: number; activeClients: number; avgLtv: number | null; avgRetentionMonths: number | null; cur: ClientRangeNumbers; prev: ClientRangeNumbers; counted: number; noEndDate: string[] }
export interface ClientFinance {
  mrr: number;
  xero: { thisMonth: { from: string; to: string; income: number; costs: number }; lastMonth: { from: string; to: string; income: number; costs: number }; invoices: { contact: string; amount: number; due: string; late: boolean }[] } | null;
  cards: { card: string; dueDate: string; statement: number; balance: number; minimum: number; available: number | null; apr: string }[] | null;
  cardTotals: { statement: number; balance: number; minimum: number } | null;
  billing: { name: string; day: string; monthly: number; perCall: number; processor: string }[] | null;
  notInAirtable: string[]; errors: string[]; readAt: string;
}
/* ---------- Round 4 (2026-11-28): custom range results, profit per client, Finances ---------- */
export interface CustomRange { from: string; to: string }
export interface ClientCustomResults { from: string; to: string; label: string; rows: { id: string; key: string; name: string; results: ClientResults | null; note: string }[]; errors: string[]; readAt: string }
export interface ProfitCost { label: string; amount: number | null; note: string; explain?: string }
export interface ClientProfit { id: string; key: string; name: string; months: number; periodWords?: string; revenue: number | null; revenueNote: string; revenueExplain?: string; costs: ProfitCost[]; knownCosts: number; profit: number | null; profitExplain?: string; unknown: string[] }
/** Owner only (members get 403). */
export interface ClientProfitView {
  period: ClientPeriod | 'custom'; range: { from: string; to: string; label: string }; clients: ClientProfit[];
  totals: { revenue: number; knownCosts: number; profit: number; clientsWithRevenue: number }; rules: string[]; errors: string[]; readAt: string;
}
/** key: which personal card it is (Round 5: cash preferred, amex gold, chase personal, robinhood, discover). */
export interface FinanceCard { card: string; dueDate: string; statement: number; balance: number; minimum: number; available: number | null; apr: string; key?: string }
export interface FinanceCostLine { section: string; name: string; amount: number }
/** lines: the 10 biggest; allLines: every cost line of the month (Round 5 drill-down). */
export interface FinanceMonth { from: string; to: string; income: number; costs: number; net: number; label: string; lines?: FinanceCostLine[]; allLines?: FinanceCostLine[] }
export interface FinanceInvoice { id: string; number: string; contact: string; amount: number; due: string; late: boolean }
/** One open client invoice in detail (GET /finances/invoices/<id>; Xero, read only). */
export interface FinanceInvoiceDetail {
  id: string; number: string; reference: string; contact: string; status: string; currency: string;
  date: string; due: string; daysOverdue: number; total: number | null; paid: number | null; amountDue: number | null;
  lines: { description: string; quantity: number | null; unitAmount: number | null; amount: number | null }[];
  xeroUrl: string;
}
/** One expense line; row = where it is kept (Round 6: edited in place from HQ). Round 9: the name has no M / C / P mark; group = which part of the month it counts in. */
export type CostGroup = 'client' | 'business' | 'personal';
export interface ExpenseLine { name: string; amount: number | null; note: string; aside: number | null; row?: number; group?: CostGroup; noteText?: string; noteBy?: string }
export interface PersonalExpenses {
  lines: ExpenseLine[];
  total: number; totalFrom: 'sheet' | 'sum'; asideTotal: number; paidWith: { name: string; amount: number }[]; totalRow?: number | null;
}
/** Round 6: the company cost lines. Round 9: the split is `monthly` (HQ's own), not sent here. */
export interface CompanyExpenses { lines: ExpenseLine[]; total: number; totalFrom: 'sheet' | 'sum'; totalRow: number | null; asideTotal: number }
/** Round 9: one month's costs; null = UNKNOWN (that list was not read). month = "YYYY-MM"; live = this month, from the lists as they are now. */
export interface FinanceMonthSplit { month: string; live: boolean; client: number | null; business: number | null; personal: number | null; all: number | null }
/** Round 9: one of the biggest recurring company costs; last / change null = UNKNOWN (last month not kept). */
export interface FinanceBigCost { name: string; group: CostGroup; amount: number; last: number | null; change: number | null; isNew: boolean }
/** Both (Round 5): left = company income − company costs − personal expenses; null = UNKNOWN (see unknown). */
export interface FinanceLeftover { label: string; from: string; to: string; left: number | null; parts: { label: string; amount: number | null; source: string }[]; unknown: string[] }
/** Owner only (members get 403). */
export interface FinancesData {
  company: { xero: FinanceMonth[] | null; invoices: FinanceInvoice[]; mrr: number; cards: FinanceCard[] | null; cardTotals: { statement: number; balance: number; minimum: number } | null };
  personal: { cards: FinanceCard[] | null; cardTotals: { statement: number; balance: number; minimum: number } | null; expenses: PersonalExpenses | null };
  companyExpenses?: CompanyExpenses | null;
  monthly?: { months: FinanceMonthSplit[]; since: string | null };
  biggest?: { month: string; lastMonth: string; lastKnown: boolean; lines: FinanceBigCost[] };
  edit?: { sheet: boolean; sheetUrl: string; xeroUrl: string; note: string };
  both: { months: FinanceLeftover[]; notCounted: string[] };
  sources: { income: string; cards: string; personalRule: string; expenses: string }; errors: string[]; readAt: string;
}
/** Finances → Personal through Plaid (GET /finances/personal). Read only; no token ever reaches the page. */
export interface PersonalAccount {
  name: string; mask: string; type: string; subtype: string; currency: string;
  current: number | null; available: number | null; limit: number | null;
  statement: number | null; minimum: number | null; due: string; overdue: boolean | null; statementDate: string; lastPayment: number | null; lastPaymentDate: string;
  /** When the balance is from ('' = Plaid's cached balance, no time given). */
  balanceAsOf?: string;
}
export interface PersonalConnection { id: number; institution: string; linkedAt: string; accounts: PersonalAccount[]; error: string | null; live?: boolean; syncedAt?: string }
export interface PersonalData {
  configured: boolean; message: string | null; env: 'sandbox' | 'production';
  connections: PersonalConnection[];
  totals: { cards: number; cardBalance: number; statement: number; minimum: number; cash: number } | null;
  /** Sheet personal cards (their keys: robinhood, discover, amex gold…) a linked account now replaces. */
  replaces: string[]; readAt: string;
  /** true = live balances from the banks (Refresh), false = Plaid's cached balances. */
  live?: boolean;
}
// ---------- Batch 4b: Needs you (to-do), Team board, Chat threads and suggestions ----------
/** One to-do on "Needs you": the problem (title), what to do (todo), why (why), one action. */
export interface TodoItem extends Omit<Need, 'kind'> {
  kind: 'decisions' | 'campaigns' | 'money' | 'checkin' | 'issue' | 'signups' | 'ask' | 'task' | 'handled' | 'calls' | 'clients' | 'deploy' | 'inbox';
  todo?: string; rank?: number;
}
/** A chat in the list (GET /chat/threads): `mine` = your own; archived chats only with ?archived=1. */
export interface ChatThread extends Thread { opened?: string | null; archived?: boolean; mine?: boolean; unread?: number; inbox?: boolean }
export interface ChatThreadFull {
  id: number; agent: string; askedBy: string; parentId: number | null; title: string; archived?: boolean; mine?: boolean;
  messages: ChatMessage[]; children: { id: number; agent: string; title: string }[];
}
export interface ChatSuggestions { agent: string; date: string; questions: string[] }
export type BoardStatus = 'all' | 'open' | 'in_progress' | 'waiting_alex' | 'done' | 'late' | 'stuck';
export type BoardDue = 'any' | 'overdue' | 'today' | 'week' | 'none';
export interface BoardAgent {
  agent: string; role: string; current: AgentTask | null; next: AgentTask | null;
  open: number; late: number; stuck: number; waitingAlex: number; lastRun: { at: string; ok: boolean; kind: string } | null;
}
export interface BoardEvent { at: string; agent: string; kind: 'task_done' | 'task_moved' | 'task_new' | 'run_failed' | 'runs_ok'; text: string; taskId?: number }
/** GET /team/work: what everyone is working on (filters: agent, client, status, due). */
export interface TeamBoard {
  filters: { agent: string | null; client: string; status: BoardStatus; due: BoardDue };
  agents: BoardAgent[]; tasks: AgentTask[]; deadlines: AgentTask[]; activity: BoardEvent[]; clients: string[];
}
// ---------- Sales, Batch 4a (owner only): periods, capacity, hottest deals, call review, contract draft ----------
export interface SalesReviewLite { id: number; score: number | null; temperature: string; verdict: string; nextStep: string; created: string; link: string }
/** /sales rows (and pipeline rows) now carry the latest call review and Cole's next step. */
export type SalesDealLite4a = SalesDealLite & { review: SalesReviewLite | null; coleNext: string };
export type SalesView4a = Omit<SalesView, 'action' | 'pipeline'> & {
  action: SalesDealLite4a[]; pipeline: Omit<SalesView['pipeline'], 'stages'> & { stages: { key: SalesStage; label: string; count: number; deals: SalesDealLite4a[] }[] }; xeroConnected: boolean;
};
export type SalesMetricKey = 'booked' | 'showed' | 'qualified' | 'sent' | 'signed' | 'paid';
export interface SalesDelta { now: number; prev: number; diff: number; dir: 'up' | 'down' | 'same' }
export interface SalesPeriod { key: 'month' | 'half' | 'year'; title: string; nowLabel: string; prevLabel: string; rows: (SalesDelta & { key: SalesMetricKey; label: string })[]; money?: SalesDelta & { unknownNow: number; unknownPrev: number } }
export interface SalesCapacitySettings { calendars: number; slotMinutes: number; slotsPerMonth: number | null }
export interface SalesCapacity {
  calendars: number; slotMinutes: number; open: { n: number | null; source: 'calendar' | 'setting' | 'none'; note: string }; bookedNext30: number; availability: number | null;
  booked: SalesRate | null; bookedPct: number | null; showRate: SalesRate; qualifiedRate: SalesRate; closeRate: SalesRate;
  daysToClose: { median: number | null; n: number; text: string }; touchesPerClose: { avg: number | null; n: number; source: 'close' | 'none'; note: string };
  atCapacity: { calls: number; shows: number; closes: number; text: string } | null; limit: { key: 'calendar' | 'show' | 'close' | 'volume' | 'unknown'; text: string };
}
export interface SalesHotDeal {
  key: string; name: string; company: string; score: number; reasons: string[]; next: string; status: string; source: 'close' | 'hq' | 'both';
  lastTouch: { day: string; what: string; snippet: string } | null; dealId: string; closeUrl: string; value?: number | null; valuePeriod?: string;
}
export interface SalesInsights {
  today: string; periods: SalesPeriod[]; conclusion: string; capacity: SalesCapacity; settings: SalesCapacitySettings; hottest: SalesHotDeal[];
  close: { connected: boolean; ok: boolean; error: string; readAt: string; open: number | null };
}
export type SalesAgreement4a = SalesAgreement & { primary: boolean; why: string };
export type SalesDetail4a = Omit<SalesDetail, 'deal' | 'links' | 'tasks'> & {
  deal: Omit<SalesDeal, 'agreements'> & { agreements: SalesAgreement4a[]; review: SalesReviewLite | null; coleNext: string; closeLead: string; paidDay: string; stages: Record<SalesStage, boolean> };
  links: { close: string; agreements: { id: string; tool: string; title: string; state: AgreementState; url: string; reviewDoc: string }[] };
};
// Round 5 (Alex 2026-11-28): two deal types only (pay per call carries the monthly tech fee); choices, not typing.
export type SalesDealType = 'retainer' | 'per_call';
export interface SalesContractDraft {
  dealType: SalesDealType; monthly: number | null; perCall: number | null; initialFee: number | null; startDate: string;
  /** signerName = the person signing; legalName = the company's legal name on the contract. No phone (2026-11-30). */
  signerName: string; signerEmail: string; legalName: string; company: string; address: string;
  serviceKey: string; termKey: string; scopeKeys: string[]; clientRespondsToLeads: boolean;
  service: string; scope: string; term: string; specialTerms: string;
  channels: { linkedin: boolean; aiCaller: boolean; directMail: boolean };
}
export interface SalesSavedDraft { id: number; dealId: string; status: 'saved' | 'creating' | 'created' | 'failed'; input: SalesContractDraft; contractsRec: string; error: string; by: string; created: string; updated: string }
export interface SalesContractOptions {
  services: { key: string; label: string }[]; terms: { key: string; label: string; text: string }[];
  scope: { key: string; label: string; type: SalesDealType }[]; clientRespondsClause: string;
}
export interface SalesContractForm {
  deal: { id: string; name: string; company: string; email: string; closeLead: string; client: { id: string; name: string; status: string } | null; agreement: { state: AgreementState; tool: string; title: string } | null };
  draft: SalesContractDraft; saved: SalesSavedDraft | null; missing: string[]; types: { key: SalesDealType; label: string; sub: string }[];
  options: SalesContractOptions; closeConnected: boolean;
}
/** GET /sales/<id>/contract/close: what Close has for the contract (read only). */
export interface SalesClosePull {
  connected: boolean; found?: boolean; error?: string; lead?: { id: string; name: string; url: string };
  patch?: Partial<SalesContractDraft>; filled?: { label: string; value: string }[]; missing?: string[]; notes?: string[];
}

/* ---------- Content, Batch 5 (2026-11-27): laid out like the Airtable Content Center ----------
 * The server no longer sends the per-record `airtable` links listed in the Step 3 Content types above. */
export type ContentCcStage = 'Idea' | 'Script' | 'Record' | 'Edit' | 'Finalize' | 'Thumbnail' | 'Upload' | 'Clips' | 'Distribute' | 'Published';
export interface ContentItemFacts {
  decision: string; score: number | null; source: string; sourceUrl: string; script: boolean;
  video: { folder: boolean; finished: boolean; youtube: boolean; youtubeUrl: string };
  repurposing: { shortProject: boolean; clips: number; drafts: boolean };
  update: string; error: string;
  /** Parity 2026-11-28: the Content Center's "Why this idea qualified" (when HQ read it). */
  reason?: string;
  details: { productionStage: string; status: string; editingRoute: string; opusStatus: string; shortJobState: string; thumbnailStatus: string; publishingStatus: string };
}
/** Round 4 (2026-11-28): each video's real workflow (engine/src/hq/content.ts videoSteps). */
export type ContentStepWhere = 'hq' | 'sienna' | 'byHand' | 'notAutomated';
/** Round 5: the Content Center's buttons, as HQ buttons (engine contentActions.ts RUN_KEYS). */
export type ContentRunKey = 'setupFrame' | 'syncFrame' | 'routeOpus' | 'routeDavinci' | 'editFull' | 'clipRecording' | 'script' | 'skipScript' | 'unskipScript' | 'thumbnail' | 'thumbnailRevise' | 'thumbnailApprove'
  | 'youtubeDetails' | 'youtubeUrl' | 'youtubeUpload' | 'youtubeUploadCancel' | 'shortClips' | 'refreshClips' | 'posts' | 'postsBrief' | 'postsRetry' | 'askEditor';
export interface ContentStepButton { kind: 'decide' | 'askSienna' | 'openScript' | 'copyGamma' | 'resource' | 'link' | 'run' | 'distribution'; label: string; url?: string; task?: string; run?: ContentRunKey; input?: 'url' | 'changes' | 'brief' | 'upload' | 'note' }
export interface ContentStep { key: string; title: string; state: 'done' | 'now' | 'later'; where: ContentStepWhere; text: string; optional?: boolean; buttons: ContentStepButton[] }
export interface ContentPrep { script: string; titles: string[]; hooks: string[]; thumbnail: string; gamma: string; gammaUrl: string; youtube: string; checks: string[] }
export interface ContentItem extends ContentPipelineRow {
  cc: ContentCcStage; thisWeek: boolean; awaiting: boolean; done: boolean; facts: ContentItemFacts;
  posted: boolean; postedDate: string; postedFrom: string; steps: ContentStep[]; prep: ContentPrep | null;
  /** Round 5: the Content Automation Action in the field now ('' = nothing running). */
  running: string;
  /** Parity 2026-11-28: rejected / duplicate / archived, or older than 60 days (both only in the history list). */
  archived: boolean; old: boolean;
  /** 2026-12-04: 'YouTube' plus the video's Distribution Channels (Instagram, YouTube Shorts, Reddit, X / Twitter, LinkedIn, Blog, Newsletter). */
  platforms?: string[];
}
/** Round 5: GET /content/items/<rec> — YouTube copy, the posts brief and Distribution (fresh reads). */
export interface ContentPostStats { slot: string; platform: string; url: string; postedOn: string; views: number | null; likes: number | null; comments: number | null; by: string; at: string }
export interface ContentDraft {
  id: string; platform: string; outputType: string; title: string; body: string; media: string; approval: string; publishing: string;
  scheduledAt: string; postUrl: string; lastError: string; hasClip: boolean; canSchedule: boolean; stats: ContentPostStats | null;
  /** Parity 2026-11-28: the Reddit community (r/…), where to post it by hand, and a newsletter's branded HTML. */
  community?: string; composeUrl?: string; html?: string;
}
/** Parity 2026-11-28: one clip of the video's shortlist (the Content Center's review panel, Clips tab). */
export interface ContentShortClip { id: string; name: string; score: number | null; status: string; review: string; verifiedClipId: string; version: number | null; preview: string; opusId: string; notes: string; transcript: string }
export interface ContentChannelSettings { channel: string; found: boolean; fixed: boolean; videosPerWeek: number; clipsPerWeek: number; autoScheduleThreshold: number; reviewThreshold: number; minimumSpacingDays: number; minimumClipScore: number }
export interface ContentSettingsView { channels: ContentChannelSettings[] }
export interface ContentPlatform { platform: string; drafts: ContentDraft[]; manual: ContentPostStats | null; chosen: boolean }
export interface ContentItemDetail {
  /** Sienna's full-video edit task (2026-12-07): its bar and estimate; null when she has none. */
  editor?: AgentTask | null;
  id: string; title: string; running: string;
  /** upload: YouTube Upload (Mac) state; video: the finished video's Frame.io link. */
  youtube: { title: string; description: string; chapters: string; url: string; upload?: string; video?: string };
  thumbnail: { url: string; status: string; previousUrl?: string };
  brief: { channels: string[]; count: number; minScore: number; options: string[]; clips: number };
  /** Parity 2026-11-28 (contentCenter.ts contentItemFull). */
  channel?: string; recordingDate?: string; publishDate?: string; settings?: { clipsPerWeek: number; minimumClipScore: number };
  clips?: ContentShortClip[]; opusUrl?: string;
  /** The Content Center's distribution-complete check (scheduled / published per chosen channel), or what is still missing. */
  completion?: { complete: boolean; detail: string };
  distribution: { status: string; platforms: ContentPlatform[]; posted: number; totals: { posts: number; views: number; likes: number; comments: number } };
  /** 2026-11-28: the final review (clips + full video) and the Gamma box. */
  review?: { path: 'owner' | 'signed' | 'blocked' | 'unknown'; clips: ContentReviewClip[]; video: { finalUrl: string } };
  gamma?: { url: string; outline: boolean };
  /** Content autopilot (2026-12-09): what Sienna did on her own (newest first) and what happens next. */
  autopilot?: { on: boolean; next: string; you?: { video: boolean; thumbnail: boolean }; done: { at: string; text: string }[] };
}
export interface ContentReviewClip { id: string; name: string; status: string; score: number | null; qa: string; watchUrl: string; finalClipId: string; verified: { version: number; clipId: string } | null; canDecide: boolean }
/** GET /content/items/<rec>/resource: Sienna's Gamma outline as a document (nothing saved). */
export interface ContentResourceDoc {
  id: string; title: string; topic: string; channel: string;
  cover: { headline: string; subtitle: string; pill: string; footnote: string };
  sections: { n: number; headline: string; points: { title: string; body: string }[]; layout: 'statement' | 'callout' | 'cards' | 'grid' | 'list' | 'compare' | 'feature' }[];
  cta: { label: string; text: string; url: string; video: string; videoUrl: string }; footer: string; text: string;
  join?: { label: string; intro: string; plans: readonly { name: string; price: string; points: readonly string[] }[]; url: string };
  theme?: number;
}
export type ContentCenterView = Omit<ContentView, 'pipeline'> & { pipeline: { stages: ContentView['pipeline']['stages']; ccStages: ContentCcStage[]; rows: ContentItem[]; leftOut: number; history?: boolean } };

/* ---------- Batch 3 (2026-11-27): Campaign Center layout, lead lists, inbox limits, bounces, verification ---------- */
export interface SendingSummaryB3 { total: number; healthy: number; risk: number; spam: number; resting: number; warmupOff: number; unknown: number; /** Round 9: inboxes needing attention (each once). */ attention?: number }
export type CampaignRowB3 = CampaignRow & { approach: string; strategy: string; launchDate: string; accounts: number; sending: SendingSummaryB3 | null };
export interface ChannelB3 { key: 'email' | 'linkedin' | 'caller' | 'mail'; label: string; live: boolean; reason: string }
export type CampaignListB3 = Omit<CampaignList, 'rows' | 'channels'> & { rows: CampaignRowB3[]; channels: ChannelB3[] };
export type InboxHealthB3 = 'healthy' | 'risk' | 'spam' | 'resting';
export interface CampaignAccountB3 {
  id: string; status: InboxHealthB3 | null; warmupOff: boolean; email: string; dailyLimit: number | null; warmupLimit: number | null; warmup: number | null; score: number | null;
  /** Round 4: the score's test date and the placement cell with its reason (never a blank). */ scoreAt?: string; placement?: PlacementR4;
}
export type CampaignDetailB3 = Omit<CampaignDetail, 'campaign' | 'lists' | 'links' | 'detail'> & {
  campaign: CampaignRowR2; lists: Omit<CampaignLeadList, 'airtableUrl'>[]; links: { bison: string }; accounts: CampaignAccountB3[]; take?: AtlasTakeR5;
  nextText?: { phase: 'planned' | 'building' | 'live' | 'stopped'; text: string } | null;
  detail: CampaignDetail['detail'] & { thesis: string; approach: string; launchDate: string };
};
export interface LeadListRowB3 {
  id: string; name: string; client: string; clientKey: string; stage: string; group: 'building' | 'done' | 'failed'; step: number; steps: number; qa: string; processing: string; progress: number | null;
  companies: number; direct: number; generic: number; leads: number; verifiers: string; source: string; thesis: string;
  campaigns: { id: string; name: string }[]; listOnly: boolean; added: string; updated: string; message: string; owner: string;
}
export interface LeadListsB3 { rows: LeadListRowB3[]; counts: { building: number; done: number; failed: number; listOnly: number }; client: string; clients: { key: string; name: string; count: number }[]; stages: string[]; doneDays: number; readAt: string }
export interface BarRowB3 { key: string; label: string; n: number; share: number }
export interface ConclusionB3 { problem: string; decision: string; support: string; text: string; tone: 'bad' | 'warn' | 'good' | 'info' }
export interface BouncesB3 {
  total: number; byCode: BarRowB3[]; byType: BarRowB3[]; byKind: BarRowB3[]; byLanding: BarRowB3[]; gateways: BarRowB3[]; byCampaign: BarRowB3[]; byAccount: BarRowB3[];
  conclusion: ConclusionB3; options: { clients: { key: string; name: string; count: number }[]; campaigns: { key: string; name: string; count: number }[]; accounts: { key: string; name: string; count: number }[] };
  filter: { client?: string; campaign?: string; account?: string; days: number }; periods: number[]; capped: boolean; maxRows: number; readAt: string;
}
export interface CohortB3 { verifier: string; emailType: string; source: string; leads: number | null; contacted: number | null; contactedEstimated: boolean; bounces: number; notFound: number; rate: number | null }
export interface VerificationB3 {
  campaigns: { id: string; name: string; client: string; clientKey: string; status: string; contacted: number; bounce: number; bounces: number; notFound: number; cohorts: CohortB3[]; verdict: 'problem' | 'watch' | 'ok' | 'few'; line: string; bisonBounced?: number | null }[];
  totals: { verifier: string; leads: number; contacted: number; bounces: number; notFound: number; rate: number | null; notFoundShare: number | null }[];
  /** Round 6: Good / Risky / Bad of the lists behind these campaigns (each list once; catch-all is Risky). */
  results?: { lists: number; notRun: number; good: number; risky: number; bad: number; total: number; goodRate: number | null; riskyRate: number | null; badRate: number | null };
  conclusion: ConclusionB3; days: number; periods: number[]; oldCohorts: number; readAt: string;
}
export interface RampProposalB3 { key: string; clientKey: string; client: string; step: number; from: { cold: number; warmup: number }; to: { cold: number; warmup: number }; accounts: string[]; emails: string[]; sendingSince: string; days: number; why: string }
export interface LimitsB3 {
  live: boolean; canEdit: boolean; proposals: RampProposalB3[]; rule: string; bounds: { cold: { min: number; max: number }; warmup: { min: number; max: number } }; rampKnown: boolean; readAt: string;
  history: { id: number; at: string; status: string; dryRun: boolean; by: string; client: string; clientKey: string; source: string; message: string; changes: { email: string; what: string }[] }[];
}
export interface LimitResultB3 { ok: true; jobId: number; dryRun: boolean; duplicate: boolean; summary: string; changes: number; skipped: { email: string; why: string }[] }

/* ---------- Round 2 campaigns (2026-11-27): Campaign Center + Lead List Center buttons, sending accounts ---------- */
export type SectionKeyR2 = 'live' | 'launch' | 'build' | 'review' | 'internal' | 'draft' | 'none';
/** how: Today's group for a live campaign (well / pace / time / look); #/campaigns/live?how= filters to it. */
/** Round 5: started / ended (a finished campaign's last day); past = finished campaigns, newest ended first (read only). */
export type CampaignRowR2 = CampaignRowB3 & { section: SectionKeyR2; test: boolean; how?: 'well' | 'pace' | 'time' | 'look' | null; started?: string; ended?: string; phase?: PhaseR9; phaseLabel?: string; launchBy?: LaunchByR9 };
export type CampaignListR2 = Omit<CampaignListB3, 'rows' | 'counts'> & { rows: CampaignRowR2[]; sections: { key: SectionKeyR2; label: string }[]; past?: CampaignRowR2[]; counts: CampaignListB3['counts'] & { past?: number }; phases?: { key: PhaseR9; label: string; help: string }[] };
/** Round 9 (2026-11-29): one status per campaign (engine hq/campaignStatus.ts) and the launch-next-campaign-by date (null = UNKNOWN). */
export type PhaseR9 = 'building' | 'ready' | 'live' | 'paused' | 'finishing' | 'completed';
/** 2026-11-29: "Launch next campaign by <date>": the first day the scheduled emails fall below the full daily volume (null = UNKNOWN). */
export interface LaunchByR9 { date: string | null; now: boolean; unknown: string; basis: string }
export interface InboxCapR9 { total: number; generic: number; direct: number; leads: number; daysBetween: number; dailyLimit: number; text: string }
/** Round 5: Atlas's take on one campaign (2-3 sentences, rule-based from its numbers, his plan and his newest note). */
export interface AtlasTakeR5 { lines: string[]; text: string; basis: 'plan' | 'note' | 'numbers'; source: string }
/** One button: what it does, what it spends, why it is off; comesNext = no engine path yet. */
export interface ActionR2 { key: string; label: string; section: string; does: string; spends: string; enabled: boolean; why: string; comesNext: boolean; dryRun: boolean; tone: 'primary' | 'quiet' | 'danger'; needsNotes?: boolean; /** A free preview (count + cost) shown before the press. */ preview?: string }
/** "Get phone numbers" preview (2026-11-30). */
export interface PhonePreviewR {
  contacts: number; known: number; knownWithPhone: number; toLookUp: number; perNumber: number; maxCredits: number; text: string;
  /** LinkedIn first (2026-11-30). */
  haveLinkedIn: number; toSearch: number; searchCost: number; searchOn: boolean; skippedNoKey: number; skippedNoName: number; searchedNone: number;
}
export interface PressR2 { ok: true; message: string; dryRun?: boolean; planId?: number }
/** Round 4: the Airtable Campaign Center's sender states (Available · Sending · Releasing Soon · Reserved Next · Disconnected · Warming). */
export type BucketR2 = 'available' | 'resting' | 'sending' | 'releasing' | 'reserved' | 'disconnected' | 'warming';
export interface PlacementR4 { text: string; why: string; /** Round 9: the test date ("11/27") and whether it is not from the newest weekly run. */ tested?: string; stale?: boolean }
export interface AccountLineR2 {
  id: string; email: string; bucket: BucketR2; warming: boolean; status: InboxHealthB3; dailyLimit: number | null; warmupLimit: number | null; warmup: number | null; score: number | null; scoreAt: string; placement: PlacementR4;
  bounce: number | null; contacted: number; warmupOff: boolean; campaigns: string[]; note: string;
}
export interface SendingBoxR2 {
  client: string; clientKey: string; total: number; counts: Record<BucketR2, number>; capacity: { total: number; used: number; free: number; ready: number };
  alert: string; accounts: AccountLineR2[]; buckets: { key: BucketR2; label: string; help: string }[]; warmingDays: number;
  byClient: { key: string; name: string; total: number; counts: Record<BucketR2, number>; capacity: number; used: number }[]; readAt: string;
}
export interface PlanR2 {
  id: number; client: string; clientKey: string; state: string; label: string; campaignName: string; campaignRec: string; leadListRec: string; error: string;
  copyState: string; copyRound: number; created: string; updated: string; ended: boolean; waiting: '' | 'plan' | 'contacts' | 'size' | 'copy' | 'email' | 'prospect'; decisionRec: string;
  /** Who reviews after approval 2 (Alex 2026-11-29): the client portal, none (Dulcy's own), or the prospect by email (Dulcy Free Campaigns). */
  review?: 'portal' | 'dulcy' | 'free'; reviewNote?: string;
  /** A free campaign's email to the prospect, once Atlas drafted it (the engine never sends it). */
  prospectEmail?: { to: string; subject: string; body: string; status: string } | null;
  move: string; why: string; thesis: string; questions: string[]; actions: ActionR2[];
  /** The campaign thesis as on approval 1 (Alex 2026-11-30): Atlas's take, the thesis sections, the list size; full = "Show full plan". */
  summary?: string; full?: string;
  /** SOP list ladder (2026-11-28): "Goal: as many as possible (proven audience)" / "Goal: 2,000+ (new industry test)". */
  goal?: string; ladder?: LadderR2 | null;
  /** Round 6: Alex's New campaign brief and his latest Request changes note on the plan. */
  brief?: string; changes?: string;
  /** A list-only plan (Alex 2026-12-02): list steps up to MillionVerifier, capped; no copy, no approvals, no campaign. */
  listOnly?: boolean; listCap?: number | null;
}
/** The list size by yield math (engine leadlist/ladder.ts LadderView, Alex 2026-11-30): goal ÷ yield × 1.2, then only the shortfall. */
export interface LadderR2 {
  goal: string; type: 'max' | 'test'; goalLeads: number | null; capacity: number | null; tam: number | null;
  rung: number; rungNo: number; rungsPlanned: number[]; companies: number; usable: number; leads: number; yieldPerCompany: number | null;
  /** Companies the math says the goal needs; the yield it used ("estimate" / "measured" / "blended"); the estimate's reason; a low-yield tip. */
  planned?: number | null; yieldUsed?: number | null; yieldHow?: string; estimate?: string; lowYield?: string;
  rungs: { companies: number; usable: number; leads: number; yield: number | null; at: string }[]; note: string; flag: string; ended: string; asked: number | null; status: string;
}
export interface PlansR2 { plans: PlanR2[]; atlasOn: boolean; planDryRun: boolean; canAct: boolean; readAt: string }
export interface AutomationR2 { engineAction: string; engineStatus: string; engineMessage: string; processing: string; locked: boolean; topupStatus?: string; topupMessage?: string; workflowMessage?: string; error?: string }
/** A hand-built campaign on its way to live by itself after the spintax (2026-11-29): the plan's own step labels and progress. */
export interface HandLaunchR2 { state: string; label: string; step: number; total: number; stepLabel: string; note: string; ended: boolean; tone: 'info' | 'accent' | 'good' | 'bad'; updated: string }
export interface CampaignCenterR2 { actions: ActionR2[]; automation: AutomationR2; bison: number[]; bisonIds?: { label: string; id: number }[]; inboxes: number; plan: PlanR2 | null; launch?: HandLaunchR2 | null; canAct: boolean }
export interface CopyR2 {
  id: string; name: string; stage: string; sequence: { step: number; variant: number; subject: string; body: string }[];
  /** Round 4: each email's versions (Scribe's "Variant N"), with the signature + P.S. the build adds, and the spintax sequence fields the build sends. */
  review: { step: number; subject: string; body: string; thread: boolean; versions: { version: number; body: string; signature: string }[]; built: { variant: number; subject: string; body: string }[] }[];
  approval: { source: string; exception: boolean; submittedAt: string; autoApproveAt: string; clientFeedback: string; changeArea: string; feedback: string; context: string };
  scribe: { notes: string; questions: string[]; variables: { name: string; find: string; fallback: string }[]; claims: { claim: string; source: string }[]; flagged: string[] } | null;
  plan: PlanR2 | null; comesNext: { key: string; label: string; why: string }[]; readAt: string;
}
export type LeadListRowR2 = LeadListRowB3 & { test: boolean; old: boolean; engineStatus: string; running: boolean; /** SEG filter line (what Verify cut) or the setting not applied yet; '' = off. */ seg?: string };
export interface LeadListsR2 { rows: LeadListRowR2[]; counts: { building: number; done: number; failed: number; listOnly: number; running: number; tests: number; old: number }; client: string; clients: { key: string; name: string; count: number }[]; stages: string[]; doneDays: number; readAt: string; tests: boolean; old: boolean }
export interface LeadListDetailR2 {
  list: {
    id: string; name: string; client: string; clientKey: string; stage: string; step: number; steps: number; qa: string; test: boolean; icp: string; thesis: string; persona: string; source: string;
    filters: string; hasFilters: boolean;
    /** Round 7: the saved company / contact filters JSON as it is (shown as readable rows). */
    filtersJson?: string; contactFiltersJson?: string; sampleSize: number; target: number; sampleApproved: boolean; contactApproved: boolean; includeDirect: boolean; includeGeneric: boolean; useLeadMagic: boolean; useDeepReview: boolean; customVars: string;
    company: { total: number; good: number; bad: number; rate: number | null; status: string; summary: string }; contact: { good: number; bad: number; rate: number | null; status: string; summary: string };
    verify: { good: number; risky: number; bad: number }; final: { direct: number; generic: number; leads: number }; verifiers: string;
    tam: { status: string; count: number | null; message: string; checkedAt: string; note?: string } | null; sheet: string; campaigns: { id: string; name: string }[]; automation: AutomationR2; added: string;
  };
  next: string; actions: ActionR2[]; history: CampaignDetailB3['history']; activity: CampaignDetailB3['activity']; canAct: boolean; readAt: string;
  /** The SOP list ladder of the plan behind this list (null = a list made by hand). */
  ladder?: LadderR2 | null;
}

/* ---------- Today, round 2 (2026-11-27): campaigns by how they are doing, the weekly scorecard, agents' 24 h ---------- */
export type CampaignHow = 'well' | 'pace' | 'time' | 'look';
export interface TodayCampaign { id: string; name: string; client: string; how: CampaignHow; why: string; signals: string[]; sent: number; interested: number; booked: number; progress: number }
export interface TodayCampaigns { live: number; agencyPerInterested: number | null; agencyPerMeeting: number | null; readAt: string; groups: { key: CampaignHow; label: string; sub: string; count: number; campaigns: TodayCampaign[] }[] }
export interface TodayWeekSpan { from: string; to: string; label: string; interested: number; booked: number; sent: number | null }
export interface TodayWeek { thisWeek: TodayWeekSpan; lastWeek: TodayWeekSpan; sentNote: string }
export interface TodayAgentDay { agent: string; count: number; failed: number; line: string }
/* ---------- Round 2/3 Deliverability (2026-11-27): warm-up reasons, SMTP codes, stats, placement bands, bulk limits, cost, Buy ---------- */
export type WarmupWhyR2 = 'resting' | 'replacing' | 'spam' | 'bounces' | 'unexpected';
export interface WarmupSummaryR2 { off: number; expected: number; unexpected: number; disconnected: number; byWhy: Record<WarmupWhyR2, number>; line: string; owner: 'Atlas' }
export interface RenewalGapR2 { missing: number; total: number; fromCheapInboxes: number; taskKey: string }
export interface CodeRowR2 { key: string; label: string; n: number; share: number; code: string; meaning: string; detail: string; soft: boolean | null; enhanced: { code: string; n: number; meaning: string }[] }
export interface StatsRowR2 { sent: number | null; contacted: number | null; campaigns: number; replies: number; interested: number; meetings: number; bounces: number; bounceRate: number | null; /** Round 6: EmailBison's bounced count (lifetime). */ bisonBounced?: number | null; note: string }
/** Round 6: one row per Friday run (scores that arrive on Saturday belong to that Friday). */
export interface TestRunR2 { date: string; tested: number; bands: number[]; avg: number | null; underRest: number; scoredDays?: string[]; waiting?: number; started?: number }
export interface ClientCostR2 { key: string; name: string; domains: number; inboxes: number; monthly: number; perInbox: number; source: 'cheapinboxes' | 'default' | 'mixed' }
export interface PurchaseR2 {
  id: string; request: string; status: string; domains: number | null; mailboxes: number | null; provider: string; approved: boolean; error: string; created: string;
  quoteToday: number | null; monthly: number | null; quoteAt: string; selected: number; available: number | null; tlds: string[]; next: 'quote' | 'wait' | 'approve' | 'buying' | 'done' | 'fix'; clientKey: string; client: string;
}
export interface LimitPreviewR2 { ok: true; live: boolean; changes: number; summary: string; clients: string[]; skipped: number; skippedWhy: { why: string; n: number }[]; sample: { email: string; what: string }[]; max: number }
export interface BuyResultR2 { ok: true; id: string; status: string; summary: string }
// ---------- Round 3 (Alex 2026-11-27): Sales period picker, Close pipeline + funnel, pricing, Cole's Close updates; Team agent conversations ----------
export type SalesPeriodKey = 'last30' | 'month' | 'quarter' | 'year' | 'custom';
export interface SalesWindow { from: string; to: string; label: string }
export interface SalesPeriodPick { key: SalesPeriodKey; title: string; now: SalesWindow; prev: SalesWindow }
export interface SalesNumbersMetric { key: SalesMetricKey | 'money'; label: string; now: number; prev: number; diff: number; dir: 'up' | 'down' | 'same'; pct: number | null; series: { now: number[]; prev: number[] }; unknownNow?: number; unknownPrev?: number }
export interface SalesNumbers { period: SalesPeriodPick; unit: 'day' | 'week' | 'month'; labels: { now: string[]; prev: string[] }; metrics: SalesNumbersMetric[]; conclusion: string; today: string }
export interface SalesCalendarLink { readable: boolean; connected: boolean | null; status: string; canInvite: boolean; text: string }
export type SalesCapacityR3 = SalesCapacity & { calendar?: SalesCalendarLink };
export interface SalesCloseStage { label: string; type: string; count: number; pct: number | null; prev: number; prevPct: number | null }
export interface SalesFunnelStep { key: string; label: string; stages: string[]; reached: number; pctOfTotal: number | null; pctOfPrev: number | null; daysFromPrev: number | null; daysN: number }
export interface SalesFunnelSide { total: number; won: number; lost: number; closeRate: number | null; decidedRate: number | null; avgDaysToClose: number | null; avgWinValue: number | null; valuePeriod: string; steps: SalesFunnelStep[] }
export interface SalesCloseView {
  period: SalesPeriodPick; connected: boolean; ok: boolean; error: string; readAt: string; truncated: boolean;
  pipeline: { pipeline: string; total: number; prevTotal: number; stages: SalesCloseStage[]; open: number; won: number; lost: number } | null;
  funnel: (SalesFunnelSide & { prev: SalesFunnelSide; order: 'close' | 'alex'; missing: string[] }) | null;
}
// Round 4: the P/L sheet's "OPEX Guide" plan blocks; inputs are only the sheet's lines.
export interface PriceInput { key: string; label: string; value: number; kind: 'money' | 'number'; group: 'revenue' | 'volume' | 'monthly' | 'oneoff'; note?: string }
export interface PriceOutput { key: string; label: string; value: number | null; kind: 'money' | 'pct'; note?: string }
export interface PricingModel {
  source: 'sheet' | 'builtin'; tab: string; readAt: string; plans: { key: string; name: string }[]; plan: string;
  inputs: PriceInput[]; outputs: PriceOutput[]; assumptions: string[]; error?: string;
}
export interface CloseFieldChange { field: 'confidence' | 'value' | 'value_period'; from: string; to: string }
export interface CloseUpdateRow { id: number; recordingId: string; leadId: string; oppId: string; prospect: string; status: 'updated' | 'planned' | 'unchanged' | 'no_lead' | 'no_opportunity' | 'failed'; changes: CloseFieldChange[]; note: string; applied: boolean; created: string; closeUrl: string }
export interface AgentExchange { id: string; kind: 'ask' | 'handoff'; from: string; to: string; title: string; preview: string; at: string; messages: number; threadId?: number; parentId?: number | null; taskId?: number; status?: string; agents?: string[] }
export interface AgentExchangeDetail { exchange: AgentExchange; messages: { author: string; role: 'question' | 'answer' | 'note'; text: string; at: string }[]; parent: { id: number; agent: string; title: string } | null }

/** Team → Connections (GET /team/connections): each webhook source and whether its events reach the agents. No secrets. */
export type ConnectionStatus = 'connected' | 'waiting' | 'needs_alex' | 'not_set_up' | 'kept';
export interface Connection { source: string; name: string; feeds: string; status: ConnectionStatus; note: string; lastEvent: string | null; events24h: number; cards: string[] }

// ---------- Inbox → Stats (2026-11-30) ----------
export type StatsPeriod = 7 | 30 | 90;
export type SendWho = 'auto' | 'approved' | 'person';
export interface InboxStats {
  period: StatsPeriod; client: string; from: string; to: string;
  received: { messages: number; conversations: number };
  positive: { conversations: number; pctOfConversations: number | null };
  sent: { total: number; person: number; auto: number; approved: number; byWho: { by: string; who: SendWho; count: number }[]; byHand: number; inBison?: number };
  awaiting: { first: number; next: number; oldestFirstAt: string; oldestFirstMin: number | null; oldestProspect: string; oldestClient: string };
  speed: { measured: number; answered: number; waiting: number; medianMin: number | null; avgMin: number | null; within15: number; within60: number; pct15: number | null; pct60: number | null; byHand: number; fromBison?: number };
  meetings: { booked: number; noDate: number; touches: number; touchesPerMeeting: number | null; withoutSends: number; fromDay?: string; toDay?: string };
  /** EmailBison threads read for this view's conversations (the speed numbers' base). */
  threads?: { read: number; of: number };
  unknown: string[];
  clients: { key: string; name: string }[];
  readAt: string;
  /** When the background run computed these numbers (every 5 minutes). */
  computedAt?: string;
}
export interface EmailsPer {
  period: StatsPeriod; client: string; from: string; to: string;
  sent: number | null; interested: number | null; meetings: number | null; perInterested: number | null; perMeeting: number | null;
  clients: number; unknown: string[]; readAt: string; computedAt?: string;
}

// ---------- Tasks due (Airtable Tasks, 2026-11-30) ----------
export type MyTaskGroup = 'overdue' | 'today' | 'week' | 'later';
export interface MyTask {
  id: string; name: string; client: string; due: string; status: string; stage: string; priority: string; notes: string;
  assignees: string[]; touched: string; agent: string; money: boolean; group: MyTaskGroup; old: boolean; daysLate: number;
}
export interface MyTasksData {
  groups: Record<MyTaskGroup, MyTask[]>; old: MyTask[];
  counts: { open: number; mine: number; agents: number; old: number; money: number; dueNow: number; byAgent: Record<string, number> };
  matched: boolean; who: string; table?: { open: number; old: number; money: number; agents: number; unassigned: number };
  today: string; readAt: string; airtableUrl: string;
}

/** GET /content/performance (2026-12-05): Alex's channels' posts with views, and the top videos in the space. */
export type PerfVideo = { creator: string; raw: boolean; title: string; url: string; published: string; views: number };
export type ContentPerformance = {
  readAt: string;
  channels: { name: string; videos: PerfVideo[]; average: number; median: number; best: PerfVideo[]; worst: PerfVideo[]; failed?: string }[];
  space: PerfVideo[];
  failed: string[];
};
