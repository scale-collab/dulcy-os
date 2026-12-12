// All settings come from environment variables (an .env file on the server).
// Keys never live in Airtable or in job data.

/** A price from the environment (dollars per million tokens); undefined when empty or not a number >= 0. */
function price(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  const x = Number(v);
  return Number.isFinite(x) && x >= 0 ? x : undefined;
}
function num(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}
/**
 * SMTP_PASS as given, except Google's App Password display form ("abcd efgh ijkl mnop") loses its spaces
 * (Google shows it in groups of 4; the password itself has none). Unset/blank = undefined.
 */
function smtpPassword(v: string | undefined): string | undefined {
  const s = (v ?? '').replace(/^\s+|\s+$/g, '');
  if (!s) return undefined;
  return /^[a-z]{4}( [a-z]{4}){3}$/.test(s) ? s.replace(/ /g, '') : s;
}

/** Where an instant webhook can come from (POST /hooks/<source>, Alex 2026-11-28: agents start on events, not timers). */
/**
 * The portal's booking links (round 2, Alex 2026-11-30): clients book two kinds of call with Alex.
 *   "Talk with Alexander" (PORTAL_MEETING_URL) and "Sales Training with Alexander" (PORTAL_TRAINING_URL).
 * outreach-consultation is the PROSPECT sales call: never a client's booking link (round 1 used it by mistake).
 */
export const DEFAULT_PORTAL_MEETING_URL = 'https://calendly.com/dulcymedia/talk-with-dulcy';
export const DEFAULT_PORTAL_TRAINING_URL = 'https://calendly.com/dulcymedia/sales-training-with-alexander';
/** The prospect sales-call link: refused as a client booking link even when an env var names it. */
export const PROSPECT_CALL_URL_RE = /calendly\.com\/dulcymedia\/outreach-consultation/i;
/** A client booking link from an env var: https only, never the prospect call; else the default. Pure. */
export const portalBookingUrl = (v: string | undefined, dflt: string) => {
  const x = (v ?? '').trim();
  return /^https:\/\/[^\s"'<>]+$/.test(x) && !PROSPECT_CALL_URL_RE.test(x) ? x : dflt;
};
export const HOOK_SOURCES = ['emailbison', 'n8n', 'make', 'airtable', 'slack', 'fathom', 'close'] as const;
export type HookSource = (typeof HOOK_SOURCES)[number];
/** The jobs and loops that now start on events; each keeps a slow backup sweep (<KEY>_BACKUP_EVERY_MIN, default 60 (Alex 2026-11-28: hourly), 0 = off). */
/** The engine Slack post groups HQ covers (Alex 2026-11-30): off by default. Client-channel posts are not in any group. */
export const SLACK_GROUPS = ['alerts', 'reports', 'decisions'] as const;
/** SLACK_OFF → the groups that are off: unset = all of SLACK_GROUPS, "none" = none, else the listed known groups. Pure. */
export function slackOffGroups(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [...SLACK_GROUPS];
  const t = raw.toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  if (t.includes('none')) return [];
  return SLACK_GROUPS.filter((g) => t.includes(g) || t.includes('all'));
}
/** One group's switch: its own on|off env wins; else off when SLACK_OFF lists it (by default every group is off). Pure. */
export function slackSwitch(own: string | undefined, off: string | undefined, group: string): boolean {
  const o = (own ?? '').trim().toLowerCase();
  if (o === 'on' || o === 'off') return o === 'on';
  return !slackOffGroups(off).includes(group);
}

export const INSTANT_KEYS = ['atlas.onboard_prepare', 'inbox.reconcile', 'sean.draft', 'bounce.check', 'riley.collect', 'cole.review', 'sales.won_sync', 'campaign.pipeline', 'atlas.tasks', 'ledger.check', 'account.health', 'airtable.bridge', 'decisions.loop'] as const;
export const backupEnvName = (key: string) => `${key.replace(/[._]/g, '_').toUpperCase()}_BACKUP_EVERY_MIN`;

export interface Config {
  /**
   * Instant webhooks (2026-11-28): HOOK_SECRET_<SOURCE> per source (EmailBison/n8n/Make/Airtable: the shared secret;
   * Slack: the app's Signing Secret; Fathom: the webhook's whsec_ secret; Close: the subscription's signature_key).
   * A source without a secret answers 404 and its jobs keep their old timer.
   */
  hookSecrets: Partial<Record<HookSource, string>>;
  /** HOOK_SECRET_<SOURCE> from .env only (they override the hook_secrets table; see instant/secrets.ts). */
  hookSecretsEnv?: Partial<Record<HookSource, string>>;
  /** Secrets in the hook_secrets table whose provider is not wired yet: events are accepted, the jobs keep their old timer. */
  hookPending?: Partial<Record<HookSource, string>>;
  /** The engine's public address for webhooks (ENGINE_PUBLIC_URL, else https://ENGINE_HOST, default https://engine.dulcy.io). */
  enginePublicUrl: string;
  /** Events for the same job within this many seconds become one run (default 30). */
  instantWindowSec: number;
  /**
   * The bounce check's own window (BOUNCE_CHECK_WINDOW_SEC, default 120): a busy workspace bounces every few seconds,
   * so its check runs at most about every 2 minutes per workspace (still far sooner than the old 30-minute timer).
   */
  bounceWindowSec: number;
  /** Backup sweep per instant job or loop, in minutes (0 = off). Used only once that job's webhook source has a secret. */
  backupEveryMin: Record<string, number>;
  /** On switches that used to be "the timer is set": SEAN=on, BOUNCE_CHECK=on, ACCOUNT_HEALTH=on, LEDGER_CHECK=on (an old *_EVERY_MIN > 0 still counts as on). */
  seanOn: boolean;
  bounceCheckOn: boolean;
  accountHealthOn: boolean;
  ledgerCheckOn: boolean;
  /** Echo's follow-ups are due-time work: checked every SEAN_FOLLOWUP_EVERY_MIN (default 60) once Echo is instant, and right after every reply or send. */
  seanFollowupEveryMin: number;
  port: number;
  databaseUrl: string;
  /** Shared secret Airtable uses to sign requests (HMAC-SHA256). */
  engineSecret: string;
  /** true = never call paid providers; every paid step is recorded as dry_run. */
  dryRun: boolean;
  slackWebhookUrl?: string;
  /** Dulcy Agents bot token (decisions loop: post, read ✅/❌ reactions). */
  slackBotToken?: string;
  slackBaseUrl: string;
  /** Channel the decisions go to (name or ID). */
  slackDecisionsChannel: string;
  /** Slack user IDs whose ✅/❌ count (default: Alex, Josh). */
  slackApprovers: string[];
  decisionsPollMs: number;
  /** Claude (agents' drafting). */
  anthropicApiKey?: string;
  /** The heavy model (CLAUDE_MODEL, default Opus 5.5): campaign plans, Scribe copy, call reviews (Alex 2026-12-04). */
  claudeModel: string;
  /** The everyday model (LIGHT_MODEL, default Sonnet 5.5): HQ chat, card rewrites, sales goals, Sienna, Slack, reply drafts in watches. */
  lightModel: string;
  /** Echo's prospect replies and follow-ups (ECHO_MODEL, default = LIGHT_MODEL). */
  echoModel: string;
  anthropicBaseUrl?: string;
  /**
   * Spintax + spam QA runs in the engine (campaign.spintax) instead of n8n (ENGINE_SPINTAX, default on; Alex
   * 2026-12-09: "all of our processes now should not be using n8n"). On: the spintax press queues the engine job
   * (and the stage is live: the press is the approval; it sends nothing). Off: the old create_spintax → n8n path.
   */
  engineSpintaxOn: boolean;
  /** EmailGuard API key for the content spam check (EMAILGUARD_API_KEY). Never shown. */
  emailGuardApiKey?: string;
  emailGuardBaseUrl: string;
  /**
   * Claude prices in US dollars per million tokens (Alex 2026-11-29: Echo's cost per reply in the pricing calculator).
   * Never guessed: a missing one leaves the cost UNKNOWN and HQ names the env value to set:
   * CLAUDE_PRICE_INPUT_PER_MTOK, CLAUDE_PRICE_OUTPUT_PER_MTOK, CLAUDE_PRICE_CACHE_READ_PER_MTOK, CLAUDE_PRICE_CACHE_WRITE_PER_MTOK.
   */
  claudePrices: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  /** Repo knowledge (skills, rules, clients) mounted into the container. */
  knowledgeDir: string;
  /** Echo (inbox agent): run every N minutes (0 = off), look back N days, at most N drafts per run. */
  seanEveryMin: number;
  seanDays: number;
  seanMaxPerRun: number;
  /** SEAN_AUTO_SEND (default on): allow automatic sends where a client's Reply Agent settings ask for them. off = every reply waits for a person. */
  seanAutoSendOn: boolean;
  /** HQ Clients KPI targets (Alex 2026-12-01): Dulcy's own meetings target and the book rate for clients who handle their own replies. */
  kpiTargets: KpiTargets;
  /** Echo drafts due follow-ups too (SEAN_FOLLOWUPS=on). Switch on after the old n8n follow-up timer is off. */
  seanFollowupsOn: boolean;
  /** Airtable step 4: the engine writes EmailBison bounces to Emails (agents/bounceWrite.ts) instead of n8n's Bounce Data Tracker. ENGINE_BOUNCE_WRITES=on. */
  engineBounceWrites: boolean;
  /** Step 4 writer 3: the engine writes EmailBison untracked replies into Emails (n8n's Bison Untracked Replies). Off by default. */
  engineUntrackedWrites: boolean;
  /** Step 4: the engine writes EmailBison manual sends into Emails and their history events (n8n's Manual Emails Sent + history writer). ENGINE_MANUAL_SENT_WRITES=on. */
  engineManualSentWrites: boolean;
  /** Account health loop (rest / retest / replace) every N minutes (0 = off); only placement tests created after accountHealthFrom. */
  accountHealthEveryMin: number;
  /** Ada's morning brief: on (ADA_BRIEF=on) posts weekdays at ADA_BRIEF_HOUR ET to ADA_CHANNEL (default Alex's DM). */
  adaBriefOn: boolean;
  adaBriefHour: number;
  adaChannel: string;
  accountHealthFrom: string;
  /** Xero (read only) for Ledger: OAuth app from developer.xero.com; tokens are kept in Postgres. */
  xeroClientId?: string;
  xeroClientSecret?: string;
  xeroRedirectUri: string;
  xeroScopes: string;
  xeroTenantName: string;
  xeroLoginUrl: string;
  xeroIdentityUrl: string;
  xeroApiUrl: string;
  /** Ledger: Saturday report at LEDGER_REPORT_HOUR ET to LEDGER_CHANNEL (LEDGER=on); purchase yes/no every LEDGER_CHECK_EVERY_MIN in LEDGER_CHECK_CHANNEL. */
  /** Mercury read-only token: live balances and the transactions Ledger prepares for Xero. */
  mercuryToken?: string;
  mercuryBaseUrl: string;
  /** Plaid (read only) for Finances → Personal: Alex's own cards and bank accounts. All optional; without
   *  PLAID_CLIENT_ID + PLAID_SECRET the Personal tab keeps the P/L sheet figures. PLAID_ENV: sandbox | production (default). */
  plaidClientId?: string;
  plaidSecret?: string;
  plaidEnv: 'sandbox' | 'production';
  /** Products Plaid Link starts with (PLAID_PRODUCTS, comma list of liabilities / transactions / investments; default liabilities,transactions). */
  plaidProducts: string[];
  /** Ledger prepares reconciliation for Mercury lines from this date (YYYY-MM-DD), daily at LEDGER_PREP_HOUR ET. */
  ledgerPrepFrom: string;
  ledgerPrepHour: number;
  /** Off (default): Ledger only checks Mercury against Xero and flags stuck lines. On: it also creates the entries. */
  ledgerPrepWrite: boolean;
  ledgerOn: boolean;
  /** Atlas: weekly client health (ATLAS=on) on Mondays after ATLAS_HOUR ET, to ATLAS_CHANNEL. */
  atlasOn: boolean;
  /** Campaign creation (ATLAS_CAMPAIGNS=on): Atlas plans next campaigns every CAMPAIGN_PIPELINE_EVERY_MIN; at most CAMPAIGN_PLANS_MAX_OPEN at once. */
  atlasCampaignsOn: boolean;
  /** New-client onboarding (ATLAS_ONBOARDING=on, Alex 2026-11-29): Atlas keeps one checklist + one "Onboard <client>" card per new client and holds the first campaign until the onboarding call info is in. */
  atlasOnboardingOn: boolean;
  campaignPipelineEveryMin: number;
  campaignPlansMaxOpen: number;
  /** Several plans per client at once (Alex 2026-11-30): at most PLANS_PER_CLIENT_MAX plans in progress per client (default 5). */
  plansPerClientMax: number;
  atlasHour: number;
  atlasChannel: string;
  /** Cole: reviews Alex's sales calls from Fathom (COLE=on + FATHOM_API_KEY) every COLE_EVERY_MIN; at most COLE_MAX_PER_RUN calls a run. */
  coleOn: boolean;
  coleEveryMin: number;
  coleMaxPerRun: number;
  coleFrom: string;
  coleChannel: string;
  fathomApiKey?: string;
  fathomBaseUrl: string;
  /** Close CRM API key (read only, HQ Sales: hottest deals, touches per close). Optional: without it HQ says "Connect Close". */
  closeApiKey?: string;
  /**
   * Portal email codes (2026-11-30) go out through Close from Dulcy's connected mailbox: every code email is
   * logged on ONE Close lead (CLOSE_PORTAL_LEAD_ID, e.g. a lead named "Dulcy portal codes"), so no lead or
   * contact is made per sign-up. Unset = no codes: portal sign-ups are held for Alex (never auto-linked).
   */
  portalCodeLeadId: string;
  /** The From of code emails (PORTAL_CODE_SENDER; default "Dulcy <SMTP_USER>", or "Dulcy <scale@dulcy.io>" without SMTP_USER). */
  portalCodeSender: string;
  /** The From of emails Alex sends through Close from an HQ chat draft card (CLOSE_SEND_FROM; default PORTAL_CODE_SENDER's value). */
  closeSendFrom: string;
  /** The Close number texts go out from (+<digits>); empty = the org's texting numbers from Close (2026-12-07). */
  closeSmsFrom: string;
  /**
   * Portal code emails by plain SMTP (2026-11-30, Alex: "it doesn't need to send through Close"; the first Close
   * send failed). Used when SMTP_USER and SMTP_PASS are both set; Close (above) is then only the fallback.
   * Google Workspace: smtp.gmail.com:465 with the mailbox's App Password. SMTP_PASS is a secret: never logged or returned.
   */
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass?: string;
  /** Close → Airtable Won sync (sales.won_sync) every WON_SYNC_EVERY_MIN (default 30; 0 = off). Needs CLOSE_API_KEY + AIRTABLE_API_KEY. Dry run unless in LIVE_STAGES. */
  wonSyncEveryMin: number;
  /** Sienna: Monday content ideas (SIENNA_IDEAS_HOUR) and Thursday scripts for Friday (SIENNA_PREP_HOUR), ET. */
  siennaOn: boolean;
  /** Riley (RILEY=on): logs failed/stuck engine jobs and n8n errors to System Issues every RILEY_EVERY_MIN. */
  rileyOn: boolean;
  rileyEveryMin: number;
  /** Riley watches n8n errors (Alex 2026-11-30): with N8N_API_KEY, riley.collect reads n8n at least every this many minutes (0 = only on events). */
  rileyN8nWatchMin: number;
  /** Cole tells Alex in HQ chat about new incoming Close emails / SMS / calls on open deals (COLE_INBOUND, default on with CLOSE_API_KEY). */
  coleInboundOn: boolean;
  /** Cole's no-show watch (2026-12-01, hq/noShowWatch.ts), every 15 minutes; COLE_NOSHOW=off stops it. */
  coleNoShowOn: boolean;
  /** The Close sender for the No Show sequence (CLOSE_NOSHOW_SENDER_ACCOUNT_ID / _EMAIL / _NAME); unset = the sequence's newest enrollment's sender. */
  closeNoShowSender?: { accountId: string; email: string; name: string };
  /** ... with a suggested reply draft from the chat model (COLE_INBOUND_DRAFTS, default on; at most 5 a run, 30 a day). */
  coleInboundDraftsOn: boolean;
  /**
   * Agents watch everything (Alex 2026-11-30). Cole watches Alex's Gmail for sales mail (COLE_GMAIL, default on once Gmail
   * is connected in HQ), every COLE_GMAIL_EVERY_MIN minutes (default 2): who wrote, what they need, a reply draft card.
   */
  coleGmailOn: boolean;
  coleGmailEveryMin: number;
  /**
   * Draft cards close themselves (Alex 2026-12-09: "the reply card goes away if i reply to it in slack/gmail/sms"):
   * every 5 minutes an open Gmail / Close / text / Slack reply card is cancelled once Alex answered that conversation
   * himself (DRAFT_AUTOCLOSE, default on; "off" stops it). Read only on Gmail, Close and Slack.
   */
  draftAutoCloseOn: boolean;
  /**
   * Atlas watches the Slack client channels (ATLAS_SLACK, default on with SLACK_BOT_TOKEN and Airtable): a client's
   * message → Atlas tells Alex in chat with a suggested reply (posted only on his tap). Read on every Slack message
   * event (HOOK_SECRET_SLACK) and polled every ATLAS_SLACK_POLL_MIN minutes (default 3; 15 once Slack events are on).
   */
  atlasSlackOn: boolean;
  /** A client's change request in Slack marks the waiting campaign Changes Requested (Alex 2026-12-09). ATLAS_SLACK_CHANGES=off stops it. */
  atlasSlackChangesOn: boolean;
  atlasSlackPollMin: number;
  /** Slack user IDs of the Dulcy team (SLACK_DULCY_USERS, comma list; SLACK_APPROVERS always count): their messages are not "a client wrote". */
  slackDulcyUsers: string[];
  /** The model that sorts incoming mail (WATCH_MODEL, default Haiku 5.5; Alex 2026-12-04, API budget). */
  watchModel: string;
  /** The model of the AI company fit check (FIT_MODEL, default WATCH_MODEL = Haiku 5.5; Alex 2026-12-09: fast and cheap). */
  fitModel: string;
  /** Companies per fit-check AI call (FIT_BATCH, default 50) and calls at once (FIT_PARALLEL, default 16). */
  fitBatch: number;
  fitParallel: number;
  /** Fetch each company's homepage text from DiscoLike for the fit check (FIT_HOMEPAGE_TEXT, default on; off = 0/false),
   *  FIT_TEXT_PARALLEL at once (default 20). */
  fitHomepageText: boolean;
  fitTextParallel: number;
  /** Most seconds one fit check spends pulling homepage text (FIT_TEXT_BUDGET_S, default 180). DiscoLike rate-limits
   *  this call (~45 a minute, live 2026-12-09), so text is a second look for cuts and thin data, never a wait. */
  fitTextBudgetS: number;
  /** Alex's time zone for meeting times in watch messages (ALEX_TIME_ZONE, default America/New_York). */
  alexTimeZone: string;
  /** HQ Today: keep its copies warm, re-read every this many minutes while an owner used HQ in the last 30 (0 = off; 2026-11-29). */
  todayRefreshMin: number;
  /** n8n public API (Settings → n8n API) for Riley's error sweep; optional. */
  n8nApiKey: string;
  n8nBaseUrl: string;
  /**
   * Make (make.com) API, read only for HQ chat (Alex 2026-12-11: agents must investigate across every system).
   * MAKE_API_TOKEN (Make → Profile → API access; scopes scenarios:read), MAKE_BASE_URL (zone, default
   * https://us1.make.com/api/v2), MAKE_TEAM_ID (default 629049). No token = the Make tools say "not connected".
   */
  makeApiToken: string;
  makeBaseUrl: string;
  makeTeamId: string;
  /**
   * AI spend daily alert (Alex 2026-12-11): when today's (ET) Claude + OpenAI spend passes this many dollars, Ledger
   * posts ONE report in HQ that day (hq/aiSpend.ts). AI_SPEND_ALERT_USD, default 40; 0 = off. Never a call or a text.
   */
  aiSpendAlertUsd: number;
  /**
   * Content Center in the engine (Alex 2026-12-07: "move this in the engine now same for the whole content center").
   * CONTENT_ENGINE=on: HQ's Sync Frame.io / Edit full video / Create short clips / Check clip status run as engine jobs
   * (hq/contentJobs.ts) instead of the n8n workflows. Off (default) = the n8n path, unchanged.
   */
  contentEngine: boolean;
  /**
   * Content autopilot (Alex 2026-12-09: "Yes, fully automatic"). With CONTENT_ENGINE=on, Sienna starts the full edit
   * when the recording is found, starts the short clips once Alex approved the edit and the thumbnail, approves the
   * clips she passed and schedules their posts (hq/contentAutopilot.ts). CONTENT_AUTOPILOT=off is the stop button.
   * Default on.
   */
  contentAutopilot: boolean;
  /**
   * Instagram story posting (Alex 2026-12-10: "Sienna's making the whole thing and uploading and scheduling the
   * stories"). IG_USER_ID = the Instagram professional account's id, IG_ACCESS_TOKEN = a token with
   * instagram_business_content_publish (Instagram Login), IG_API_URL (default https://graph.instagram.com/v24.0). Without both, nothing posts.
   */
  igUserId?: string;
  igAccessToken?: string;
  igApiUrl: string;
  /** OpusClip API key (OPUSCLIP_API_KEY) and address (OPUSCLIP_API_URL, default https://api.opus.pro). */
  opusclipApiKey?: string;
  opusclipApiUrl: string;
  /** Frame.io V4 through Adobe IMS (FRAMEIO_CLIENT_ID / FRAMEIO_CLIENT_SECRET: an "OAuth Web App" credential in the Adobe Developer Console). */
  frameioClientId?: string;
  frameioClientSecret?: string;
  frameioImsUrl: string;
  frameioApiUrl: string;
  /**
   * Agents start instantly (Alex 2026-11-28): each agent's Claude Code routine API trigger, from
   * <AGENT>_FIRE_URL + <AGENT>_FIRE_TOKEN (e.g. RILEY_FIRE_URL / RILEY_FIRE_TOKEN). Keyed by the agent
   * name ('Riley'). An agent without both runs only when started by hand. The token is never logged.
   */
  agentFire: Record<string, { url: string; token: string }>;
  /**
   * HQ Content (round 5): the n8n webhooks the Content Center's buttons call. Each is a full URL from
   * CONTENT_HOOK_<NAME> (SCRIPT, THUMBNAIL, THUMBNAIL_REVISE, YOUTUBE, DISTRIBUTION, SCHEDULE,
   * NEWSLETTER, FRAMER, CLIP_REVIEW, STORY). The paths are secret (the webhooks have no auth), so they are never in the repo.
   * A missing one is read once from n8n (N8N_API_KEY) and joined to CONTENT_WEBHOOK_BASE.
   */
  contentHooks: Record<string, string>;
  /**
   * Content Center step 4 (2026-12-07): the Framer blog relay the n8n flow "Publish Framer Blog Draft" called, now called by
   * the engine (it is on n8n's docker network). FRAMER_RELAY_URL (default http://framer-blog-relay:8787) and
   * FRAMER_RELAY_AUTH = "Header-Name: value" (the same header the n8n credential sends; never logged). Without the auth
   * the Framer draft still goes through n8n.
   */
  framerRelayUrl: string;
  framerRelayAuth?: string;
  contentWebhookBase: string;
  /**
   * "Approve & post everywhere" (Alex 2026-12-06): X and LinkedIn posts go out through Typefully.
   * TYPEFULLY_API_KEY (never logged or shown) and TYPEFULLY_SOCIAL_SET_ID (Alex's set: X + LinkedIn).
   * Without the key, X and LinkedIn stay "approved, post by hand".
   */
  typefullyApiKey: string;
  typefullySocialSetId: string;
  /**
   * Final-clip approval from HQ (2026-11-28): CONTENT_REVIEW_SECRET (32+ characters; the same value as the
   * n8n variable of that name). Only used when the engine's Airtable token is not Alex's own login: HQ then
   * signs the Review Intent it wrote (HMAC-SHA256) so the n8n clip-review check can accept it. '' = off.
   */
  contentReviewSecret: string;
  /** Alex's Mac YouTube uploader (2026-12-09): MAC_UPLOADER_KEY (32+ characters, the same value as ~/dulcy-agents/youtube-uploader/.key). '' = off. */
  macUploaderKey: string;
  /**
   * HQ center parity (2026-11-28): the two webhooks the Campaign Center keeps outside the engine.
   * Sync with Bison = the full campaign sync relay (BISON_SYNC_WEBHOOK_URL, default the relay the screen
   * calls); Sync Bison Senders = n8n (BISON_SENDER_SYNC_WEBHOOK_URL: its path is secret, never in the repo).
   */
  bisonSyncWebhookUrl: string;
  bisonSenderSyncWebhookUrl: string;
  siennaIdeasHour: number;
  siennaPrepHour: number;
  siennaChannel: string;
  /** Discord bot token (Agency Ignition server, read only) and the channel IDs Sienna reads for ideas. */
  discordBotToken?: string;
  siennaDiscordChannels: string[];
  discordBaseUrl?: string;
  /** Tests only: where Sienna reads creator feeds and Reddit (real hosts when unset). */
  sourceFeedsBaseUrl?: string;
  ledgerReportHour: number;
  ledgerChannel: string;
  ledgerCheckEveryMin: number;
  ledgerCheckChannel: string;
  /** Dulcy calendar service (client calendars) and its read-only token. */
  calendarUrl: string;
  calendarReaderToken?: string;
  /** Optional: token that may call the calendar service's /calendar/admin/request-invite (HQ "Get calendar link"). The service's inviter token is enough. */
  calendarAdminToken?: string;
  /** Calendar service token that may book (POST /calendar/admin/book). Without it Echo never books: it drafts "I'll send the invite over" for a person. */
  calendarBookerToken?: string;
  /** Engine sends approved replies for every workspace (off until the n8n sender is switched off). */
  replySenderOn: boolean;
  /** Max provider units (credits/rows) per job, per provider. */
  capPerJob: number;
  /** Max provider units per day, per provider. */
  capPerDay: number;
  /** Providers with no cap at all (Alex 2026-11-22: company and contact searches run to the
   *  requested size; the Expansion Target is the limit). Default: discolike. */
  /** From this date the legacy DiscoLike contact options use the Contacts run (DiscoLike retires them 2026-12-31). */
  legacyContactsEnd?: string;
  /** LIST_YIELD_ESTIMATES (JSON, e.g. {"agency_tech":0.9,"other_b2b":0.5}): expected verified leads per
   *  usable company by audience, before a list measures its own (leadlist/ladder.ts; Alex 2026-11-30). */
  listYieldEstimates?: Record<string, number> | null;
  /** LEAD_MAX_CLIENTS (comma list of client names or Workspace record ids): lead-maxing clients, whose campaign lists go
   *  as big as the market allows (Alex 2026-11-30: "Twenty West"). Default: Twenty West. */
  leadMaxClients?: string[];
  capFreeProviders: string[];
  /** A step running longer than this is treated as stuck. */
  stepTimeoutMs: number;
  /** How long a worker holds a job before it must renew. */
  leaseMs: number;
  /** Requests older than this are rejected (replay protection). */
  maxRequestAgeMs: number;
  workerId: string;
  /** MillionVerifier API key (server .env only). Free status checks need it too. */
  millionVerifierApiKey?: string;
  millionVerifierBaseUrl: string;
  leadMagicApiKey?: string;
  leadMagicBaseUrl: string;
  /** LEADMAGIC_MODE: single (default, Alex 2026-11-25: parallel single Email Finder calls, near the 300/min limit) or bulk (LeadMagic's bulk queue, ~19 rows/min seen). */
  leadMagicMode: 'single' | 'bulk';
  /** Single mode: calls at once (LEADMAGIC_CONCURRENCY, default 40) and per minute (LEADMAGIC_PER_MIN, default 250). */
  leadMagicConcurrency: number;
  leadMagicPerMin: number;
  /** A direct contact that already has an email MillionVerifier could not confirm goes to LeadMagic's Email Validation
   *  (verifier-only), not the finder (LEADMAGIC_VALIDATE_EXISTING, default on; 0 = finder for everyone, as before). */
  leadMagicValidateExisting: boolean;
  /** Bulk mode: people per job (LEADMAGIC_BULK_BATCH, default 250) and jobs submitted / read at once (LEADMAGIC_BULK_PARALLEL, default 4). */
  leadMagicBulkBatch: number;
  leadMagicBulkParallel: number;
  /** Bulk mode: how often running jobs are read (LEADMAGIC_POLL_MS, default 30 s; free). */
  leadMagicPollMs: number;
  /** Bulk mode: a job at LEADMAGIC_STALL_PCT (95) % with no new row for LEADMAGIC_STALL_MIN (15) min, or anything still
   *  running LEADMAGIC_MAX_WAIT_MIN (120) min after the first submit, is not waited on: its pending people are left out unverified. */
  leadMagicStallPct: number;
  /** "Get phone numbers" (2026-11-30, leadlist/phones.ts): LeadMagic credits per mobile number found (LEADMAGIC_MOBILE_CREDITS,
   *  default 5; nothing is charged when no number is found) and calls at once (LEADMAGIC_MOBILE_CONCURRENCY, default 20). */
  leadMagicMobileCredits: number;
  leadMagicMobileConcurrency: number;
  /** "Get phone numbers" finds a missing LinkedIn profile first (2026-11-30) with Serper's Google search: SERPER_API_KEY
   *  (unset = no search; those people are skipped and counted), SERPER_BASE_URL, SERPER_COST_PER_SEARCH (US$, default
   *  0.001, for the preview) and SERPER_CONCURRENCY (searches at once, default 5). */
  serperApiKey?: string;
  serperBaseUrl: string;
  serperCostPerSearch: number;
  serperConcurrency: number;
  leadMagicStallMin: number;
  leadMagicMaxWaitMin: number;
  /** How often a waiting verification job checks MillionVerifier again. */
  verifyPollMs: number;
  /** A MillionVerifier file at or above this percent (MV_STALL_PCT, default 95) ... */
  mvStallPct: number;
  /** ... with no progress for this many minutes (MV_STALL_MIN, default 30) is stalled: stopped, its checked emails used (2026-11-30). */
  mvStallMin: number;
  /** Automated QA sets aside at most max(5, this % of the rows) still-broken rows to pass a list (QA_AUTO_CUT_MAX_PCT, default 1; 2026-11-30). */
  qaAutoCutMaxPct: number;
  /** MV_STOP_PATH: the stop call's path when MillionVerifier moves it (default bulkapi/stop, then bulkapi/v2/stop). */
  mvStopPath?: string;
  /** Google service-account key file (read-only Sheets access), on the server only. */
  googleKeyFile: string;
  /** Workspace user the service account reads as (domain-wide delegation). */
  googleImpersonateUser?: string;
  googleSheetsBaseUrl: string;
  /** OAuth scope asked for; must match domain-wide delegation exactly (read + write since 2026-11-18). */
  googleScope: string;
  /** Stages allowed to make real calls while DRY_RUN stays on for everything else. */
  liveStages: string[];
  /** EmailBison API keys per workspace, from EMAILBISON_KEY_<WORKSPACE> (server .env only). */
  emailBisonKeys: Record<string, string>;
  emailBisonBaseUrl: string;
  /** EmailBison workspace (team) IDs per workspace name, from EMAILBISON_TEAM_<WORKSPACE>. */
  emailBisonTeams: Record<string, number>;
  /** How often a waiting campaign build checks EmailBison again (imports, lead totals). */
  bisonPollMs: number;
  /** Bounce check: run every N minutes (0 = off) for these workspaces. */
  bounceCheckEveryMin: number;
  bounceCheckWorkspaces: string[];
  /** With BOUNCE_CHECK_WORKSPACES=all: the key (EMAILBISON_KEY_<NAME>) used to reach every workspace. */
  bounceCheckKey: string;
  /**
   * inbox.reconcile (Alex 2026-11-28: "we don't lose any conversations"): every EmailBison reply has its Airtable
   * Emails row. INBOX_RECONCILE=off stops it (default on: a dry run only reports until inbox.reconcile is in LIVE_STAGES).
   * RECONCILE_DAYS (7), RECONCILE_MAX_PAGES per workspace (20 × 15 replies), RECONCILE_GRACE_MIN (10: newer replies are
   * left to the n8n intake), RECONCILE_MAX_WRITES per run (50), RECONCILE_PACE_MS between EmailBison reads (300),
   * RECONCILE_DELAY_MIN after a reply webhook (15: the n8n intake goes first).
   */
  reconcileOn: boolean;
  reconcileDays: number;
  reconcileMaxPages: number;
  reconcileGraceMin: number;
  reconcileMaxWrites: number;
  reconcilePaceMs: number;
  reconcileDelayMin: number;
  /** DiscoLike API key (server .env only) and base URL. */
  discoLikeApiKey?: string;
  discoLikeBaseUrl: string;
  /** OpenAI: ONE call per lead list for its profile (server .env only). */
  openAiApiKey?: string;
  openAiModel: string;
  /** Model for Generate filters (the old n8n keyword review used gpt-5.6). */
  openAiFilterModel: string;
  /** Generate filters (Alex, 2026-11-23): lookalike companies pulled for the label analysis (max 1000). */
  filterAnalysisCompanies: number;
  /** Generate filters size goal (soft, never a lock): default final leads when no campaign inboxes are linked. */
  defaultLeadGoal: number;
  /** Final leads per company (lead goal / this = companies needed). */
  leadsPerCompany: number;
  /** Share of DiscoLike's free count that turns out real (Alex: 50-70%). */
  countYield: number;
  /** Generate filters auto-tune (Alex, 2026-11-30): try a few filter variants (free counts + a small company
   *  sample each), pick the one that reaches the goal at the usable bar. FILTER_TUNE=false switches it off. */
  filterTune: boolean;
  /** Companies per variant sample (TUNE_SAMPLE_COMPANIES, 5-100) and how many variants are sampled (TUNE_MAX_SAMPLED, 1-5). */
  tuneSampleSize: number;
  tuneMaxSampled: number;
  /** The usable bar a tuned variant must reach (TUNE_MIN_USABLE, the sample's Passed line 0.8). */
  tuneMinUsable: number;
  openAiBaseUrl: string;
  /** Airtable token for the engine (server .env only), the base, and how often buttons are checked (0 = off). */
  airtableApiKey?: string;
  airtableBaseId: string;
  airtableBaseUrl: string;
  airtablePollMs: number;
  /** EmailBison key name (EMAILBISON_KEY_<NAME>) used for Airtable campaign builds; with a workspace ID the workspace's own key is used instead (never switched, 2026-12-01). */
  emailBisonBuildWorkspace: string;
  /** Dulcy HQ (the private web app): its host name, the session-cookie key (HQ is off without it),
   *  optional Google sign-in, where the built web files are, and the chat cost guard. */
  hqHost: string;
  hqPublicUrl: string;
  /** The client portal's own host (portal.dulcy.io): only the portal shell and the portal + login APIs answer there. */
  portalHost: string;
  /** Where setup / reset links point (default https://PORTAL_HOST; before the DNS switch https://hq.dulcy.io/portal). */
  portalPublicUrl: string;
  /** Schedule Meeting: the booking page the portal links to (Softr's page was a custom-code block; the URL is Alex's to set). */
  portalMeetingUrl: string;
  /** Round 2 (2026-11-30): the "Sales Training with Alexander" booking page (PORTAL_TRAINING_URL). */
  portalTrainingUrl: string;
  /** Portal footer (2026-11-30): "Questions? Message us in your Slack channel with us, or email <this>" (PORTAL_CONTACT_EMAIL). */
  portalContactEmail: string;
  /** Portal warmer (2026-11-30): minutes between background reads of an active client's tables (PORTAL_WARM_MIN; 0 = off). */
  portalWarmMin: number;
  /** Client notification settings (2026-11-30): the long-text field on Workspace IDs the prefs are copied to as JSON
   *  (CLIENT_NOTIFY_PREFS_FIELD, default "Client Notification Prefs"; "off" = never write Airtable). Postgres is the source. */
  clientNotifyPrefsField: string;
  /** Client notification emails (2026-12-01, portalNotify.ts): minutes between looks for new client notifications to email
   *  to the client logins that chose Email (CLIENT_NOTIFY_EMAIL_MIN, default 3; 0 = off). Needs SMTP_USER + SMTP_PASS. */
  clientNotifyEmailMin: number;
  /** "Campaign ready for your review" sent by the engine instead of the Airtable automation (2026-12-01, hq/reviewNotice.ts):
   *  REVIEW_NOTICE_BY_ENGINE=on (default off). Only submissions after it is first seen on; the ledger stops doubles. */
  reviewNoticeByEngine: boolean;
  /** Minutes between looks for new campaign review submissions (REVIEW_NOTICE_EVERY_MIN, default 2; 0 = off). */
  reviewNoticeEveryMin: number;
  /** Client notification texts (2026-12-01, portalSms.ts): minutes between looks for new client notifications to text to
   *  the client logins that chose Text and saved a mobile number (CLIENT_NOTIFY_SMS_MIN, default 3; 0 = off). Needs the
   *  Twilio values (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN or an API key, TWILIO_FROM); not URGENT_CALLS. */
  clientNotifySmsMin: number;
  hqSessionSecret?: string;
  hqGoogleClientId?: string;
  hqGoogleClientSecret?: string;
  /**
   * Optional separate Google OAuth client for Connect Gmail (GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET, 2026-11-30), e.g. a
   * project with an Internal consent screen while sign-in's is External for the portal. Unset: HQ_GOOGLE_CLIENT_* is used.
   */
  gmailClientId?: string;
  gmailClientSecret?: string;
  hqGoogleAuthUrl: string;
  hqGoogleTokenUrl: string;
  /**
   * MONEY_REQUIRES_GOOGLE=on (default off, Alex 2026-11-28 for Plaid's security review): every owner money
   * route needs a session made through Google sign-in (Google's 2-step). Fails closed when Google sign-in is
   * not set up. Switch on only after Google sign-in is confirmed working.
   */
  moneyRequiresGoogle: boolean;
  hqWebDir: string;
  /**
   * Tool rounds per chat answer, for everyone and every surface (HQ_CHAT_MAX_ROUNDS, default 40; Alex 2026-12-11:
   * "all agents need to be able to be smart"). Only a runaway guard: voice keeps its quick 4 (chat.ts VOICE_MAX_ROUNDS).
   */
  hqChatMaxRounds: number;
  /** Model for the owner's own chats, typed and phone calls (the strong model; voice and team members stay on lightModel). */
  hqChatOwnerModel: string;
  /** Airtable → Postgres copy (migration step 1, Alex 2026-12-10): on unless AIRTABLE_MIRROR=off. Read-only on Airtable. */
  airtableMirrorOn: boolean;
  /** Second look at chat answers with numbers or facts before they are saved (ANSWER_CHECK, default on; Alex 2026-12-10). */
  answerCheckOn: boolean;
  /** The cheap model that does that check (CHECK_MODEL, default WATCH_MODEL = Haiku 5.5). */
  checkModel: string;
  /** Wait between the copy's own Airtable reads (ms, default 1000: about 1 a second, well under Airtable's 5). */
  airtableMirrorGapMs: number;
  /** At most this many Airtable reads per copy run (one run a minute). */
  airtableMirrorPagesPerRun: number;
  /** Airtable attachments copied to the server (on with the mirror unless AIRTABLE_MIRROR_FILES=off). */
  airtableMirrorFilesOn: boolean;
  /** Where the copied attachments go (a Docker volume). */
  airtableMirrorFilesDir: string;
  hqChatMaxTokens: number;
  /**
   * HQ Chat files (Alex 2026-11-29: attach documents, photos and PDFs both ways). Files stay on the
   * server disk (HQ_CHAT_FILES_DIR, a persistent volume) and in hq_chat_files; owner only.
   */
  hqChatFilesDir: string;
  /** Per file (HQ_CHAT_FILE_MAX_MB, default 20). */
  hqChatFileMaxBytes: number;
  /** Per message (HQ_CHAT_FILES_PER_MESSAGE, default 5). */
  hqChatFilesPerMessage: number;
  /** Images + PDFs sent to the agent in one turn (HQ_CHAT_FILES_MODEL_MAX_MB, default 10): a bigger file is not read and the chat says so. */
  hqChatFilesModelMaxBytes: number;
  /** PDF pages the agent reads in one turn (HQ_CHAT_PDF_MAX_PAGES, default 40). */
  hqChatPdfMaxPages: number;
  /** Text read out of one docx / xlsx / csv / txt / md file (HQ_CHAT_FILE_TEXT_MAX, characters, default 60,000). */
  hqChatFileTextMax: number;
  /**
   * The engine's own Slack posts that HQ now covers are OFF by default (Alex 2026-11-30: "I'm getting at least 100+
   * notifications a day ... Slack only for client channels"). SLACK_OFF lists the groups that stay off (default
   * "alerts,reports,decisions"; "none" = all back on). SLACK_REPORTS / SLACK_DECISIONS / SLACK_ALERTS (on|off) win when set.
   */
  slackOff: string[];
  /** Agent reports (Ada brief, Atlas health, Cole review, Ledger, Sienna) also post to Slack. Default off (group "reports"). */
  slackReportsOn: boolean;
  /** The engine's webhook alerts (SLACK_WEBHOOK_URL): failed jobs, bounce pauses, launch refused, account health. Default off (group "alerts"). */
  slackAlertsOn: boolean;
  /** New Decisions are posted to Slack for ✅/❌. Default off (group "decisions", 2026-11-30): decided in HQ (or Airtable) only. */
  slackDecisionsOn: boolean;
  /** HQ phone notifications (Web Push), Alex 2026-11-27. HQ_PUSH=off stops the watch loop (the settings page still works). */
  hqPushOn: boolean;
  /** Optional VAPID key pair (base64url). Without it the engine makes one on first start and keeps it in Postgres. */
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  /** VAPID subject: mailto:<address> or an https:// URL (default: HQ_PUBLIC_URL). No personal address in code. */
  vapidSubject?: string;
  /**
   * Talk to the agents by voice in HQ (Alex 2026-11-28). VOICE=on switches it on (default off). Speech to
   * text and text to speech use OpenAI (OPENAI_API_KEY); the answer itself is the normal chat (Claude).
   */
  voiceOn: boolean;
  /** OPENAI_STT_MODEL (default gpt-4o-mini-transcribe; whisper-1 also works). */
  openAiSttModel: string;
  /** OPENAI_TTS_MODEL (default gpt-4o-mini-tts) and OPENAI_TTS_VOICE (default coral). */
  openAiTtsModel: string;
  openAiTtsVoice: string;
  /** Optional override per agent: OPENAI_TTS_VOICES="Cole:verse" (else the built-in AGENT_VOICES in hq/voice.ts; OPENAI_TTS_VOICE for anyone else). */
  openAiTtsVoices: Record<string, string>;
  /** Longest clip (seconds, at most 60) and voice turns per person per hour. */
  voiceMaxSeconds: number;
  voiceTurnsPerHour: number;
  /**
   * Dictation in HQ Chat (Alex 2026-11-30: "a microphone that is for dictating"): speak, the words land in
   * the message box (not sent). Needs only OPENAI_API_KEY (not VOICE=on). DICTATE=off hides it.
   * DICTATE_MAX_SECONDS (default 120, 10-300) per clip; DICTATE_PER_HOUR (default 60) clips per person.
   */
  dictateOn: boolean;
  dictateMaxSeconds: number;
  dictatePerHour: number;
  /**
   * Urgent phone calls (Alex 2026-11-29): the engine calls (and then texts) ONE number, Alex's mobile, from the
   * Twilio number. Off unless URGENT_CALLS=on and every Twilio value is set and valid (hq/urgentQueue.ts
   * urgentState). Never logged, never returned by an API, never in a commit: they live in the server .env only.
   */
  urgentCallsOn: boolean;
  twilioAccountSid?: string;
  /** TWILIO_AUTH_TOKEN, or an API key (TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET). The status webhook check needs the auth token. */
  twilioAuthToken?: string;
  twilioApiKeySid?: string;
  twilioApiKeySecret?: string;
  /** TWILIO_FROM: the Twilio number (+E.164). URGENT_CALL_TO: Alex's mobile (+E.164), the only number ever called or texted. */
  twilioFrom?: string;
  urgentCallTo?: string;
  /**
   * Talk back on urgent calls (Alex 2026-11-30): after the message the agent asks "Anything you want to know?" and
   * answers by phone (hq/urgentTalk.ts). URGENT_TALK=off makes the calls one-way again. Also needs TWILIO_AUTH_TOKEN
   * (every webhook is checked with Twilio's signature) and chat (ANTHROPIC_API_KEY).
   */
  urgentTalkOn: boolean;
  /**
   * Ada texts Alex first (Alex 2026-12-11): a short SMS when something needs him (a time-sensitive card, a client
   * problem, something stuck), from the same Twilio number to the same number as urgent calls (hq/adaTexts.ts).
   * On by default once urgent calls are set up; ADA_TEXTS=off forces it off. ADA_TEXTS_PER_DAY caps it (default 3).
   */
  adaTextsOn: boolean;
  adaTextsPerDay: number;
  /** Prospect email replies that need Alex are also posted in HQ chat (Echo / Cole). Off by default: they stay in
   *  Decisions only (Alex 2026-11-30: "the email replies should stick to the decisions"). REPLY_CHAT_MESSAGES=on. */
  replyChatMessages: boolean;
  /**
   * Deploy needed (Alex 2026-11-29): the commit this engine was deployed from (ENGINE_COMMIT, set by
   * deploy/deploy.sh; empty = unknown → HQ shows nothing), a read-only GitHub token (GITHUB_TOKEN,
   * fine-grained, Contents: read on this repo; empty = the feature is off) and the repo (GITHUB_REPO,
   * default scale-collab/dulcy-os). The token is never logged and never returned by an API.
   */
  engineCommit: string;
  githubToken?: string;
  githubRepo: string;
  githubApiUrl: string;
  /**
   * Payroll via Wise (Alex 2026-11-30: the same $200 every 2 weeks). Ledger posts a one-tap Pay card on the due date;
   * only Alex's tap sends it through the Wise API (hq/payroll.ts), once per pay date (receipt + Wise idempotency key).
   * WISE_API_TOKEN is a secret: set on the server with `read -s`, only ever put in the Authorization header, never
   * logged or returned. WISE_PAYROLL_RECIPIENT_ID: the Wise recipient account id. WISE_PROFILE_ID: optional (default:
   * the business profile). PAYROLL_AMOUNT / PAYROLL_CURRENCY: default 200 USD. PAYROLL_FIRST_DATE: one past pay date
   * (YYYY-MM-DD), then every PAYROLL_EVERY_DAYS (14); without it the PM "payroll" task's due date is the pay date.
   * PAYROLL=off stops the cards.
   */
  wiseApiToken?: string;
  wiseApiUrl: string;
  wiseProfileId?: string;
  wisePayrollRecipientId?: string;
  payrollAmount: number;
  payrollCurrency: string;
  payrollFirstDate?: string;
  payrollEveryDays: number;
  payrollOn: boolean;
  /**
   * Pay-per-qualified-call billing (Ledger, Alex 2026-12-01; replaces the unfinished n8n DulcyPPCInvoice01). PPC_BILLING=on:
   * Ledger makes each pay-per-call client's Xero DRAFT invoice + one card on its billing day, and `ppc-billing --yes` works.
   * Off (default): only the dry run. Sending / charging on ✅ is a separate switch: ledger.ppc_send in LIVE_STAGES.
   */
  ppcBillingOn: boolean;
  /** Xero sales account code for the call lines (PPC_XERO_ACCOUNT_CODE); empty = the client's last invoice's code. */
  ppcXeroAccountCode: string;
  /** Xero account code Commas payments are recorded to (PPC_COMMAS_ACCOUNT_CODE); empty = the Commas / Fanbasis account by name. */
  ppcCommasAccountCode: string;
  /** At most this many Cole recording reviews per client per run (PPC_MAX_REVIEWS, default 10). */
  ppcMaxReviews: number;
}

/** ENGINE_COMMIT → a lowercase 40-character sha, or '' (unknown: anything else). */
/** An IANA time zone name the runtime knows, else undefined. Pure. */
export function validTimeZone(x: unknown): string | undefined {
  const z = String(x ?? '').trim();
  if (!z) return undefined;
  try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return z; } catch { return undefined; }
}

export function cleanCommit(x: unknown): string {
  const s = String(x ?? '').trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(s) ? s : '';
}
/** GITHUB_REPO → "owner/name" (letters, digits, . _ -), else the default. */
export function cleanRepo(x: unknown): string {
  const s = String(x ?? '').trim();
  return /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(s) ? s : 'scale-collab/dulcy-os';
}

/** <AGENT>_FIRE_URL (https only) + <AGENT>_FIRE_TOKEN pairs → { Agent: { url, token } }. */
export function fireTargets(env: NodeJS.ProcessEnv): Record<string, { url: string; token: string }> {
  const out: Record<string, { url: string; token: string }> = {};
  for (const k of Object.keys(env)) {
    const m = /^([A-Z][A-Z0-9]{1,30})_FIRE_URL$/.exec(k);
    if (!m) continue;
    const url = String(env[k] ?? '').trim(); const token = String(env[`${m[1]}_FIRE_TOKEN`] ?? '').trim();
    if (!/^https:\/\/[^\s"'<>]+$/.test(url) || !token || /\s/.test(token)) continue;
    out[m[1][0] + m[1].slice(1).toLowerCase()] = { url, token };
  }
  return out;
}

/** ENGINE_SPINTAX: the engine runs spintax QA (default on; "off" = the old n8n path). Pure. */
export function engineSpintaxOn(env: Record<string, string | undefined> = process.env): boolean {
  // Needs the EmailGuard key: without it the old n8n path stays, so a deploy before the key is added breaks nothing.
  return (env.ENGINE_SPINTAX ?? 'on').trim().toLowerCase() !== 'off' && Boolean(env.EMAILGUARD_API_KEY);
}

export function loadConfig(env = process.env): Config {
  const engineSecret = env.ENGINE_SECRET ?? '';
  if (engineSecret.length < 32) throw new Error('ENGINE_SECRET must be set (32+ characters)');
  const databaseUrl = env.DATABASE_URL ?? '';
  if (!databaseUrl) throw new Error('DATABASE_URL must be set');
  const onOff = (name: string) => (env[name] || '').toLowerCase() === 'on';
  return {
    hookSecrets: Object.fromEntries(HOOK_SOURCES.map((k) => [k, (env[`HOOK_SECRET_${k.toUpperCase()}`] ?? '').trim()]).filter(([, v]) => v.length >= 16)),
    hookSecretsEnv: Object.fromEntries(HOOK_SOURCES.map((k) => [k, (env[`HOOK_SECRET_${k.toUpperCase()}`] ?? '').trim()]).filter(([, v]) => v.length >= 16)),
    hookPending: {},
    enginePublicUrl: (env.ENGINE_PUBLIC_URL || `https://${(env.ENGINE_HOST || 'engine.dulcy.io').trim().toLowerCase()}`).trim().replace(/\/+$/, ''),
    instantWindowSec: Math.max(5, Math.min(300, num('INSTANT_WINDOW_SEC', 30, env))),
    bounceWindowSec: Math.max(5, Math.min(3600, num('BOUNCE_CHECK_WINDOW_SEC', 120, env))),
    backupEveryMin: Object.fromEntries(INSTANT_KEYS.map((k) => [k, Math.max(0, num(backupEnvName(k), 60, env))])),
    seanOn: onOff('SEAN') || num('SEAN_EVERY_MIN', 0, env) > 0,
    bounceCheckOn: onOff('BOUNCE_CHECK') || num('BOUNCE_CHECK_EVERY_MIN', 0, env) > 0,
    accountHealthOn: onOff('ACCOUNT_HEALTH') || num('ACCOUNT_HEALTH_EVERY_MIN', 0, env) > 0,
    ledgerCheckOn: onOff('LEDGER_CHECK') || num('LEDGER_CHECK_EVERY_MIN', 0, env) > 0,
    seanFollowupEveryMin: Math.max(0, num('SEAN_FOLLOWUP_EVERY_MIN', 60, env)),
    port: num('PORT', 8080, env),
    databaseUrl,
    engineSecret,
    // Paid calls stay OFF unless DRY_RUN is explicitly "false".
    dryRun: (env.DRY_RUN ?? 'true').toLowerCase() !== 'false',
    slackWebhookUrl: env.SLACK_WEBHOOK_URL || undefined,
    slackBotToken: env.SLACK_BOT_TOKEN || undefined,
    slackBaseUrl: env.SLACK_BASE_URL || 'https://slack.com/api',
    slackDecisionsChannel: env.SLACK_DECISIONS_CHANNEL || 'C0B581HNSMR',
    slackApprovers: (env.SLACK_APPROVERS ?? 'U070Z26377C,U0ADSEJ9SDR').split(',').map((x) => x.trim()).filter(Boolean),
    decisionsPollMs: num('DECISIONS_POLL_MS', 30_000, env),
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    claudeModel: env.CLAUDE_MODEL || 'claude-opus-5-5',
    lightModel: (env.LIGHT_MODEL ?? '').trim() || 'claude-sonnet-5-5',
    echoModel: (env.ECHO_MODEL ?? '').trim() || (env.LIGHT_MODEL ?? '').trim() || 'claude-sonnet-5-5',
    anthropicBaseUrl: env.ANTHROPIC_BASE_URL || undefined,
    engineSpintaxOn: engineSpintaxOn(env),
    emailGuardApiKey: env.EMAILGUARD_API_KEY || undefined,
    emailGuardBaseUrl: env.EMAILGUARD_BASE_URL || 'https://app.emailguard.io',
    claudePrices: {
      input: price(env.CLAUDE_PRICE_INPUT_PER_MTOK), output: price(env.CLAUDE_PRICE_OUTPUT_PER_MTOK),
      cacheRead: price(env.CLAUDE_PRICE_CACHE_READ_PER_MTOK), cacheWrite: price(env.CLAUDE_PRICE_CACHE_WRITE_PER_MTOK),
    },
    knowledgeDir: env.KNOWLEDGE_DIR || '/app/knowledge',
    seanEveryMin: num('SEAN_EVERY_MIN', 0, env),
    seanDays: num('SEAN_DAYS', 14, env),
    seanMaxPerRun: num('SEAN_MAX_PER_RUN', 20, env),
    seanAutoSendOn: (env.SEAN_AUTO_SEND || 'on').toLowerCase() !== 'off',
    kpiTargets: kpiTargetsFrom(env),
    seanFollowupsOn: (env.SEAN_FOLLOWUPS || 'off').toLowerCase() === 'on',
    engineBounceWrites: (env.ENGINE_BOUNCE_WRITES || 'off').toLowerCase() === 'on',
    engineUntrackedWrites: (env.ENGINE_UNTRACKED_WRITES || 'off').toLowerCase() === 'on',
    engineManualSentWrites: (env.ENGINE_MANUAL_SENT_WRITES || 'off').toLowerCase() === 'on',
    accountHealthEveryMin: num('ACCOUNT_HEALTH_EVERY_MIN', 0, env),
    adaBriefOn: (env.ADA_BRIEF || 'off').toLowerCase() === 'on',
    adaBriefHour: num('ADA_BRIEF_HOUR', 8, env),
    adaChannel: (env.ADA_CHANNEL || 'U070Z26377C').trim(),
    // Alex 2026-11-25: start from the Friday 2026-11-27 tests (older results are not acted on).
    xeroClientId: env.XERO_CLIENT_ID || undefined,
    xeroClientSecret: env.XERO_CLIENT_SECRET || undefined,
    xeroRedirectUri: env.XERO_REDIRECT_URI || 'http://localhost:8765/callback',
    // New Xero apps (after 2026-03-02) only take granular scopes. Writes: bank transactions/transfers, payments, contacts (Alex 2026-11-25: Ledger prepares reconciliation; never deletes);
    // invoices (2026-12-01: pay-per-call billing makes DRAFT sales invoices and, on Alex's ✅ only, approves them). Needs one xero-connect again.
    xeroScopes: env.XERO_SCOPES || 'offline_access accounting.invoices accounting.banktransactions accounting.payments accounting.contacts accounting.reports.banksummary.read accounting.reports.profitandloss.read accounting.reports.aged.read accounting.settings.read',
    xeroTenantName: env.XERO_TENANT_NAME || 'Dulcy Media',
    xeroLoginUrl: env.XERO_LOGIN_URL || 'https://login.xero.com/identity/connect/authorize',
    xeroIdentityUrl: env.XERO_IDENTITY_URL || 'https://identity.xero.com',
    xeroApiUrl: env.XERO_API_URL || 'https://api.xero.com',
    mercuryToken: env.MERCURY_TOKEN || undefined,
    mercuryBaseUrl: env.MERCURY_BASE_URL || 'https://api.mercury.com/api/v1',
    plaidClientId: (env.PLAID_CLIENT_ID ?? '').trim() || undefined,
    plaidSecret: (env.PLAID_SECRET ?? '').trim() || undefined,
    plaidEnv: (env.PLAID_ENV ?? '').trim().toLowerCase() === 'sandbox' ? 'sandbox' : 'production',
    // Read-only products only: anything else (transfer, payment_initiation, auth…) is dropped.
    plaidProducts: ((p) => (p.length ? p : ['liabilities', 'transactions']))((env.PLAID_PRODUCTS || 'liabilities,transactions').split(',').map((x) => x.trim().toLowerCase()).filter((x) => ['liabilities', 'transactions', 'investments'].includes(x))),
    ledgerPrepFrom: (env.LEDGER_PREP_FROM || '2026-11-01').trim(),
    ledgerPrepHour: num('LEDGER_PREP_HOUR', 7, env),
    ledgerPrepWrite: (env.LEDGER_PREP_WRITE || 'off').toLowerCase() === 'on',
    atlasOn: (env.ATLAS || 'off').toLowerCase() === 'on',
    atlasCampaignsOn: (env.ATLAS_CAMPAIGNS || 'off').toLowerCase() === 'on',
    atlasOnboardingOn: (env.ATLAS_ONBOARDING || 'off').toLowerCase() === 'on',
    campaignPipelineEveryMin: num('CAMPAIGN_PIPELINE_EVERY_MIN', 5, env),
    campaignPlansMaxOpen: num('CAMPAIGN_PLANS_MAX_OPEN', 8, env), // Alex 2026-11-30: every client's campaigns past 60% get a plan (was 2 across all clients)
    plansPerClientMax: num('PLANS_PER_CLIENT_MAX', 5, env),
    atlasHour: num('ATLAS_HOUR', 9, env),
    atlasChannel: (env.ATLAS_CHANNEL || env.ADA_CHANNEL || 'U070Z26377C').trim(),
    coleOn: (env.COLE || 'off').toLowerCase() === 'on',
    coleEveryMin: num('COLE_EVERY_MIN', 60, env),
    coleMaxPerRun: num('COLE_MAX_PER_RUN', 3, env),
    coleFrom: (env.COLE_FROM || '').trim(),
    coleChannel: (env.COLE_CHANNEL || env.ADA_CHANNEL || 'U070Z26377C').trim(),
    fathomApiKey: env.FATHOM_API_KEY || undefined,
    fathomBaseUrl: env.FATHOM_BASE_URL || 'https://api.fathom.ai/external/v1',
    closeApiKey: env.CLOSE_API_KEY || undefined,
    portalCodeLeadId: /^lead_[A-Za-z0-9]+$/.test((env.CLOSE_PORTAL_LEAD_ID ?? '').trim()) ? (env.CLOSE_PORTAL_LEAD_ID ?? '').trim() : '',
    portalCodeSender: /^[^<>\n]{0,60}<[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+>$|^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test((env.PORTAL_CODE_SENDER ?? '').trim()) ? (env.PORTAL_CODE_SENDER ?? '').trim()
      : /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test((env.SMTP_USER ?? '').trim()) ? `Dulcy <${(env.SMTP_USER ?? '').trim()}>` : 'Dulcy <scale@dulcy.io>',
    closeSmsFrom: /^\+\d{8,15}$/.test((env.CLOSE_SMS_FROM ?? '').replace(/[\s().-]/g, '')) ? (env.CLOSE_SMS_FROM ?? '').replace(/[\s().-]/g, '') : '',
    closeSendFrom: /^[^<>\n]{0,60}<[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+>$|^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test((env.CLOSE_SEND_FROM ?? '').trim()) ? (env.CLOSE_SEND_FROM ?? '').trim() : '',
    smtpHost: (env.SMTP_HOST ?? '').trim() || 'smtp.gmail.com',
    smtpPort: num('SMTP_PORT', 465, env),
    smtpUser: (env.SMTP_USER ?? '').trim(),
    smtpPass: smtpPassword(env.SMTP_PASS),
    wonSyncEveryMin: num('WON_SYNC_EVERY_MIN', 30, env),
    siennaOn: (env.SIENNA || 'off').toLowerCase() === 'on',
    rileyOn: (env.RILEY || 'off').toLowerCase() === 'on',
    rileyEveryMin: num('RILEY_EVERY_MIN', 15, env),
    rileyN8nWatchMin: num('RILEY_N8N_WATCH_MIN', 15, env),
    coleInboundOn: (env.COLE_INBOUND || 'on').toLowerCase() !== 'off',
    coleNoShowOn: (env.COLE_NOSHOW || 'on').toLowerCase() !== 'off',
    closeNoShowSender: env.CLOSE_NOSHOW_SENDER_ACCOUNT_ID && env.CLOSE_NOSHOW_SENDER_EMAIL ? { accountId: env.CLOSE_NOSHOW_SENDER_ACCOUNT_ID, email: env.CLOSE_NOSHOW_SENDER_EMAIL, name: env.CLOSE_NOSHOW_SENDER_NAME || '' } : undefined,
    coleInboundDraftsOn: (env.COLE_INBOUND_DRAFTS || 'on').toLowerCase() !== 'off',
    coleGmailOn: (env.COLE_GMAIL || 'on').trim().toLowerCase() !== 'off',
    coleGmailEveryMin: Math.max(1, num('COLE_GMAIL_EVERY_MIN', 2, env)),
    draftAutoCloseOn: (env.DRAFT_AUTOCLOSE || 'on').trim().toLowerCase() !== 'off',
    atlasSlackOn: (env.ATLAS_SLACK || 'on').trim().toLowerCase() !== 'off',
    atlasSlackChangesOn: (env.ATLAS_SLACK_CHANGES || 'on').trim().toLowerCase() !== 'off',
    atlasSlackPollMin: Math.max(1, num('ATLAS_SLACK_POLL_MIN', 3, env)),
    slackDulcyUsers: (env.SLACK_DULCY_USERS ?? '').split(',').map((x) => x.trim()).filter((x) => /^[UW][A-Z0-9]{4,}$/.test(x)),
    watchModel: (env.WATCH_MODEL ?? '').trim() || 'claude-haiku-5-5',
    fitModel: (env.FIT_MODEL ?? '').trim() || (env.WATCH_MODEL ?? '').trim() || 'claude-haiku-5-5',
    fitBatch: Math.min(100, Math.max(5, num('FIT_BATCH', 50, env))),
    fitParallel: Math.min(32, Math.max(1, num('FIT_PARALLEL', 16, env))),
    fitHomepageText: !/^(0|false|off|no)$/i.test((env.FIT_HOMEPAGE_TEXT ?? '').trim()),
    fitTextParallel: Math.min(40, Math.max(1, num('FIT_TEXT_PARALLEL', 20, env))),
    fitTextBudgetS: Math.min(3600, Math.max(0, num('FIT_TEXT_BUDGET_S', 180, env))),
    alexTimeZone: validTimeZone(env.ALEX_TIME_ZONE) ?? 'America/New_York',
    todayRefreshMin: num('TODAY_REFRESH_MIN', 3, env),
    n8nApiKey: env.N8N_API_KEY || '',
    n8nBaseUrl: env.N8N_BASE_URL || 'http://localhost:5678',
    makeApiToken: (env.MAKE_API_TOKEN ?? '').trim(),
    makeBaseUrl: ((env.MAKE_BASE_URL ?? '').trim() || 'https://us1.make.com/api/v2').replace(/\/+$/, ''),
    makeTeamId: (env.MAKE_TEAM_ID ?? '').trim().replace(/\D/g, '') || '629049',
    aiSpendAlertUsd: Math.max(0, num('AI_SPEND_ALERT_USD', 40, env)),
    contentEngine: (env.CONTENT_ENGINE || 'off').trim().toLowerCase() === 'on',
    contentAutopilot: (env.CONTENT_AUTOPILOT || 'on').trim().toLowerCase() !== 'off',
    igUserId: (env.IG_USER_ID || '').trim() || undefined,
    igAccessToken: (env.IG_ACCESS_TOKEN || '').trim() || undefined,
    igApiUrl: (env.IG_API_URL || 'https://graph.instagram.com/v24.0').trim().replace(/\/+$/, ''),
    framerRelayUrl: (env.FRAMER_RELAY_URL || 'http://framer-blog-relay:8787').trim().replace(/\/+$/, ''),
    framerRelayAuth: (env.FRAMER_RELAY_AUTH || '').trim() || undefined,
    opusclipApiKey: (env.OPUSCLIP_API_KEY || '').trim() || undefined,
    opusclipApiUrl: (env.OPUSCLIP_API_URL || 'https://api.opus.pro').trim().replace(/\/+$/, ''),
    frameioClientId: (env.FRAMEIO_CLIENT_ID || '').trim() || undefined,
    frameioClientSecret: (env.FRAMEIO_CLIENT_SECRET || '').trim() || undefined,
    frameioImsUrl: (env.FRAMEIO_IMS_URL || 'https://ims-na1.adobelogin.com').trim().replace(/\/+$/, ''),
    frameioApiUrl: (env.FRAMEIO_API_URL || 'https://api.frame.io/v4').trim().replace(/\/+$/, ''),
    agentFire: fireTargets(env),
    contentHooks: Object.fromEntries(['SCRIPT', 'THUMBNAIL', 'THUMBNAIL_REVISE', 'YOUTUBE', 'DISTRIBUTION', 'SCHEDULE', 'NEWSLETTER', 'FRAMER', 'CLIP_REVIEW', 'STORY']
      .map((k) => [k, (env[`CONTENT_HOOK_${k}`] || '').trim()]).filter(([, v]) => /^https:\/\/[^\s]+$/.test(v))),
    contentWebhookBase: (env.CONTENT_WEBHOOK_BASE || 'https://n8n.dulcy.io').trim().replace(/\/+$/, ''),
    typefullyApiKey: (env.TYPEFULLY_API_KEY || '').trim(),
    typefullySocialSetId: /^\d{1,12}$/.test((env.TYPEFULLY_SOCIAL_SET_ID || '').trim()) ? (env.TYPEFULLY_SOCIAL_SET_ID || '').trim() : '',
    contentReviewSecret: (env.CONTENT_REVIEW_SECRET || '').trim().length >= 32 ? (env.CONTENT_REVIEW_SECRET || '').trim() : '',
    macUploaderKey: (env.MAC_UPLOADER_KEY || '').trim().length >= 32 ? (env.MAC_UPLOADER_KEY || '').trim() : '',
    bisonSyncWebhookUrl: (env.BISON_SYNC_WEBHOOK_URL ?? 'https://bison-sync-relay.scale-f9d.workers.dev/sync').trim(),
    bisonSenderSyncWebhookUrl: (env.BISON_SENDER_SYNC_WEBHOOK_URL || '').trim(),
    siennaIdeasHour: num('SIENNA_IDEAS_HOUR', 7, env),
    siennaPrepHour: num('SIENNA_PREP_HOUR', 10, env),
    discordBotToken: env.DISCORD_BOT_TOKEN || undefined,
    siennaDiscordChannels: (env.SIENNA_DISCORD_CHANNELS || '').split(',').map((x) => x.trim()).filter((x) => /^\d+$/.test(x)),
    siennaChannel: (env.SIENNA_CHANNEL || env.ADA_CHANNEL || 'U070Z26377C').trim(),
    ledgerOn: (env.LEDGER || 'off').toLowerCase() === 'on',
    ledgerReportHour: num('LEDGER_REPORT_HOUR', 9, env),
    ledgerChannel: (env.LEDGER_CHANNEL || env.ADA_CHANNEL || 'U070Z26377C').trim(),
    ledgerCheckEveryMin: num('LEDGER_CHECK_EVERY_MIN', 0, env),
    ledgerCheckChannel: (env.LEDGER_CHECK_CHANNEL || env.SLACK_DECISIONS_CHANNEL || 'C0B581HNSMR').trim(),
    accountHealthFrom: (env.ACCOUNT_HEALTH_FROM || '2026-11-26T12:00:00.000Z').trim(),
    calendarUrl: env.CALENDAR_URL || 'http://dulcy-calendar:8789',
    calendarReaderToken: env.CALENDAR_READER_TOKEN || undefined,
    calendarAdminToken: env.CALENDAR_ADMIN_TOKEN || undefined,
    calendarBookerToken: env.CALENDAR_BOOKER_TOKEN || undefined,
    replySenderOn: (env.REPLY_SENDER || 'off').toLowerCase() === 'on',
    capPerJob: num('CAP_PER_JOB', 100_000, env),
    capPerDay: num('CAP_PER_DAY', 100_000, env),
    legacyContactsEnd: env.LEGACY_CONTACTS_END || '2026-11-24T00:00:00Z', // Alex 2026-11-24: one way only, the Contacts Run
    listYieldEstimates: (() => { try { const x = JSON.parse(env.LIST_YIELD_ESTIMATES || 'null'); return x && typeof x === 'object' ? x : null; } catch { return null; } })(),
    leadMaxClients: (env.LEAD_MAX_CLIENTS ?? 'Twenty West').split(',').map((x) => x.trim()).filter(Boolean),
    capFreeProviders: (env.CAP_FREE_PROVIDERS ?? 'discolike').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
    stepTimeoutMs: num('STEP_TIMEOUT_MS', 10 * 60_000, env),
    leaseMs: num('LEASE_MS', 60_000, env),
    maxRequestAgeMs: num('MAX_REQUEST_AGE_MS', 5 * 60_000, env),
    workerId: env.WORKER_ID || `worker-${process.pid}`,
    millionVerifierApiKey: env.MILLIONVERIFIER_API_KEY || undefined,
    millionVerifierBaseUrl: env.MILLIONVERIFIER_BASE_URL || 'https://bulkapi.millionverifier.com',
    leadMagicApiKey: env.LEADMAGIC_API_KEY || undefined,
    leadMagicBaseUrl: env.LEADMAGIC_BASE_URL || 'https://api.leadmagic.io',
    leadMagicMode: (env.LEADMAGIC_MODE || 'single').toLowerCase() === 'bulk' ? 'bulk' : 'single',
    leadMagicConcurrency: Math.max(1, Math.min(100, num('LEADMAGIC_CONCURRENCY', 40, env))),
    leadMagicPerMin: Math.max(1, Math.min(300, num('LEADMAGIC_PER_MIN', 250, env))),
    leadMagicValidateExisting: !['0', 'false', 'no', 'off'].includes(String(env.LEADMAGIC_VALIDATE_EXISTING ?? '').trim().toLowerCase()),
    leadMagicBulkBatch: Math.max(10, Math.min(5000, num('LEADMAGIC_BULK_BATCH', 250, env))),
    leadMagicBulkParallel: Math.max(1, Math.min(10, num('LEADMAGIC_BULK_PARALLEL', 4, env))),
    leadMagicPollMs: Math.max(1, num('LEADMAGIC_POLL_MS', 30_000, env)),
    leadMagicStallPct: Math.max(50, Math.min(100, num('LEADMAGIC_STALL_PCT', 95, env))),
    leadMagicStallMin: Math.max(1, num('LEADMAGIC_STALL_MIN', 15, env)),
    leadMagicMobileCredits: Math.max(0, Math.min(100, num('LEADMAGIC_MOBILE_CREDITS', 5, env))),
    leadMagicMobileConcurrency: Math.max(1, Math.min(100, num('LEADMAGIC_MOBILE_CONCURRENCY', 20, env))),
    serperApiKey: env.SERPER_API_KEY || undefined,
    serperBaseUrl: env.SERPER_BASE_URL || 'https://google.serper.dev',
    serperCostPerSearch: Math.max(0, Math.min(1, num('SERPER_COST_PER_SEARCH', 0.001, env))),
    serperConcurrency: Math.max(1, Math.min(50, num('SERPER_CONCURRENCY', 5, env))),
    leadMagicMaxWaitMin: Math.max(1, num('LEADMAGIC_MAX_WAIT_MIN', 120, env)),
    verifyPollMs: num('VERIFY_POLL_MS', 2 * 60_000, env),
    mvStallPct: Math.max(50, Math.min(100, num('MV_STALL_PCT', 95, env))),
    mvStallMin: Math.max(1, num('MV_STALL_MIN', 30, env)),
    qaAutoCutMaxPct: Math.max(0, Math.min(10, num('QA_AUTO_CUT_MAX_PCT', 1, env))),
    mvStopPath: env.MV_STOP_PATH || undefined,
    googleKeyFile: env.GOOGLE_KEY_FILE || '/app/secrets/google-sa.json',
    googleImpersonateUser: env.GOOGLE_IMPERSONATE_USER || undefined,
    googleSheetsBaseUrl: env.GOOGLE_SHEETS_BASE_URL || 'https://sheets.googleapis.com',
    googleScope: env.GOOGLE_SCOPE || 'https://www.googleapis.com/auth/spreadsheets',
    // CONTENT_ENGINE=on is the one switch for the Content Center jobs (2026-12-07): Alex's press is the approval, so they run live.
    liveStages: [...(env.LIVE_STAGES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      ...(engineSpintaxOn(env) ? ['campaign.spintax'] : []),
      // Remove Bad Fits is live: pressing it is Alex's go-ahead (2026-12-09); it only stops emails, never deletes.
      'campaign.prune',
      ...((env.CONTENT_ENGINE || '').trim().toLowerCase() === 'on' ? ['content.frame_sync', 'content.opus_submit', 'content.opus_refresh', 'content.thumbnail', 'content.youtube_details', 'content.distribution', 'content.schedule', 'content.story', 'content.story_layout'] : [])],
    emailBisonKeys: Object.fromEntries(Object.entries(env)
      .filter(([k, v]) => k.startsWith('EMAILBISON_KEY_') && v)
      .map(([k, v]) => [k.slice('EMAILBISON_KEY_'.length).toLowerCase(), String(v)])),
    emailBisonBaseUrl: env.EMAILBISON_BASE_URL || 'https://send.dulcy.io',
    emailBisonTeams: Object.fromEntries(Object.entries(env)
      .filter(([k, v]) => k.startsWith('EMAILBISON_TEAM_') && Number(v) > 0)
      .map(([k, v]) => [k.slice('EMAILBISON_TEAM_'.length).toLowerCase(), Number(v)])),
    bisonPollMs: num('BISON_POLL_MS', 60_000, env),
    bounceCheckEveryMin: num('BOUNCE_CHECK_EVERY_MIN', 0, env),
    bounceCheckWorkspaces: (env.BOUNCE_CHECK_WORKSPACES ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    bounceCheckKey: (env.BOUNCE_CHECK_KEY || 'dulcy').trim().toLowerCase(),
    reconcileOn: (env.INBOX_RECONCILE || 'on').toLowerCase() !== 'off',
    reconcileDays: Math.max(1, Math.min(30, num('RECONCILE_DAYS', 7, env))),
    reconcileMaxPages: Math.max(1, Math.min(100, num('RECONCILE_MAX_PAGES', 20, env))),
    reconcileGraceMin: Math.max(0, Math.min(240, num('RECONCILE_GRACE_MIN', 10, env))),
    reconcileMaxWrites: Math.max(0, Math.min(500, num('RECONCILE_MAX_WRITES', 50, env))),
    reconcilePaceMs: Math.max(0, Math.min(10_000, num('RECONCILE_PACE_MS', 300, env))),
    reconcileDelayMin: Math.max(1, Math.min(120, num('RECONCILE_DELAY_MIN', 15, env))),
    discoLikeApiKey: env.DISCOLIKE_API_KEY || undefined,
    discoLikeBaseUrl: env.DISCOLIKE_BASE_URL || 'https://api.discolike.com',
    openAiApiKey: env.OPENAI_API_KEY || undefined,
    openAiModel: env.OPENAI_MODEL || 'gpt-5.6-luna',
    openAiFilterModel: env.OPENAI_FILTER_MODEL || 'gpt-5.6',
    filterAnalysisCompanies: num('FILTER_ANALYSIS_COMPANIES', 500, env),
    defaultLeadGoal: num('DEFAULT_LEAD_GOAL', 3000, env),
    leadsPerCompany: num('LEADS_PER_COMPANY', 0.4, env),
    countYield: num('COUNT_YIELD', 0.6, env),
    filterTune: (env.FILTER_TUNE ?? 'true').toLowerCase() !== 'false',
    tuneSampleSize: Math.min(100, Math.max(5, Math.round(num('TUNE_SAMPLE_COMPANIES', 25, env)))),
    tuneMaxSampled: Math.min(5, Math.max(1, Math.round(num('TUNE_MAX_SAMPLED', 3, env)))),
    tuneMinUsable: Math.min(1, Math.max(0.5, num('TUNE_MIN_USABLE', 0.8, env))),
    openAiBaseUrl: env.OPENAI_BASE_URL || 'https://api.openai.com',
    airtableApiKey: env.AIRTABLE_API_KEY || undefined,
    airtableBaseId: env.AIRTABLE_BASE_ID || 'appxqINt5XKw7a76A',
    airtableBaseUrl: env.AIRTABLE_BASE_URL || 'https://api.airtable.com',
    airtablePollMs: num('AIRTABLE_POLL_MS', 30_000, env),
    emailBisonBuildWorkspace: (env.EMAILBISON_BUILD_WORKSPACE || 'dulcy').toLowerCase(),
    hqHost: (env.HQ_HOST || 'hq.dulcy.io').trim().toLowerCase(),
    hqPublicUrl: (env.HQ_PUBLIC_URL || `https://${(env.HQ_HOST || 'hq.dulcy.io').trim().toLowerCase()}`).replace(/\/+$/, ''),
    hqSessionSecret: (env.HQ_SESSION_SECRET ?? '').length >= 32 ? env.HQ_SESSION_SECRET : undefined,
    hqGoogleClientId: env.HQ_GOOGLE_CLIENT_ID || undefined,
    hqGoogleClientSecret: env.HQ_GOOGLE_CLIENT_SECRET || undefined,
    gmailClientId: (env.GMAIL_CLIENT_ID ?? '').trim() || undefined,
    gmailClientSecret: (env.GMAIL_CLIENT_SECRET ?? '').trim() || undefined,
    hqGoogleAuthUrl: env.HQ_GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
    hqGoogleTokenUrl: env.HQ_GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    moneyRequiresGoogle: (env.MONEY_REQUIRES_GOOGLE || 'off').trim().toLowerCase() === 'on',
    hqWebDir: env.HQ_WEB_DIR || '/app/hq-web',
    portalHost: (env.PORTAL_HOST || 'portal.dulcy.io').trim().toLowerCase(),
    portalPublicUrl: (env.PORTAL_PUBLIC_URL || `https://${(env.PORTAL_HOST || 'portal.dulcy.io').trim().toLowerCase()}`).replace(/\/+$/, ''),
    // Unset (or the prospect call link): Alex's client booking links, so "Book" never says "coming soon".
    portalMeetingUrl: portalBookingUrl(env.PORTAL_MEETING_URL, DEFAULT_PORTAL_MEETING_URL),
    portalTrainingUrl: portalBookingUrl(env.PORTAL_TRAINING_URL, DEFAULT_PORTAL_TRAINING_URL),
    portalContactEmail: /^[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}$/i.test((env.PORTAL_CONTACT_EMAIL ?? '').trim()) ? String(env.PORTAL_CONTACT_EMAIL).trim() : 'scale@dulcy.io',
    portalWarmMin: num('PORTAL_WARM_MIN', 3, env),
    clientNotifyPrefsField: (env.CLIENT_NOTIFY_PREFS_FIELD ?? 'Client Notification Prefs').trim().toLowerCase() === 'off' ? '' : (env.CLIENT_NOTIFY_PREFS_FIELD || 'Client Notification Prefs').trim(),
    clientNotifyEmailMin: Math.max(0, Math.min(60, num('CLIENT_NOTIFY_EMAIL_MIN', 3, env))),
    reviewNoticeByEngine: (env.REVIEW_NOTICE_BY_ENGINE || 'off').trim().toLowerCase() === 'on',
    reviewNoticeEveryMin: Math.max(0, Math.min(30, num('REVIEW_NOTICE_EVERY_MIN', 2, env))),
    clientNotifySmsMin: Math.max(0, Math.min(60, num('CLIENT_NOTIFY_SMS_MIN', 3, env))),
    hqChatMaxRounds: Math.max(1, Math.trunc(num('HQ_CHAT_MAX_ROUNDS', 40, env))),
    hqChatOwnerModel: (env.HQ_CHAT_OWNER_MODEL ?? '').trim() || env.CLAUDE_MODEL || 'claude-opus-5-5',
    airtableMirrorOn: (env.AIRTABLE_MIRROR || 'on').toLowerCase() !== 'off',
    answerCheckOn: (env.ANSWER_CHECK || 'on').toLowerCase() !== 'off',
    checkModel: (env.CHECK_MODEL ?? '').trim() || (env.WATCH_MODEL ?? '').trim() || 'claude-haiku-5-5',
    airtableMirrorGapMs: Math.max(250, num('AIRTABLE_MIRROR_GAP_MS', 1000, env)),
    airtableMirrorPagesPerRun: Math.max(1, Math.min(200, num('AIRTABLE_MIRROR_PAGES_PER_RUN', 40, env))),
    airtableMirrorFilesOn: (env.AIRTABLE_MIRROR_FILES || 'on').toLowerCase() !== 'off',
    airtableMirrorFilesDir: env.AIRTABLE_MIRROR_FILES_DIR || '/app/data/airtable-files',
    hqChatMaxTokens: num('HQ_CHAT_MAX_TOKENS', 4000, env),
    hqChatFilesDir: env.HQ_CHAT_FILES_DIR || '/app/data/chat-files',
    hqChatFileMaxBytes: Math.round(Math.max(0.1, Math.min(100, num('HQ_CHAT_FILE_MAX_MB', 20, env))) * 1024 * 1024),
    hqChatFilesPerMessage: Math.max(1, Math.min(20, Math.trunc(num('HQ_CHAT_FILES_PER_MESSAGE', 5, env)))),
    hqChatFilesModelMaxBytes: Math.round(Math.max(0.1, Math.min(30, num('HQ_CHAT_FILES_MODEL_MAX_MB', 10, env))) * 1024 * 1024),
    hqChatPdfMaxPages: Math.max(1, Math.min(100, Math.trunc(num('HQ_CHAT_PDF_MAX_PAGES', 40, env)))),
    hqChatFileTextMax: Math.max(1_000, Math.min(500_000, Math.trunc(num('HQ_CHAT_FILE_TEXT_MAX', 60_000, env)))),
    slackOff: slackOffGroups(env.SLACK_OFF),
    slackReportsOn: slackSwitch(env.SLACK_REPORTS, env.SLACK_OFF, 'reports'),
    slackDecisionsOn: slackSwitch(env.SLACK_DECISIONS, env.SLACK_OFF, 'decisions'),
    slackAlertsOn: slackSwitch(env.SLACK_ALERTS, env.SLACK_OFF, 'alerts'),
    hqPushOn: (env.HQ_PUSH || 'on').toLowerCase() !== 'off',
    vapidPublicKey: (env.VAPID_PUBLIC_KEY ?? '').trim() || undefined,
    vapidPrivateKey: (env.VAPID_PRIVATE_KEY ?? '').trim() || undefined,
    vapidSubject: (env.VAPID_SUBJECT ?? '').trim() || undefined,
    voiceOn: (env.VOICE || 'off').trim().toLowerCase() === 'on',
    openAiSttModel: (env.OPENAI_STT_MODEL || 'gpt-4o-mini-transcribe').trim(),
    openAiTtsModel: (env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts').trim(),
    openAiTtsVoice: (env.OPENAI_TTS_VOICE || 'coral').trim().toLowerCase(),
    openAiTtsVoices: Object.fromEntries((env.OPENAI_TTS_VOICES || '').split(',').map((x) => x.split(':').map((y) => y.trim()))
      .filter((x) => x.length === 2 && /^[A-Za-z]+$/.test(x[0]) && /^[a-z_]+$/i.test(x[1])).map(([a, v]) => [a[0].toUpperCase() + a.slice(1).toLowerCase(), v.toLowerCase()])),
    voiceMaxSeconds: Math.max(5, Math.min(60, num('VOICE_MAX_SECONDS', 60, env))),
    voiceTurnsPerHour: Math.max(1, Math.min(600, num('VOICE_TURNS_PER_HOUR', 60, env))),
    dictateOn: (env.DICTATE || 'on').trim().toLowerCase() !== 'off',
    dictateMaxSeconds: Math.max(10, Math.min(300, num('DICTATE_MAX_SECONDS', 120, env))),
    dictatePerHour: Math.max(1, Math.min(600, num('DICTATE_PER_HOUR', 60, env))),
    urgentCallsOn: (env.URGENT_CALLS || 'off').trim().toLowerCase() === 'on',
    twilioAccountSid: (env.TWILIO_ACCOUNT_SID ?? '').trim() || undefined,
    twilioAuthToken: (env.TWILIO_AUTH_TOKEN ?? '').trim() || undefined,
    twilioApiKeySid: (env.TWILIO_API_KEY_SID ?? '').trim() || undefined,
    twilioApiKeySecret: (env.TWILIO_API_KEY_SECRET ?? '').trim() || undefined,
    twilioFrom: (env.TWILIO_FROM ?? '').replace(/[\s()-]/g, '') || undefined,
    urgentCallTo: (env.URGENT_CALL_TO ?? '').replace(/[\s()-]/g, '') || undefined,
    urgentTalkOn: (env.URGENT_TALK || 'on').trim().toLowerCase() !== 'off',
    adaTextsOn: (env.ADA_TEXTS || 'on').trim().toLowerCase() !== 'off',
    adaTextsPerDay: Math.max(0, Math.min(20, num('ADA_TEXTS_PER_DAY', 3, env))),
    replyChatMessages: (env.REPLY_CHAT_MESSAGES || 'off').trim().toLowerCase() === 'on',
    engineCommit: cleanCommit(env.ENGINE_COMMIT),
    githubToken: (env.GITHUB_TOKEN ?? '').trim() || undefined,
    githubRepo: cleanRepo(env.GITHUB_REPO),
    githubApiUrl: /^https:\/\/[^\s"'<>]+$/.test(env.GITHUB_API_URL ?? '') ? String(env.GITHUB_API_URL).replace(/\/+$/, '') : 'https://api.github.com',
    wiseApiToken: (env.WISE_API_TOKEN ?? '').trim() || undefined,
    wiseApiUrl: /^https:\/\/[^\s"'<>]+$/.test(env.WISE_API_URL ?? '') ? String(env.WISE_API_URL).replace(/\/+$/, '') : 'https://api.wise.com',
    wiseProfileId: /^\d{1,20}$/.test((env.WISE_PROFILE_ID ?? '').trim()) ? (env.WISE_PROFILE_ID ?? '').trim() : undefined,
    wisePayrollRecipientId: /^\d{1,20}$/.test((env.WISE_PAYROLL_RECIPIENT_ID ?? '').trim()) ? (env.WISE_PAYROLL_RECIPIENT_ID ?? '').trim() : undefined,
    payrollAmount: Math.max(0, num('PAYROLL_AMOUNT', 200, env)),
    payrollCurrency: /^[A-Za-z]{3}$/.test((env.PAYROLL_CURRENCY ?? '').trim()) ? (env.PAYROLL_CURRENCY ?? '').trim().toUpperCase() : 'USD',
    payrollFirstDate: /^\d{4}-\d{2}-\d{2}$/.test((env.PAYROLL_FIRST_DATE ?? '').trim()) ? (env.PAYROLL_FIRST_DATE ?? '').trim() : undefined,
    payrollEveryDays: Math.max(1, Math.round(num('PAYROLL_EVERY_DAYS', 14, env))),
    payrollOn: (env.PAYROLL || 'on').trim().toLowerCase() !== 'off',
    ppcBillingOn: (env.PPC_BILLING || 'off').trim().toLowerCase() === 'on',
    ppcXeroAccountCode: (env.PPC_XERO_ACCOUNT_CODE || '').trim(),
    ppcCommasAccountCode: (env.PPC_COMMAS_ACCOUNT_CODE || '').trim(),
    ppcMaxReviews: Math.max(0, Math.round(num('PPC_MAX_REVIEWS', 10, env))),
  };
}

/**
 * HQ Clients KPI targets (Alex 2026-12-01, RULES.md).
 *   DULCY_MEETINGS_TARGET (default "30-40"): Dulcy's own meetings a month. Alex's math: 300 inboxes x 15 a day x 21 days
 *     = 94,500 emails; 3% reply = 2,835; 15% interested = 425; 20% booked = 85 at full volume, and he sets 30-40.
 *   SELF_REPLY_BOOK_RATE (default 0.2): for clients who answer their own replies (Reply Handoff Mode = All Replies),
 *     Dulcy owes interested leads, not meetings: interested leads needed = meetings KPI / book rate (10 / 0.2 = 50).
 */
export interface KpiTargets { dulcyMeetings: { min: number; max: number }; selfReplyBookRate: number }
export function kpiTargetsFrom(env: Record<string, string | undefined>): KpiTargets {
  const m = /^\s*(\d+)\s*(?:[-\u2013to]+\s*(\d+))?\s*$/i.exec(env.DULCY_MEETINGS_TARGET || '30-40');
  const min = m ? Number(m[1]) : 30, max = m && m[2] ? Math.max(Number(m[2]), min) : m ? min : 40;
  const rate = Number(env.SELF_REPLY_BOOK_RATE || '0.2');
  return { dulcyMeetings: { min, max }, selfReplyBookRate: Number.isFinite(rate) && rate > 0 && rate <= 1 ? rate : 0.2 };
}
