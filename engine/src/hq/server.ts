// Dulcy HQ over HTTP. The web app (static files from HQ_WEB_DIR) is served at /hq, or at / when the
// Host is HQ_HOST; its API is /hq/api/* on both. Every API route except the login ones needs a
// session. Writes need a same-origin Origin header (CSRF) and a JSON body; cookies are SameSite=Strict.
// No key or token ever goes to the browser.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { createAirtableClient } from '../providers/airtable.js';
import { AGENTS, AGENT_NAMES, OWNER_ONLY, agentByName, pilesFor, type AgentName } from './agents.js';
import {
  MONEY_GOOGLE_ERROR, OAUTH_COOKIE, PORTAL_WAITING, SESSION_COOKIE, VIEW_HEADER, cookie, normEmail, createSession, endSession, googleFinish, googleOn, googleRedirectUri, googleStart, moneyLock, passwordLogin, sessionUser, userByEmail, viewAs, viewAsId, type HqUser,
} from './auth.js';
import { fixIt } from './fixIt.js';
import { taskWaitsSoon, tasksForDecision } from './taskWaits.js';
import { recentFires } from '../agents/fire.js';
import { hqNotifyPrefs } from './clientNotifyRoutes.js';
import { portalChannelPrefs, startClientEmails } from './portalNotify.js';
import { startReviewNotices } from './reviewNotice.js';
import { startClientTexts } from './portalSms.js';
import { cachedPendingDecisions, groupByPile, pendingDecisions, type HqAirtable } from './decisions.js';
import { activeAutoApprove, approveCard, autoApproveLog, autoApproveStates, autoApprovedSince, bannerText, setAutoApprove, waitLine } from './autoApprove.js';
import { requestChanges, withFeedback } from './decisionFeedback.js';
import { reviseSoon, withRevisions } from './cardRevise.js';
import { chatCardView, chatHandoff, handoffText, withAgreed } from './cardChat.js';
// Email drafts from chat (only Alex's tap sends) and Alex's Gmail connection (2026-11-30).
import { cancelDraft, sendDraft, sendView } from './chatSend.js';
import { gmailConnectFinish, gmailConnectStart, gmailDisconnect, gmailStatus } from './gmail.js';
import { createFrameio, frameioConnectFinish, frameioConnectStart, frameioDisconnect, frameioStatus } from '../providers/frameio.js';
import { contentEngineOn, contentJobActive, startContentJob, type ContentJob } from './contentJobs.js';
import { listTasks, markDone, notYet, nyDate, quickAdd, validNewTask } from './tasks.js';
import { actOnMyTask, agentAlerts, myTasks, openTaskRows, TASKS_URL } from './myTasks.js';
import { inboxEmailsPer, inboxStats, parseClient, parsePeriod, type EmailsPer, type InboxStats } from './inboxStats.js';
import { readSnapshot, snapKey, startStatsWarm, threadFetchFrom, warmStats, type WarmDeps } from './statsWarm.js';
import type { ThreadFetch } from './replyThreads.js';
import { agentActivity, agentRuns, agentTasks, finishAgentTask, jobHealth, teamCheck, isBoardDue, isBoardStatus, loadTeamBoard, boardClients } from './team.js';
import { archiveThread, canTalkTo, chatTurn, latestThread, listThreads, readReplies, readThread, suggestQuestions, type ChatModel } from './chat.js';
import { toggleReaction } from './chatReact.js';
// Chat files (Alex 2026-11-29): attach files both ways in HQ chat; owner only, files stay in HQ.
import { ALLOWED_EXTENSIONS, claimable, removePending, serveFile, uploadFile } from './chatFiles.js';
import { buildClients, cachedSource, clientDetail, clientFinance, clientNumbers, companyFinances, listClients, parseWindow, primeClients } from './clients.js';
// Round 4 (2026-11-28): custom range results, profit per client, Finances (company + personal).
import { bisonStatsFrom, customResults, profitView, type BisonStatsFn } from './clientProfit.js';
// Batch 2: owner money on Clients (Xero via Ledger's client, the P/L sheet via the Google provider).
import { createSheetsClient, type SheetsClient } from '../providers/google.js';
import { createXeroClient, type XeroClient } from '../providers/xero.js';
import { PERIODS, type Period } from './clientDeals.js';
import { primeFinance, readInvoice, XERO_ID, PNL_SHEET_URL, writeExpense, _resetFinanceCache, type FinanceDeps, type SheetsWriter } from './finance.js';
import { logActivity } from '../activity.js';
import { PORTAL_SIGNUP_SENT, SIGNUP_SENT, addUser, googleSignUp, listUsers, manageUser, pendingCount, signUp } from './users.js';
import { portalWrite, recentPortalWrites } from './portalWrites.js';
import { forgotPassword, inviteSoftrUser, linkPortalUser, listSoftrUsers, makeSetupLink, setPasswordWithToken, updateOwnAccount, upsertPortalUser } from './portalAccounts.js';
import { autoLinkPortalRequest, identifyClient } from './portalAutoLink.js';
import { accessAllowed, checkCode, markVerified, portalCodeMailer, resetWithCode, sendCode, type SmtpSend } from './portalVerify.js';
import { listClientDocs, serveClientDoc, uploadClientDoc } from './clientDocs.js';
import { askVisible, finishAsk, getAsk, isSnooze, listAsks, quietItem, snoozeAsk } from './asks.js';
import { DAY_RANGE, isNeedDay, isYmd, loadNeeds, loadNeedsDay, memberInbox, needCounts, type NeedExtras } from './needs.js';
import { createTodayView } from './todayView.js';
import { workSummary } from './agentTasks.js';
import { actOnThread, cachedInbox, defaultCopies, echoLive, inboxSoon, inboxByClient, listInbox, threadDetail, withEchoNotes } from './inbox.js';
import { linkDraftsReport, redoLinkDrafts } from './inboxRedo.js';
import { SF as REPLIER_FIELDS, calendarInvite, load as loadReplier, replierDetail, replierModeFor, saveReplier } from './replier.js';
// Inbox engine (Alex 2026-11-28): the reply check's numbers, the AI replier settings check, Atlas's new-client setup.
import { replierCheck, replierCheckAll } from './replierCheck.js';
import { reconcileView } from '../agents/reconcile.js';
import { requestDraft, setupState } from '../agents/replierSetup.js';
import { inboxQueue } from './inboxQueue.js';
import { askRewrite } from './inboxRewrite.js';
import { threadExtras } from './inboxThread.js';
import { recordDraftEvent } from './draftHistory.js';
import { recordLesson } from '../agents/echoLessons.js';
import { cachedCampaigns, campaignDetail, campaignsForPage, listCampaigns, listLeadLists, primeCampaigns } from './campaigns.js';
import { howOfRows, parityRoutes, round2Campaigns } from './campaignRoutes.js';
import { senderIndex } from './sendingAccounts.js';
import { deliverabilityView, inboxIndex, primeDeliv } from './deliverability.js';
// Batch 3: inbox limits + ramp, bounce analytics, verification (Fix it is Batch 1's fixIt.ts).
import { limitsView, previewLimitChange, requestLimitChange } from './inboxLimits.js';
// Round 2/3 deliverability: bulk limit preview, the Buy flow, the monthly inbox cost (owner only).
import { buyAction } from './deliverabilityBuy.js';
import { buildDeliverability, cachedDeliv, inboxCosts } from './deliverability.js';
import { bouncesView, verificationView } from './bounceStats.js';
import { portalRoute, portalSeen, resolvePortalClient, startPortalWarm } from './portal.js';
import { ownerPortalView, PORTAL_CLIENT_HEADER, VIEW_READ_ONLY, type OwnerView } from './portalOwner.js';
import { portalPeriod } from './portalPeriods.js';
import type { BisonLeadRead } from './portalLeadInfo.js';
import { bisonForTeam } from '../providers/emailbison.js';
import { _resetContentCache, contentSummary, contentView, decideIdea } from './content.js';
import { readPerformance } from '../agents/sourceFeeds.js';
import { AF, decideDraft, isRunKey, postEverywhere, recordPost, runContentAction, scheduleDraft } from './contentActions.js';
import { decideStory, makeStories, storiesOf, type StoryVerdict } from './contentStories.js';
import { onMacUploader } from './macUploader.js';
import { startEditor, onEditDone, onFrameSyncRequest, onTranscriptSave } from './contentEditor.js';
import { CF as CONTENT_F, CONTENT as CONTENT_TABLE } from '../agents/sienna.js';
import { addIdea, contentItemFull, contentSettings, deleteItem, saveContentSettings, saveYoutube, setChannel, setDate } from './contentCenter.js';
import { contentResource, contentReviewDetail, reviewClip, reviewVideo, saveGammaLink } from './contentReview.js';
import { autopilotView, fixNames } from './contentAutopilot.js';
import { allDeals, dealDetail, nyDay, salesView, _resetSalesCache as _resetSalesCacheR9 } from './sales.js';
// Batch 4a: Sales insights (periods, capacity, Close hottest deals) and the contract draft.
import { DULCY_WS, insightsView, saveCapacitySettings, salesDeps, type SalesDeps } from './salesInsights.js';
// Round 3: period picker numbers, Close pipeline + funnel, pricing calculator, agent conversations.
import { numbersView, resolvePeriod } from './salesPeriods.js';
import { closeFunnel, closePipeline, readCloseRange } from './salesClose.js';
// Round 5: Sales goals (read from Airtable Sales Goals) and Cole's take.
import { defaultTakeModel, readGoalRows, salesGoalsView, type TakeModel } from './salesGoals.js';
import { wonSyncView } from './wonSync.js';
import { calculatorView } from './pricingCalc.js';
import { historyRows, historyView, markWonBulk, markedRecords, queueBackfill, readBackfill, wonCandidates } from './salesHistory.js';
import { resolvePeriod as resolveSalesPeriod } from './salesPeriods.js';
import { agentConversation, agentConversations } from './agentTalk.js';
import { createInDulcySign, draftForm, pullFromClose, saveDraft } from './contracts.js';
// Phone notifications (Web Push), Alex 2026-11-27.
import { kickFlush, notifyChatReply, pushRoute, webPushSender, type PushSender } from './push.js';
import { reportPresence } from './presence.js';
// Agents message Alex in chat (2026-11-30): unread counts for the Chat tab and each agent.
import { unreadCounts } from './agentMessages.js';
// Finances → Personal through Plaid (read only, owner only), Alex 2026-11-28.
import { personalRoute, plaidFor } from './plaid.js';
// Voice mode (talk to the agents), Alex 2026-11-28.
import { dictate, dictateBodyLimit, dictateState, planTurn, runTurn, speakMessage, turnBodyLimit, voiceProvider, voiceState, type VoiceProvider } from './voice.js';
import { greetCall, prepareGreeting } from './voiceGreeting.js';
// Urgent phone calls (Alex 2026-11-29): owner-only settings, test call, the last 10 calls.
import { urgentRoute, type UrgentDeps } from './urgentCalls.js';
// Agents start instantly (Alex 2026-11-28): an HQ action that makes work ready starts that work now.
import { hqInstant, scriptJob } from '../instant/hq.js';
// Live updates (Alex 2026-11-28): GET /hq/api/events, caches dropped on a change, writes tell the open pages.
import { eventsRoute, publishWrite, registerHqCaches } from './live.js';
import { publish } from '../instant/live.js';
import { connectionsView } from './connections.js';
// Deploy needed (Alex 2026-11-29): merged on GitHub main, not running on the server yet (owner only).
import { deployPageLook, deployView } from './deployNeeded.js';

export interface HqDeps {
  at?: HqAirtable; chatModel?: ChatModel; fetchImpl?: typeof fetch; webDir?: string;
  /** Keep HQ Today warm in the background (TODAY_REFRESH_MIN). Default: on with the real Airtable client, off with a fake one (tests opt in). */
  todayRefresh?: boolean;
  // Batch 2: read-only money sources for the owner's Clients screen (fakes in tests).
  sheets?: Pick<SheetsClient, 'tab'> & Partial<Pick<SheetsClient, 'writeRanges' | 'batchUpdate' | 'meta'>>; xero?: Pick<XeroClient, 'get' | 'pages'>;
  /** Round 4: EmailBison workspace totals for a custom range (fake in tests). */
  bisonStats?: BisonStatsFn;
  /** Inbox → Stats: one conversation's EmailBison thread (fake in tests; default: the server's key, read only). */
  bisonThread?: ThreadFetch;
  // Batch 4a: Sales insights deps (Close, calendar; fakes in tests).
  sales?: SalesDeps;
  /** Phone notifications: the push sender (tests pass a fake; nothing goes out from tests). */
  pushSender?: PushSender;
  /** Round 5: Cole's take on the sales numbers (null = the rule line only; tests pass a fake). */
  coleTakeModel?: TakeModel | null;
  /** Voice: speech to text and text to speech (default: OpenAI through fetchImpl). */
  voice?: VoiceProvider;
  /** Urgent phone calls: Twilio's fetch and the call's text to speech (tests pass fakes; nothing goes out from tests). */
  urgent?: UrgentDeps;
  /** Portal code emails by SMTP (tests pass a fake; nothing goes out from tests). Default: nodemailer when SMTP_USER + SMTP_PASS are set. */
  smtpSend?: SmtpSend;
  /** The portal lead page's job title / phone / address: one EmailBison lead by email, the workspace's own key (fake in tests). */
  bisonLead?: BisonLeadRead;
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=31536000',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
/**
 * The HQ app page only (never the portal, never the API): Finances → Personal opens Plaid Link, which
 * is Plaid's own script and frame on cdn.plaid.com (Plaid's documented CSP for Link on the web).
 */
export const HQ_PAGE_HEADERS: Record<string, string> = {
  ...SECURITY_HEADERS,
  'content-security-policy': "default-src 'self'; script-src 'self' https://cdn.plaid.com/link/v2/stable/link-initialize.js; frame-src https://cdn.plaid.com/; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://production.plaid.com https://sandbox.plaid.com; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function json(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS, ...extra });
  res.end(JSON.stringify(body));
}
function redirect(res: http.ServerResponse, location: string, extra: Record<string, string | string[]> = {}) {
  res.writeHead(302, { location, 'cache-control': 'no-store', ...SECURITY_HEADERS, ...extra });
  res.end();
}

async function readJson(req: http.IncomingMessage, limit = 100_000): Promise<any> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 }); chunks.push(c as Buffer); }
  const t = Buffer.concat(chunks).toString('utf8');
  if (!t) return {};
  let v: unknown;
  try { v = JSON.parse(t); } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
  // Routes read fields off the body (b.verdict, b.url): a body of null or 5 was a TypeError and a 500.
  if (v === null || typeof v !== 'object') throw Object.assign(new Error('send a JSON object'), { status: 400 });
  return v;
}

export const hostOf = (req: http.IncomingMessage) => String(req.headers.host ?? '').split(':')[0].toLowerCase();
export function clientIp(req: http.IncomingMessage): string {
  // Behind Traefik (the only way in: the port is bound to 127.0.0.1), X-Forwarded-For is set by the proxy.
  return String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

/** QA 11/28: a ?limit= for a SQL LIMIT: a whole number from 1 to max, else the default ("2.5" or "-5" answered 500). */
export const limitParam = (v: string | null, def: number, max: number): number => {
  const n = Math.trunc(Number(v));
  return v !== null && v.trim() !== '' && Number.isFinite(n) && n >= 1 ? Math.min(max, n) : def;
};
/** The one write that is not JSON: a chat file upload (raw bytes; still same-origin, owner only). */
export const RAW_UPLOAD_PATH = '/hq/api/chat/files';
/** A client's document upload from the portal (raw body, like chat files). */
export const PORTAL_UPLOAD_PATH = '/hq/api/portal/files';
/** CSRF: a write must come from a page on this same host. */
export function sameOrigin(req: http.IncomingMessage): boolean {
  const origin = String(req.headers.origin ?? '');
  if (!origin) return false;
  try { return new URL(origin).host.toLowerCase() === String(req.headers.host ?? '').toLowerCase(); } catch { return false; }
}

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

function serveStatic(res: http.ServerResponse, webDir: string, rel: string, fallback: 'index.html' | 'portal.html' = 'index.html') {
  const root = path.resolve(webDir);
  const clean = rel.replace(/^\/+/, '');
  let file = path.resolve(root, clean || fallback);
  if (!file.startsWith(root + path.sep) && file !== root) { res.writeHead(404, SECURITY_HEADERS); return res.end('not found'); }
  let isIndex = false;
  try { if (!fs.statSync(file).isFile()) throw new Error('dir'); } catch {
    // Unknown paths (not assets) get the app; missing assets are a 404.
    if (/^assets\//.test(clean)) { res.writeHead(404, SECURITY_HEADERS); return res.end('not found'); }
    file = path.join(root, fallback); isIndex = true;
  }
  if (path.basename(file) === 'index.html' || path.basename(file) === 'portal.html') isIndex = true;
  let body: Buffer;
  try { body = fs.readFileSync(file); } catch {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    return res.end('Dulcy HQ is not built on this server yet (hq/web). Run the deploy again.');
  }
  // The service worker and the app manifest keep their names across builds: always revalidated. The
  // worker (at /hq/sw.js) may control the whole site, so the app works at / (HQ_HOST) and at /hq/.
  const base = path.basename(file);
  const fixedName = base === 'sw.js' || base === 'manifest.webmanifest';
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', ...(base === 'index.html' && fallback === 'index.html' ? HQ_PAGE_HEADERS : SECURITY_HEADERS),
    'cache-control': isIndex || fixedName ? 'no-cache' : 'public, max-age=31536000, immutable',
    ...(base === 'sw.js' ? { 'service-worker-allowed': '/' } : {}),
  });
  res.end(body);
}

/**
 * The client-portal route guard (Step 4, 2026-11-26). A client login (role client) may call ONLY the
 * API paths on this allow-list; every other HQ route answers 403, including routes added later
 * (blocked by default). The login routes run before the session check, so they are not listed.
 * Owners and members are not affected here (the portal routes refuse them themselves).
 */
export const CLIENT_API_ALLOW: readonly RegExp[] = [/^\/hq\/api\/portal\/[a-z][a-z-]{1,23}(?:\/(?:[A-Za-z0-9_-]{12}|[a-z]{2,12}))?(?:\/[a-z]{2,12})?$/];
export const CLIENT_REFUSED = 'This page is not part of your client portal.';
export function clientMayCall(user: Pick<HqUser, 'role'>, pathname: string): boolean {
  if (user.role !== 'client') return true;
  return CLIENT_API_ALLOW.some((re) => re.test(pathname));
}

/**
 * The owner-only money routes (MONEY_REQUIRES_GOOGLE gates exactly these): Finances (company, Personal /
 * Plaid, expense edits, invoices), agency numbers / client finance / profit, Sales (Dulcy's deals, pricing),
 * and the deliverability inbox cost + Buy (purchase requests). Each still checks owner itself.
 */
export function isMoneyRoute(p: string): boolean {
  return p === '/hq/api/finances' || p.startsWith('/hq/api/finances/')
    || p === '/hq/api/clients/numbers' || p === '/hq/api/clients/finance' || p === '/hq/api/clients/profit'
    || p === '/hq/api/sales' || p.startsWith('/hq/api/sales/')
    || p === '/hq/api/deliverability/costs' || p === '/hq/api/deliverability/buy';
}
const PUBLIC = new Set(['/hq/api/auth/signup', '/hq/api/auth/login', '/hq/api/auth/config', '/hq/api/auth/google/start', '/hq/api/auth/google/callback', '/hq/api/auth/logout', '/hq/api/auth/forgot', '/hq/api/auth/set-password', '/hq/api/auth/verify', '/hq/api/auth/verify-resend', '/hq/api/auth/reset', '/hq/api/auth/gmail/callback', '/hq/api/auth/frameio/callback']);

/**
 * Host routing (2026-11-26). On PORTAL_HOST (portal.dulcy.io) only the portal shell (portal.html and
 * the files it loads), the login routes and /hq/api/portal/* answer. HQ's own app (index.html), every
 * other HQ API route and the engine's signed API are never served there; staff signing in there are
 * sent to HQ_HOST.
 */
export const PORTAL_HOST_API: readonly RegExp[] = [/^\/hq\/api\/auth\/(?:config|login|logout|signup|forgot|set-password|verify|verify-resend|reset|google\/start|google\/callback)$/, ...CLIENT_API_ALLOW];
export const portalHostMayCall = (pathname: string) => PORTAL_HOST_API.some((re) => re.test(pathname));
const PORTAL_STATIC = /^\/hq\/(?:favicon\.png|apple-touch-icon\.png|theme\.js|dulcy-mark\.png)$/;
let portalAssetCache: { file: string; mtime: number; set: Set<string> } | null = null;
/** The asset files portal.html loads (and the CSS/JS they pull in): the only /hq/assets/ files the portal host serves. */
export function portalAssets(webDir: string): Set<string> {
  const file = path.join(path.resolve(webDir), 'portal.html');
  let mtime = 0; try { mtime = fs.statSync(file).mtimeMs; } catch { return new Set(); }
  if (portalAssetCache?.file === file && portalAssetCache.mtime === mtime) return portalAssetCache.set;
  const set = new Set<string>(); const seen = new Set<string>();
  const scan = (text: string) => { for (const m of text.matchAll(/\/hq\/(assets\/[A-Za-z0-9._-]+)/g)) set.add(m[1]); for (const m of text.matchAll(/["'(]\.\/([A-Za-z0-9._-]+\.(?:js|css|woff2))/g)) set.add(`assets/${m[1]}`); };
  scan(fs.readFileSync(file, 'utf8'));
  for (let again = true; again;) {
    again = false;
    for (const a of [...set]) if (!seen.has(a) && /\.(css|js)$/.test(a)) { seen.add(a); again = true; try { scan(fs.readFileSync(path.join(path.resolve(webDir), a), 'utf8')); } catch { /* missing */ } }
  }
  portalAssetCache = { file, mtime, set };
  return set;
}
const PORTAL_LINKS = { esp: 'https://send.dulcy.io/', partnership: 'https://www.fanbasis.com/portal/user/my-purchase' } as const;

/**
 * The built app's entry script ("assets/index-<hash>.js") from dist/index.html: it changes with every web build, so an
 * open page that loaded another one is out of date (Josh 2026-12-01 saw an old version until he reopened HQ). Read
 * again when index.html changes (its mtime); null when not built.
 */
let entryCache: { file: string; mtime: number; entry: string | null } | null = null;
export function webEntry(webDir: string): string | null {
  const file = path.join(path.resolve(webDir), 'index.html');
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (entryCache && entryCache.file === file && entryCache.mtime === mtime) return entryCache.entry;
    const m = /<script[^>]+src="[^"]*?(assets\/index-[A-Za-z0-9_-]+\.js)"/.exec(fs.readFileSync(file, 'utf8'));
    entryCache = { file, mtime, entry: m ? m[1] : null };
    return entryCache.entry;
  } catch { return null; }
}

/** When a reply was last sent by hand from EmailBison (its manual_email_sent webhook, or n8n's "sent"): null = none seen in 7 days. */
export async function lastOutsideSend(db: Db): Promise<string | null> {
  const r = await db.query(`SELECT max(received_at) AS at FROM hook_events WHERE ((source='emailbison' AND event='manual_email_sent') OR (source='n8n' AND event='sent')) AND received_at > now() - interval '7 days'`).catch(() => ({ rows: [] as any[] }));
  return r.rows[0]?.at ? new Date(r.rows[0].at).toISOString() : null;
}

/** Handle an HQ request. Returns false when the path is not HQ's (the engine API handles it). */
export function createHqHandler(db: Db, cfg: Config, deps: HqDeps = {}) {
  const at: HqAirtable | undefined = deps.at ?? (cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : undefined);
  const webDir = deps.webDir ?? cfg.hqWebDir;
  const needAt = () => { if (!at) throw Object.assign(new Error('The database is not connected on this server (no API key)'), { status: 503 }); return at; };
  // Sienna finished a full-video edit: the thumbnail and YouTube details start by themselves (contentEditor.ts).
  // With the engine on, the automatic thumbnail / YouTube details after Sienna's edit are engine jobs too
  // (2026-12-07: they went to n8n, whose "Prepare YouTube Details" failed with "invalid syntax").
  if (at) onEditDone((vid, key, body) => runContentAction({ at, db, cfg, fetchImpl: deps.fetchImpl, by: 'Sienna (after the edit)',
    engine: contentEngineOn(cfg) ? { start: (kind: ContentJob, v: string, input?: Record<string, unknown>) => startContentJob(db, kind, v, input ?? {}, 'Sienna (after the edit)'), active: (v: string) => contentJobActive(db, v) } : undefined }, vid, key, body));
  // Sienna saves her edit's cut transcript and chapters (2026-12-09): the YouTube details are written from them.
  // Names spelled right before they are saved (Alex 2026-12-09: never "Dulcie" in a transcript).
  // Alex's Mac YouTube uploader (2026-12-09): it asks HQ for the next queued video; HQ reads the Frame.io links.
  onMacUploader(at ? { at, frame: createFrameio(db, cfg) } : null);
  if (at) onTranscriptSave(async (vid, transcript, chapters) => { await at.update(CONTENT_TABLE, vid, { [CONTENT_F.transcript]: fixNames(transcript), [AF.youtubeChapters]: fixNames(chapters) }); _resetContentCache(); });
  // Sienna's "Sync Frame.io" from her task link (step 4): the engine job, never n8n.
  onFrameSyncRequest(async (vid) => (contentEngineOn(cfg) ? startContentJob(db, 'content.frame_sync', vid, {}, 'Sienna (task link)') : 'engine_off'));
  const home = (req: http.IncomingMessage) => (hostOf(req) === cfg.hqHost ? '/' : '/hq/');
  // Batch 4a: read-only Close / Xero / calendar readers for Sales (tests pass fakes).
  const sales: SalesDeps = deps.sales ?? salesDeps(db, cfg, deps.fetchImpl);
  const pushSender: PushSender = deps.pushSender ?? webPushSender();
  // Portal email codes go out by SMTP, else Close (portalVerify.ts); null = off (sign-ups are held for Alex).
  const codeMailer = portalCodeMailer(cfg, { fetchImpl: deps.fetchImpl, smtpSend: deps.smtpSend });
  const takeModel: TakeModel | null = deps.coleTakeModel !== undefined ? deps.coleTakeModel : defaultTakeModel(cfg);
  const voice: VoiceProvider = deps.voice ?? voiceProvider(cfg, deps.fetchImpl);
  registerHqCaches();
  // The money sources (Google Sheets P/L, Xero): the same for every request.
  const moneyDeps = (): FinanceDeps => ({
    sheets: deps.sheets ?? createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl, fetchImpl: deps.fetchImpl }),
    xero: deps.xero ?? (cfg.xeroClientId && cfg.xeroClientSecret ? createXeroClient(db, cfg, deps.fetchImpl) : undefined),
  });
  // Round 2: the client portal's "View receipt" asks Xero (read only) for an invoice's public page.
  const portalXero = deps.xero ?? (cfg.xeroClientId && cfg.xeroClientSecret ? createXeroClient(db, cfg, deps.fetchImpl) : undefined);
  // 2026-12-01: the lead page's job title, phone and company address (portalLeadInfo.ts): the lead's own workspace, its own key.
  const portalBisonLead: BisonLeadRead = deps.bisonLead ?? ((ws, email) => bisonForTeam(cfg, '', ws).leadByEmail(email));
  // Campaigns and Clients never wait on Airtable (2026-11-30, warm.ts): their sources are read again in the same
  // refresh cycle as Today's (one after another, so the Airtable calls stay bounded; Today then finds them cached).
  const alsoWarm = at ? async () => {
    await primeClients(at, db); // the call feedback (shared with Sales) + the clients source
    await primeCampaigns(at, db);
    await primeDeliv(at, db); // the Campaigns page's inbox index
    if (deps.sheets || deps.xero || cfg.googleKeyFile || cfg.xeroClientId) await primeFinance(moneyDeps()).catch(() => undefined);
  } : undefined;
  const todayView = createTodayView({ db, at, stats: deps.bisonStats ?? bisonStatsFrom(cfg, deps.fetchImpl), // Today's Reports box: Ada's brief and Atlas's client report have their own blocks, so they never fill its 8 slots.
    reports: (owner) => reports(db, owner, null, 8, ['brief', 'client_report']), extras: needExtras(db, at, cfg), alsoWarm });
  // Today never waits on Airtable (2026-11-29): its copies are re-read in the background while an owner uses HQ.
  if (at && (deps.todayRefresh ?? !deps.at)) todayView.startRefresher(cfg.todayRefreshMin * 60_000);
  // The portal never waits long on Airtable (2026-11-30): an active client's tables are re-read in the background.
  if (at && (deps.todayRefresh ?? !deps.at)) startPortalWarm(at, cfg.portalWarmMin * 60_000);
  // Client notification emails (2026-12-01, portalNotify.ts): to the client logins that chose Email (SMTP; never in tests).
  if (at && (deps.todayRefresh ?? !deps.at)) startClientEmails(db, cfg, at, deps.smtpSend);
  // "Campaign ready for your review" by the engine (2026-12-01, reviewNotice.ts): REVIEW_NOTICE_BY_ENGINE=on only.
  if (at && (deps.todayRefresh ?? !deps.at)) startReviewNotices(db, cfg, at, { mail: deps.smtpSend, fetchImpl: deps.fetchImpl });
  // Client notification texts (2026-12-01, portalSms.ts): to the client logins that chose Text and saved a mobile (Twilio; never in tests).
  if (at && (deps.todayRefresh ?? !deps.at)) startClientTexts(db, cfg, at, deps.urgent?.twilioFetch);
  // Inbox → Stats (2026-11-30): computed every 5 minutes into Postgres; the page reads the copy (statsWarm.ts).
  const statsDeps = (): WarmDeps => ({ db, at: needAt(), bisonStats: deps.bisonStats ?? bisonStatsFrom(cfg, deps.fetchImpl), thread: deps.bisonThread ?? (cfg.emailBisonKeys[cfg.bounceCheckKey] ? threadFetchFrom(cfg) : undefined) });
  if (at && (deps.todayRefresh ?? !deps.at)) startStatsWarm(statsDeps());

  return async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const host = hostOf(req);
    const onPortalHost = host === cfg.portalHost && cfg.portalHost !== cfg.hqHost;
    const onHqHost = host === cfg.hqHost;
    const p = url.pathname;
    const isHq = p === '/hq' || p.startsWith('/hq/');
    if (!isHq && !onHqHost && !onPortalHost) return false;

    if (!p.startsWith('/hq/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 405, { error: 'method not allowed' }); return true; }
      if (onPortalHost) {
        // The portal shell only: its own files, else portal.html (never HQ's index.html).
        const asset = /^\/hq\/(assets\/[A-Za-z0-9._-]+)$/.exec(p)?.[1];
        if (asset) { if (portalAssets(webDir).has(asset)) serveStatic(res, webDir, asset, 'portal.html'); else { res.writeHead(404, SECURITY_HEADERS); res.end('not found'); } return true; }
        serveStatic(res, webDir, PORTAL_STATIC.test(p) ? p.slice('/hq/'.length) : 'portal.html', 'portal.html');
        return true;
      }
      if (p === '/hq') { redirect(res, '/hq/'); return true; }
      const rel = isHq ? p.slice('/hq/'.length) : p.slice(1);
      // The portal preview before the DNS switch: hq.dulcy.io/portal (and /hq/portal), with a client login.
      if (/^portal(?:\/|$)/.test(rel)) { serveStatic(res, webDir, 'portal.html', 'portal.html'); return true; }
      serveStatic(res, webDir, rel);
      return true;
    }
    if (onPortalHost && !portalHostMayCall(p)) { json(res, 404, { error: 'not found' }); return true; }

    try {
      if (!cfg.hqSessionSecret) { json(res, 503, { error: 'HQ is off on this server: set HQ_SESSION_SECRET (32+ characters).' }); return true; }
      const write = !['GET', 'HEAD'].includes(req.method ?? 'GET');
      if (write) {
        if (!sameOrigin(req)) { json(res, 403, { error: 'cross-site request refused' }); return true; }
        if (!((p === RAW_UPLOAD_PATH || p === PORTAL_UPLOAD_PATH) && req.method === 'POST') && !/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) { json(res, 415, { error: 'send JSON' }); return true; }
      }

      // ---- Login (no session needed) ----
      if (p === '/hq/api/auth/config' && req.method === 'GET') { json(res, 200, { google: googleOn(cfg), portal: onPortalHost, staffUrl: `${cfg.hqPublicUrl}/`, portalUrl: `${cfg.portalPublicUrl.replace(/\/+$/, '')}/` }); return true; }
      if (p === '/hq/api/auth/login' && req.method === 'POST') {
        const b = await readJson(req);
        const r = await passwordLogin(db, String(b.email ?? ''), String(b.password ?? ''), clientIp(req));
        let user = r.user;
        // A portal request with the right password: not verified yet = enter the emailed code; verified = try to
        // link it again (Airtable may know them now); else it waits for the Dulcy team.
        if (!user && r.error === PORTAL_WAITING && onPortalHost) {
          const w = (await db.query(`SELECT id, email_verified_at IS NOT NULL AS v FROM hq_users WHERE email=$1 AND pending AND portal_signup`, [normEmail(b.email)])).rows[0];
          if (w && !w.v && codeMailer) { json(res, 403, { error: 'Enter the 6-digit code we emailed you to finish creating your account.', verify: true }); return true; }
          if (w?.v) user = (await autoLinkPortalRequest(db, at, Number(w.id)).catch(() => null))?.user;
        }
        if (!user) { json(res, r.status, { error: r.error }); return true; }
        // Team members on the portal host: no session there; their place is HQ (the portal shows money). The owner signs
        // in and sees Dulcy's own client account (round 2, portalOwner.ts).
        if (onPortalHost && user.role === 'member') { json(res, 200, { redirect: `${cfg.hqPublicUrl}/`, message: 'Dulcy team logins sign in at HQ.' }); return true; }
        // Clients never sign in at HQ (Alex 2026-11-30: "can clients log into the hq… I don't want that to happen"):
        // a client login on the HQ host gets no session, only the portal address.
        if (onHqHost && cfg.portalHost !== cfg.hqHost && user.role === 'client') { json(res, 403, { error: `Clients sign in at ${cfg.portalPublicUrl.replace(/^https:\/\//, '')}.`, redirect: `${cfg.portalPublicUrl.replace(/\/+$/, '')}/`, portalUrl: cfg.portalPublicUrl }); return true; }
        json(res, 200, { user: publicUser(user) }, { 'set-cookie': await createSession(db, cfg, user.id) });
        return true;
      }
      if (p === '/hq/api/auth/signup' && req.method === 'POST') {
        // A request for a login: pending until linked or approved. Never a session for staff.
        const b = await readJson(req, 5_000);
        // Client sign-ups happen on portal.dulcy.io only (Alex, 2026-11-30): the hq.dulcy.io/portal preview refuses
        // them (it filed them as staff requests before). HQ's own sign-up stays a staff request.
        if (!onPortalHost && (b?.portal === true || portalReferer(req))) { json(res, 403, { error: `Create your account at ${cfg.portalPublicUrl.replace(/^https:\/\//, '')}.`, portalUrl: cfg.portalPublicUrl }); return true; }
        const r = await signUp(db, b, clientIp(req), { portal: onPortalHost });
        // Round 2: an email that already has any login is told so before any code (Sign in with the email filled in).
        if (r.error) { json(res, r.status, { error: r.error, ...(r.clash ? { clash: r.clash, email: r.email } : {}) }); return true; }
        // Portal: prove the email first (a code from Dulcy's mailbox); the account links itself only after that.
        // The answer is the same for every email when codes are on; no code service = held for Alex.
        if (onPortalHost && codeMailer) {
          // A repeat sign-up of an email still waiting for its code (e.g. the first code never arrived) gets a fresh code
          // (Alex 2026-11-30: "I got the test but I didn't get the code"). Same answer for every email, limits apply.
          const again = r.requestId ? null : (await db.query(`SELECT id FROM hq_users WHERE email=$1 AND pending AND portal_signup AND email_verified_at IS NULL`, [normEmail(b?.email)])).rows[0];
          const target = r.requestId ?? (again ? Number(again.id) : null);
          if (target) await sendCode(db, codeMailer, target, normEmail(b?.email), 'verify', clientIp(req));
          json(res, 200, { ok: true, verify: true, message: 'We emailed you a 6-digit code. Enter it to finish creating your account.' });
          return true;
        }
        json(res, r.status, { ok: true, message: r.message });
        return true;
      }
      if (p === '/hq/api/auth/verify' && req.method === 'POST') {
        // The emailed code of a portal sign-up: the email is proven, then the account tries to link itself.
        const b = await readJson(req, 2_000);
        const c = await checkCode(db, String(b.email ?? ''), String(b.code ?? ''), 'verify', clientIp(req));
        if (!c.userId) { json(res, c.status, { error: c.error }); return true; }
        await markVerified(db, c.userId, 'emailed code');
        const linked = await autoLinkPortalRequest(db, at, c.userId).catch(() => null);
        if (linked) { json(res, 200, { ok: true, user: publicUser(linked.user) }, { 'set-cookie': await createSession(db, cfg, linked.user.id) }); return true; }
        json(res, 200, { ok: true, message: PORTAL_SIGNUP_SENT });
        return true;
      }
      if (p === '/hq/api/auth/verify-resend' && req.method === 'POST') {
        // A new code: the same answer for every email (limits in portalVerify.ts).
        const b = await readJson(req, 2_000);
        const email = normEmail(b.email);
        const purpose = b.purpose === 'reset' ? 'reset' : 'verify';
        const u = (await db.query(purpose === 'verify'
          ? `SELECT id FROM hq_users WHERE email=$1 AND pending AND portal_signup AND email_verified_at IS NULL`
          : `SELECT id FROM hq_users WHERE email=$1 AND role='client' AND NOT disabled AND NOT pending`, [email])).rows[0];
        if (u && codeMailer) await sendCode(db, codeMailer, Number(u.id), email, purpose, clientIp(req));
        json(res, 200, { ok: true, message: 'If that email is waiting for a code, a new one is on its way.' });
        return true;
      }
      if (p === '/hq/api/auth/forgot' && req.method === 'POST') {
        const b = await readJson(req, 2_000);
        // With codes on: a code to that address (same answer for every email). Off or a failed send: the ask goes to Alex.
        if (codeMailer && onPortalHost) {
          const email = normEmail(b.email);
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { json(res, 400, { error: 'That does not look like an email address.' }); return true; }
          const u = (await db.query(`SELECT id FROM hq_users WHERE email=$1 AND role='client' AND NOT disabled AND NOT pending`, [email])).rows[0];
          const sent = u ? await sendCode(db, codeMailer, Number(u.id), email, 'reset', clientIp(req)) : 'off';
          if (sent !== 'failed') { json(res, 200, { ok: true, code: true, message: 'If that email has a portal login, we emailed it a 6-digit code. Enter it with your new password.' }); return true; }
        }
        const r = await forgotPassword(db, String(b.email ?? ''), clientIp(req));
        json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message });
        return true;
      }
      if (p === '/hq/api/auth/reset' && req.method === 'POST') {
        const r = await resetWithCode(db, await readJson(req, 2_000), clientIp(req));
        if (!r.user) { json(res, r.status, { error: r.error }); return true; }
        json(res, 200, { user: publicUser(r.user) }, { 'set-cookie': await createSession(db, cfg, r.user.id) });
        return true;
      }
      if (p === '/hq/api/auth/set-password' && req.method === 'POST') {
        const b = await readJson(req, 2_000);
        const r = await setPasswordWithToken(db, String(b.token ?? ''), String(b.password ?? ''), String(b.password2 ?? ''));
        if (!r.user) { json(res, r.status, { error: r.error }); return true; }
        json(res, 200, { user: publicUser(r.user) }, { 'set-cookie': await createSession(db, cfg, r.user.id) });
        return true;
      }
      if (p === '/hq/api/auth/logout' && req.method === 'POST') {
        await endSession(db, cfg, req.headers.cookie);
        json(res, 200, { ok: true }, { 'set-cookie': cookie(SESSION_COOKIE, '', 0) });
        return true;
      }
      if (p === '/hq/api/auth/google/start' && req.method === 'GET') {
        if (!googleOn(cfg)) { json(res, 404, { error: 'Google sign-in is not set up' }); return true; }
        const g = googleStart(cfg, url.searchParams.get('mode') === 'signup' ? 'signup' : 'login', onPortalHost ? portalGoogleRedirect(cfg) : googleRedirectUri(cfg));
        redirect(res, g.location, { 'set-cookie': g.setCookie });
        return true;
      }
      if (p === '/hq/api/auth/google/callback' && req.method === 'GET') {
        if (!googleOn(cfg)) { json(res, 404, { error: 'Google sign-in is not set up' }); return true; }
        const ip = clientIp(req);
        const g = await googleFinish(cfg, url.searchParams, req.headers.cookie, deps.fetchImpl, onPortalHost ? portalGoogleRedirect(cfg) : googleRedirectUri(cfg));
        const clear = cookie(OAUTH_COOKIE, '', 0, 'Lax');
        let user = g.email ? await userByEmail(db, g.email) : null;
        if (onPortalHost) {
          // Portal: a client signs in; staff go to HQ; a Google-verified email that Airtable Portal Users
          // links to exactly one active client gets its login; anyone else becomes a request.
          if (user && user.role === 'member') { redirect(res, `${cfg.hqPublicUrl}/`, { 'set-cookie': clear }); return true; }
          let s: Awaited<ReturnType<typeof googleSignUp>> | null = null;
          if (!user && g.email) {
            // A new (or held) request: Google proved the email, so it links itself when Airtable knows the person or the company.
            s = await googleSignUp(db, g.email, ip, { portal: true });
            const id = (await db.query(`SELECT id FROM hq_users WHERE email=$1 AND pending AND portal_signup`, [g.email])).rows[0]?.id;
            if (s.ok && id) { await markVerified(db, Number(id), 'Google'); user = (await autoLinkPortalRequest(db, at, Number(id)).catch(() => null))?.user ?? null; }
          }
          await db.query(`INSERT INTO hq_login_attempts (email, ip, ok) VALUES ($1,$2,$3)`, [g.email ?? 'google', ip, Boolean(user)]);
          if (user) { redirect(res, '/', { 'set-cookie': [clear, await createSession(db, cfg, user.id, 'google')] }); return true; }
          if (g.email && s) {
            redirect(res, `/#/login?${s.ok ? `notice=${encodeURIComponent(PORTAL_SIGNUP_SENT)}` : `error=${encodeURIComponent(s.error ?? 'Try again.')}`}`, { 'set-cookie': clear });
            return true;
          }
          redirect(res, `/#/login?error=${encodeURIComponent(g.error ?? 'Google sign-in did not work. Try again.')}`, { 'set-cookie': clear });
          return true;
        }
        await db.query(`INSERT INTO hq_login_attempts (email, ip, ok) VALUES ($1,$2,$3)`, [g.email ?? 'google', ip, Boolean(user)]);
        if (!user && g.email && g.mode === 'signup') {
          // Sign up with Google: a pending request (or nothing, if the email already has one). Same answer either way.
          const s = await googleSignUp(db, g.email, ip);
          redirect(res, `${home(req)}#/login?${s.ok ? `notice=${encodeURIComponent(SIGNUP_SENT)}` : `error=${encodeURIComponent(s.error ?? 'Try again.')}`}`, { 'set-cookie': clear });
          return true;
        }
        if (!user) { redirect(res, `${home(req)}#/login?error=${encodeURIComponent(g.error ?? 'That Google account has no HQ access.')}`, { 'set-cookie': clear }); return true; }
        // A client's Google sign-in at HQ: no HQ session, off to the portal (Alex 2026-11-30).
        if (onHqHost && cfg.portalHost !== cfg.hqHost && user.role === 'client') { redirect(res, `${cfg.portalPublicUrl.replace(/\/+$/, '')}/`, { 'set-cookie': clear }); return true; }
        redirect(res, home(req), { 'set-cookie': [clear, await createSession(db, cfg, user.id, 'google')] });
        return true;
      }

      // Connect Gmail: Google's redirect back (no session cookie on a cross-site navigation; the signed state cookie names the owner).
      if (p === '/hq/api/auth/gmail/callback' && req.method === 'GET' && !onPortalHost) {
        const g = await gmailConnectFinish(db, cfg, url.searchParams, req.headers.cookie);
        if (!g.ok) console.log(JSON.stringify({ level: 'warn', message: 'gmail connect failed', reason: g.message }));
        redirect(res, `${home(req)}#/notifications?gmail=1&${g.ok ? 'notice' : 'error'}=${encodeURIComponent(g.message)}`, { 'set-cookie': cookie(OAUTH_COOKIE, '', 0, 'Lax') });
        return true;
      }

      // Connect Frame.io: Adobe's redirect back (same shape as Gmail's: the signed state cookie names the owner).
      if (p === '/hq/api/auth/frameio/callback' && req.method === 'GET' && !onPortalHost) {
        const g = await frameioConnectFinish(db, cfg, url.searchParams, req.headers.cookie);
        if (!g.ok) console.log(JSON.stringify({ level: 'warn', message: 'frameio connect failed', reason: g.message }));
        redirect(res, `${home(req)}#/notifications?frameio=1&${g.ok ? 'notice' : 'error'}=${encodeURIComponent(g.message)}`, { 'set-cookie': cookie(OAUTH_COOKIE, '', 0, 'Lax') });
        return true;
      }

      // ---- Everything else needs a session ----
      const signedIn = await sessionUser(db, cfg, req.headers.cookie);
      if (!signedIn) { json(res, 401, { error: 'sign in first' }); return true; }
      // "View as member" (Batch 1, 2026-11-27): the owner's request handled as a member's. Downgrade
      // only (auth.ts viewAs) and read only: every write is refused while viewing.
      const viewId = signedIn.role === 'owner' ? viewAsId(req.headers[VIEW_HEADER]) : 0;
      const viewed = viewId ? (await db.query(`SELECT email, name FROM hq_users WHERE id=$1 AND role='member'`, [viewId])).rows[0] ?? null : null;
      const { user, viewing } = viewAs(signedIn, req.headers[VIEW_HEADER], viewed);
      if (viewing && write) { json(res, 403, { error: 'Read only while you view as someone else. Press Exit in the top bar to make changes.', viewing: true }); return true; }
      if (!clientMayCall(user, p)) { json(res, 403, { error: CLIENT_REFUSED, portal: true }); return true; }
      // Round 2: the owner may use the portal host (Dulcy's own account, "View as client"); members never.
      if (onPortalHost && user.role !== 'client' && user.role !== 'owner') { json(res, 403, { error: 'Dulcy team logins sign in at HQ.', redirect: `${cfg.hqPublicUrl}/` }); return true; }
      if (PUBLIC.has(p)) { json(res, 405, { error: 'method not allowed' }); return true; }
      const owner = user.role === 'owner';
      if (owner && !viewing) todayView.seen(user);
      // Money needs Google sign-in (MONEY_REQUIRES_GOOGLE, 2026-11-28): an owner whose session did not come
      // from Google gets 403 on every money route, and Clients without the money. Members keep their own 403s.
      const lock = owner ? moneyLock(cfg, user) : null;
      if (lock && isMoneyRoute(p)) { json(res, 403, { error: MONEY_GOOGLE_ERROR, moneyLock: lock }); return true; }
      const seesMoney = owner && !lock;
      // A write that worked tells the open HQ pages what changed and drops those caches (hq/live.ts).
      if (write && !p.startsWith('/hq/api/portal/')) res.on('finish', () => { if (res.statusCode < 300) publishWrite(p); });

      // ---- Live updates: one Server-Sent Events stream per open tab (hq/live.ts). EventSource cannot send
      // the view-as header, so "view as member" comes as ?view=member (a downgrade only, as viewAs). ----
      if (p === '/hq/api/events' && req.method === 'GET') {
        const as = viewAs(signedIn, url.searchParams.get('view') === 'member' ? 'member' : req.headers[VIEW_HEADER], viewed).user;
        eventsRoute(db, cfg, req, res, as, SECURITY_HEADERS);
        return true;
      }

      // ---- Client portal (Step 4): read only; the client is the session's, never the URL's ----
      if (p.startsWith('/hq/api/portal/')) {
        const sub = p.slice('/hq/api/portal'.length);
        // Round 2 (Alex 2026-11-30): the owner's own login works on the portal (portalOwner.ts). pu = the session as the
        // portal reads it: a client's own session as it is; the owner as Dulcy's own client account, or the client
        // picked in "View as client" (x-portal-client), read only. A client's session never reads the header.
        let pu: HqUser = user;
        let ov: OwnerView | null = null;
        if (user.role === 'owner') {
          const v = await ownerPortalView(needAt(), user, String(req.headers[PORTAL_CLIENT_HEADER] ?? ''));
          if ('error' in v) { json(res, v.status, { error: v.error }); return true; }
          pu = v.user; ov = v;
          if (write && v.readOnly) { json(res, 403, { error: VIEW_READ_ONLY, viewing: true }); return true; }
          if (write && sub === '/account') { json(res, 403, { error: 'Change your name and password in HQ.' }); return true; }
          // Money needs Google sign-in (MONEY_REQUIRES_GOOGLE): the portal's invoices too.
          if (lock && (sub === '/billing' || sub.startsWith('/invoice/'))) { json(res, 403, { error: MONEY_GOOGLE_ERROR, moneyLock: lock }); return true; }
          if (sub === '/access' && req.method === 'GET') await db.query(`INSERT INTO hq_portal_views (user_id, user_email, client_rec, what, ip) VALUES ($1,$2,$3,'access (owner view)',$4)`, [user.id, user.email, pu.clientRec ?? '', clientIp(req).slice(0, 64)]);
        } else if (user.role !== 'client') { json(res, 403, { error: 'The portal is for client logins.' }); return true; }
        // Documents from the client (clientDocs.ts): upload (raw body), list and download, the session's client only.
        if (p === PORTAL_UPLOAD_PATH && req.method === 'POST') { const r = await uploadClientDoc(db, cfg, pu, req, url.searchParams.get('name') ?? ''); json(res, r.status, r.body); return true; }
        if (p === PORTAL_UPLOAD_PATH && req.method === 'GET') { json(res, 200, { docs: pu.clientRec ? await listClientDocs(db, [pu.clientRec]) : [], maxBytes: 20 * 1024 * 1024 }); return true; }
        const fm = /^\/hq\/api\/portal\/file\/([A-Za-z0-9_-]{12})$/.exec(p);
        if (fm && req.method === 'GET') { if (!(await serveClientDoc(db, cfg, pu.clientRec ? [pu.clientRec] : [], fm[1], res, SECURITY_HEADERS))) json(res, 404, { error: 'not found' }); return true; }
        // Access & logins (credentials): only for a login whose email is proven; every view is logged (portalVerify.ts).
        if (req.method === 'GET' && sub === '/access' && !ov && !(await accessAllowed(db, pu, clientIp(req)))) { json(res, 403, { error: 'To see your logins, confirm your email first: sign out, tap "Forgot your password?" and use the code we email you.', verify: true }); return true; }
        // Notification settings (2026-11-30, clientNotifyRoutes.ts): per client, all on by default.
        // 2026-12-01 (portalNotify.ts): per login, where each type goes (Text · Email · Slack; the portal always).
        if (sub === '/notify-prefs') { const r = await portalChannelPrefs(db, cfg, needAt(), pu, req.method ?? 'GET', req.method === 'POST' ? await readJson(req, 5_000) : {}, !!ov?.readOnly); json(res, r.status, r.body); return true; }
        // The period picker (2026-11-30, portalPeriods.ts): Home and the channel pages, the session's client only.
        if (req.method === 'GET' && sub === '/period') {
          if (pu.clientRec) portalSeen(pu.clientRec);
          const q = Object.fromEntries(['ch', 'p', 'y', 'q', 'y2', 'q2', 'from', 'to', 'from2', 'to2'].map((k) => [k, (url.searchParams.get(k) ?? '').slice(0, 10) || undefined]));
          const r = await portalPeriod(needAt(), deps.bisonStats ?? bisonStatsFrom(cfg, deps.fetchImpl), pu, q);
          json(res, r.status, r.body); return true;
        }
        if (req.method === 'GET') {
          // Every notification type is in the portal's list (Alex 2026-12-01: "plus in the portal always"): no prefs filter.
          if (pu.clientRec) portalSeen(pu.clientRec);
          // Round 2: the query (Leads filters and pages) and Xero (an invoice's public page, "View receipt") go with the read.
          const r = await portalRoute(needAt(), pu, sub, { meeting: cfg.portalMeetingUrl, training: cfg.portalTrainingUrl, contact: cfg.portalContactEmail, ...PORTAL_LINKS }, undefined, { query: url.searchParams, xero: portalXero, bisonLead: portalBisonLead });
          // The owner's session also carries the "View as client" picker (owner only; never in a client's answer).
          const body = ov && sub === '/session' && r.status === 200 ? { ...(r.body as object), viewer: { current: ov.current, own: ov.own, readOnly: ov.readOnly, clients: ov.clients } } : r.body;
          json(res, r.status, body); return true;
        }
        if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return true; }
        if (sub === '/account') {
          const r = await updateOwnAccount(db, pu, await readJson(req, 5_000));
          if (r.error) { json(res, r.status, { error: r.error }); return true; }
          // A new password ends every session, this one too: a fresh one is handed back.
          json(res, 200, { ok: true }, r.passwordChanged ? { 'set-cookie': await createSession(db, cfg, pu.id) } : {});
          return true;
        }
        const r = await portalWrite(needAt(), db, pu, sub, await readJson(req, 60_000));
        json(res, r.status, r.body);
        // A client's answer on a campaign: the pipeline reads it now (not on its 5-minute sweep); HQ pages reload.
        if (r.status < 300 && /^\/campaign\//.test(sub)) { publish(['campaign', 'needs']); await hqInstant(db, cfg, 'review'); }
        return true;
      }

      // Badges (live updates): the menu counts, read when a change arrives on a page that does not show them.
      if (p === '/hq/api/badges' && req.method === 'GET') {
        const a = needAt();
        // The shared 15-second copy (dropped on a decisions change): every job end asked Airtable again here (2026-11-29).
        const decisions = await cachedPendingDecisions(a);
        const piles = groupByPile(decisions, owner);
        const [needs, inbox] = await Promise.all([loadNeeds(db, a, user, { decisions, extras: needExtras(db, a, cfg) }), listInbox(a, {}).catch(() => null)]);
        const chat = await unreadCounts(db, user).catch(() => null);
        json(res, 200, { decisions: pilesFor(owner).filter((k) => k !== 'Replies').reduce((n, k) => n + (piles[k]?.length ?? 0), 0), needs: needCounts(needs.items).total, ...(inbox ? { inbox: inbox.counts.approve } : {}), ...(chat ? { chat: chat.total, chatByAgent: chat.byAgent } : {}) });
        return true;
      }
      // Stale page (Josh 2026-12-01): the open app asks which build the server serves now; a different one = "New version".
      if (p === '/hq/api/version' && req.method === 'GET') { json(res, 200, { commit: cfg.engineCommit ? cfg.engineCommit.slice(0, 7) : null, entry: webEntry(webDir) }); return true; }
      if (p === '/hq/api/me' && req.method === 'GET') { json(res, 200, { user: publicUser(user), google: googleOn(cfg), ...(owner ? { signups: await pendingCount(db) } : {}), ...(viewing ? { viewing: 'member' } : {}), ...(lock ? { moneyLock: lock } : {}) }); return true; }

      // ---- Phone notifications (2026-11-27): key, settings, devices, test, presence (push.ts pushRoute) ----
      if (p.startsWith('/hq/api/push/')) {
        const r = await pushRoute(db, cfg, pushSender, user, req.method ?? 'GET', p.slice('/hq/api/push'.length), write ? await readJson(req, 10_000) : {}, String(req.headers['user-agent'] ?? ''));
        json(res, r.status, r.body);
        return true;
      }

      // ---- Urgent phone calls (2026-11-29): owner only (urgentCalls.ts urgentRoute) ----
      if (p === '/hq/api/urgent' || p.startsWith('/hq/api/urgent/')) {
        const r = await urgentRoute(db, cfg, deps.urgent ?? {}, user, req.method ?? 'GET', p.slice('/hq/api/urgent'.length), write ? await readJson(req, 5_000) : {});
        json(res, r.status, r.body);
        return true;
      }

      // ---- Chat presence (Alex 2026-11-28): which chat each tab shows, so an answer you are looking at
      //      (or hearing on a call) is not pushed. In memory, 45 s (presence.ts). Owners and members. ----
      if (p === '/hq/api/presence' && req.method === 'POST') {
        if (user.role !== 'owner' && user.role !== 'member') { json(res, 403, { error: 'not for this login' }); return true; }
        const err = reportPresence(user.id, await readJson(req, 2_000));
        json(res, err ? 400 : 200, err ? { error: err } : { ok: true });
        return true;
      }

      // ---- Batch 1 (2026-11-27): Fix it = put an agent's suggestion on that agent's own task list ----
      if (p === '/hq/api/fix-it' && req.method === 'POST') {
        const r = await fixIt(db, user, await readJson(req, 10_000), { cfg });
        json(res, r.status, r.error ? { error: r.error } : { ok: true, task: r.task });
        return true;
      }

      // ---- Users (owner only, checked here: members get 403) ----
      if (p === '/hq/api/users' || p.startsWith('/hq/api/users/')) {
        if (!owner) { json(res, 403, { error: 'only the owner manages users' }); return true; }
        if (p === '/hq/api/users' && req.method === 'GET') {
          const out = await listUsers(db);
          // Client portal requests: the client Airtable Portal Users links the email to (a suggestion; the owner links).
          if (at) for (const u of out.users) if (u.portalRequest) u.suggest = (await identifyClient(at, u.email).catch(() => null))?.client ?? null;
          json(res, 200, out); return true;
        }
        if (p === '/hq/api/users/softr' && req.method === 'GET') { json(res, 200, await listSoftrUsers(db, needAt())); return true; }
        if (p === '/hq/api/users/portal-writes' && req.method === 'GET') { json(res, 200, { writes: await recentPortalWrites(db) }); return true; }
        const sm = p.match(/^\/hq\/api\/users\/softr\/(rec[A-Za-z0-9]{14})\/invite$/);
        if (sm && req.method === 'POST') { const r = await inviteSoftrUser(db, user, needAt(), sm[1], cfg.portalPublicUrl); json(res, r.status, r.error ? { error: r.error } : { ok: true, url: r.url, expires: r.expires }); return true; }
        const lm = p.match(/^\/hq\/api\/users\/(\d{1,9})\/(link|setup-link)$/);
        if (lm && req.method === 'POST') {
          const b = await readJson(req, 5_000);
          if (lm[2] === 'link') {
            const r = await linkPortalUser(db, user, Number(lm[1]), String(b.clientRec ?? ''), (rec) => resolvePortalClient(needAt(), rec));
            if (!r.linked) { json(res, r.status, { error: r.error }); return true; }
            // Airtable Portal Users keeps the campaign-review emails reaching this person (never a password field).
            const portalUsers = await upsertPortalUser(at, { email: r.linked.email, name: r.linked.name, clientRec: r.linked.client.id });
            json(res, 200, { ok: true, portalUsers });
            return true;
          }
          const r = await makeSetupLink(db, user, Number(lm[1]), cfg.portalPublicUrl); json(res, r.status, r.error ? { error: r.error } : { ok: true, url: r.url, expires: r.expires }); return true;
        }
        if (p === '/hq/api/users' && req.method === 'POST') {
          const r = await addUser(db, user, await readJson(req, 5_000), (rec) => resolvePortalClient(needAt(), rec));
          if (r.error || !r.id) { json(res, r.status, { error: r.error }); return true; }
          // A client login made here is added to Airtable Portal Users too (campaign-review emails), like a linked request.
          const c = (await db.query(`SELECT email, name, client_rec FROM hq_users WHERE id=$1 AND role='client'`, [r.id])).rows[0];
          const portalUsers = c ? await upsertPortalUser(at, { email: String(c.email), name: String(c.name ?? ''), clientRec: String(c.client_rec ?? '') }) : undefined;
          json(res, r.status, { ok: true, id: r.id, ...(portalUsers ? { portalUsers } : {}) }); return true;
        }
        const um = p.match(/^\/hq\/api\/users\/(\d{1,9})\/(approve|deny|role|disable|enable|password)$/);
        if (um && req.method === 'POST') { const r = await manageUser(db, user, Number(um[1]), um[2], await readJson(req, 5_000)); json(res, r.status, r.error ? { error: r.error } : { ok: true }); return true; }
        json(res, 404, { error: 'not found' }); return true;
      }

      if (p === '/hq/api/today' && req.method === 'GET') {
        needAt();
        void deployPageLook(db, cfg, user, { fetchImpl: deps.fetchImpl });
        // Within ~1.2 s: fresh parts, the last copy for slow ones, `pending` for none yet (todayView.ts).
        // Deploy needed is read on every request (never from a copy), owner only.
        const [t, deploy] = await Promise.all([todayView.get(user), owner ? deployView(db, cfg, user) : Promise.resolve(null)]);
        json(res, 200, { user: publicUser(user), ...t, ...(owner ? { deploy } : {}) });
        return true;
      }
      // Deploy needed (owner only): what is merged on main and not running yet, or null. Never the token.
      if (p === '/hq/api/deploy' && req.method === 'GET') {
        if (!owner) { json(res, 403, { error: 'owner only' }); return true; }
        void deployPageLook(db, cfg, user, { fetchImpl: deps.fetchImpl });
        json(res, 200, { deploy: await deployView(db, cfg, user) });
        return true;
      }

      if (p === '/hq/api/decisions' && req.method === 'GET') {
        // Open plan cards (approval 1 / 2) rebuilt from the stored plan, older ones too (Alex 2026-11-30: "tighten it up").
        const { livePlanCards } = await import('../agents/campaignPlan.js');
        // Request changes (2026-12-02): a card being revised is locked with its progress; one whose old card is closed
        // already (plan / copy) shows from its snapshot until the revised card replaces it.
        const cards = await withFeedback(db, await withRevisions(db, await livePlanCards(db, await pendingDecisions(needAt()), cfg)));
        // Talk about a card in chat (2026-11-30): "Agreed in chat: …" on the card, owner only.
        // Auto-approve (2026-11-30, owner only): the banner, the "Auto-approved" list (last 24 h) and, on a waiting card of an
        // agent with it on, the line saying why it still waits.
        const auto = owner ? await activeAutoApprove(db).catch(() => []) : [];
        const shown = owner ? (await withAgreed(db, cards)).map((c) => { const w = waitLine(c, auto); return w ? { ...c, autoHold: w } : c; }) : cards;
        const piles = groupByPile(shown, owner);
        // Reply cards are answered in the Inbox (Alex 2026-12-01: "redundant" in Decisions): one line instead.
        // The cards stay in Airtable: the Inbox's Send / Skip decides them (actOnThread → decide()).
        // ?replies=1 keeps them (a tool or check that needs the cards themselves).
        const replyCards = piles.Replies?.length ?? 0;
        const keepReplies = url.searchParams.get('replies') === '1';
        if (piles.Replies && !keepReplies) piles.Replies = [];
        const inboxWork = await inboxSoon(needAt(), 1_500).then((x) => (x ? memberInbox(x.rows) : null));
        const autoApproved = owner ? await autoApprovedSince(db, new Date(Date.now() - 86_400_000)).catch(() => []) : [];
        json(res, 200, { piles, order: pilesFor(owner).filter((x) => keepReplies || x !== 'Replies'), inbox: inboxWork ? { ...inboxWork, cards: replyCards } : { waiting: replyCards, followups: 0, oldest: '', cards: replyCards }, ...(owner ? { autoApprove: auto.map((a) => ({ ...a, banner: bannerText(a) })), autoApproved } : {}) });
        return true;
      }
      // Request changes (round 6): Alex's notes go back to the agent that made the card (decisionFeedback.ts).
      let m = p.match(/^\/hq\/api\/decisions\/(rec[A-Za-z0-9]{14})\/changes$/);
      if (m && req.method === 'POST') {
        const r = await requestChanges({ at: needAt(), db, cfg, user, owner }, m[1], await readJson(req, 20_000));
        json(res, r.status, r.error ? { error: r.error } : { ok: true, routed: r.routed, note: r.note, closed: r.closed, locked: !!r.locked, revision: r.revision ?? null, feedback: r.feedback });
        if (!r.error && ['plan', 'copy', 'email', 'settings'].includes(String(r.routed))) await hqInstant(db, cfg, 'campaign'); // the re-plan / rewrite starts now
        if (!r.error && r.locked) reviseSoon({ db, cfg, at: needAt() }); // the card's reviser starts now (cardRevise.ts)
        return true;
      }
      m = p.match(/^\/hq\/api\/decisions\/(rec[A-Za-z0-9]{14})$/);
      if (m && req.method === 'POST') {
        const b = await readJson(req);
        if (!['approve', 'reject', 'edited'].includes(b.verdict)) { json(res, 400, { error: 'verdict must be approve, edited or reject' }); return true; }
        // The same path auto-approve uses (autoApprove.ts approveCard): decide() + the "go do it" task for a card that runs nothing.
        const r = await approveCard({ db, cfg, at: needAt() }, m[1], b.verdict, user, { canSeeMoney: owner, editedText: typeof b.text === 'string' ? b.text : undefined, wiseLink: typeof b.wiseLink === 'string' ? b.wiseLink : undefined });
        const task = r.task;
        json(res, r.status, r.error ? { error: r.error, ...(r.placeholders ? { placeholders: r.placeholders } : {}) } : { ok: true, status: r.result, ...(task ? { task } : {}) });
        if (!r.error) await hqInstant(db, cfg, 'decision'); // the approved action starts now, not on the next poll
        if (!r.error) taskWaitsSoon(db, cfg, at ?? null); // the tasks waiting on this card move on now
        return true;
      }

      // Needs you: what the agents need from this person (one item per Decisions pile, Riley's manual fixes, sign-ups, asks).
      if (p === '/hq/api/needs' && req.method === 'GET') {
        // ?day=yesterday|today|tomorrow (default today): what got handled / what is due now / what comes back.
        // ?date=YYYY-MM-DD (2026-11-30, the day arrows): any day from 60 back to 60 ahead.
        const date = url.searchParams.get('date');
        const day = date ?? url.searchParams.get('day') ?? 'today';
        if (date !== null) {
          const off = isYmd(date) ? Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${nyDate(new Date())}T12:00:00Z`)) / 86_400_000) : NaN;
          if (!Number.isFinite(off) || off < -DAY_RANGE.back || off > DAY_RANGE.ahead) { json(res, 400, { error: `date must be YYYY-MM-DD, within ${DAY_RANGE.back} days back and ${DAY_RANGE.ahead} ahead` }); return true; }
        } else if (!isNeedDay(day)) { json(res, 400, { error: 'day must be yesterday, today or tomorrow' }); return true; }
        if (day === 'today' || day === nyDate(new Date())) void deployPageLook(db, cfg, user, { fetchImpl: deps.fetchImpl });
        json(res, 200, await loadNeedsDay(db, at, user, day, new Date(), needExtras(db, at, cfg)));
        return true;
      }
      m = p.match(/^\/hq\/api\/needs\/issue\/(rec[A-Za-z0-9]{14})\/snooze$/);
      if (m && req.method === 'POST') {
        if (!owner) { json(res, 404, { error: 'not found' }); return true; }
        const b = await readJson(req, 2_000);
        if (!isSnooze(b.until)) { json(res, 400, { error: 'until must be tomorrow or monday' }); return true; }
        json(res, 200, { ok: true, until: await quietItem(db, `issue:${m[1]}`, b.until, user.name) });
        return true;
      }
      if (p === '/hq/api/asks' && req.method === 'GET') {
        const all = owner && url.searchParams.get('all') === '1';
        json(res, 200, { asks: (await listAsks(db, { all })).filter((a) => askVisible(a, owner)) });
        return true;
      }
      m = p.match(/^\/hq\/api\/asks\/(\d{1,12})\/(done|snooze)$/);
      if (m && req.method === 'POST') {
        const a = await getAsk(db, Number(m[1]));
        if (!a || !askVisible(a, owner)) { json(res, 404, { error: 'not found' }); return true; }
        if (a.done) { json(res, 409, { error: 'already done' }); return true; }
        if (m[2] === 'done') { json(res, 200, { ok: await finishAsk(db, a.id, user.name) }); return true; }
        const b = await readJson(req, 2_000);
        if (!isSnooze(b.until)) { json(res, 400, { error: 'until must be tomorrow or monday' }); return true; }
        json(res, 200, { ok: true, until: await snoozeAsk(db, a.id, b.until) });
        return true;
      }

      // Tasks due (Alex 2026-11-30): the viewer's own open Airtable tasks (a block on Today and Needs you). Done / snooze write back.
      if (p === '/hq/api/my-tasks' && req.method === 'GET') { json(res, 200, await myTasks(needAt(), user, { refresh: url.searchParams.get('refresh') === '1' })); return true; }
      // Project tasks (Alex 2026-11-30: "Where did the project management tasks go?"): the viewer's Airtable PM tasks for
      // one day (?date=YYYY-MM-DD, default today), the section under the to-do on To-do and Today (projectTasks.ts).
      if (p === '/hq/api/project-tasks' && req.method === 'GET') {
        const date = url.searchParams.get('date') ?? undefined;
        if (date !== undefined && !isYmd(date)) { json(res, 400, { error: 'date must be YYYY-MM-DD' }); return true; }
        const { projectTasks } = await import('./projectTasks.js');
        json(res, 200, await projectTasks(needAt(), db, user, date));
        return true;
      }
      // done · snooze ({until: 'monday'} = next Monday, else tomorrow) · notmine (an agent alert: Done with a note, 2026-11-30).
      m = p.match(/^\/hq\/api\/my-tasks\/(rec[A-Za-z0-9]{14})\/(done|snooze|notmine)$/);
      if (m && req.method === 'POST') {
        const b = await readJson(req, 2_000).catch(() => ({} as Record<string, unknown>));
        const r = await actOnMyTask(needAt(), user, m[1], m[2], new Date(), { until: b?.until === 'monday' ? 'monday' : undefined });
        json(res, r.status, r.error ? { error: r.error } : { ok: true, ...(r.due ? { due: r.due } : {}) });
        if (!r.error) publish(['today', 'needs']);
        return true;
      }
      if (p === '/hq/api/tasks' && req.method === 'GET') { json(res, 200, await listTasks(needAt(), db)); return true; }
      if (p === '/hq/api/tasks' && req.method === 'POST') {
        const t = validNewTask(await readJson(req));
        if (typeof t === 'string') { json(res, 400, { error: t }); return true; }
        json(res, 200, { ok: true, id: await quickAdd(needAt(), t) });
        return true;
      }
      m = p.match(/^\/hq\/api\/tasks\/(rec[A-Za-z0-9]{14})\/(done|not-yet)$/);
      if (m && req.method === 'POST') {
        if (m[2] === 'not-yet') { await notYet(db, m[1]); json(res, 200, { ok: true }); return true; }
        const r = await markDone(needAt(), m[1]);
        json(res, r.status, r.error ? { error: r.error } : { ok: true });
        return true;
      }

      // Clients (Step 2): money is cut server-side for members.
      // Batch 2: ?window=10|30|60|120|all (EmailBison results); owner money from Xero + the P/L sheet.
      const financeDeps = moneyDeps;
      if (p === '/hq/api/clients' && req.method === 'GET') {
        json(res, 200, await listClients(needAt(), db, seesMoney, { all: url.searchParams.get('all') === '1', refresh: url.searchParams.get('refresh') === '1', window: parseWindow(url.searchParams.get('window')), finance: seesMoney ? financeDeps() : undefined }));
        return true;
      }
      // Round 4: results for a custom range (from / to, both days included). Not money: everyone reads.
      if (p === '/hq/api/clients/results' && req.method === 'GET') {
        json(res, 200, await customResults(needAt(), db, deps.bisonStats ?? bisonStatsFrom(cfg, deps.fetchImpl), url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '', url.searchParams.get('refresh') === '1'));
        return true;
      }
      // Finances → Personal (Plaid, read only): owner only. Members and "view as" get 403, nothing else.
      if (p === '/hq/api/finances/personal' || p.startsWith('/hq/api/finances/personal/')) {
        if (!owner) { json(res, 403, { error: 'only the owner sees money' }); return true; }
        const r = await personalRoute(db, cfg, plaidFor(cfg, deps.fetchImpl), user, req.method ?? 'GET', p.slice('/hq/api/finances/personal'.length), write ? await readJson(req, 5_000) : {}, url.searchParams.get('refresh') === '1');
        json(res, r.status, r.body);
        return true;
      }
      // Round 6: edit or add one P/L sheet expense line (personal or company). Owner only (money). Writes
      // only that line's label + monthly cells of the sheet the page reads; never Xero, Plaid or a bank.
      if (p === '/hq/api/finances/expenses' && req.method === 'POST') {
        if (!owner) { json(res, 403, { error: 'only the owner sees money' }); return true; }
        const sh = financeDeps().sheets as Partial<SheetsWriter> | undefined;
        if (!sh?.tab || !sh.writeRanges || !sh.batchUpdate || !sh.meta) { json(res, 503, { error: `The P/L sheet cannot be written from this server: edit it in the sheet (${PNL_SHEET_URL}).` }); return true; }
        const body = await readJson(req, 5_000);
        let r: Awaited<ReturnType<typeof writeExpense>>;
        try { r = await writeExpense(sh as SheetsWriter, body); } catch (e) {
          json(res, 502, { error: `The P/L sheet refused the change: ${String((e as Error).message ?? e).replace(/\s+/g, ' ').slice(0, 160)}. Nothing else was changed; edit it in the sheet (${PNL_SHEET_URL}).` });
          return true;
        }
        if (r.ok) {
          _resetFinanceCache();
          // The Activity Log is in Airtable, which members can open: no names or amounts there (money is owner-only).
          await logActivity(cfg, { event: `P/L sheet ${r.added ? 'line added' : 'line edited'} in HQ (${body?.block === 'personal' ? 'personal' : 'company'} expenses)`, type: 'Step done', agent: 'Alex',
            details: `By ${user.name} on Finances. Sheet row ${r.line?.row ?? '?'}. Names and amounts are kept out of this log (money is owner-only); see the P/L sheet.${r.warning ? ` ${r.warning}` : ''}` }, at);
        }
        const { status, ...rest } = r;
        json(res, status, rest);
        return true;
      }
      // A note on one expense line (2026-12-01, expenseNotes.ts): kept in HQ, never in the sheet or Xero. Owner only (money).
      if (p === '/hq/api/finances/expense-note' && req.method === 'POST') {
        if (!owner) { json(res, 403, { error: 'only the owner sees money' }); return true; }
        const { checkExpenseNote, saveExpenseNote } = await import('./expenseNotes.js');
        const c = checkExpenseNote(await readJson(req, 5_000));
        if ('error' in c) { json(res, 400, { error: c.error }); return true; }
        const saved = await saveExpenseNote(db, c.block, c.name, c.note, user.name);
        _resetFinanceCache();
        json(res, 200, { ok: true, note: saved.note });
        return true;
      }
      // Round 5: one open client invoice in detail (Xero, read only: one GET). Owner only.
      if (p.startsWith('/hq/api/finances/invoices/') && req.method === 'GET') {
        if (!owner) { json(res, 403, { error: 'only the owner sees money' }); return true; }
        const invoiceId = p.slice('/hq/api/finances/invoices/'.length);
        if (!XERO_ID.test(invoiceId)) { json(res, 400, { error: 'not a Xero invoice id' }); return true; }
        const x = financeDeps().xero;
        if (!x) { json(res, 503, { error: 'Xero is not connected on the server' }); return true; }
        const inv = await readInvoice(x, invoiceId);
        if (!inv) json(res, 404, { error: 'no such client invoice in Xero' }); else json(res, 200, inv);
        return true;
      }
      // Batch 2: agency numbers and money, owner only (members get 403, nothing else).
      // Round 4: profit per client and Finances (company + personal), owner only too.
      if ((p === '/hq/api/clients/numbers' || p === '/hq/api/clients/finance' || p === '/hq/api/clients/profit' || p === '/hq/api/finances') && req.method === 'GET') {
        if (!owner) { json(res, 403, { error: 'only the owner sees money' }); return true; }
        const per = url.searchParams.get('period') ?? 'this-month';
        const period = (per === 'custom' || (PERIODS as readonly string[]).includes(per) ? per : 'this-month') as Period | 'custom';
        const from = url.searchParams.get('from'); const to = url.searchParams.get('to');
        if (p.endsWith('/numbers')) json(res, 200, await clientNumbers(needAt(), db, period, financeDeps(), new Date(), { from, to }));
        else if (p.endsWith('/profit')) json(res, 200, await profitView(needAt(), db, cfg, financeDeps(), period, from ?? undefined, to ?? undefined));
        else if (p === '/hq/api/finances') json(res, 200, await companyFinances(needAt(), db, financeDeps(), url.searchParams.get('refresh') === '1'));
        else json(res, 200, await clientFinance(needAt(), db, financeDeps(), url.searchParams.get('refresh') === '1'));
        return true;
      }
      // Documents from the client (2026-11-30, clientDocs.ts): owner and members read them on the client's page.
      m = p.match(/^\/hq\/api\/clients\/(rec[A-Za-z0-9]{14})\/client-docs(?:\/([A-Za-z0-9_-]{12}))?$/);
      if (m && req.method === 'GET') {
        const main = at ? (await resolvePortalClient(at, m[1]).catch(() => null))?.id : undefined;
        const recs = [...new Set([m[1], main].filter((x): x is string => Boolean(x)))];
        if (m[2]) { if (!(await serveClientDoc(db, cfg, recs, m[2], res, SECURITY_HEADERS))) json(res, 404, { error: 'not found' }); return true; }
        json(res, 200, { docs: await listClientDocs(db, recs) }); return true;
      }
      // The client's Documents rows (2026-11-30, portalFiles.ts): the old Softr portal's case studies and proof, read in
      // place; owner and members read them on the client's page (internal rows marked).
      m = p.match(/^\/hq\/api\/clients\/(rec[A-Za-z0-9]{14})\/portal-docs$/);
      if (m && req.method === 'GET') {
        const docs = await (await import('./portalFiles.js')).staffDocuments(needAt(), m[1]);
        if (!docs) json(res, 404, { error: 'no such client' }); else json(res, 200, { docs });
        return true;
      }
      // Atlas's notes on this client (2026-12-01, clientNotes.ts): everyone reads (no money in Atlas's text); only the owner
      // edits. GET ?refresh=1 has Atlas re-read now (else at most once a day).
      m = p.match(/^\/hq\/api\/clients\/(rec[A-Za-z0-9]{14})\/notes$/);
      if (m) {
        const { clientNotes, editClientNotes } = await import('./clientNotes.js');
        if (req.method === 'GET') { const v = await clientNotes(needAt(), db, cfg.knowledgeDir, m[1], { refresh: url.searchParams.get('refresh') === '1' }); if (!v) json(res, 404, { error: 'no such client' }); else json(res, 200, { notes: v }); return true; }
        if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return true; }
        if (!owner) { json(res, 403, { error: 'only the owner edits the notes' }); return true; }
        const body = await readJson(req, 20_000);
        const v = await editClientNotes(needAt(), db, m[1], body?.text, user.name);
        if (!v) json(res, 404, { error: 'no such client' }); else { publish(['clients']); json(res, 200, { notes: v }); }
        return true;
      }
      // The client's KPI (2026-12-01): only the owner sets the promised meetings (the client record's own field) or a
      // hand-set interested-leads target (a client that answers its own replies).
      m = p.match(/^\/hq\/api\/clients\/(rec[A-Za-z0-9]{14})\/kpi$/);
      if (m && req.method === 'POST') {
        if (!owner) { json(res, 403, { error: 'only the owner changes the KPI' }); return true; }
        const { setClientKpi } = await import('./clientNotes.js');
        const body = await readJson(req, 5_000);
        const r = await setClientKpi(needAt(), db, m[1], body, user.name);
        if (r.ok) {
          await logActivity(cfg, { event: 'Client KPI changed in HQ', type: 'Step done', agent: 'Alex', details: `By ${user.name} on the client page: ${body?.meetings !== undefined ? `meetings KPI ${body.meetings === null || body.meetings === '' ? 'cleared' : body.meetings}` : ''}${body?.interestedTarget !== undefined ? ` interested target ${body.interestedTarget === null || body.interestedTarget === '' ? 'back to computed' : body.interestedTarget}` : ''}.`, clientRecordIds: [m[1]] }, at).catch(() => undefined);
          publish(['clients']);
        }
        const { status, ...rest } = r;
        json(res, status, rest);
        return true;
      }
      // New-client onboarding (Atlas, 2026-11-29): everyone reads the checklist (price: owner only); only the owner
      // starts it, sets the package or marks the call done. Nothing is bought here: buying is the Onboard card's ✅.
      // A client's notification settings (2026-11-30): owner and members read, only the owner changes.
      m = p.match(/^\/hq\/api\/clients\/(rec[A-Za-z0-9]{14})\/notify-prefs$/);
      if (m) { const r = await hqNotifyPrefs(db, cfg, at, user, m[1], req.method ?? 'GET', write ? await readJson(req, 5_000) : {}); json(res, r.status, r.body); return true; }
      m = p.match(/^\/hq\/api\/clients\/(rec[A-Za-z0-9]{14})\/onboarding$/);
      if (m) {
        const { onboardingAction, onboardingView } = await import('../agents/onboarding.js');
        if (req.method === 'GET') { json(res, 200, { onboarding: await onboardingView(db, [m[1]], seesMoney) }); return true; }
        if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return true; }
        if (!owner) { json(res, 403, { error: 'only the owner changes onboarding' }); return true; }
        const r = await onboardingAction(db, cfg, m[1], await readJson(req, 5_000), user.name);
        json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message });
        return true;
      }
      m = p.match(/^\/hq\/api\/clients\/(rec[A-Za-z0-9]{14})$/);
      if (m && req.method === 'GET') {
        const d = await clientDetail(needAt(), db, m[1], seesMoney, { finance: seesMoney ? financeDeps() : undefined, window: parseWindow(url.searchParams.get('window')) });
        if (!d) json(res, 404, { error: 'no such client' }); else json(res, 200, d);
        return true;
      }

      // Inbox (Step 3): every reply thread; Send / Send edited / Skip press the same buttons as the Decisions reply card.
      if (p === '/hq/api/inbox' && req.method === 'GET') {
        const sp = url.searchParams;
        const [list, lastManualSend] = await Promise.all([listInbox(needAt(), { tab: sp.get('tab') ?? undefined, client: sp.get('client') ?? undefined, page: Number(sp.get('page')) || 1, q: sp.get('q') ?? undefined, refresh: sp.get('refresh') === '1', when: sp.get('when') ?? undefined, nodraft: sp.get('nodraft') === '1' }, db), lastOutsideSend(db)]);
        json(res, 200, { ...list, lastManualSend });
        return true;
      }
      // What a member can act on per client (2026-12-01, Josh's view of Clients): replies waiting, oldest wait, follow-ups due.
      if (p === '/hq/api/inbox/by-client' && req.method === 'GET') {
        const src = await cachedInbox(needAt(), url.searchParams.get('refresh') === '1');
        json(res, 200, { clients: inboxByClient(await withEchoNotes(db, src.rows)), readAt: src.readAt });
        return true;
      }
      // Inbox → Stats (Alex 2026-11-30): reply numbers for 7 / 30 / 90 days, all clients or one. Read only; owner and members.
      // 2026-11-30: computed every 5 minutes in the background (statsWarm.ts); the page reads that copy. Refresh (or no
      // copy yet) waits for one run.
      if (p === '/hq/api/inbox/stats' && req.method === 'GET') {
        const sp = url.searchParams;
        const period = parsePeriod(sp.get('period')), client = parseClient(sp.get('client'));
        const refresh = sp.get('refresh') === '1';
        let snap = refresh ? null : await readSnapshot<InboxStats>(db, snapKey('stats', period, client));
        if (!snap) { await warmStats(statsDeps(), { refresh, emails: false }); snap = await readSnapshot<InboxStats>(db, snapKey('stats', period, client)); }
        json(res, 200, snap ?? await inboxStats(needAt(), db, { period: String(period), client, refresh }));
        return true;
      }
      // Emails sent per interested lead / per meeting (EmailBison stats for the same days, read only): its own call, it is slower.
      if (p === '/hq/api/inbox/stats/emails' && req.method === 'GET') {
        const sp = url.searchParams;
        const period = parsePeriod(sp.get('period')), client = parseClient(sp.get('client'));
        const refresh = sp.get('refresh') === '1';
        let snap = refresh ? null : await readSnapshot<EmailsPer>(db, snapKey('emails', period, client));
        if (!snap) { await warmStats(statsDeps(), { refresh, emails: true }); snap = await readSnapshot<EmailsPer>(db, snapKey('emails', period, client)); }
        json(res, 200, snap ?? await inboxEmailsPer(needAt(), db, deps.bisonStats ?? bisonStatsFrom(cfg, deps.fetchImpl), { period: String(period), client, refresh }));
        return true;
      }
      // Inbox redevelopment (2026-11-28): the VA queue, one conversation at a time, biggest first. Read only.
      if (p === '/hq/api/inbox/queue' && req.method === 'GET') {
        const [queue, lastManualSend] = await Promise.all([inboxQueue(needAt(), db, { client: url.searchParams.get('client') ?? undefined, refresh: url.searchParams.get('refresh') === '1' }), lastOutsideSend(db)]);
        json(res, 200, { ...queue, lastManualSend });
        return true;
      }
      // Inbox round (2026-11-28): old drafts with a booking link (read only) + "Have Echo redo it", and Echo live.
      if (p === '/hq/api/inbox/link-drafts' && req.method === 'GET') {
        json(res, 200, await linkDraftsReport(needAt(), db, { client: url.searchParams.get('client') ?? undefined, refresh: url.searchParams.get('refresh') === '1' }));
        return true;
      }
      if (p === '/hq/api/inbox/redo' && req.method === 'POST') {
        const b = await readJson(req, 20_000);
        const r = await redoLinkDrafts(needAt(), db, cfg, user, b);
        json(res, r.status, 'error' in r ? { error: r.error } : { ok: true, queued: r.queued, skipped: r.skipped });
        return true;
      }
      // "No lost conversations" (2026-11-28): replies recovered today, the unmatched list, the last reply check.
      if (p === '/hq/api/inbox/reconcile' && req.method === 'GET') {
        json(res, 200, await reconcileView(db, cfg));
        return true;
      }
      if (p === '/hq/api/inbox/live' && req.method === 'GET') {
        json(res, 200, await echoLive(needAt(), db));
        return true;
      }
      m = p.match(/^\/hq\/api\/inbox\/(rec[A-Za-z0-9]{14})$/);
      if (m && req.method === 'GET') {
        const t = await threadDetail(needAt(), m[1]);
        if (!t) { json(res, 404, { error: 'no such thread' }); return true; }
        // Echo's run log and failed tries on this reply ("Echo couldn't draft: …").
        [t.row] = await withEchoNotes(db, [t.row]);
        // Inbox redevelopment: who sent what, every draft version, the approval trail, the settings that applied.
        const [extra, copies] = await Promise.all([threadExtras({ at: needAt(), db, cfg }, t, user), defaultCopies(needAt(), t.row.wsRec, t.row.intent)]);
        json(res, 200, { ...t, ...extra, copies });
        return true;
      }
      if (m && req.method === 'POST') {
        const b = await readJson(req, 50_000);
        if (!['approve', 'reject', 'edited'].includes(b.verdict)) { json(res, 400, { error: 'verdict must be approve, edited or reject' }); return true; }
        const r = await actOnThread(needAt(), m[1], b.verdict, user.name, owner, typeof b.text === 'string' ? b.text : undefined, { cc: b.cc, bcc: b.bcc });
        // Who pressed what goes in the draft history before the answer (the thread page reads it next).
        if (!r.error) await recordDraftEvent(db, { rec: m[1], kind: b.verdict === 'reject' ? 'skipped' : r.result === 'Approved (edited)' ? 'edit_sent' : 'sent', by: user.name, role: user.role, text: r.sent ?? '' });
        // Echo learns from the edit (round 9): its draft as it stood → what went out, for this client's next drafts.
        if (!r.error && r.result === 'Approved (edited)') await recordLesson(db, { wsRec: r.wsRec ?? '', rec: m[1], kind: 'edit', echoDraft: r.draft, finalText: r.sent, by: user.name });
        json(res, r.status, r.error ? { error: r.error, ...(r.placeholders ? { placeholders: r.placeholders } : {}) } : { ok: true, status: r.result });
        if (!r.error) await hqInstant(db, cfg, 'decision');
        return true;
      }
      // "Ask Echo to rewrite" (Inbox redevelopment): one Echo redraft of this draft with the person's change. Nothing is sent.
      m = p.match(/^\/hq\/api\/inbox\/(rec[A-Za-z0-9]{14})\/rewrite$/);
      if (m && req.method === 'POST') {
        const r = await askRewrite(needAt(), db, cfg, user, m[1], await readJson(req, 5_000));
        json(res, r.status, r.error ? { error: r.error } : { ok: true, jobId: r.jobId, dryRun: r.dryRun, ask: r.ask });
        return true;
      }
      // Round 2 deliverability (Alex 2026-11-27): bulk limits preview; round 3: Buy (purchase request) and inbox cost. Owner only.
      if (p === '/hq/api/deliverability/limits/preview' || p === '/hq/api/deliverability/buy' || p === '/hq/api/deliverability/costs') {
        if (!owner) { json(res, 403, { error: 'only the owner can do this' }); return true; }
        if (p === '/hq/api/deliverability/costs') {
          if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return true; }
          const dm = buildDeliverability(await cachedDeliv(needAt(), db, url.searchParams.get('refresh') === '1'), cfg);
          json(res, 200, { costs: inboxCosts(dm, (url.searchParams.get('client') ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80) || undefined), cheap: dm.cheap, readAt: dm.readAt });
          return true;
        }
        if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return true; }
        const b = await readJson(req, 60_000);
        const r = p.endsWith('/preview') ? await previewLimitChange(needAt(), db, cfg, b) : await buyAction(needAt(), db, cfg, b, user.name);
        json(res, r.status, r.body);
        return true;
      }
      // ---- Batch 3: Campaigns + Deliverability (lead lists, limits, ramp, bounces, verification) ----
      if (p === '/hq/api/campaigns/lists' && req.method === 'GET') {
        json(res, 200, await listLeadLists(needAt(), db, { client: url.searchParams.get('client') ?? undefined, refresh: url.searchParams.get('refresh') === '1', tests: url.searchParams.get('tests') === '1', old: url.searchParams.get('old') === '1' }));
        return true;
      }
      // Round 2 campaigns (2026-11-27): the Campaign Center + Lead List Center buttons, the sending
      // accounts box, new campaigns (plans) and the copy. Reads for everyone; every press is owner only,
      // needs confirm: true, and writes only what the Airtable button writes (centerActions.ts).
      if (p.startsWith('/hq/api/campaigns/')) {
        // "Get phone numbers" preview (2026-11-30, leadlist/phones.ts): free; how many people and the most it can cost.
        const pm = p.match(/^\/hq\/api\/campaigns\/lists\/(rec[A-Za-z0-9]{14})\/phones$/);
        if (pm && req.method === 'GET') {
          const { phonePreview } = await import('../leadlist/phones.js');
          const { createSheetsClient } = await import('../providers/google.js');
          const sheets = deps.sheets ?? createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl });
          const r = await phonePreview(db, sheets, pm[1], cfg.leadMagicMobileCredits, { on: !!cfg.serperApiKey, costPerSearch: cfg.serperCostPerSearch });
          json(res, 'error' in r ? 409 : 200, r);
          return true;
        }
        // Center parity (2026-11-28): the rest of the two Airtable screens (centerParity.ts).
        const rp = await parityRoutes(p, req, needAt, db, cfg, user, owner, deps.fetchImpl);
        if (rp) { json(res, rp.status, rp.body); if (write && rp.status < 300) await hqInstant(db, cfg, 'campaign'); return true; }
        const r2 = await round2Campaigns(p, req, url, needAt, db, cfg, user, owner);
        if (r2) { json(res, r2.status, r2.body); if (write && r2.status < 300) await hqInstant(db, cfg, 'campaign'); return true; }
      }
      m = p.match(/^\/hq\/api\/deliverability\/(bounces|verification|limits)$/);
      if (m && req.method === 'GET') {
        if (m[1] === 'bounces') json(res, 200, await bouncesView(needAt(), url.searchParams));
        else if (m[1] === 'verification') json(res, 200, await verificationView(needAt(), db, url.searchParams));
        else json(res, 200, { ...(await limitsView(needAt(), db, cfg, url.searchParams)), canEdit: owner });
        return true;
      }
      if (p === '/hq/api/deliverability/limits' && req.method === 'POST') {
        // A live write to EmailBison: owner only, confirm: true, dry run unless inbox.limits is in LIVE_STAGES.
        if (!owner) { json(res, 403, { error: 'only the owner changes inbox limits' }); return true; }
        const r = await requestLimitChange(needAt(), db, cfg, await readJson(req, 60_000), user.name);
        json(res, r.status, r.body);
        return true;
      }

      // Campaigns (Step 3): read only. Needs action first; campaign page, Activity log. No money in it.
      if (p === '/hq/api/campaigns' && req.method === 'GET') {
        // The inbox index and the campaigns source are read side by side (2026-11-29: one after the other before).
        const refresh = url.searchParams.get('refresh') === '1';
        // Never waits on Airtable while HQ keeps the copies warm (warm.ts, 2026-11-30): campaignsForPage, inboxIndex.
        const [inboxes] = await Promise.all([inboxIndex(needAt(), db, cfg), campaignsForPage(needAt(), db, refresh).catch(() => null)]);
        json(res, 200, await listCampaigns(needAt(), db, { client: url.searchParams.get('client') ?? undefined, refresh, inboxes, how: howOfRows }));
        return true;
      }
      m = p.match(/^\/hq\/api\/campaigns\/(rec[A-Za-z0-9]{14})$/);
      if (m && req.method === 'GET') {
        const d = await campaignDetail(needAt(), db, m[1], owner, await senderIndex(needAt(), db, cfg));
        if (!d) json(res, 404, { error: 'no such campaign' }); else json(res, 200, d);
        return true;
      }
      // AI replier settings check (2026-11-28): every active client, or one; read only. "Have Atlas draft them": owner only.
      if (p === '/hq/api/clients/replier/check' && req.method === 'GET') { json(res, 200, await replierCheckAll(needAt())); return true; }
      m = p.match(/^\/hq\/api\/clients\/(rec[A-Za-z0-9]{14})\/replier\/(check|draft)$/);
      if (m) {
        if (m[2] === 'check' && req.method === 'GET') {
          const c = await replierCheck(needAt(), m[1]);
          if (!c) { json(res, 404, { error: 'no such client' }); return true; }
          const l = await loadReplier(needAt(), m[1]);
          json(res, 200, { ...c, setup: l ? await setupState(db, l.group.map((w) => w.id)) : null });
          return true;
        }
        if (m[2] === 'draft' && req.method === 'POST') {
          if (!owner) { json(res, 403, { error: 'only the owner asks Atlas to set up the AI replier' }); return true; }
          const l = await loadReplier(needAt(), m[1]);
          if (!l) { json(res, 404, { error: 'no such client' }); return true; }
          const r = await requestDraft(db, cfg, (l.row ? String(l.row.fields[REPLIER_FIELDS.wsRec] ?? '') : '') || l.group[0].id, l.group.map((w) => w.id), user.name);
          json(res, r.status, r.error ? { error: r.error } : { ok: true, jobId: r.jobId, message: r.message });
          return true;
        }
        json(res, 405, { error: 'method not allowed' }); return true;
      }
      // Client hub → AI replier: the owner and members (Josh, the inbox manager: Alex 2026-11-30) read and save;
      // only the owner asks for a calendar link (checked here). Clients never reach HQ routes.
      m = p.match(/^\/hq\/api\/clients\/(rec[A-Za-z0-9]{14})\/(replier|calendar-invite)$/);
      if (m) {
        const ctx = { db, cfg, at: needAt(), fetchImpl: deps.fetchImpl };
        if (m[2] === 'replier' && req.method === 'GET') {
          const d = await replierDetail(ctx, m[1], owner);
          if (!d) json(res, 404, { error: 'no such client' }); else json(res, 200, d);
          return true;
        }
        if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return true; }
        const team = owner || user.role === 'member';
        if (m[2] === 'replier' ? !team : !owner) { json(res, 403, { error: m[2] === 'replier' ? 'only the team changes the AI replier' : 'only the owner asks for a calendar link' }); return true; }
        const b = await readJson(req, 60_000);
        const r = m[2] === 'replier' ? await saveReplier(ctx, m[1], user.name, b.values, b.extras) : await calendarInvite(ctx, m[1], user.name, b);
        const { status, error, ...rest } = r as { status: number; error?: string };
        json(res, status, error ? { error } : { ok: true, ...rest });
        return true;
      }

      // Deliverability: inboxes and domains, read only (sick first; tabs: inboxes, placement, domains).
      m = p.match(/^\/hq\/api\/deliverability(?:\/(inboxes|placement|domains))?$/);
      if (m && req.method === 'GET') { json(res, 200, await deliverabilityView(needAt(), db, cfg, m[1] ?? 'attention', url.searchParams, owner)); return true; }

      // Content (Step 3, 2026-11-26): owner only (content is Alex-only; members get 403). Round 5 (2026-11-28): every
      // Content Center button (run), Distribution (draft approve / schedule) and the posted stats. Writes need the
      // same-origin check above; nothing posts.
      if (p === '/hq/api/content' || p.startsWith('/hq/api/content/')) {
        if (!owner) { json(res, 403, { error: 'only the owner sees content' }); return true; }
        if (p === '/hq/api/content' && req.method === 'GET') { json(res, 200, await contentView(needAt(), db, cfg.airtableBaseId, { refresh: url.searchParams.get('refresh') === '1', history: url.searchParams.get('history') === '1' })); return true; }
        // Parity (2026-11-28): the Content Center's settings panel, "+ Add content idea", and on a video: "Content for",
        // the two dates, the YouTube boxes and the trash button (contentCenter.ts, each the Content Center's way).
        const ccDeps = () => ({ at: needAt(), db, by: user.name });
        if (p === '/hq/api/content/settings' && req.method === 'GET') { json(res, 200, await contentSettings(needAt())); return true; }
        if (p === '/hq/api/content/settings' && req.method === 'POST') {
          const r = await saveContentSettings(ccDeps(), await readJson(req, 5_000));
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message }); return true;
        }
        if (p === '/hq/api/content/ideas' && req.method === 'POST') {
          const r = await addIdea(ccDeps(), await readJson(req, 12_000));
          json(res, r.status, r.error ? { error: r.error } : { ok: true, id: r.id, message: r.message }); return true;
        }
        const pm = p.match(/^\/hq\/api\/content\/items\/(rec[A-Za-z0-9]{14})\/(channel|dates|youtube|delete)$/);
        if (pm && req.method === 'POST') {
          const b = await readJson(req, 30_000);
          const fn = { channel: setChannel, dates: setDate, youtube: saveYoutube, delete: deleteItem }[pm[2] as 'channel' | 'dates' | 'youtube' | 'delete'];
          const r = await fn(ccDeps(), pm[1], b);
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message }); return true;
        }
        // Alex 2026-12-05: his two channels' posts with views, and the most viewed videos in the space (public feeds, kept 1 hour).
        if (p === '/hq/api/content/performance' && req.method === 'GET') { json(res, 200, await readPerformance({ baseUrl: cfg.sourceFeedsBaseUrl, refresh: url.searchParams.get('refresh') === '1' })); return true; }
        if (p === '/hq/api/content/summary' && req.method === 'GET') { json(res, 200, await contentSummary(needAt(), db, cfg.airtableBaseId)); return true; }
        const cm = p.match(/^\/hq\/api\/content\/ideas\/(rec[A-Za-z0-9]{14})$/);
        if (cm && req.method === 'POST') {
          const b = await readJson(req, 2_000);
          if (!['approve', 'reject'].includes(b.verdict)) { json(res, 400, { error: 'verdict must be approve or reject' }); return true; }
          const r = await decideIdea(needAt(), db, cm[1], b.verdict, user.name);
          // Alex 2026-12-09: approving a Main (Alex Woung) idea starts Sienna's script right away. Raw videos get no
          // script unless Alex presses Generate script himself.
          let scriptStarted = false;
          if (!r.error && b.verdict === 'approve' && r.result?.channel === 'Alex Woung') {
            scriptStarted = await scriptJob(db, cfg, cm[1]).then(() => true, () => false);
          }
          json(res, r.status, r.error ? { error: r.error } : { ok: true, ...r.result, scriptStarted });
          return true;
        }
        const runDeps = () => ({ at: needAt(), db, cfg, fetchImpl: deps.fetchImpl, by: user.name, startScript: (vid: string, regenerate?: boolean) => scriptJob(db, cfg, vid, regenerate),
          // Content Center in the engine (2026-12-07): CONTENT_ENGINE=on → Frame.io / OpusClip buttons queue engine jobs.
          engine: contentEngineOn(cfg) ? { start: (kind: ContentJob, vid: string, input?: Record<string, unknown>) => startContentJob(db, kind, vid, input ?? {}, `HQ ${user.name}`), active: (vid: string) => contentJobActive(db, vid) } : undefined });
        const im = p.match(/^\/hq\/api\/content\/items\/(rec[A-Za-z0-9]{14})(?:\/(run|posted|post-all|video-review|gamma|resource))?$/);
        if (im && !im[2] && req.method === 'GET') {
          // Parity (contentItemFull: the Content Center panel's extras) + the final review (clips + full video) and the Gamma box (2026-11-28).
          // The three reads run side by side (2026-12-09: one after another took a few seconds before the page filled in).
          const [r, autopilot, review] = await Promise.all([
            contentItemFull(needAt(), db, im[1], user.name),
            // Content autopilot box (2026-12-09): what Sienna did on her own and what she does next.
            contentEngineOn(cfg) ? autopilotView(needAt(), db, cfg, im[1]).catch(() => null) : Promise.resolve(null),
            contentReviewDetail(needAt(), im[1], cfg.contentReviewSecret, contentEngineOn(cfg)).catch(() => ({})),
          ]);
          if (!('item' in r)) { json(res, r.status, { error: r.error }); return true; }
          json(res, r.status, { ...r.item, ...review, ...(autopilot ? { autopilot } : {}) });
          return true;
        }
        // Sienna's list for a "Request changes" note (the Fix it path: a task only, nothing sent).
        const askSienna = async (x?: { title: string; detail: string }, id = '', how: 'changes' | 'fixit' = 'changes') => { if (x) await fixIt(db, user, { agent: 'Sienna', title: x.title, detail: x.detail, link: id ? `content/items/${id}` : '' }, { cfg, how }); };
        if (im && im[2] === 'resource' && req.method === 'GET') { const r = await contentResource(needAt(), im[1]); json(res, r.status, r.error ? { error: r.error } : r.doc); return true; }
        if (im && im[2] === 'gamma' && req.method === 'POST') {
          const r = await saveGammaLink(runDeps(), im[1], (await readJson(req, 2_000)).url);
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message });
          return true;
        }
        if (im && im[2] === 'video-review' && req.method === 'POST') {
          const b = await readJson(req, 5_000);
          if (!['approve', 'changes'].includes(b.verdict)) { json(res, 400, { error: 'verdict must be approve or changes' }); return true; }
          const r = await reviewVideo(runDeps(), im[1], b.verdict, b.note);
          if (!r.error) await askSienna(r.askSienna, im[1]);
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message });
          return true;
        }
        const km = p.match(/^\/hq\/api\/content\/clips\/(rec[A-Za-z0-9]{14})\/review$/);
        if (km && req.method === 'POST') {
          const b = await readJson(req, 5_000);
          if (!['refresh', 'approve', 'changes'].includes(b.action)) { json(res, 400, { error: 'action must be refresh, approve or changes' }); return true; }
          const r = await reviewClip(runDeps(), km[1], b.action, { finalClipId: b.finalClipId, note: b.note });
          if (!r.error) await askSienna(r.askSienna, typeof b.videoId === 'string' && /^rec[A-Za-z0-9]{14}$/.test(b.videoId) ? b.videoId : '');
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message });
          return true;
        }
        if (im && im[2] === 'run' && req.method === 'POST') {
          const b = await readJson(req, 5_000);
          if (!isRunKey(b.action)) { json(res, 400, { error: 'unknown action' }); return true; }
          const r = await runContentAction(runDeps(), im[1], b.action, b);
          if (!r.error) await askSienna(r.askSienna, im[1], 'fixit');
          if (!r.error && r.startEditor) await startEditor(db, cfg, { id: im[1], title: r.startEditor.title }, user.name);
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message });
          return true;
        }
        // "Approve & post everywhere" (Alex 2026-12-06): owner only, it posts in Alex's name.
        if (im && im[2] === 'post-all' && req.method === 'POST') {
          if (!owner) { json(res, 403, { error: 'only Alex can post' }); return true; }
          const r = await postEverywhere(runDeps(), im[1]);
          // Story sequences (Alex 2026-12-06): approving a main video's posts also makes its stories, once.
          // Raw videos, videos that have them already, or no publish date: skipped quietly.
          let stories = '';
          if (r.status === 200) {
            const st = await makeStories(runDeps(), im[1], { auto: true }).catch((e) => ({ status: 500, error: String((e as Error).message ?? e) } as { status: number; error?: string; message?: string }));
            if (st.status === 200 && st.message) stories = st.message;
            else if (st.status !== 409 || /publish date|script, transcript/.test(st.error ?? '')) stories = st.error ? `Story sequences not made: ${st.error}` : '';
          }
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message, results: r.results, stories });
          return true;
        }
        // Instagram Story sequences (2026-12-06): list (anyone who sees content), make (owner).
        const sm = p.match(/^\/hq\/api\/content\/items\/(rec[A-Za-z0-9]{14})\/stories$/);
        if (sm && req.method === 'GET') { json(res, 200, { stories: await storiesOf(needAt(), sm[1]) }); return true; }
        if (sm && req.method === 'POST') {
          if (!owner) { json(res, 403, { error: 'only Alex can make story sequences' }); return true; }
          const r = await makeStories(runDeps(), sm[1]);
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message, created: r.created });
          return true;
        }
        const qm = p.match(/^\/hq\/api\/content\/stories\/(rec[A-Za-z0-9]{14})$/);
        if (qm && req.method === 'POST') {
          if (!owner) { json(res, 403, { error: 'only Alex can approve stories' }); return true; }
          const b = await readJson(req, 5_000);
          if (!['approve', 'changes', 'posted', 'rewrite'].includes(b.verdict)) { json(res, 400, { error: 'verdict must be approve, changes, posted or rewrite' }); return true; }
          const r = await decideStory(runDeps(), qm[1], b.verdict as StoryVerdict, String(b.note ?? ''));
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message });
          return true;
        }
        if (im && im[2] === 'posted' && req.method === 'POST') {
          const r = await recordPost(runDeps(), im[1], await readJson(req, 5_000));
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message });
          return true;
        }
        const dm = p.match(/^\/hq\/api\/content\/drafts\/(rec[A-Za-z0-9]{14})(?:\/schedule)?$/);
        const scheduling = !!dm && p.endsWith('/schedule');
        if (dm && req.method === 'POST') {
          const b = await readJson(req, 2_000);
          if (!scheduling && !['approve', 'changes'].includes(b.verdict)) { json(res, 400, { error: 'verdict must be approve or changes' }); return true; }
          const r = scheduling ? await scheduleDraft(runDeps(), dm[1], String(b.at ?? '')) : await decideDraft(runDeps(), dm[1], b.verdict);
          json(res, r.status, r.error ? { error: r.error } : { ok: true, message: r.message });
          return true;
        }
        json(res, 404, { error: 'not found' }); return true;
      }

      // Round 3 sales + agent conversations
      if (['/hq/api/sales/numbers', '/hq/api/sales/close', '/hq/api/sales/pricing', '/hq/api/sales/calendar-invite'].includes(p)) {
        if (!owner) { json(res, 403, { error: 'only the owner sees sales (money)' }); return true; }
        const now = Date.now(); const today = nyDay(now);
        const q = (k: string) => url.searchParams.get(k) ?? '';
        if ((p === '/hq/api/sales/numbers' || p === '/hq/api/sales/close') && req.method === 'GET') {
          const pick = resolvePeriod(q('period') || (p === '/hq/api/sales/close' ? 'last30' : 'month'), today, q('from'), q('to'));
          if ('error' in pick) { json(res, 400, { error: pick.error }); return true; }
          if (p === '/hq/api/sales/numbers') {
            const { deals } = await allDeals(needAt(), db, q('refresh') === '1', now, { xero: sales.xero });
            json(res, 200, numbersView(deals, pick, owner, today));
            return true;
          }
          if (!sales.close) { json(res, 200, { period: pick, connected: false, ok: false, error: '', readAt: '', truncated: false, pipeline: null, funnel: null }); return true; }
          try {
            const data = await readCloseRange(sales.close, pick, q('refresh') === '1', now);
            json(res, 200, { period: pick, connected: true, ok: true, error: '', readAt: data.readAt, truncated: data.truncated, pipeline: closePipeline(data, pick), funnel: closeFunnel(data, pick) });
          } catch (e) {
            json(res, 200, { period: pick, connected: true, ok: false, error: String((e as Error).message ?? e).slice(0, 200), readAt: '', truncated: false, pipeline: null, funnel: null });
          }
          return true;
        }
        if (p === '/hq/api/sales/pricing' && (req.method === 'GET' || req.method === 'POST')) {
          // Round 9: the calculator is HQ's own (no sheet); the averages come from the engine's data, else fixed defaults.
          const b = req.method === 'POST' ? await readJson(req, 20_000) : {};
          const { deals } = await allDeals(needAt(), db, false, now, { xero: sales.xero });
          json(res, 200, await calculatorView({ at: needAt(), db, deals, today, prices: cfg.claudePrices, body:{ inputs: b.inputs ?? {}, averages: b.averages ?? {} } }));
          return true;
        }
        if (p === '/hq/api/sales/calendar-invite' && req.method === 'POST') {
          // Dulcy's own calendar: the same one-time connect link as client → AI replier → "Get calendar link" (never emails anyone).
          const b = await readJson(req, 2_000);
          const r = await calendarInvite({ db, cfg, at: needAt(), fetchImpl: deps.fetchImpl }, DULCY_WS, user.name, { provider: String(b.provider ?? 'calendly'), email: b.email });
          const { status, error, ...rest } = r;
          json(res, status, error ? { error } : { ok: true, ...rest });
          return true;
        }
        json(res, 405, { error: 'method not allowed' }); return true;
      }
      if (p === '/hq/api/team/conversations' && req.method === 'GET') {
        const a = url.searchParams.get('agent') ? agentByName(url.searchParams.get('agent')!) : null;
        if (url.searchParams.get('agent') && (!a || !canTalkTo(user, a))) { json(res, 404, { error: 'no such agent' }); return true; }
        json(res, 200, { conversations: await agentConversations(db, user, { agent: a, limit: limitParam(url.searchParams.get('limit'), 80, 200) }) });
        return true;
      }
      // A hand-off thread (2026-12-01: one conversation per pair of agents and topic).
      m = p.match(/^\/hq\/api\/team\/conversations\/thread-([A-Za-z0-9_-]{12})$/);
      if (m && req.method === 'GET') {
        const x = await agentConversation(db, user, `thread-${m[1]}`);
        if (!x) json(res, 404, { error: 'not found' }); else json(res, 200, x);
        return true;
      }
      m = p.match(/^\/hq\/api\/team\/conversations\/(ask|handoff|pass)-(\d{1,12})$/);
      if (m && req.method === 'GET') {
        const x = await agentConversation(db, user, `${m[1]}-${m[2]}`);
        if (!x) json(res, 404, { error: 'not found' }); else json(res, 200, x);
        return true;
      }
      // ---- end Round 3 ----

      // Sales (Dulcy's own deals): owner only (money), checked here so members get 403.
      if (p === '/hq/api/sales' || p.startsWith('/hq/api/sales/')) {
        if (!owner) { json(res, 403, { error: 'only the owner sees sales (money)' }); return true; }
        const extras = { xero: sales.xero };
        // ---- Batch 4a: insights, capacity setting, contract draft (the only writes: Postgres, and one Contracts row on "Create") ----
        if (p === '/hq/api/sales/insights' && req.method === 'GET') {
          const now = Date.now();
          const { deals } = await allDeals(needAt(), db, url.searchParams.get('refresh') === '1', now, extras);
          json(res, 200, await insightsView(deals, db, sales, owner, { now, refresh: url.searchParams.get('refresh') === '1' }));
          return true;
        }
        // Round 5: goals vs actuals and Cole's take (reads only; Cole's words cached for the day).
        if (p === '/hq/api/sales/goals' && req.method === 'GET') {
          const now = Date.now(); const refresh = url.searchParams.get('refresh') === '1';
          const [{ deals }, rows] = await Promise.all([allDeals(needAt(), db, refresh, now, extras), readGoalRows(needAt(), refresh, now).catch(() => null)]);
          const [view, wonSync] = await Promise.all([salesGoalsView(db, takeModel, rows, deals, nyDay(now), owner), wonSyncView(db, cfg, nyDay(now).slice(0, 7)).catch(() => null)]);
          json(res, 200, { ...view, wonSync });
          return true;
        }
        if (p === '/hq/api/sales/settings' && req.method === 'POST') {
          json(res, 200, { settings: await saveCapacitySettings(db, await readJson(req, 2_000), user.name) });
          return true;
        }
        // ---- Round 9: sales history from Close (a bounded engine job; never on page load) and bulk Mark Won ----
        if (p === '/hq/api/sales/history' && req.method === 'GET') {
          const now = Date.now(); const today = nyDay(now); const q = (k: string) => url.searchParams.get(k) ?? '';
          const pick = resolveSalesPeriod(q('period') || 'year', today, q('from'), q('to'));
          if ('error' in pick) { json(res, 400, { error: pick.error }); return true; }
          const { deals } = await allDeals(needAt(), db, false, now, extras);
          json(res, 200, await historyView(db, pick, deals, !!sales.close, today));
          return true;
        }
        if (p === '/hq/api/sales/history' && req.method === 'POST') {
          if (!sales.close) { json(res, 400, { error: 'Close is not connected on this server (CLOSE_API_KEY).' }); return true; }
          const b = await readJson(req, 2_000);
          const st = await readBackfill(db);
          if (st.status === 'running' && !b.restart) { json(res, 200, { ok: true, queued: false, state: st, message: 'Already reading Close.' }); return true; }
          const q = await queueBackfill(db, { restart: b.restart === true });
          json(res, 200, { ok: true, queued: q.status === 'queued', jobId: q.job.id, state: st, message: q.status === 'queued' ? 'Reading the history from Close (in the background).' : 'Already reading Close.' });
          return true;
        }
        if (p === '/hq/api/sales/won-bulk' && (req.method === 'GET' || req.method === 'POST')) {
          const now = Date.now();
          const [{ src, deals }, history, marked] = await Promise.all([allDeals(needAt(), db, req.method === 'POST', now, extras), historyRows(db), markedRecords(db)]);
          const candidates = wonCandidates(history, src.sales, deals, marked);
          if (req.method === 'GET') { json(res, 200, { candidates: candidates.map(({ fields: _f, ...c }) => c), historyRead: history.length > 0 }); return true; }
          const b = await readJson(req, 20_000);
          if (b.confirm !== true) { json(res, 400, { error: 'Confirm first: tick the deals and press "Mark Won".' }); return true; }
          const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 200) : [];
          if (!ids.length) { json(res, 400, { error: 'Tick at least one deal.' }); return true; }
          const r = await markWonBulk({ db, cfg, at: needAt(), close: sales.close, candidates, ids, by: user.name });
          _resetSalesCacheR9();
          json(res, 200, { ok: true, ...r });
          return true;
        }
        // ---- end Round 9 ----
        m = p.match(/^\/hq\/api\/sales\/(rec[A-Za-z0-9]{14})\/contract$/) ?? p.match(/^\/hq\/api\/sales\/(rec[A-Za-z0-9]{14})\/contract\/(create|close)$/);
        if (m) {
          const create = p.endsWith('/create');
          const fromClose = p.endsWith('/close');
          const now = Date.now();
          const { deals } = await allDeals(needAt(), db, false, now, extras);
          const deal = deals.find((d) => d.id === m![1] || d.salesRec === m![1] || d.agreements.some((a) => a.id === m![1]));
          if (!deal) { json(res, 404, { error: 'no such deal' }); return true; }
          // Round 5: "Pull from Close" reads the deal's Close lead (never writes; the form is saved separately).
          if (fromClose && req.method === 'GET') { const r = await pullFromClose(sales.close, deal, url.searchParams.get('type')); json(res, r.status, r.body); return true; }
          if (fromClose) { json(res, 405, { error: 'method not allowed' }); return true; }
          if (!create && req.method === 'GET') { json(res, 200, await draftForm(db, deal, nyDay(now), !!sales.close)); return true; }
          if (!create && req.method === 'POST') { const r = await saveDraft(db, deal, await readJson(req, 20_000), user.name, nyDay(now)); json(res, r.status, r.body); return true; }
          if (create && req.method === 'POST') { const b = await readJson(req, 2_000); const r = await createInDulcySign(needAt(), db, deal, Number(b.draftId), user.name, nyDay(now)); json(res, r.status, r.body); return true; }
          json(res, 405, { error: 'method not allowed' }); return true;
        }
        // ---- end Batch 4a ----
        if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return true; }
        if (p === '/hq/api/sales') {
          json(res, 200, await salesView(needAt(), db, owner, { days: Number(url.searchParams.get('days')) === 90 ? 90 : 30, refresh: url.searchParams.get('refresh') === '1', extras }));
          return true;
        }
        m = p.match(/^\/hq\/api\/sales\/(rec[A-Za-z0-9]{14})$/);
        if (m) {
          const d = await dealDetail(needAt(), db, m[1], owner, { extras });
          if (!d) json(res, 404, { error: 'no such deal' }); else json(res, 200, d);
          return true;
        }
        json(res, 404, { error: 'not found' }); return true;
      }

      // Agents watch everything (2026-11-30): the whole registry (Team page; members never see owner-only lines).
      if (p === '/hq/api/watches' && req.method === 'GET') {
        const { watchLines } = await import('./watches.js');
        const r = await watchLines(db, cfg, { owner });
        json(res, 200, { ...r, lines: r.lines.filter((l) => canTalkTo(user, l.agent)) });
        return true;
      }
      if (p === '/hq/api/agents' && req.method === 'GET') {
        const agents = await agentCards(db, at, user);
        json(res, 200, { agents, work: agents.map((a) => ({ agent: a.name, ...a.work })) });
        return true;
      }
      // Auto-approve toggle (Alex 2026-11-30): owner only; members never see it. Body { on, until? }. Every change is logged.
      m = p.match(/^\/hq\/api\/agents\/([A-Za-z]+)\/auto-approve$/);
      if (m && req.method === 'POST') {
        if (!owner) { json(res, 403, { error: 'owner only' }); return true; }
        const r = await setAutoApprove(db, m[1], await readJson(req, 2_000), user.name);
        json(res, r.status, r.error ? { error: r.error } : { ok: true, state: r.state });
        if (!r.error) { publish(['team', 'decisions']); if (r.state?.on) await hqInstant(db, cfg, 'decision'); }
        return true;
      }
      m = p.match(/^\/hq\/api\/agents\/([A-Za-z]+)$/);
      if (m && req.method === 'GET') {
        const a = agentByName(m[1]);
        if (!a || !canTalkTo(user, a)) { json(res, 404, { error: 'no such agent' }); return true; }
        json(res, 200, await agentDetail(db, cfg, at, user, a));
        return true;
      }
      m = p.match(/^\/hq\/api\/agent-tasks\/(\d{1,15})\/done$/);
      if (m && req.method === 'POST') {
        const row = (await db.query(`SELECT agent FROM hq_agent_tasks WHERE id=$1`, [Number(m[1])])).rows[0];
        const a = row ? agentByName(row.agent) : null;
        if (!a || !canTalkTo(user, a)) { json(res, 404, { error: 'not found' }); return true; }
        json(res, 200, { ok: await finishAgentTask(db, Number(m[1]), `Done in HQ by ${user.name}`) });
        return true;
      }

      if (p === '/hq/api/reports' && req.method === 'GET') {
        const a = url.searchParams.get('agent') ? agentByName(url.searchParams.get('agent')!) : null;
        json(res, 200, { reports: await reports(db, owner, a, limitParam(url.searchParams.get('limit'), 20, 50)) });
        return true;
      }
      m = p.match(/^\/hq\/api\/reports\/(\d{1,15})$/);
      if (m && req.method === 'GET') {
        const r = (await db.query(`SELECT * FROM hq_reports WHERE id=$1`, [Number(m[1])])).rows[0];
        if (!r || (!owner && OWNER_ONLY.includes(r.agent))) { json(res, 404, { error: 'not found' }); return true; }
        json(res, 200, { report: reportOut(r, true) });
        return true;
      }

      // Batch 4b: Team board ("what everyone is working on"), chat like Slack (latest chat, archive),
      // suggested questions per agent per day. All read-only except archive (HQ's own chat table).
      // Team → Connections: each webhook source, Connected / Waiting for a card / Needs Alex, last event. No secrets.
      if (p === '/hq/api/team/connections' && req.method === 'GET') {
        json(res, 200, await connectionsView(db, cfg));
        return true;
      }
      if (p === '/hq/api/team/work' && req.method === 'GET') {
        const visible = AGENT_NAMES.filter((x) => canTalkTo(user, x));
        const q = (k: string) => url.searchParams.get(k) ?? '';
        const agent = q('agent') ? agentByName(q('agent')) : null;
        if (q('agent') && (!agent || !visible.includes(agent))) { json(res, 404, { error: 'no such agent' }); return true; }
        const status = q('status') || 'all', due = q('due') || 'any';
        if (!isBoardStatus(status) || !isBoardDue(due)) { json(res, 400, { error: 'status or due filter not known' }); return true; }
        // The client filter: the same Active clients as the Clients page (2026-12-01); without the database read, the tasks' own names.
        const active = at ? await cachedSource(at, db).then((src) => boardClients(buildClients(src, false).filter((r) => r.active).map((r) => ({ name: r.name, names: r.workspaces.map((w) => w.name) })))).then((l) => (l.length ? l : undefined)).catch(() => undefined) : undefined;
        json(res, 200, await loadTeamBoard(db, owner, visible, { agent, client: q('client').slice(0, 120), status, due }, new Date(), active));
        return true;
      }
      if (p === '/hq/api/chat/latest' && req.method === 'GET') {
        const a = agentByName(url.searchParams.get('agent') ?? 'Ada');
        if (!a || !canTalkTo(user, a)) { json(res, 404, { error: 'no such agent' }); return true; }
        json(res, 200, { agent: a, threadId: await latestThread(db, user, a) });
        return true;
      }
      // Agents message you in chat (2026-11-30): unread agent messages per agent (the Chat tab and agent badges).
      if (p === '/hq/api/chat/unread' && req.method === 'GET') {
        if (user.role !== 'owner' && user.role !== 'member') { json(res, 403, { error: 'not for this login' }); return true; }
        json(res, 200, await unreadCounts(db, user));
        return true;
      }
      if (p === '/hq/api/chat/suggestions' && req.method === 'GET') {
        const a = agentByName(url.searchParams.get('agent') ?? 'Ada');
        if (!a || !canTalkTo(user, a)) { json(res, 404, { error: 'no such agent' }); return true; }
        json(res, 200, await suggestQuestions(db, at, user, a));
        return true;
      }
      m = p.match(/^\/hq\/api\/chat\/threads\/(\d{1,15})\/archive$/);
      if (m && req.method === 'POST') {
        const b = await readJson(req, 1_000);
        const ok = await archiveThread(db, user, Number(m[1]), b.archived !== false);
        json(res, ok ? 200 : 404, ok ? { ok: true, archived: b.archived !== false } : { error: 'not found' });
        return true;
      }

      if (p === '/hq/api/chat/threads' && req.method === 'GET') {
        const a = url.searchParams.get('agent') ? agentByName(url.searchParams.get('agent')!) : null;
        json(res, 200, { threads: await listThreads(db, user, a ?? undefined, { archived: url.searchParams.get('archived') === '1' }) });
        return true;
      }
      // Reactions and reply threads (Alex 2026-11-30). A reaction toggles (tap again = removed); only in your own chat.
      m = p.match(/^\/hq\/api\/chat\/messages\/(\d{1,15})\/react$/);
      if (m && req.method === 'POST') {
        const b = await readJson(req, 1_000);
        const r = await toggleReaction(db, user, Number(m[1]), b.emoji);
        json(res, r.status, r.error ? { error: r.error } : { on: r.on, reactions: r.reactions });
        return true;
      }
      m = p.match(/^\/hq\/api\/chat\/messages\/(\d{1,15})\/replies$/);
      if (m && req.method === 'GET') {
        const t = await readReplies(db, user, Number(m[1]));
        if (!t) json(res, 404, { error: 'not found' }); else json(res, 200, t);
        return true;
      }
      m = p.match(/^\/hq\/api\/chat\/threads\/(\d{1,15})$/);
      if (m && req.method === 'GET') {
        const t = await readThread(db, user, Number(m[1]), { open: true });
        if (!t) json(res, 404, { error: 'not found' }); else json(res, 200, { thread: t });
        return true;
      }
      // ---- Chat files (Alex 2026-11-29): owner only; never the portal (clientMayCall), never public ----
      if (p === RAW_UPLOAD_PATH && req.method === 'POST') {
        if (!owner) { req.resume(); json(res, 403, { error: 'Only the owner can attach files in HQ chat.' }); return true; }
        const r = await uploadFile(db, cfg, user, req, url.searchParams.get('name') ?? '');
        json(res, r.status, r.body);
        return true;
      }
      if (p === '/hq/api/chat/files/limits' && req.method === 'GET') {
        if (!owner) { json(res, 403, { error: 'Chat files are for the owner only.' }); return true; }
        json(res, 200, { maxBytes: cfg.hqChatFileMaxBytes, perMessage: cfg.hqChatFilesPerMessage, extensions: ALLOWED_EXTENSIONS });
        return true;
      }
      m = p.match(/^\/hq\/api\/chat\/files\/(\d{1,15})\/remove$/);
      if (m && req.method === 'POST') {
        if (!owner) { json(res, 403, { error: 'Only the owner can attach files in HQ chat.' }); return true; }
        const ok = await removePending(db, cfg, user, Number(m[1]));
        json(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not found (or already sent)' });
        return true;
      }
      m = p.match(/^\/hq\/api\/chat\/files\/(\d{1,15})$/);
      if (m && req.method === 'GET') {
        if (!owner) { json(res, 403, { error: 'Chat files are for the owner only.' }); return true; }
        if (!(await serveFile(db, cfg, Number(m[1]), url.searchParams.get('inline') === '1', res, SECURITY_HEADERS))) json(res, 404, { error: 'not found' });
        return true;
      }
      // Talk about a card in chat (Alex 2026-11-30): the card widget in a chat (owner only). Its buttons use the
      // existing decide / request-changes routes above, so the same role rules apply.
      m = p.match(/^\/hq\/api\/chat\/cards\/(rec[A-Za-z0-9]{14})$/);
      if (m && req.method === 'GET') {
        if (!owner) { json(res, 403, { error: 'Decision cards in chat are for the owner only.' }); return true; }
        const r = await chatCardView(db, needAt(), m[1]);
        json(res, r.status, r.error ? { error: r.error } : r.body);
        return true;
      }
      // Email drafts from chat (2026-11-30): the card and its Send / Cancel. Owner only; only this tap sends.
      m = p.match(/^\/hq\/api\/chat\/sends\/(\d{1,15})(?:\/(send|cancel))?$/);
      if (m) {
        if (!owner) { json(res, 403, { error: 'Email drafts are for the owner only.' }); return true; }
        const id = Number(m[1]);
        if (!m[2] && req.method === 'GET') { const v = await sendView(db, id, cfg); json(res, v ? 200 : 404, v ?? { error: 'not found' }); return true; }
        if (m[2] === 'send' && req.method === 'POST') { const b = await readJson(req, 40_000); const r = await sendDraft(db, cfg, id, user.name, { subject: b.subject, body: b.body, from: b.from }); json(res, r.status, r.error ? { error: r.error } : r.view); return true; }
        if (m[2] === 'cancel' && req.method === 'POST') { const ok = await cancelDraft(db, id, user.name); json(res, ok ? 200 : 409, ok ? await sendView(db, id, cfg) : { error: 'not a draft any more' }); return true; }
        json(res, 405, { error: 'method not allowed' }); return true;
      }
      // Frame.io (owner, 2026-12-07): status, connect (to Adobe's sign-in), disconnect. The Content Center's Frame.io jobs use it.
      if (p.startsWith('/hq/api/frameio/')) {
        if (!owner) { json(res, 403, { error: 'Frame.io is connected by the owner.' }); return true; }
        if (p === '/hq/api/frameio/status' && req.method === 'GET') { json(res, 200, { ...(await frameioStatus(db, cfg)), engine: contentEngineOn(cfg), opusclip: !!cfg.opusclipApiKey }); return true; }
        if (p === '/hq/api/frameio/connect' && req.method === 'GET') {
          try { const g = frameioConnectStart(cfg, user.id); redirect(res, g.location, { 'set-cookie': g.setCookie }); }
          catch (e) { json(res, (e as any).status ?? 400, { error: (e as Error).message }); }
          return true;
        }
        if (p === '/hq/api/frameio/disconnect' && req.method === 'POST') { await frameioDisconnect(db); json(res, 200, await frameioStatus(db, cfg)); return true; }
        json(res, 404, { error: 'not found' }); return true;
      }
      // Alex's Gmail (owner): status, connect (to Google's consent screen), disconnect.
      if (p.startsWith('/hq/api/gmail/')) {
        if (!owner) { json(res, 403, { error: 'Gmail is the owner\'s.' }); return true; }
        if (p === '/hq/api/gmail/status' && req.method === 'GET') { json(res, 200, await gmailStatus(db, cfg)); return true; }
        if (p === '/hq/api/gmail/connect' && req.method === 'GET') {
          try { const g = gmailConnectStart(cfg, user.id); redirect(res, g.location, { 'set-cookie': g.setCookie }); }
          catch (e) { json(res, (e as any).status ?? 400, { error: (e as Error).message }); }
          return true;
        }
        if (p === '/hq/api/gmail/disconnect' && req.method === 'POST') { await gmailDisconnect(db, cfg); json(res, 200, await gmailStatus(db, cfg)); return true; }
        json(res, 404, { error: 'not found' }); return true;
      }
      if (p === '/hq/api/chat' && req.method === 'POST') {
        const b = await readJson(req, 20_000);
        const a = agentByName(String(b.agent ?? 'Ada'));
        const text = String(b.message ?? '').trim();
        if (!a) { json(res, 400, { error: 'unknown agent' }); return true; }
        const files = await claimable(db, cfg, user, b.files);
        if ('error' in files) { json(res, files.status, { error: files.error }); return true; }
        if ((!text && !files.ids.length) || text.length > 4000) { json(res, 400, { error: 'a message (up to 4,000 characters), please' }); return true; }
        if (!deps.chatModel && !cfg.anthropicApiKey) { json(res, 503, { error: 'Chat is off: no ANTHROPIC_API_KEY on the server.' }); return true; }
        const r = await chatTurn({ db, cfg, at, model: deps.chatModel, user }, { agent: a, message: text, threadId: b.threadId ? Number(b.threadId) : undefined, files: files.ids, ...(b.replyTo ? { replyTo: Number(b.replyTo) } : {}) });
        // Phone notification when the person is no longer on this chat (a push problem never fails the answer).
        try { if (await notifyChatReply(db, user, r, { newChat: !b.threadId })) void kickFlush(db, cfg, pushSender); } catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'chat push not queued', err: String((e as Error).message ?? e).slice(0, 200) })); }
        json(res, 200, r);
        return true;
      }

      // ---- Voice mode (Alex 2026-11-28): HQ Chat by voice, the same as typed chat. ----
      if (p.startsWith('/hq/api/voice/')) {
        const vs = voiceState(cfg, Boolean(deps.chatModel || cfg.anthropicApiKey), Boolean(deps.voice || cfg.openAiApiKey));
        // Dictation (Alex 2026-11-30): the mic between Talk and Send. Only speech to text, so it needs only
        // the OpenAI key (VOICE=on not needed); owners and members (client logins never get here).
        const ds = dictateState(cfg, Boolean(deps.voice || cfg.openAiApiKey));
        if (p === '/hq/api/voice/status' && req.method === 'GET') { json(res, 200, { ...vs, dictate: ds }); return true; }
        if (p === '/hq/api/voice/dictate' && req.method === 'POST') {
          if (!ds.on) { json(res, 503, { error: ds.reason, off: true }); return true; }
          const r = await dictate({ db, cfg, user, voice }, await readJson(req, dictateBodyLimit(cfg)));
          json(res, 'error' in r ? r.status : 200, r); return true;
        }
        if (!vs.on) { json(res, 503, { error: vs.reason, off: true }); return true; }
        if (p === '/hq/api/voice/turn' && req.method === 'POST') {
          const plan = await planTurn(db, cfg, user, await readJson(req, turnBodyLimit(cfg)));
          if ('error' in plan) { json(res, plan.status, { error: plan.error }); return true; }
          // What was heard goes out first, then the answer: one JSON object per line (with plan.stream, the
          // answer's text and its sound piece by piece as they are ready: see runTurn).
          res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', ...SECURITY_HEADERS });
          // The browser left or Alex talked over the agent (it cancels the request): no more speech is made.
          const gone = new AbortController();
          res.on('close', () => { if (!res.writableFinished) gone.abort(); });
          res.flushHeaders?.();
          const r = await runTurn({ db, cfg, at, chatModel: deps.chatModel, user, voice }, plan, (line) => {
            if (!gone.signal.aborted && !res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(line)}\n`);
          }, { signal: gone.signal });
          if (!res.writableEnded) res.end();
          if (r) { try { if (await notifyChatReply(db, user, r, { newChat: !plan.threadId })) void kickFlush(db, cfg, pushSender); } catch { /* a push problem never fails the answer */ } }
          return true;
        }
        // The call greeting (2026-11-29): `prepare` makes the next one's sound ahead; a call is greeted once.
        if (p === '/hq/api/voice/greet' && req.method === 'POST') {
          const b = await readJson(req, 2_000);
          if (b?.prepare === true) {
            const r = await prepareGreeting({ db, cfg, user, voice }, b);
            json(res, 'error' in r ? r.status : 200, r); return true;
          }
          let started = false;
          const gone = new AbortController();
          res.on('close', () => { if (!res.writableFinished) gone.abort(); });
          const fail = await greetCall({ db, cfg, user, voice }, b, (line) => {
            if (!started) { started = true; res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', ...SECURITY_HEADERS }); res.flushHeaders?.(); }
            if (!gone.signal.aborted && !res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(line)}\n`);
          }, { signal: gone.signal });
          if (fail) { json(res, fail.status, { error: fail.error }); return true; }
          if (!res.writableEnded) res.end();
          return true;
        }
        if (p === '/hq/api/voice/speak' && req.method === 'POST') {
          const b = await readJson(req, 1_000);
          const r = await speakMessage({ db, cfg, user, voice }, Number(b.messageId));
          if ('error' in r) { json(res, r.status, { error: r.error }); return true; }
          res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(r.audio.length), 'cache-control': 'no-store', ...SECURITY_HEADERS });
          res.end(Buffer.from(r.audio));
          return true;
        }
        json(res, 404, { error: 'not found' }); return true;
      }

      json(res, 404, { error: 'not found' });
      return true;
    } catch (e) {
      const status = Number((e as any)?.status) || 500;
      if (status >= 500) console.error(JSON.stringify({ level: 'error', message: 'hq error', path: p, err: String((e as Error).message ?? e).slice(0, 300) }));
      // A streamed answer (voice turn) has already sent its headers: end it. Writing new headers here threw
      // again, past the engine's own catch, and an unhandled rejection stops the whole engine process.
      if (res.headersSent) { if (!res.writableEnded) res.end(); return true; }
      json(res, status, { error: status >= 500 && status !== 503 ? 'Something went wrong. Try again.' : String((e as Error).message ?? e) });
      return true;
    }
  };
}

const publicUser = (u: HqUser) => ({ email: u.email, name: u.name, role: u.role });
const portalGoogleRedirect = (cfg: Config) => `https://${cfg.portalHost}/hq/api/auth/google/callback`;
/** The request came from the portal preview page (hq.dulcy.io/portal or /hq/portal). Same-origin is checked before. */
function portalReferer(req: http.IncomingMessage): boolean {
  try { return /^\/(?:hq\/)?portal(?:\.html)?(?:\/|$)/.test(new URL(String(req.headers.referer ?? '')).pathname); } catch { return false; }
}

function reportOut(r: any, full = false) {
  return {
    id: Number(r.id), agent: r.agent, kind: r.kind, title: r.title, summary: r.summary, link: r.link ?? null, urgent: r.urgent, dryRun: r.dry_run,
    created: new Date(r.created_at).toISOString(), data: r.kind === 'call_review' || full ? r.data ?? null : null, ...(full ? { body: r.body } : {}),
  };
}

/** A member's reports (Josh 2026-12-01): replies only (Echo's), never agent runs, campaigns or inbox health. */
const MEMBER_REPORT_AGENTS = ['Echo'];
async function reports(db: Db, owner: boolean, agent: AgentName | null, limit: number, skipKinds: string[] = []) {
  const r = await db.query(`SELECT id, agent, kind, title, summary, link, urgent, dry_run, created_at, data FROM hq_reports
    WHERE ($1::text IS NULL OR agent=$1) AND ($2 OR (NOT (agent = ANY($4)) AND agent = ANY($5))) AND NOT (kind = ANY($6)) ORDER BY id DESC LIMIT $3`, [agent, owner, limit, OWNER_ONLY, MEMBER_REPORT_AGENTS, skipKinds]);
  return r.rows.map((x) => reportOut(x));
}

/**
 * The founder items in "Needs you" (Round 2): sales calls today (Sales Data) and clients at risk
 * (Clients health). Both reads are cached (60 s / 5 min) and only run for the owner (needs.ts).
 */
function needExtras(db: Db, at: HqAirtable | undefined, cfg: Config): NeedExtras {
  const deploy = () => deployView(db, cfg, { role: 'owner' });
  if (!at) return { deploy };
  return {
    deploy,
    calls: async () => {
      const now = Date.now();
      const { deals } = await allDeals(at, db, false, now);
      return deals.filter((d) => d.needs.some((x) => x.kind === 'call_today')).map((d) => ({ dealId: d.id, name: d.name, company: d.company, prep: !!d.prep }));
    },
    clients: async () => {
      const r = await listClients(at, db, false);
      return r.clients.filter((c) => c.active && !c.internal && (c.health === 'attention' || c.health === 'at_risk'))
        .map((c) => ({ id: c.id, name: c.name, health: c.health as 'attention' | 'at_risk', problem: c.insight?.problem ?? c.note[0] ?? '' }));
    },
  };
}

async function agentCards(db: Db, at: HqAirtable | undefined, user: HqUser) {
  const visible = AGENT_NAMES.filter((a) => canTalkTo(user, a));
  const [decisions, health, tasks, auto] = await Promise.all([at ? pendingDecisions(at).catch(() => []) : Promise.resolve([]), jobHealth(db), agentTasks(db), user.role === 'owner' ? autoApproveStates(db).catch(() => null) : Promise.resolve(null)]);
  const check = teamCheck(health, decisions, Date.now(), visible);
  const work = workSummary(tasks, visible);
  return visible.map((a) => {
    const w = work.find((x) => x.agent === a)!;
    return {
      ...AGENTS[a], status: check.find((c) => c.agent === a), waiting: decisions.filter((d) => d.agent === a).length,
      openTasks: w.open, lastOk: health.get(a)?.lastOk ?? null, lastFail: health.get(a)?.lastFail ?? null,
      work: { open: w.open, inProgress: w.inProgress, waitingAlex: w.waitingAlex, overdue: w.overdue, stalled: w.stalled },
      // Owner only: the agent's auto-approve toggle (members never get it).
      ...(auto ? { autoApprove: auto.find((x) => x.agent === a) ?? null } : {}),
    };
  });
}

async function agentDetail(db: Db, cfg: Config, at: HqAirtable | undefined, user: HqUser, a: AgentName) {
  const [runs, decisions, activity, tasks, recent, health, starts] = await Promise.all([
    agentRuns(db, a, 10),
    at ? pendingDecisions(at).then((d) => d.filter((x) => x.agent === a)).catch(() => []) : Promise.resolve([]),
    at ? agentActivity(at, a, 10).catch(() => []) : Promise.resolve([]),
    agentTasks(db, a, true),
    reports(db, user.role === 'owner', a, 10),
    jobHealth(db),
    // Agents start instantly (2026-11-28): the last routine starts ("Started now · session link").
    recentFires(db, cfg, a, 5).catch(() => ({ configured: false, fires: [], waiting: [] })),
  ]);
  // Riley watches n8n errors (2026-11-30): "last check <time>, N new today", late after 30 minutes.
  const rileyWatch = a === 'Riley' ? await (await import('../agents/rileyAlerts.js')).rileyWatchStatus(db, cfg).catch(() => undefined) : undefined;
  // Agents watch everything (2026-11-30): what this agent watches, how fast, on or off and why, and its importance rules.
  const watches = await (await import('./watches.js')).watchLines(db, cfg, { agent: a, owner: user.role === 'owner' }).catch(() => undefined);
  // The Airtable PM alerts this agent handles (Alex 2026-11-30: "PM alert tasks go to the agent, not Alex"): the
  // n8n alert tasks (bounce, 60% review, reply rate, new campaign…), copies as one row; owner only (Remove = Done).
  const alerts = at && user.role === 'owner' ? await openTaskRows(at).then((all) => agentAlerts(all, a)).catch(() => undefined) : undefined;
  // Auto-approve toggle (2026-11-30), owner only: its state and the last changes.
  const autoApprove = user.role === 'owner' ? await Promise.all([autoApproveStates(db), autoApproveLog(db, a, 5)]).then(([st, log]) => ({ ...st.find((x) => x.agent === a)!, log })).catch(() => undefined) : undefined;
  return { ...(autoApprove ? { autoApprove } : {}), agent: AGENTS[a], status: teamCheck(health, decisions, Date.now(), [a])[0], lastOk: health.get(a)?.lastOk ?? null, lastFail: health.get(a)?.lastFail ?? null, runs, decisions, activity, tasks, work: workSummary(tasks, [a])[0], reports: recent, starts, ...(rileyWatch ? { rileyWatch } : {}), ...(watches ? { watches } : {}), ...(alerts ? { alerts, alertsUrl: TASKS_URL } : {}) };
}
