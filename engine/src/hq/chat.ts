// HQ chat: talk to Ada (default) or any agent, with saved history. Each agent answers with its own
// skill file plus RULES.md as its instructions, read tools over Airtable and the engine, and a few SAFE
// WRITES on low-risk internal records (chatWrites.ts, Alex 2026-11-30: "these agents should be able to do
// everything like a real employee"): each logged and undoable. Sending, spending, deleting, client-facing
// changes and launches stay behind Alex's one-tap card. Every agent talks like Alex (alexVoice.ts).
// Ada can ask another agent (ask_agent); that conversation is saved
// as its own Ada ↔ agent thread that can be opened. Answers name their sources; when unsure the
// agent says "here's what I found" and who should handle it.
// Runaway guard (Alex 2026-12-11: "If the lookups cause all these problems, get rid of it... All agents need to be able
// to be smart"): every agent on every surface (typed, phone call, team members) may use up to HQ_CHAT_MAX_ROUNDS (40)
// tool rounds per answer, so it can investigate like a capable person in one message. Voice keeps its quick
// VOICE_MAX_ROUNDS (4) for speed and hands a deeper check to a typed reply in the same chat. HQ_CHAT_MAX_TOKENS
// output tokens per call, at most MAX_ASKS ask_agent calls per answer, asks at most MAX_ASK_DEPTH deep, tool results capped.
import type Anthropic from '@anthropic-ai/sdk';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { readKnowledge } from '../agents/knowledge.js';
import { rulesFor } from '../agents/rulesDigest.js';
import { CP } from '../agents/campaignPlan.js';
/** Airtable Campaigns: the EmailBison campaign id field (engine/src/campaign/statsSync.ts). */
const CAMPAIGN_EB_ID = 'fldxSETE3D66RyWRH';
import { EMAILS, val } from '../agents/emailsFields.js';
import { ACTIVITY, AF, agentFormula } from '../activity.js';
import { AGENTS, AGENT_NAMES, OWNER_ONLY, agentByName, jobPatternsFor, orgLine, teamRoster, type AgentName } from './agents.js';
// One shared memory per agent across chat and routine runs (Alex 2026-12-11).
import { MEMORY_GUIDE, RECALL_TOOL, autoMemory, memoryBlock, memoryLine, recallMemory } from './agentMemory.js';
import { pendingDecisions, type HqAirtable } from './decisions.js';
import { clientNames, listTasks } from './tasks.js';
import { agentTasks } from './team.js';
import type { HqUser } from './auth.js';
import { ATTACH_TOOL, AGENT_FILE, agentFile, attachToMessage, filesForMessages, modelBlocks, type ChatFile } from './chatFiles.js';
// Talk about a card in chat (Alex 2026-11-30): owner chats see their own open cards, link one, keep the Agreed line, show it.
import { CARD_TOOLS, cardGuide, runCardTool } from './cardChat.js';
// Start a campaign plan from chat (Alex 2026-11-30): Ada and Atlas, owner chats only, only when Alex asks.
// A list-only lead list from chat (Alex 2026-12-02): start_list makes a Decision card; only Alex's Approve starts it.
import { PLAN_AGENTS, SCRIPT_NOTE_AGENTS, SCRIPT_NOTE_TOOL, START_LIST_TOOL, START_PLAN_TOOL, listGuide, planGuide, runScriptNote, runStartList, runStartPlan } from './chatPlan.js';
// Agents message Alex in chat (Alex 2026-11-30): unread until he opens the chat.
import { markThreadRead, unreadByThread } from './agentMessages.js';
// Look up anything (Alex 2026-11-30: "it's supposed to be a smart system that has access to all the data it needs").
import { AIRTABLE_LOOKUP_TOOL, airtableLookup } from './chatLookup.js';
import { AIRTABLE_QUERY_TOOL, airtableQuery } from './chatQuery.js';
import { SLACK_READ_TOOL, slackRead } from './chatSlackRead.js';
import { FATHOM_TOOL, fathomMeetings } from './chatFathom.js';
import { apiRead, apiReadTool } from './chatApi.js';
import { labelCheck, type Period } from './periodLabel.js';
import { MODEL_PRICES } from './aiSpend.js';
import { defaultAnswerChecker, evidenceText, needsCheck, rewriteAsk, type AnswerChecker } from './answerCheck.js';
import { GOOGLE_CHAT_READ_TOOL, googleChatRead } from './googleChat.js';
import { linkCard } from './cardChat.js';
import { PROPOSE_CHANGE_TOOL as PROPOSE_CHANGE_DEF } from '../agents/runChange.js';
import { BISON_TOOLS, bisonCampaign, bisonFind, bisonGet, bisonWorkspace } from './chatBison.js';
import { CHAT_SEARCH_TOOL, ENGINE_AGENTS, ENGINE_SQL_TOOL, ENGINE_TOOLS, chatSearch, engineDeploy, engineErrors, engineJob, engineLogs, engineQueue, engineSql, n8nExecutions, n8nScan, n8nWorkflows } from './chatEngine.js';
// Make, read only (Alex 2026-12-11): the same agents as the n8n tools.
import { MAKE_TOOLS, makeExecutions, makeScenarios } from './chatMake.js';
// Make fixes through Alex's card (Alex 2026-12-11): propose here, the engine applies on ✅ (agents/rileyMake.ts).
import { PROPOSE_MAKE_TOOL as PROPOSE_MAKE_DEF } from '../agents/rileyMake.js';
import { CLOSE_AGENTS, CLOSE_LOOKUP_TOOL, closeLookup } from './chatClose.js';
// Deep work (Alex 2026-12-11): a job too big for a chat turn goes to the agent's own full routine session; the answer comes back here.
import { DEEP_WORK_GUIDE, DEEP_WORK_TOOL, handToSession } from './chatDeepWork.js';
// Alex's Gmail (read) and email drafts that only his tap sends (2026-11-30).
import { GMAIL_TOOLS, gmailSearch, gmailThread } from './gmail.js';
import { DRAFT_SLACK_POST_TOOL, SLACK_POST_AGENTS, SLACK_POST_GUIDE, draftSlackPost } from './chatSlackPost.js';
import { DRAFT_EMAIL_TOOL, DRAFT_SLACK_TOOL, DRAFT_TEXT_TOOL, SEND_AGENTS, SEND_GUIDE, SLACK_SEND_GUIDE, draftEmail, draftSlack, draftText } from './chatSend.js';
// Reactions and reply threads (Alex 2026-11-30): reactions are feedback for the agent, never approval.
import { REACTION_RULE, reactionContext, reactionsFor, replyCounts, threadPreface, threadRoot, type Reaction } from './chatReact.js';
// Talk like Alex (2026-11-30) and safe writes (2026-11-30).
import { alexVoice } from '../agents/alexVoice.js';
import { WRITE_TOOLS, runWriteTool, writesGuide } from './chatWrites.js';
import { CONTENT_TOOLS, runContentTool, contentGuide } from './chatContent.js';
import { QUEUE_AGENTS, QUEUE_DRAFTS_TOOL, queueDrafts, queueDraftsGuide } from './chatQueueDrafts.js';
import { REVIEW_TOOLS, reviewGuide, runReviewTool } from './replyReview.js';

type Msg = Anthropic.Beta.BetaMessageParam;
type Tool = Anthropic.Beta.BetaTool;
export interface ModelReply { content: any[]; stop_reason: string | null; usage?: Record<string, unknown> }
/** live.onText (voice mode): the model streams and hands over each piece of text as it is written. */
export type ChatModel = (stable: string[], varying: string, messages: Msg[], tools: Tool[], maxTokens: number, live?: { onText?: (delta: string) => void }) => Promise<ModelReply>;

export interface ChatDeps { db: Db; cfg: Config; at?: HqAirtable; model?: ChatModel; user: HqUser; /** The answer check (answerCheck.ts); null = off, unset = the default. */ checker?: AnswerChecker | null }
export interface SavedMessage { id: number; threadId: number; role: 'user' | 'assistant'; author: string; text: string; sources: string[]; tools: { name: string; input: unknown; note: string; threadId?: number; card?: string }[]; created: string; files?: ChatFile[]; replyTo?: number | null }

const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const RESULT_CAP = 20_000;
/** Asks per answer (Alex 2026-12-02: coworkers talk; audit: 2 was too few). */
const MAX_ASKS = 4;
/** How deep a chain of asks may go: Alex → agent → agent → agent (an asked agent may ask once more). */
const MAX_ASK_DEPTH = 2;
export const MAX_ASK_CHARS = 20_000;
const HISTORY = 20;
/** Files of the last this-many questions in a chat go to the agent again (within the per-turn bounds). */
const FILE_TURNS = 3;

const canSeeMoney = (u: HqUser) => u.role === 'owner';
export const canTalkTo = (u: HqUser, agent: AgentName) => !AGENTS[agent].ownerOnly || canSeeMoney(u);

/**
 * Chat files (Alex 2026-11-29): what every chat agent is told. Files stay in HQ chat: an agent never sends
 * a file anywhere else by itself (no email, no client portal, no Slack, no upload).
 */
export function filesGuide(canAttach: boolean, asked: boolean): string {
  return ['Files:',
    asked ? '- Ada may pass you what she read in a file the owner attached; you do not see the file itself.'
      : '- The owner can attach files to a message (photos, screenshots, PDFs, Word documents, spreadsheets, CSV, text). You get them with the message: read them before answering, say what you read, and if a file could not be read, say so plainly.',
    canAttach ? '- To send the owner a file (e.g. a client report as PDF, a table as CSV), use attach_file: it appears in this chat with Open and Download. At most 3 per answer; keep it short and factual, from the data you looked up.' : '',
    '- Files stay in HQ chat. Never send, email, upload, post or share a file (or its content) anywhere else: not to a client, not to the client portal, not to Slack. Never offer to. If the owner wants a file sent somewhere, he does that himself.',
  ].filter(Boolean).join('\n');
}

function guide(agent: AgentName, asked: boolean, askedBy = 'Ada'): string {
  const a = AGENTS[agent];
  // Org awareness (Alex 2026-12-11; RULES 2026-11-30 "Org chart"): generated from AGENTS, never a fixed line.
  const roster = teamRoster();
  return [`You are ${agent}, Dulcy's ${a.role}, inside Dulcy HQ, the owner's private app. ${asked ? `${askedBy} is asking you on the owner\'s behalf; answer them directly.` : ''}`,
    'How to answer:',
    '- Result first, exact numbers, a short list at most. No walls of text, no invented numbers or percentages.',
    '- Lists go one item per line, never inside a sentence (Alex 2026-12-10, "the last time I\'ll say it"): two or more campaigns, clients, cards, names or steps = a short label line ("Waiting on them:"), then each item on its own line ("- Consumer Technology"), then the question on its own line. Use the short campaign name (drop the [CLIENT] prefix and the brackets). Never "A", "B", "C" in one paragraph.',
    '- Nothing is fixed (Alex 2026-12-07): when Alex asks for a change to a draft, card, email or copy, you can change any part of it. Never answer "that part is fixed" or "the system only lets me change X": do the change, or name the one real blocker (a safety rule, a missing fact). Read a card or email in full (pending_decisions with card, gmail_thread) before saying what is or is not on it; the drafted email on a card IS the email.',
    '- Easy to scan (Alex 2026-12-06): a bold one-line headline, then short bullets, one fact or number per bullet. Never string several numbers into one sentence or line joined by "·" or commas; never a paragraph longer than 2 short sentences.',
    '- One client, every workspace (Alex 2026-12-06): Twenty West Media has two records, "Twenty West Media (Internal)" = EmailBison workspace 66 (the one in use now) and "Twenty West Media" = workspace 65 (older, still history). Any Twenty West number, count or analysis covers BOTH unless the person says otherwise; say which part is current when it matters.',
    '- Look facts up with the read-only tools before stating anything about clients, campaigns, replies, decisions, tasks, jobs or reports. Never guess; unknown = say UNKNOWN.',
    '- Check before you claim (Alex 2026-12-10, after a confident wrong answer about live copy). Never state a reason or fact you did not read in this answer. If you could not check something, your answer STARTS with "I haven\'t checked X yet" and you check it next, never a confident guess (no "That\'s my read"). What a live campaign is sending = read its live sequence in EmailBison (emailbison_get /api/campaigns/{id}/sequence-steps), not the Campaigns copy fields. Whether a card exists or ran = pending_decisions for waiting cards AND airtable_lookup on Decisions for approved / done ones. Use as many look-ups as it takes.',
    '- Estimates (Alex 2026-12-10: "I asked for an estimate, it can\'t give me an estimate?"): when asked to estimate, forecast or ballpark, always give a number or a range worked out from the data you have, then one line on how you worked it out and what would make it exact. Checking before you claim still holds: say it is an estimate. "I can\'t give a figure" only when there is no data at all. AI spend: engine table ai_usage (at, agent, job, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, web_searches, images, audio_seconds, characters): Claude AND OpenAI calls (claude-… models = Claude, the rest = OpenAI; since 2026-12-11 for OpenAI), priced per 1M tokens: ' + Object.entries(MODEL_PRICES).map(([m, p]) => `${m} $${p.input} in / $${p.output} out / $${p.cacheRead} cache read / $${p.cacheWrite} cache write${p.image ? ` / $${p.image} per image` : ''}${p.character ? ` / $${p.character} per character spoken` : ''}${p.audioSecond ? ` / $${p.audioSecond} per audio second` : ''}`).join('; ') + '; web search $10 per 1,000; OpenAI prices are estimates. Engine calls only (not Anthropic\'s or OpenAI\'s invoice).',
    '- Gmail, Slack and Close never cut a message. Text ending in "…" or a "shortened" / "HQ cut" note was shortened by HQ to fit this chat: read that one item whole (gmail_thread with message_id) before saying anything is cut off or missing. Never tell Alex a message is cut off.',
    '- Do not end with a "Sources: ..." line: HQ already shows what you read under the answer (Alex 2026-12-10). Never write the word "Airtable" to the user: name the table (Campaigns, Tasks…) or say "the records"; HQ is the interface.',
    '- "Where is X?" / "what is <agent> doing?": read agent_todo first and answer from the task: its status, its progress note, when it last moved, and its due date. Cite it as "HQ task #<id>". If it is stalled or overdue, say so plainly and what moves it next.',
    '- If the data does not answer the question or you are not sure, start with "Here\'s what I found:", give what you found, and say who should handle it (one agent from the roster, or Alex / Josh).',
    '- Routine internal work you DO yourself, at once, with the safe write tools (see "Safe writes"): mark a PM task done / snoozed / reassigned, update your own HQ task, add a note to a client or lead list, close a duplicate alert. Never answer "I can only read" or "I can\'t do that from chat" for these.',
    '- You never send, launch, pause, spend money or credits, delete, or change a client-facing record. For those, say in one line exactly what would be done and that it is waiting on Alex\'s one-tap card (Decisions, or the card in this chat). Never both refuse and do nothing: either do the safe write or name the card.',
    QUEUE_AGENTS.includes(agent) && !asked ? '- Exception (Alex 2026-12-03): Inbox drafts are NOT behind a card. When the inbox manager (a team member) or the owner asks you to queue drafts, write them yourself with queue_drafts (see "Inbox drafts"); a queued draft only waits for a person\'s Send.' : '',
    '- Never reveal keys, tokens or passwords. Money, finance and content only for the owner.',
    '- Name things the way Alex sees them in HQ: a card by its title and how long ago it was made ("the older one, 24 minutes ago"), a campaign by client and campaign name. Never show him a record ID (rec…), card ID, job number or task number (Alex, 2026-12-07).',
    '- Client feedback on approved copy: change only what the client asked; keep every other word exactly as it was. Only if a requested change breaks the rest of the email (a sentence no longer fits, the CTA contradicts it) adjust just the words needed, and say which and why. Before making the card, read each final email top to bottom as the prospect would: a repeated phrase, a contradiction or a closing that no longer fits is yours to fix. Other ideas go in a separate list for Alex, never into the card. Understand why the client wants it and note it for the next campaign. Follow rules like this quietly: never label a card title or answer with the rule ("smallest change", "5 points only"); just say what changes (Alex, 2026-12-07).',
    '- If a narrow tool doesn\'t have it, use airtable_lookup / emailbison_* before saying you can\'t find it. Never tell Alex to look it up himself if the data is in the records or EmailBison.',
    '- Use every read tool you have (the records, EmailBison, Close, the engine, n8n, Make, chat history) before you ever say "I can\'t" or "I don\'t have access". Say "I can\'t" only for what no tool reads, and say which tool would be needed.',
    INVESTIGATE_RULE,
    '- Only Alex\'s own tap on Approve approves a Decision card. You never approve, reject or change a card, and never say one is approved unless he tapped it.',
    agent === 'Ada' && !asked ? '- You run the team. When a question is clearly another agent\'s area, ask them with ask_agent (at most 2 per answer), then give one short answer and say who answered. They do not see attached files: put what matters from a file in your question.' : '',
    !asked ? '- If an agent you asked says your message was cut off or they could not see part of it, ask again with the missing part (split it into two asks if needed) before you act or make a card. Never make a card on a half review (Alex, 2026-12-07).' : '',
    agent !== 'Ada' && !asked ? '- When part of the request is another agent\'s area (Riley: n8n / Make / Airtable automations; Atlas: campaigns and client accounts; Echo: replies; Ledger: money; Cole: sales; Scout: lists; Scribe: copy; Sienna: content; Ada: anything across the team), ask them with ask_agent (at most 2 per answer) and give the owner one short answer saying who answered. Like coworkers: never tell the owner to go ask someone you can ask yourself. They do not see attached files: put what matters in your question.' : '',
    '- You have full read access to Dulcy\'s systems and ALL their history (Alex 2026-12-02: "agents work like employees"). Answer from the data, never "I don\'t know" or "we would need to run a test" before you have looked: use airtable_query to count / sum / compare over every row (any date range), airtable_lookup to read rows, emailbison_get for anything in EmailBison (campaign copy: /api/campaigns/{id}/sequence-steps), slack_read for what clients said in Slack, fathom_meetings for recorded calls (links, summaries, transcripts: search it before saying a call has no recording), close_lookup for sales, and api_read for ANYTHING else in any connected system (Close texts and calls, Xero, Mercury, Google, DiscoLike, LeadMagic, MillionVerifier, Cheap Inboxes, OpusClip, Frame.io, Typefully, Make). If a system is connected, you can use it: never say you don\'t have access to it. When no field labels what was asked, work it out from the data and say how: e.g. "hyper-personalized vs regular" = campaigns whose Email 1 uses an enrichment variable ({KEYWORD}, {HERO_PRODUCT}, any {VAR} other than {FIRST_NAME}/{COMPANY}) vs not, comparing their replies and interested per email sent. Give the numbers, how you split them, and how sure you are.',
    !asked ? '- To CHANGE anything (create / update / delete an Airtable record, any EmailBison write such as resume, pause or add leads, or start an engine job such as verifying a list), use propose_change with the exact steps: it makes ONE card that runs on Alex\'s ✅. Exception (Alex 2026-12-10): when the owner\'s own message asks for one exact, simple change (add a domain or email to a do-not-contact / block list, fix a field, add a note, tag a lead), set do_now: true and it is done at once with no card; say "Done". Keep a card for anything Alex should review: lead lists, campaigns, copy, offers, plans, anything you suggested yourself, sends, launches, pauses, deletes, money and big batches. Never say you cannot do something your systems can do; never ask Alex to click through it himself; never leave an approved card with nothing to run. Work like an employee with full access: if a tool you have can get it done, do it; do not stop at "I can\'t". Campaign actions go through the engine buttons, so every guard runs: on the Campaigns row set "Runs on Engine" = true and "Engine Action" = "Pause Campaign" / "Launch Campaign" / "Update Senders" (after setting Email Accounts); a client approval in Client Review is "Campaign Approval Source" = "Client approved".' : '',
    !asked ? '- Say exactly what happened. Never write "sent", "asked", "done" or "moved" unless a tool you called in this answer did it and said so. A note written on a record is "I left a note on …", not "I sent it". If nothing you have can do it, say "I can\'t do X" and who or what can.' : '',
    `Your place in the team: ${orgLine(agent)}`,
    `Team:\n${roster}`].filter(Boolean).join('\n');
}

/**
 * Investigate like a capable person (Alex 2026-12-11, after Riley could not answer "where do we use GPT 5?": its n8n
 * search read names only and HQ had no Make). Every agent, every chat.
 */
export const INVESTIGATE_RULE = [
  '- Investigate before you answer (Alex 2026-12-11: "All agents need to be able to be smart"). You have up to 40 look-ups per answer: use as many as the question needs, like a capable person checking every system, then answer once with what you found.',
  '- Search contents, not just names: a workflow, scenario, campaign or record name often does not say what it does. For "where do we use X?" / "what calls X?" / "is X used anywhere?", scan inside everything: n8n_scan (every n8n workflow\'s nodes and settings), make_scenarios with search (every Make blueprint), engine_sql / engine_logs for the engine, airtable_query for the records. Then list every place you found it, active or not.',
  '- Never answer "I can\'t check" or "I don\'t have access" when a tool you have can check it. If something truly cannot be reached (a system not connected, a tool error), say exactly what and what Alex must do to fix it (e.g. "Make is not connected: add MAKE_API_TOKEN on the server"), in the FIRST line of your answer, then give everything you could check.',
].join('\n');

const TOOLS: Tool[] = [
  { name: 'list_clients', description: 'Active Dulcy clients (name, status, type) from Airtable Workspace IDs.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_campaigns', description: 'Email campaigns from Airtable Campaigns: EmailBison campaign id, name, client, status, progress, sent, replies, interested, bounce %. Look one up by its EmailBison campaign id (e.g. 607) or by words in its name; those lookups search every campaign, active or not.', input_schema: { type: 'object', properties: { client: { type: 'string', description: 'Part of a client name' }, campaign_id: { type: 'integer', description: 'EmailBison campaign id (the number Alex and the cards use, e.g. 607)' }, search: { type: 'string', description: 'Words in the campaign name' }, active_only: { type: 'boolean', description: 'Default true (ignored when campaign_id or search is given)' } }, additionalProperties: false } },
  { name: 'pending_decisions', description: 'Decisions STILL WAITING on the owner (Status New/Waiting) only: a card already approved, done, rejected or expired is NOT here; find those with airtable_lookup on Decisions (Title, Status, Result, Decided At). Give card (its rec id) to read ONE card in full: the whole drafted email or text ("checked"), what Approve does ("fix") and the details. The drafted email on a card IS the email that would go out.', input_schema: { type: 'object', properties: { agent: { type: 'string' }, card: { type: 'string', description: 'A Decisions record id (rec…) to read in full' } }, additionalProperties: false } },
  { name: 'open_tasks', description: 'Open tasks from Airtable Tasks sorted Do now / Schedule / Delegate / Later.', input_schema: { type: 'object', properties: { box: { type: 'string', enum: ['doNow', 'schedule', 'delegate', 'later'] } }, additionalProperties: false } },
  { name: 'recent_activity', description: 'Activity Log rows (what the engine and agents did), newest first.', input_schema: { type: 'object', properties: { agent: { type: 'string' }, days: { type: 'integer', minimum: 1, maximum: 365 } }, additionalProperties: false } },
  { name: 'reply_counts', description: 'Prospect replies in the last N days (up to 365) from Airtable Emails, counted by client and lead status, plus meetings booked. Give client to count one client (faster, and it reaches further back).', input_schema: { type: 'object', properties: { client: { type: 'string' }, days: { type: 'integer', minimum: 1, maximum: 365 } }, additionalProperties: false } },
  { name: 'engine_jobs', description: 'Recent engine jobs (agent runs): kind, status, time, message.', input_schema: { type: 'object', properties: { agent: { type: 'string' }, status: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'needs_review'] }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, additionalProperties: false } },
  { name: 'agent_todo', description: "The agents' own task lists in HQ: each task's id, status (open / in_progress / waiting_alex / done), due date, last update, one-line progress note, and whether it is overdue or stalled (no update for 2+ days). Use it FIRST for \"where is X?\" / \"what is <agent> doing?\" / \"how far is the <client> campaign?\" questions, and cite the task as \"HQ task #<id>\".", input_schema: { type: 'object', properties: { agent: { type: 'string' }, search: { type: 'string', description: 'Words in the title, client or note (e.g. a client or campaign name)' }, include_done: { type: 'boolean', description: 'Also tasks finished in the last 7 days. Default true.' } }, additionalProperties: false } },
  { name: 'agent_reports', description: 'Recent agent reports saved in HQ (brief, client health, call reviews, ...): title, summary, date.', input_schema: { type: 'object', properties: { agent: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  AIRTABLE_LOOKUP_TOOL as unknown as Tool,
  AIRTABLE_QUERY_TOOL as unknown as Tool,
  SLACK_READ_TOOL as unknown as Tool,
  FATHOM_TOOL as unknown as Tool,
  apiReadTool() as unknown as Tool,
  ...(BISON_TOOLS as unknown as Tool[]),
  RECALL_TOOL as unknown as Tool,
];
const PROPOSE_CHANGE_TOOL = PROPOSE_CHANGE_DEF as unknown as Tool;
const PROPOSE_MAKE_TOOL = PROPOSE_MAKE_DEF as unknown as Tool;
/** Said to the agents that have propose_make_change. */
const MAKE_CHANGE_GUIDE = '- Make (make.com) fixes: read the scenario first (make_scenarios with scenario_id), then propose_make_change: ONE card with the scenario, module, old value → new value and why. Nothing changes in Make until Alex\'s ✅; the engine checks the old values again, keeps the previous version for undo and refuses if anything changed. Activate / deactivate a scenario the same way. Never for deleting a scenario, connections, keys or webhooks (those stay Manual (Alex)); never propose_change for Make.';
/** How many times a long answer cut by the length limit is continued before it says it was cut short. */
export const MAX_CONTINUES = 3;
const ASK_TOOL: Tool = { name: 'ask_agent', description: 'Ask another agent a question or for their part of the work; their answer comes back and the conversation is saved for the owner to read.', input_schema: { type: 'object', properties: { agent: { type: 'string', enum: AGENT_NAMES as unknown as string[] }, question: { type: 'string' } }, required: ['agent', 'question'], additionalProperties: false } };

const s = (v: unknown) => val(v);
const num = (v: unknown) => { const n = Number(val(v)); return Number.isFinite(n) ? n : 0; };
const needAt = (at?: HqAirtable): HqAirtable => { if (!at) throw new Error('The database is not connected on this server (no API key)'); return at; };

interface ToolOut { source: string; data: unknown; note: string; threadId?: number; card?: string; period?: Period }

interface ToolCtx { asks: number; threadId: number; agent: AgentName; outFiles: ChatFile[]; asked?: boolean; phone?: boolean; depth?: number; voice?: boolean; handed?: boolean }

async function runTool(deps: ChatDeps, name: string, input: any, ctx: ToolCtx): Promise<ToolOut> {
  const { db, user } = deps;
  const agentArg = input?.agent ? agentByName(String(input.agent)) : null;
  switch (name) {
    case 'list_clients': {
      const rows = await needAt(deps.at).list('tblcjRBGJEWh5KgOt', `{Status}='Active'`, ['Name', 'Status', 'Client Type'], 100, { byName: true });
      return { source: 'Client records (Workspaces)', data: rows.map((r) => ({ name: s(r.fields.Name), status: s(r.fields.Status), type: s(r.fields['Client Type']) })), note: `${rows.length} active` };
    }
    case 'list_campaigns': {
      const at = needAt(deps.at);
      // Alex 2026-11-30: Riley could not find campaign 607 because this tool never returned the EmailBison id.
      const idWant = Number.isFinite(Number(input?.campaign_id)) && Number(input?.campaign_id) > 0 ? Math.trunc(Number(input.campaign_id)) : null;
      const words = String(input?.search ?? '').toLowerCase().trim();
      const active = input?.active_only !== false && idWant === null && !words;
      const formula = idWant !== null ? `{ID}=${idWant}` : active ? `{Campaign Status}='Active'` : '';
      const [rows, names] = await Promise.all([at.list(CAMPAIGNS, formula, [CP.name, CP.client, CP.status, CP.progress, CP.sent, CP.replies, CP.interested, CP.bounced, CAMPAIGN_EB_ID], 1000), clientNames(at)]);
      const want = String(input?.client ?? '').toLowerCase();
      const out = rows.map((r) => { const p = num(r.fields[CP.progress]); const eb = num(r.fields[CAMPAIGN_EB_ID]); return { campaign_id: eb || null, name: s(r.fields[CP.name]), client: names.get(s(r.fields[CP.client])) ?? '', status: s(r.fields[CP.status]), progress_pct: Math.round((p > 1 ? p / 100 : p) * 100), sent: num(r.fields[CP.sent]), replies: num(r.fields[CP.replies]), interested: num(r.fields[CP.interested]), bounce_pct: num(r.fields[CP.bounced]) }; })
        .filter((c) => (idWant === null || c.campaign_id === idWant) && (!want || c.client.toLowerCase().includes(want)) && (!words || words.split(/\s+/).every((w) => c.name.toLowerCase().includes(w))))
        .sort((a, b) => b.progress_pct - a.progress_pct).slice(0, 60);
      return { source: 'Campaigns', data: out, note: `${out.length} campaigns` };
    }
    case 'pending_decisions': {
      const all = (await pendingDecisions(needAt(deps.at))).filter((d) => canSeeMoney(user) || (d.pile !== 'Money' && !OWNER_ONLY.includes(d.agent))).filter((d) => !agentArg || d.agent === agentArg);
      const cardId = String(input?.card ?? '').trim();
      if (cardId) {
        const d = all.find((x) => x.id === cardId);
        if (!d) return { source: 'Decisions', data: null, note: `card ${cardId} is not waiting (or not yours to see)` };
        return { source: 'Decisions', data: { id: d.id, title: d.title, agent: d.agent, client: d.client, issue: d.issue, checked: d.checked, fix: d.fix, details: d.details, action: d.action, created: d.created }, note: `card ${d.id} in full` };
      }
      return { source: 'Decisions', data: all.slice(0, 40).map((d) => ({ id: d.id, title: d.title, agent: d.agent, client: d.client, pile: d.pile, issue: d.issue.slice(0, 200), checked_start: d.checked.slice(0, 160), created: d.created })), note: `${all.length} waiting. Read one card whole with card: "<id>".` };
    }
    case 'open_tasks': {
      const t = await listTasks(needAt(deps.at), db);
      const pick = (b: keyof typeof t.boxes) => t.boxes[b].slice(0, 25).map((x) => ({ name: x.name, client: x.client, due: x.due, priority: x.priority, stage: x.stage, overdue: x.overdue }));
      const data = input?.box ? { [input.box]: pick(input.box) } : { doNow: pick('doNow'), schedule: pick('schedule'), delegate: pick('delegate'), later_count: t.boxes.later.length };
      return { source: 'Tasks', data, note: `${t.total} open` };
    }
    case 'recent_activity': {
      const days = Math.min(365, Math.max(1, Number(input?.days) || 2));
      const rows = await needAt(deps.at).list(ACTIVITY, agentArg ? `AND(${agentFormula('Agent', agentArg)},IS_AFTER({When},DATEADD(NOW(),-${days},'days')))` : `IS_AFTER({When},DATEADD(NOW(),-${days},'days'))`, [AF.event, AF.when, AF.agent, AF.type], 60, { sortField: AF.when, sortDesc: true });
      return { source: 'Activity log', data: rows.map((r) => ({ when: s(r.fields[AF.when]), agent: s(r.fields[AF.agent]), type: s(r.fields[AF.type]), event: s(r.fields[AF.event]) })), note: `${rows.length} rows` };
    }
    case 'reply_counts': {
      const at = needAt(deps.at);
      // Up to a year back (Alex 2026-12-02: "why can't the agent look back more than 30 days?"). One client's rows are
      // filtered in Airtable by its workspace IDs, so 60-90 days of a big client fit; a cut-off count says so.
      const days = Math.min(365, Math.max(1, Number(input?.days) || 7));
      const ws = await at.list('tblcjRBGJEWh5KgOt', `{ID}!=''`, ['ID', 'Name'], 300, { byName: true });
      const wantName = String(input?.client ?? '').toLowerCase();
      const wsIds = wantName ? ws.filter((w) => s(w.fields.Name).toLowerCase().includes(wantName)).map((w) => String(num(w.fields.ID))).filter((x) => x !== '0') : [];
      const byWs = wsIds.length ? `,OR(${wsIds.map((id) => `{Workspace ID (Bison)}&''='${id}'`).join(',')})` : '';
      const MAX_ROWS = 20_000;
      const rows = await at.list(EMAILS, `AND(IS_AFTER({Latest Reply Time},DATEADD(NOW(),-${days},'days'))${byWs})`, ['Workspace ID (Bison)', 'Lead Status', 'Meeting Booked At', 'Date of Call Booked'], MAX_ROWS, { byName: true });
      const names = new Map(ws.map((w) => [String(num(w.fields.ID)), s(w.fields.Name)]));
      const want = String(input?.client ?? '').toLowerCase();
      const per: Record<string, Record<string, number>> = {};
      for (const r of rows) {
        const c = names.get(s(r.fields['Workspace ID (Bison)'])) ?? `workspace ${s(r.fields['Workspace ID (Bison)']) || '?'}`;
        if (want && !c.toLowerCase().includes(want)) continue;
        const e = (per[c] ??= { replies: 0, booked: 0 });
        e.replies++; const st = s(r.fields['Lead Status']) || 'No status'; e[st] = (e[st] ?? 0) + 1;
        if (s(r.fields['Meeting Booked At']) || s(r.fields['Date of Call Booked'])) e.booked++;
      }
      const cut = rows.length >= MAX_ROWS ? `Counted the newest ${MAX_ROWS.toLocaleString('en-US')} replies only (more exist): give one client or fewer days.` : '';
      return { source: 'Reply records', data: { days, by_client: per, ...(cut ? { cut } : {}) }, note: `${rows.length} replies in ${days} days${cut ? ' (cut)' : ''}` };
    }
    case 'engine_jobs': {
      const limit = Math.min(100, Math.max(1, Number(input?.limit) || 10));
      const r = await db.query(`SELECT id, kind, status, updated_at, dry_run, left(COALESCE(result->>'message', error, progress, ''), 300) AS message FROM jobs
        WHERE ($1::text[] IS NULL OR kind LIKE ANY($1)) AND ($2::text IS NULL OR status=$2) ORDER BY id DESC LIMIT $3`,
        [agentArg ? jobPatternsFor(agentArg) : null, input?.status ?? null, limit]);
      const rows = r.rows.filter((x) => canSeeMoney(user) || !['ledger.', 'sienna.'].some((p) => String(x.kind).startsWith(p)));
      return { source: 'Engine jobs', data: rows.map((x) => ({ id: Number(x.id), kind: x.kind, status: x.status, at: new Date(x.updated_at).toISOString(), dry_run: x.dry_run, message: x.message })), note: `${rows.length} jobs` };
    }
    case 'agent_todo': {
      const words = String(input?.search ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 1);
      const t = (await agentTasks(db, agentArg ?? undefined, input?.include_done !== false))
        .filter((x) => canSeeMoney(user) || !OWNER_ONLY.includes(x.agent))
        .filter((x) => !words.length || words.every((w) => `${x.title} ${x.client} ${x.note} ${x.notes}`.toLowerCase().includes(w)));
      const open = t.filter((x) => x.status !== 'done').length;
      return {
        source: 'HQ agent task lists',
        data: t.slice(0, 40).map((x) => ({
          task: `HQ task #${x.id}`, agent: x.agent, title: x.title, status: x.status, due: x.due, client: x.client, progress: x.note || x.notes,
          steps: x.progress.text, estimate: x.eta.text, last_update: x.updated, done_at: x.done, overdue: x.overdue, stalled: x.stalled, link: x.link,
        })),
        note: `${open} open${t.length > open ? `, ${t.length - open} done in 7 days` : ''}`,
      };
    }
    case 'agent_reports': {
      const limit = Math.min(50, Math.max(1, Number(input?.limit) || 5));
      const r = await db.query(`SELECT id, agent, kind, title, summary, created_at FROM hq_reports WHERE ($1::text IS NULL OR agent=$1) AND ($2 OR NOT (agent = ANY($4))) ORDER BY id DESC LIMIT $3`, [agentArg, canSeeMoney(user), limit, OWNER_ONLY]);
      return { source: 'HQ reports', data: r.rows.map((x) => ({ id: Number(x.id), agent: x.agent, kind: x.kind, title: x.title, summary: x.summary, at: new Date(x.created_at).toISOString() })), note: `${r.rows.length} reports` };
    }
    case 'airtable_lookup': return airtableLookup(needAt(deps.at), deps.cfg.knowledgeDir, { owner: canSeeMoney(user) }, input ?? {});
    case 'airtable_query': return airtableQuery(needAt(deps.at) as any, deps.cfg.knowledgeDir, { owner: canSeeMoney(user) && !ctx.asked }, input ?? {});
    case 'emailbison_get': return bisonGet(needAt(deps.at), deps.cfg, input ?? {});
    case 'slack_read': return slackRead(deps.cfg, deps.at, input ?? {});
    case 'fathom_meetings': return fathomMeetings(deps.cfg, input ?? {});
    case 'api_read': return apiRead(db, deps.cfg, { owner: canSeeMoney(user), asked: !!ctx.asked }, input ?? {});
    case 'googlechat_read': if (user.role !== 'owner') throw new Error('Google Chat is read in the owner\'s chats only (it is Alex\'s account)'); return googleChatRead(db, deps.cfg as any, input ?? {});
    case 'propose_change': {
      // Any change in any connected system, as ONE card Alex approves (Alex 2026-12-02: "as long as I approve it, it can do it").
      if (ctx.phone) throw new Error('changes are proposed in chat, not on a phone call');
      const at = needAt(deps.at);
      const title = String(input?.title ?? '').trim(); const why = String(input?.why ?? '').trim();
      if (title.length < 5 || why.length < 5) throw new Error('title and why: one line each, in plain words');
      const { checkSteps, createChangeCard } = await import('../agents/runChange.js');
      const { STAGES } = await import('../stages/index.js');
      const checkedSteps = await checkSteps(input?.steps, { at: at as any, knowledgeDir: deps.cfg.knowledgeDir, workspace: (w) => bisonWorkspace(at, w), jobKinds: Object.keys(STAGES) });
      // Copy changes show the emails like the normal copy card (Alex 2026-12-08).
      const { copyPreview } = await import('../campaign/copyCard.js');
      const pv = await copyPreview(at as any, checkedSteps);
      const steps = pv.steps;
      const checked = [String(input?.checked ?? '').trim(), pv.checked].filter(Boolean).join('\n\n') || undefined;
      const rec = await createChangeCard(at as any, { agent: ctx.agent, client: String(input?.client ?? '').trim() || undefined, title, why, checked, steps, by: user.name, follows: String(input?.follows ?? '').trim() || undefined });
      if (!ctx.asked && user.role === 'owner') await linkCard(db, { rec, threadId: ctx.threadId, agent: ctx.agent, by: user.name }).catch(() => undefined);
      // "Do it now" (Alex 2026-12-10): the owner's own exact, simple ask runs at once. The card is still made (the
      // record in Decisions) and approved in the owner's name through the normal Approve path, so every guard runs.
      if (input?.do_now === true) {
        const { quickRunProblem } = await import('../agents/runChange.js');
        const { approveCard, holdReason } = await import('./autoApprove.js');
        const hold = user.role !== 'owner' || ctx.asked ? 'only the owner\'s own ask in chat runs without a card'
          : quickRunProblem(steps) ?? holdReason({ action: 'Run Change', pile: 'Fixes' as any, title, fix: why, isReply: false });
        if (!hold) {
          const r = await approveCard({ db, cfg: deps.cfg, at: at as any }, rec, 'approve', { ...user, name: `${user.name} (asked in chat)` }, { canSeeMoney: true });
          if (!r.error) return { source: 'Decisions', note: `ran on the owner's ask: ${steps.length} step(s), no card to tap`, data: { card: rec, steps: steps.length, said: 'Done on Alex\'s ask, no card needed: the change runs now (within a minute). A record is kept in Decisions.' }, card: rec };
          return { source: 'Decisions', note: `card ${rec}: could not run at once (${r.error}), waiting for Alex`, data: { card: rec, waiting_for: 'Alex\'s Approve on Decisions', said: `Could not run it at once (${r.error}), so it is a card: it runs on Alex's ✅.` }, card: rec };
        }
        return { source: 'Decisions', note: `card ${rec}: needs a card (${hold})`, data: { card: rec, waiting_for: 'Alex\'s Approve on Decisions', steps: steps.length, said: `Made a card instead of doing it now, because ${hold}. It runs on Alex's ✅.` }, card: rec };
      }
      return { source: 'Decisions', note: `card ${rec}: ${steps.length} step(s), waiting for Alex`, data: { card: rec, waiting_for: 'Alex\'s Approve on Decisions', steps: steps.length, said: 'Made a Run Change card. Nothing has run yet: it runs on Alex\'s ✅.' }, card: rec };
    }
    case 'propose_make_change': {
      if (ctx.phone) throw new Error('changes are proposed in chat, not on a phone call');
      if (!ENGINE_AGENTS.includes(ctx.agent)) throw new Error('Make changes are proposed by the agents with the Make tools (Riley)');
      const at = needAt(deps.at);
      const { proposeMakeChange } = await import('../agents/rileyMake.js');
      const r = await proposeMakeChange(deps.cfg, at as any, input ?? {}, { agent: ctx.agent, by: user.name });
      if (!ctx.asked && user.role === 'owner') await linkCard(db, { rec: r.rec, threadId: ctx.threadId, agent: ctx.agent, by: user.name }).catch(() => undefined);
      return { source: 'Decisions', note: `card ${r.rec}: Make scenario "${r.scenarioName}", waiting for Alex`, data: { card: r.rec, waiting_for: 'Alex\'s Approve on Decisions', changes: r.lines, said: 'Made an Apply Make Change card. Nothing has changed in Make yet: it is applied on Alex\'s ✅.' }, card: r.rec };
    }
    case 'hand_to_session': {
      // Deep work (Alex 2026-12-11): typed, the owner's own chat, the agents that read the engine; once per answer.
      if (ctx.asked || ctx.phone || ctx.voice) throw new Error('deep work is handed over from the owner\'s own typed chat only');
      if (user.role !== 'owner') throw new Error('deep work is handed over in the owner\'s chats only');
      if (!ENGINE_AGENTS.includes(ctx.agent)) throw new Error('this agent has no work session');
      if (ctx.handed) throw new Error('one hand-off per answer: the job is already with your session');
      ctx.handed = true;
      return handToSession({ db, cfg: deps.cfg, agent: ctx.agent, threadId: ctx.threadId, by: user.name }, input ?? {});
    }
    case 'emailbison_campaign': return bisonCampaign(needAt(deps.at), deps.cfg, input ?? {});
    case 'emailbison_find': return bisonFind(needAt(deps.at), deps.cfg, input ?? {});
    case 'engine_job': case 'engine_errors': case 'engine_queue': case 'engine_logs': case 'engine_deploy': case 'n8n_executions': case 'n8n_workflows': case 'n8n_scan': case 'make_scenarios': case 'make_executions': case 'engine_sql': {
      if (!ENGINE_AGENTS.includes(ctx.agent)) throw new Error('engine tools are not available to this agent');
      const who = { owner: canSeeMoney(user) };
      if (name === 'engine_job') return engineJob(db, who, input ?? {});
      if (name === 'engine_errors') return engineErrors(db, who, input ?? {});
      if (name === 'engine_queue') return engineQueue(db, who);
      if (name === 'engine_logs') return engineLogs(db, who, input ?? {});
      if (name === 'engine_deploy') return engineDeploy(db, deps.cfg);
      if (name === 'n8n_executions') return n8nExecutions(deps.cfg, input ?? {});
      if (name === 'n8n_workflows') return n8nWorkflows(deps.cfg, input ?? {});
      if (name === 'n8n_scan') return n8nScan(deps.cfg, input ?? {});
      if (name === 'make_scenarios') return makeScenarios(deps.cfg, input ?? {});
      if (name === 'make_executions') return makeExecutions(deps.cfg, input ?? {});
      return engineSql(db, who, input ?? {});
    }
    case 'gmail_search': case 'gmail_thread': {
      if (user.role !== 'owner' || ctx.asked) throw new Error('Alex\'s Gmail is read in his own chats only');
      return name === 'gmail_search' ? gmailSearch(db, deps.cfg, input ?? {}) : gmailThread(db, deps.cfg, input ?? {});
    }
    case 'draft_slack_post': return draftSlackPost(db, deps.at, { agent: ctx.agent, threadId: ctx.threadId, userId: user.id, owner: user.role === 'owner', asked: !!ctx.asked }, input);
    case 'draft_slack': return draftSlack(db, { agent: ctx.agent, threadId: ctx.threadId, userId: user.id, owner: user.role === 'owner', asked: !!ctx.asked }, input);
    case 'draft_text': return draftText(db, deps.cfg, { agent: ctx.agent, threadId: ctx.threadId, userId: user.id, owner: user.role === 'owner', asked: !!ctx.asked }, input);
    case 'draft_email': return draftEmail(db, deps.cfg, { agent: ctx.agent, threadId: ctx.threadId, userId: user.id, owner: user.role === 'owner', asked: !!ctx.asked }, input);
    case 'chat_search': return chatSearch(db, { owner: canSeeMoney(user) && !ctx.asked }, input ?? {});
    case 'close_lookup': {
      if (!CLOSE_AGENTS.includes(ctx.agent)) throw new Error('Close is not available to this agent');
      return closeLookup(deps.cfg, { owner: canSeeMoney(user) }, input ?? {});
    }
    case 'attach_file': {
      if (user.role !== 'owner') throw new Error('files are for the owner only');
      if (ctx.outFiles.length >= AGENT_FILE.perAnswer) throw new Error(`at most ${AGENT_FILE.perAnswer} files per answer`);
      const f = await agentFile(db, deps.cfg, ctx.agent, user, ctx.threadId, input);
      ctx.outFiles.push(f);
      return { source: 'HQ chat file', data: { attached: f.name, size_bytes: f.size, note: 'It appears under your answer in this chat with Open and Download.' }, note: `attached ${f.name}` };
    }
    case 'my_cards': case 'link_card': case 'set_agreed': case 'show_card': {
      // Owner chats only (never an asked agent, never a member): the link and the Agreed line are the only writes.
      if (ctx.asked) throw new Error('cards are handled in the owner\'s own chat only');
      return runCardTool({ db, at: deps.at, owner: user.role === 'owner', agent: ctx.agent, threadId: ctx.threadId, by: user.name }, name, input);
    }
    case 'queue_drafts': {
      // Inbox drafts for review (Alex 2026-12-03): the owner's or a team member's own chat with Echo; never sends.
      if (ctx.asked || ctx.phone) throw new Error('drafts are queued in the person\'s own chat only');
      return queueDrafts({ db, at: deps.at, cfg: deps.cfg, user, agent: ctx.agent, threadId: ctx.threadId }, input ?? {});
    }
    case 'review_all_replies': case 'reply_review': case 'queue_bucket': {
      // Echo reviews every reply of a client at once (Alex 2026-12-06): background jobs; nothing is sent.
      return runReviewTool({ db, at: deps.at, cfg: deps.cfg, user, agent: ctx.agent, threadId: ctx.threadId, asked: !!ctx.asked, phone: !!ctx.phone }, name, input ?? {});
    }
    case 'video_idea': case 'update_video_idea': {
      if (ctx.asked || ctx.phone) throw new Error('video ideas are changed in the owner\'s own chat only');
      return runContentTool({ db, at: deps.at, cfg: deps.cfg, user, agent: ctx.agent, threadId: ctx.threadId }, name, input ?? {});
    }
    case 'recall': {
      // Memory of any age (agentMemory.ts): the agent's own, or another agent's the person may see.
      const who = agentArg ?? ctx.agent;
      if (!canTalkTo(user, who)) throw new Error(`${who} is owner-only`);
      const rows = await recallMemory(db, who, String(input?.query ?? ''), Number(input?.limit) || 10);
      return { source: `${who}'s memory`, data: rows.map((r) => memoryLine(r, 600)), note: `${rows.length} memory line${rows.length === 1 ? '' : 's'}` };
    }
    case 'update_pm_task': case 'update_my_task': case 'add_note': case 'close_duplicate_alert': case 'undo_write': case 'remember': {
      if (ctx.asked || ctx.phone) throw new Error('safe writes are made in the person\'s own chat only');
      return runWriteTool({ db, at: deps.at, cfg: deps.cfg, user, agent: ctx.agent, threadId: ctx.threadId }, name, input ?? {});
    }
    case 'start_plan': return runStartPlan({ db, cfg: deps.cfg, at: deps.at, owner: user.role === 'owner', asked: !!ctx.asked, agent: ctx.agent }, input);
    case 'script_note': {
      const { scriptJob } = await import('../instant/hq.js');
      return runScriptNote({ db, cfg: deps.cfg, at: deps.at, owner: user.role === 'owner', asked: !!ctx.asked, agent: ctx.agent, by: user.name, startScript: (v, re) => scriptJob(db, deps.cfg, v, re) }, input);
    }
    case 'start_list': return runStartList({ db, cfg: deps.cfg, at: deps.at, owner: user.role === 'owner', asked: !!ctx.asked, agent: ctx.agent, threadId: ctx.threadId, by: user.name }, input);
    case 'resend_contract': case 'void_contract': case 'change_and_resend_contract': {
      if (ctx.asked || ctx.phone) throw new Error('contracts are handled in the owner\'s own chat only');
      const { nyDay } = await import('./sales.js');
      const { runContractTool } = await import('./contractActions.js'); // loaded on use (contracts.ts → sales → … → chat.ts)
      return runContractTool({ db, at: deps.at, owner: user.role === 'owner', asked: !!ctx.asked, agent: ctx.agent, threadId: ctx.threadId, by: user.name, today: nyDay(Date.now()) }, name, input ?? {});
    }
    case 'ask_agent': {
      if ((ctx.depth ?? 0) >= MAX_ASK_DEPTH) throw new Error('this chain of asks is deep enough: answer with what you have');
      if (ctx.asks >= MAX_ASKS) throw new Error(`at most ${MAX_ASKS} questions to other agents per answer`);
      const target = agentArg;
      if (!target || target === ctx.agent) throw new Error('unknown agent (ask another agent, not yourself)');
      if (!canTalkTo(user, target)) throw new Error(`${target} is owner-only`);
      // 2026-12-07 (Alex): a long question (copy + scorecard) was cut at 2,000 characters without a word, so
      // Scribe reviewed half. Now up to 20,000 go through whole; longer is refused (never cut silently).
      const q = String(input?.question ?? '').trim();
      if (!q) throw new Error('no question');
      if (q.length > MAX_ASK_CHARS) throw new Error(`question too long (${q.length} characters, max ${MAX_ASK_CHARS}): split it into two asks or point to the records instead of pasting them`);
      ctx.asks++;
      const sub = await chatTurn(deps, { agent: target, message: q, askedBy: ctx.agent, parentId: ctx.threadId, depth: (ctx.depth ?? 0) + 1 });
      return { source: `${target} (asked by ${ctx.agent})`, data: { answer: sub.reply.text, sources: sub.reply.sources }, note: `asked ${target}`, threadId: sub.threadId };
    }
  }
  throw new Error(`unknown tool ${name}`);
}

async function loadThread(db: Db, id: number) {
  return (await db.query(`SELECT id, user_id, agent, asked_by, parent_id, title, archived_at FROM hq_chat_threads WHERE id=$1`, [id])).rows[0] ?? null;
}

async function saveMessage(db: Db, m: Omit<SavedMessage, 'id' | 'created'> & { usage?: unknown }): Promise<SavedMessage> {
  const r = await db.query(`INSERT INTO hq_chat_messages (thread_id, role, author, text, sources, tools, usage, reply_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, created_at`,
    [m.threadId, m.role, m.author, m.text, JSON.stringify(m.sources), JSON.stringify(m.tools), m.usage === undefined ? null : JSON.stringify(m.usage), m.replyTo ?? null]);
  await db.query(`UPDATE hq_chat_threads SET updated_at=now() WHERE id=$1`, [m.threadId]);
  return { ...m, id: Number(r.rows[0].id), created: new Date(r.rows[0].created_at).toISOString() };
}

/**
 * History as alternating turns (tool calls are not replayed; their results are in the answers). A question
 * with files carries them as content blocks before its text (blocks: from modelBlocks).
 */
function history(rows: { id?: number; role: string; text: string; proactive?: boolean }[], blocks: Map<number, Anthropic.Beta.BetaContentBlockParam[]> = new Map()): Msg[] {
  const out: Msg[] = [];
  const asBlocks = (c: Msg['content']): Anthropic.Beta.BetaContentBlockParam[] => (typeof c === 'string' ? (c ? [{ type: 'text', text: c }] : []) : c as Anthropic.Beta.BetaContentBlockParam[]);
  for (const r of rows) {
    const role = r.role === 'assistant' ? 'assistant' : 'user';
    const files = role === 'user' && r.id !== undefined ? blocks.get(r.id) : undefined;
    const content: Msg['content'] = files?.length ? [...files, { type: 'text', text: r.text || '(The owner sent the file(s) above without a message.)' }] : r.text;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.content = typeof last.content === 'string' && typeof content === 'string' ? `${last.content}\n\n${content}` : [...asBlocks(last.content), ...asBlocks(content)];
    } else out.push({ role, content });
  }
  // A chat the agent started (agentMessages.ts, 2026-11-30): its own first message(s) stay, after a short note.
  if (out.length && out[0].role !== 'user' && rows.find((r) => r.role === 'assistant')?.proactive) out.unshift({ role: 'user', content: '(No question yet: you messaged the owner first, on your own, in this chat. Your message follows; he answers after it.)' });
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

/** For each agent message with a draft card made with it (agentMessage send): "(Your draft #N …)", for the model only. */
async function draftNotes(db: Db, rows: { id: unknown; proactive?: unknown; tools?: unknown }[]): Promise<Map<number, string>> {
  const want = new Map<number, number[]>();
  for (const r of rows) {
    if (r.proactive !== true || !Array.isArray(r.tools)) continue;
    const ids = (r.tools as { name?: string; card?: string }[])
      .filter((t) => t.name === 'draft_email' || t.name === 'draft_text' || t.name === 'draft_slack' || t.name === 'draft_slack_post' || t.name === 'payroll_wise')
      .map((t) => Number(/^send:(\d+)$/.exec(String(t.card ?? ''))?.[1]))
      .filter((n) => n > 0);
    if (ids.length) want.set(Number(r.id), ids);
  }
  const out = new Map<number, string>();
  if (!want.size) return out;
  const rows2 = (await db.query(`SELECT id, channel, status, payload FROM hq_chat_sends WHERE id = ANY($1::bigint[])`, [[...want.values()].flat()])).rows;
  const sends = new Map(rows2.map((x) => [Number(x.id), x]));
  for (const [mid, ids] of want) {
    const notes = ids.map((i) => sends.get(i)).filter(Boolean).map((x: any) => {
      const p = x.payload ?? {};
      if (x.channel === 'wise') return `(Your payroll card #${x.id} under this message, ${x.status === 'draft' ? 'waiting on Alex\'s Pay tap' : x.status}: ${p.currency === 'USD' ? '$' : ''}${p.amount} ${p.currency === 'USD' ? '' : p.currency} to ${p.to} via Wise for ${p.runDate}.${Array.isArray(p.missing) && p.missing.length ? ` Not set on the server yet: ${p.missing.join(', ')}.` : ''})`;
      const head = x.channel === 'slack_post' ? `Slack post to ${(p.targets ?? []).map((t: any) => t.client).join(', ')}` : x.channel === 'slack' ? `Slack reply in ${p.to ?? 'the client channel'}` : x.channel === 'sms' ? `text from Close to ${p.to ?? '?'}` : `email via ${x.channel} to ${p.to ?? '?'}${p.subject ? `, subject "${p.subject}"` : ''}`;
      return `(Your draft #${x.id} in the card under this message, ${x.status}: ${head}:\n${String(p.body ?? '').slice(0, 3000)})`;
    });
    if (notes.length) out.set(mid, `\n\n${notes.join('\n\n')}`);
  }
  return out;
}

export function defaultModel(cfg: Config, strong = false): ChatModel {
  return async (stable, varying, messages, tools, maxTokens, live) => {
    const { createClaude } = await import('../providers/claude.js');
    const c = createClaude({ tag: { agent: 'Chat', job: 'HQ chat' }, apiKey: cfg.anthropicApiKey, model: strong ? cfg.hqChatOwnerModel : cfg.lightModel, baseURL: cfg.anthropicBaseUrl });
    const r = await c.chatTurn(stable, varying, messages, tools, maxTokens, live?.onText);
    return { content: r.content as any[], stop_reason: r.stop_reason, usage: r.usage as any };
  };
}

/**
 * voice: the question was spoken in HQ voice mode and the answer will be read aloud (Alex 2026-11-28).
 * Same chat, same tools, same rules; only the answer is shorter and plain.
 */
export interface TurnInput {
  agent: AgentName; message: string; threadId?: number; askedBy?: string; parentId?: number; voice?: boolean; depth?: number;
  /** Uploads already checked by claimable() (owner only). */
  files?: number[];
  /**
   * Phone call (urgentTalk.ts, Alex 2026-11-30): Alex talks back on an urgent call. This text is added to the
   * instructions; only the read-only look-ups are offered (no cards, plans, files, writes or asks), with the same
   * HQ_CHAT_MAX_ROUNDS as typed chat and the owner's strong model (Alex 2026-12-11; was 2 rounds on the light model).
   */
  phone?: string;
  /**
   * Reply in a thread (Alex 2026-11-30): the message this question hangs under (needs threadId). The agent answers in
   * the thread with that message as its context; a reply to a reply goes under the same top-level message.
   */
  replyTo?: number;
  /**
   * A typed full check of the question just answered by voice (Alex 2026-12-11): voice stays quick (VOICE_MAX_ROUNDS)
   * and hands a deeper check to this typed reply in the same chat. No new question is saved. Set by chatTurn itself.
   */
  followUp?: boolean;
}
/** Voice keeps its quick look-up count (latency); a deeper check goes to a typed reply (Alex 2026-12-11). */
export const VOICE_MAX_ROUNDS = 4;
/**
 * The model and look-up rounds of one chat turn (Alex 2026-12-11: no small caps). Every agent and surface gets
 * HQ_CHAT_MAX_ROUNDS (40); voice keeps its quick VOICE_MAX_ROUNDS. The owner's chats, typed and phone calls, use the
 * strong model; voice and team members the light one. Pure.
 */
export function turnLimits(cfg: Pick<Config, 'hqChatMaxRounds'>, role: string, t: { voice?: boolean; phone?: string }): { strong: boolean; maxRounds: number } {
  const all = Math.max(1, Math.trunc(Number(cfg.hqChatMaxRounds) || 40));
  return { strong: role === 'owner' && !t.voice, maxRounds: t.voice ? Math.min(VOICE_MAX_ROUNDS, all) : all };
}
/** What the voice agent is told when its quick look-ups run out: say what it found and that a typed reply follows. */
export const VOICE_HANDOFF = 'You have used the quick look-ups a spoken answer allows. In one or two short spoken sentences say what you found so far, then say you are handing the full check to a typed reply in this chat, which follows in a minute or two. Never say you can\'t check it.';
/** What the typed follow-up is told (it answers the same question in writing). */
export const FOLLOW_UP_ASK = 'Your spoken answer above handed this question to a typed reply for the full check. Do the full check now with your tools (as many look-ups as it needs) and answer the question above in writing in this chat: result first. Do not repeat the spoken answer.';
/**
 * Voice streaming (2026-11-28): onText gets the answer's text as it is written (each round's text; a
 * model that does not stream hands its whole text over at the end of the round), onRoundEnd fires when
 * a model call is finished (before its look-ups run), so a short "Let me check." can be spoken meanwhile.
 */
export interface TurnLive { onText?: (delta: string) => void; onRoundEnd?: () => void }

/**
 * What the agent is told when the answer will be spoken (Alex 2026-11-28: "It sounds very AI ... I want it
 * fluid, like how you can talk to ChatGPT"). Approval rules do not change by voice.
 */
export const VOICE_GUIDE = [
  'VOICE MODE: the owner is talking to you out loud in HQ. Your words are spoken to him while you write them, like a phone call.',
  "- Talk like a colleague on a call: 1 to 3 short spoken sentences unless he asks for more. Result first, exact numbers, natural contractions (it's, we've, there's).",
  "- Plain spoken sentences only: no lists, tables, headings, markdown, emojis, symbols or IDs. If a link helps, put it in the text and just say \"I've put the link in the chat\".",
  '- If you need to look something up first, you may start with one very short lead-in (for example "Let me check the campaigns."), then look it up. No other filler, no "Great question".',
  '- Voice never approves, sends, launches, pauses or spends. If asked to, say it is waiting as a card in Decisions (or the right screen) for the owner to press, and do nothing else.',
  '- If the question needs a long answer, give the one-line headline and offer to put the detail in the chat.',
  '- Voice answers stay quick (a few look-ups). A question that needs a deeper check (e.g. "where do we use X" across n8n and Make) is handed to a typed reply in this chat when your quick look-ups run out: say so then. Never say you can\'t check something a tool can check.',
].join('\n');

/** One chat turn: save the question, run the agent with its read-only tools, save and return the answer. */
export async function chatTurn(deps: ChatDeps, t: TurnInput, live?: TurnLive): Promise<{ threadId: number; agent: AgentName; question: SavedMessage; reply: SavedMessage; notes: string[]; replyTo: number | null; handoff: Promise<void> | null }> {
  const { db, cfg, user } = deps;
  // The owner's own chats, typed and on a phone call (and the agents they ask), use the strong model (Alex 2026-12-10:
  // "when I talk to an agent it should almost be as smart as talking to you"; 2026-12-11: phone too). Voice stays fast.
  const { strong, maxRounds } = turnLimits(cfg, user.role, t);
  const model = deps.model ?? defaultModel(cfg, strong);
  const followUp = Boolean(t.followUp) && !t.voice && !t.phone && !t.askedBy;
  if (followUp && !t.threadId) throw Object.assign(new Error('a typed follow-up needs its chat'), { status: 400 });
  if (!canTalkTo(user, t.agent)) throw Object.assign(new Error(`${t.agent} is owner-only`), { status: 403 });
  const asked = Boolean(t.askedBy);
  const fileIds = !asked && user.role === 'owner' ? (t.files ?? []) : [];
  const titleText = (t.message.trim() ? t.message : (fileIds.length ? 'Files' : '')).replace(/\s+/g, ' ').slice(0, 80);
  if (t.replyTo && !t.threadId) throw Object.assign(new Error('a reply in a thread needs its chat'), { status: 400 });
  let root: Awaited<ReturnType<typeof threadRoot>> = null;
  let threadId = t.threadId;
  if (threadId) {
    const th = await loadThread(db, threadId);
    if (!th || (user.role !== 'owner' && th.user_id !== user.id)) throw Object.assign(new Error('thread not found'), { status: 404 });
    // The chat belongs to one agent: a message for another agent never lands in it (Batch 4b bug: the
    // screen asked Riley inside Ada's chat after switching agents mid-answer).
    if (th.agent !== t.agent) throw Object.assign(new Error(`This chat is with ${th.agent}, not ${t.agent}. Open a chat with ${t.agent}.`), { status: 409 });
    if (t.replyTo) {
      root = await threadRoot(db, threadId, t.replyTo);
      if (!root) throw Object.assign(new Error('that message is not in this chat'), { status: 404 });
    }
    // Asking again in a chat brings it back from the archive and makes it the one that opens next.
    await db.query(`UPDATE hq_chat_threads SET archived_at=NULL, opened_at=now(), title=CASE WHEN title='' THEN $2 ELSE title END WHERE id=$1`, [threadId, titleText]);
    // Answering an agent's own message (agentMessages.ts) reads it.
    if (th.user_id === user.id && !asked) await markThreadRead(db, user.id, threadId);
  } else {
    threadId = Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, parent_id, title) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [user.id, t.agent, t.askedBy ?? 'user', t.parentId ?? null, titleText])).rows[0].id);
  }
  const question = followUp ? await lastQuestion(db, threadId, t.message)
    : await saveMessage(db, { threadId, role: 'user', author: t.askedBy ?? user.name, text: t.message, sources: [], tools: [], replyTo: root?.id ?? null, ...(t.voice ? { usage: { via: 'voice' } } : t.phone ? { usage: { via: 'phone' } } : {}) });
  await attachToMessage(db, fileIds, threadId, question.id);
  // The main chat leaves thread replies out; a thread is its own replies, after the message it hangs under.
  const pastRows = (await db.query(`SELECT id, role, text, proactive, tools, created_at FROM (SELECT id, role, text, proactive, tools, created_at FROM hq_chat_messages
      WHERE thread_id=$1 AND (CASE WHEN $3::bigint IS NULL THEN reply_to IS NULL ELSE reply_to=$3 END) ORDER BY id DESC LIMIT $2) x ORDER BY id`, [threadId, HISTORY, root?.id ?? null])).rows;
  // A draft an agent put under its own message (a watch: Cole's Gmail reply, Atlas's Slack reply) is in the card, not in
  // the text: the agent is shown it, so "make it shorter" works.
  const drafts = await draftNotes(db, pastRows);
  const past = pastRows.map((r) => ({ id: Number(r.id), role: String(r.role), text: `${String(r.text)}${drafts.get(Number(r.id)) ?? ''}`, proactive: r.proactive === true, created: new Date(r.created_at) }));
  // Files: those of this question and of the last few questions before it (the newest get the per-turn bound first).
  const fileTurns = user.role === 'owner' && !asked ? past.filter((r) => r.role === 'user').slice(-FILE_TURNS).map((r) => r.id) : [];
  const read = await modelBlocks(db, cfg, fileTurns);
  const notes = read.get(question.id)?.notes ?? [];
  const messages = history(root ? [{ role: 'user', text: await threadPreface(db, threadId, root) }, ...past] : past, new Map([...read].map(([k, v]) => [k, v.blocks])));
  if (followUp) messages.push({ role: 'user', content: FOLLOW_UP_ASK });
  // Reactions on the messages the agent sees (Alex 2026-11-30): feedback for this turn, never approval.
  const lastAnswer = past.filter((r) => r.role === 'assistant').at(-1);
  const reactions = asked ? '' : await reactionContext(db, [...(root ? [root.id] : []), ...past.map((r) => r.id)], t.agent, lastAnswer?.created ?? null);

  const k = (rel: string) => readKnowledge(cfg.knowledgeDir, rel);
  // Talk like Alex (2026-11-30): the no-fluff rule and his voice profile ride in the first (cached) block.
  const stable = [`${guide(t.agent, asked, t.askedBy)}\n\n${alexVoice(cfg.knowledgeDir)}`, k(AGENTS[t.agent].skill).slice(0, 40_000), rulesFor(cfg.knowledgeDir, t.agent, 60_000)];
  // The agent's memory rides in the per-turn part, so the cached prefix (stable) does not change (best effort).
  const memory = await memoryBlock(db, t.agent).catch(() => '');
  const varying = `Now: ${new Date().toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'full', timeStyle: 'short' })} (New York). You are talking with ${asked ? t.askedBy : `${user.name} (${user.role})`}.${t.voice && !asked ? `\n${VOICE_GUIDE}` : ''}${t.phone && !asked ? `\n${t.phone}` : ''}${root ? `\nThis question is a reply in a thread on one message from ${root.author} (shown first). Answer in the thread, about that message.` : ''}${reactions ? `\n${reactions}` : ''}${memory ? `\n\n${memory}` : ''}`;
  const phone = Boolean(t.phone) && !asked;
  const canAttach = user.role === 'owner' && !asked && !phone;
  const cardsOn = user.role === 'owner' && !asked && !phone;
  const plansOn = cardsOn && PLAN_AGENTS.includes(t.agent);
  // Safe writes (2026-11-30): the person's own chat, typed or by voice (voice works like typed chat). Not an asked agent;
  // a phone call stays read only.
  const writesOn = !asked && !phone;
  stable[0] = `${stable[0]}\n${MEMORY_GUIDE}\n${filesGuide(canAttach, asked)}${asked ? '' : `\n${REACTION_RULE}`}${cardsOn ? `\n${cardGuide(t.agent)}` : ''}${plansOn ? `\n${planGuide()}\n${listGuide()}` : ''}\n${writesGuide(writesOn, user.role === 'owner')}`;
  // Inbox drafts (Alex 2026-12-03): Echo queues drafts for review when the owner or the inbox manager asks; no card.
  const queueOn = writesOn && QUEUE_AGENTS.includes(t.agent) && (user.role === 'owner' || user.role === 'member');
  if (queueOn) stable[0] = `${stable[0]}\n${queueDraftsGuide()}\n${reviewGuide()}`;
  const owner = user.role === 'owner';
  // Read-only investigation of the engine, n8n and Make (also on a phone call): the agents that read the engine.
  const investigate = (ENGINE_AGENTS.includes(t.agent) ? [...ENGINE_TOOLS, ...MAKE_TOOLS, ...(owner ? [ENGINE_SQL_TOOL] : [])] : []) as unknown as Tool[];
  const makeChangeOn = ENGINE_AGENTS.includes(t.agent) && !phone;
  if (makeChangeOn) stable[0] = `${stable[0]}\n${MAKE_CHANGE_GUIDE}`;
  const extraTools = [
    ...investigate,
    ...(makeChangeOn ? [PROPOSE_MAKE_TOOL] : []),
    ...(CLOSE_AGENTS.includes(t.agent) ? [CLOSE_LOOKUP_TOOL] : []),
    ...(owner && !asked ? [CHAT_SEARCH_TOOL] : []),
    ...(owner && !asked ? GMAIL_TOOLS : []),
    ...(owner ? [GOOGLE_CHAT_READ_TOOL] : []),
    ...(owner && !asked && SEND_AGENTS.includes(t.agent) ? [DRAFT_EMAIL_TOOL, DRAFT_TEXT_TOOL] : []),
    ...(owner && !asked && t.agent === 'Atlas' ? [DRAFT_SLACK_TOOL] : []),
    ...(owner && !asked && !phone && SLACK_POST_AGENTS.includes(t.agent) ? [DRAFT_SLACK_POST_TOOL] : []),
  ] as unknown as Tool[];
  if (owner && !asked && !phone && SEND_AGENTS.includes(t.agent)) stable[0] = `${stable[0]}\n${SEND_GUIDE}${t.agent === 'Atlas' ? `\n${SLACK_SEND_GUIDE}` : ''}`;
  if (owner && !asked && !phone && SLACK_POST_AGENTS.includes(t.agent)) stable[0] = `${stable[0]}\n${SLACK_POST_GUIDE}`;
  // Deep work (Alex 2026-12-11): the owner's own typed chat (not voice, not a phone call, not an asked agent).
  const deepOn = owner && !asked && !phone && !t.voice && ENGINE_AGENTS.includes(t.agent);
  if (deepOn) stable[0] = `${stable[0]}\n${DEEP_WORK_GUIDE}`;
  const tools = phone ? [...TOOLS, ...investigate] : [...TOOLS, PROPOSE_CHANGE_TOOL, ...extraTools, ...(writesOn ? WRITE_TOOLS as unknown as Tool[] : []), ...((t.depth ?? 0) < MAX_ASK_DEPTH && !phone ? [ASK_TOOL] : []), ...(canAttach ? [ATTACH_TOOL as unknown as Tool] : []), ...(cardsOn ? CARD_TOOLS as unknown as Tool[] : []), ...(plansOn ? [START_PLAN_TOOL as unknown as Tool, START_LIST_TOOL as unknown as Tool] : []), ...(cardsOn && SCRIPT_NOTE_AGENTS.includes(t.agent) ? [SCRIPT_NOTE_TOOL as unknown as Tool] : [])];
  // Contracts (Alex 2026-12-03): Cole, in Alex's own chat: resend / void / change and resend, each ONE card.
  if (cardsOn) {
    const C = await import('./contractActions.js'); // loaded on use: contracts.ts → sales → … → chat.ts would be a cycle
    if (C.CONTRACT_AGENTS.includes(t.agent)) { stable[0] = `${stable[0]}\n${C.contractGuide()}`; tools.push(...(C.CONTRACT_TOOLS as unknown as Tool[])); }
  }
  if (queueOn) tools.push(QUEUE_DRAFTS_TOOL as unknown as Tool, ...(REVIEW_TOOLS as unknown as Tool[]));
  if (deepOn) tools.push(DEEP_WORK_TOOL as unknown as Tool);
  // Video ideas (Alex 2026-12-07): Sienna tweaks an idea from chat, in the owner's own chat only.
  if (writesOn && t.agent === 'Sienna' && user.role === 'owner') { stable[0] = `${stable[0]}\n${contentGuide()}`; tools.push(...(CONTENT_TOOLS as unknown as Tool[])); }

  const sources = new Set<string>(); const used: SavedMessage['tools'] = [];
  const periods: Period[] = []; // dated money reports read in this answer (periodLabel.ts)
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, rounds: 0, check: '' as string };
  const evidence: string[] = []; let unfinished = false; // look-up results for the answer check; refused or cut short
  const ctx: ToolCtx = { asks: 0, threadId, agent: t.agent, outFiles: [], asked, phone, depth: t.depth ?? 0, voice: Boolean(t.voice) };
  let finalText = '';
  // Voice: a lead-in said before a look-up ("Let me check the campaigns.") was heard, so it is saved too.
  const saidBefore: string[] = [];
  // One runaway guard for everyone (maxRounds above); voice keeps its quick 4 and hands the rest to a typed reply.
  let handOff = false;
  // An empty reply is asked for once more (Alex 2026-12-02: Atlas answered "No answer." after reading the GMG tasks).
  let nudged = false;
  // A long answer (e.g. Scribe rewriting two campaigns) that hits the length limit is continued, up to MAX_CONTINUES
  // times, instead of coming back cut off (Alex 2026-12-07: "why are we still getting the cut off error?").
  const parts: string[] = []; let continues = 0;
  for (let round = 0; ; round++) {
    const lastRound = round >= maxRounds || nudged;
    if (t.voice && !asked && round >= maxRounds && !nudged && !handOff) {
      // Voice ran out of quick look-ups while still checking: it says so, and a typed reply does the full check.
      handOff = true;
      const note = { type: 'text' as const, text: VOICE_HANDOFF };
      const tail = messages.at(-1);
      if (tail?.role === 'user') { if (Array.isArray(tail.content)) (tail.content as any[]).push(note); else tail.content = [{ type: 'text', text: String(tail.content) }, note] as any; }
      else messages.push({ role: 'user', content: [note] as any });
    }
    let streamed = false;
    const onText = live?.onText ? (d: string) => { streamed = true; live.onText!(d); } : undefined;
    const res = await model(stable, varying, messages, lastRound ? [] : tools, Math.max(256, cfg.hqChatMaxTokens), onText ? { onText } : undefined);
    usage.rounds++;
    for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens'] as const) usage[key] += Number((res.usage as any)?.[key] ?? 0);
    const textNow = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (res.stop_reason === 'refusal') {
      finalText = "I can't help with that one. Ask Alex."; unfinished = true;
      if (live?.onText && !streamed) live.onText(finalText);
      live?.onRoundEnd?.();
      break;
    }
    // A model that does not stream: its whole text is handed over now (it is spoken the same way).
    if (live?.onText && !streamed && textNow) live.onText(textNow);
    live?.onRoundEnd?.();
    const calls = res.content.filter((b) => b.type === 'tool_use');
    if (res.stop_reason === 'max_tokens' && textNow && continues < MAX_CONTINUES) {
      continues++; parts.push(res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trimStart()); round--; // not a tool round
      messages.push({ role: 'assistant', content: [{ type: 'text', text: textNow }] as any });
      messages.push({ role: 'user', content: [{ type: 'text', text: 'Your answer was cut by the length limit. Continue exactly where you stopped: do not repeat anything and add no intro.' }] as any });
      continue;
    }
    if (res.stop_reason !== 'tool_use' || !calls.length || lastRound) {
      if (!textNow && res.stop_reason !== 'max_tokens' && !nudged) {
        // No words at the end (e.g. it ended right after its look-ups): ask once, with no tools, for the answer itself.
        nudged = true;
        const ask = { type: 'text' as const, text: 'You wrote no answer. Answer the person now, in plain words, from what you already found.' };
        const tail = messages.at(-1);
        if (tail?.role === 'user') { if (Array.isArray(tail.content)) (tail.content as any[]).push(ask); else tail.content = [{ type: 'text', text: String(tail.content) }, ask] as any; }
        else messages.push({ role: 'user', content: [ask] as any });
        continue;
      }
      // Still nothing: the last words it wrote next to a look-up are the answer, before "No answer.".
      finalText = textNow || (res.stop_reason === 'max_tokens' ? '' : (!(t.voice && live?.onText) && saidBefore.at(-1)) || 'No answer.');
      if (parts.length) finalText = [...parts, finalText].reduce((a, b) => (!b ? a : /\s$/.test(a) || /^\s/.test(b) ? a + b : `${a} ${b}`));
      if (res.stop_reason === 'max_tokens') unfinished = true;
      if (res.stop_reason === 'max_tokens') finalText = calls.length && !textNow
        ? `${finalText}\n\n(Nothing was saved: the change was too long to write in one chat answer. For a script, use the video's "Rewrite script with a note" box, or ask again in fewer words.)`.trim()
        : `${finalText}\n\n(Answer cut short: the length limit was reached even after continuing. Ask a narrower question.)`.trim();
      if (t.voice && live?.onText && saidBefore.length) finalText = [...saidBefore, finalText].join('\n\n');
      break;
    }
    if (textNow) saidBefore.push(textNow);
    messages.push({ role: 'assistant', content: res.content as any });
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const c of calls) {
      try {
        const out = await runTool(deps, c.name, c.input, ctx);
        sources.add(out.source);
        if (out.period) periods.push(out.period);
        used.push({ name: c.name, input: c.input, note: out.note, ...(out.threadId ? { threadId: out.threadId } : {}), ...(out.card ? { card: out.card } : {}) });
        const json = JSON.stringify(out.data);
        evidence.push(`${c.name} ${JSON.stringify(c.input).slice(0, 300)}\n${json.slice(0, RESULT_CAP)}`);
        results.push({ type: 'tool_result', tool_use_id: c.id, content: json.length > RESULT_CAP ? `${json.slice(0, RESULT_CAP)} …(HQ cut this tool answer at ${RESULT_CAP.toLocaleString('en-US')} characters to fit the chat. The source is NOT cut: ask for one item, e.g. gmail_thread with message_id)` : json });
      } catch (e) {
        used.push({ name: c.name, input: c.input, note: `error: ${String((e as Error).message ?? e).slice(0, 200)}` });
        results.push({ type: 'tool_result', tool_use_id: c.id, content: `Error: ${String((e as Error).message ?? e).slice(0, 300)}`, is_error: true });
      }
    }
    messages.push({ role: 'user', content: results });
  }
  // A second look before it is saved (answerCheck.ts, Alex 2026-12-10): an answer with numbers from look-ups is
  // checked against that data by the cheap model; real errors are fixed by the agent in one rewrite. Never blocks.
  const checker = deps.checker !== undefined ? deps.checker : defaultAnswerChecker(cfg);
  if (checker && !t.voice && !phone && !unfinished && needsCheck(finalText, evidence.length)) {
    try {
      const r = await checker(t.message, finalText, evidenceText(evidence));
      usage.check = r.ok ? 'ok' : `fixed: ${r.problems.join(' | ')}`.slice(0, 1000);
      if (!r.ok) {
        messages.push({ role: 'assistant', content: [{ type: 'text', text: finalText }] as any });
        messages.push({ role: 'user', content: [{ type: 'text', text: rewriteAsk(r.problems) }] as any });
        const res = await model(stable, varying, messages, [], Math.max(256, cfg.hqChatMaxTokens));
        usage.rounds++;
        for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens'] as const) usage[key] += Number((res.usage as any)?.[key] ?? 0);
        const fixed = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (fixed && res.stop_reason !== 'max_tokens' && res.stop_reason !== 'refusal') finalText = fixed;
        else { finalText = `${finalText}\n\n⚠️ Double-check: ${r.problems.join(' ')}`; usage.check = `flagged: ${r.problems.join(' | ')}`.slice(0, 1000); }
      }
    } catch (e) { usage.check = `check failed: ${String((e as Error).message ?? e).slice(0, 200)}`; }
  }
  // Money numbers labelled with the wrong period get a correction line (Alex 2026-12-10: 3 months headed "November").
  const periodNote = labelCheck(finalText, periods);
  if (periodNote) { finalText = `${finalText}\n\n${periodNote}`; live?.onText?.(periodNote); live?.onRoundEnd?.(); }
  // A file the agent could not read is said in the chat, whatever the agent wrote.
  if (notes.length) finalText = `${finalText}\n\n_${notes.length === 1 ? 'File not fully read' : 'Files not fully read'}: ${notes.join('; ')}._`.trim();
  const reply = await saveMessage(db, { threadId, role: 'assistant', author: t.agent, text: finalText, sources: [...sources], tools: used, usage, replyTo: root?.id ?? null });
  if (ctx.outFiles.length) await db.query(`UPDATE hq_chat_files SET message_id=$2, thread_id=$3 WHERE id = ANY($1::bigint[])`, [ctx.outFiles.map((f) => f.id), reply.id, threadId]);
  // Every write, proposed change or card this turn made becomes a `did` memory line (agentMemory.ts). Never fails the turn.
  if (!phone) await autoMemory(db, t.agent, threadId, used, asked ? `${t.askedBy} (asked)` : user.name).catch(() => 0);
  const qFiles = fileIds.length ? (await filesForMessages(db, [question.id])).get(question.id) ?? [] : [];
  // The typed full check runs after the spoken answer is saved, in the same chat (it shows when it is done).
  const handoff = handOff ? chatTurn(deps, { agent: t.agent, message: t.message, threadId, followUp: true }).then(() => undefined, (e) => {
    console.error(JSON.stringify({ level: 'warn', message: 'voice hand-off to a typed reply failed', err: String((e as Error).message ?? e).slice(0, 300) }));
  }) : null;
  return { threadId, agent: t.agent, question: { ...question, files: qFiles }, reply: { ...reply, files: ctx.outFiles }, notes, replyTo: root?.id ?? null, handoff };
}

/** The question a typed follow-up answers: the chat's last question (the one just answered by voice). */
async function lastQuestion(db: Db, threadId: number, fallback: string): Promise<SavedMessage> {
  const r = (await db.query(`SELECT id, author, text, created_at FROM hq_chat_messages WHERE thread_id=$1 AND role='user' AND reply_to IS NULL ORDER BY id DESC LIMIT 1`, [threadId])).rows[0];
  if (!r) throw Object.assign(new Error('no question to follow up in this chat'), { status: 404 });
  return { id: Number(r.id), threadId, role: 'user', author: String(r.author), text: String(r.text ?? fallback), sources: [], tools: [], created: new Date(r.created_at).toISOString(), replyTo: null };
}

/**
 * Chats, newest first. archived=false (default) leaves archived chats out; true lists only those.
 * Ada's own asks (asked_by Ada) are never archived. `mine` = this person's own chat.
 */
export async function listThreads(db: Db, user: HqUser, agent?: AgentName, opts: { archived?: boolean; limit?: number } = {}) {
  const r = await db.query(
    `SELECT t.id, t.user_id, t.agent, t.asked_by, t.parent_id, t.title, t.updated_at, t.opened_at, t.archived_at, t.inbox, (SELECT count(*)::int FROM hq_chat_messages m WHERE m.thread_id=t.id) AS messages
     FROM hq_chat_threads t WHERE ($1::text IS NULL OR t.agent=$1) AND ($2 OR t.user_id=$3) AND (CASE WHEN $4 THEN t.archived_at IS NOT NULL ELSE t.archived_at IS NULL END)
     ORDER BY t.updated_at DESC, t.id DESC LIMIT $5`, [agent ?? null, user.role === 'owner', user.id, opts.archived === true, Math.min(200, opts.limit ?? 80)]);
  const rows = r.rows.filter((x) => canTalkTo(user, x.agent));
  // Unread agent messages (agentMessages.ts): only in the person's own chats.
  const unread = await unreadByThread(db, rows.filter((x) => x.user_id === user.id).map((x) => Number(x.id)));
  return rows.map((x) => ({
    id: Number(x.id), agent: x.agent, askedBy: x.asked_by, parentId: x.parent_id ? Number(x.parent_id) : null, title: x.title,
    updated: new Date(x.updated_at).toISOString(), opened: x.opened_at ? new Date(x.opened_at).toISOString() : null, archived: !!x.archived_at,
    mine: x.user_id === user.id, messages: x.messages, unread: unread.get(Number(x.id)) ?? 0, ...(x.inbox ? { inbox: true } : {}),
  }));
}

/** The chat to open for this person and agent: the one they had open last (not archived). Null = start a new chat. */
export async function latestThread(db: Db, user: HqUser, agent: AgentName): Promise<number | null> {
  if (!canTalkTo(user, agent)) return null;
  // A chat with an unread message from the agent (agentMessages.ts) opens first: the newest of those.
  const r = await db.query(`SELECT t.id FROM hq_chat_threads t WHERE t.user_id=$1 AND t.agent=$2 AND t.asked_by='user' AND t.archived_at IS NULL
    ORDER BY (EXISTS (SELECT 1 FROM hq_chat_messages m WHERE m.thread_id=t.id AND m.proactive AND m.read_at IS NULL)) DESC,
      CASE WHEN EXISTS (SELECT 1 FROM hq_chat_messages m WHERE m.thread_id=t.id AND m.proactive AND m.read_at IS NULL) THEN t.updated_at END DESC NULLS LAST,
      t.opened_at DESC NULLS LAST, t.updated_at DESC, t.id DESC LIMIT 1`, [user.id, agent]);
  return r.rows[0] ? Number(r.rows[0].id) : null;
}

/** Archive (hide) or restore one of this person's own chats. False when it is not theirs. */
export async function archiveThread(db: Db, user: HqUser, id: number, archived: boolean): Promise<boolean> {
  const r = await db.query(`UPDATE hq_chat_threads SET archived_at = CASE WHEN $3 THEN COALESCE(archived_at, now()) ELSE NULL END, opened_at = CASE WHEN $3 THEN opened_at ELSE now() END
    WHERE id=$1 AND user_id=$2 AND asked_by='user'`, [id, user.id, archived]);
  return (r.rowCount ?? 0) > 0;
}

export async function readThread(db: Db, user: HqUser, id: number, opts: { open?: boolean } = {}) {
  const th = await loadThread(db, id);
  if (!th || (user.role !== 'owner' && th.user_id !== user.id) || !canTalkTo(user, th.agent)) return null;
  // Opening your own chat makes it the one that opens next time.
  if (opts.open && th.user_id === user.id && th.asked_by === 'user') await db.query(`UPDATE hq_chat_threads SET opened_at=now() WHERE id=$1`, [id]);
  // Opening your own chat reads the agent's own messages in it (agentMessages.ts); they were unread until now.
  const unreadIds = opts.open && th.user_id === user.id
    ? new Set((await db.query(`SELECT id FROM hq_chat_messages WHERE thread_id=$1 AND proactive AND read_at IS NULL`, [id])).rows.map((x) => Number(x.id))) : new Set<number>();
  if (unreadIds.size) await markThreadRead(db, user.id, id);
  // The main chat: thread replies are left out (each top message says how many it has).
  const msgs = (await db.query(`SELECT ${MSG_COLS} FROM hq_chat_messages WHERE thread_id=$1 AND reply_to IS NULL ORDER BY id`, [id])).rows;
  const children = (await db.query(`SELECT id, agent, title FROM hq_chat_threads WHERE parent_id=$1 ORDER BY id`, [id])).rows;
  return {
    id: Number(th.id), agent: th.agent, askedBy: th.asked_by, parentId: th.parent_id ? Number(th.parent_id) : null, title: th.title,
    archived: !!th.archived_at, mine: th.user_id === user.id,
    messages: await viewMessages(db, user, msgs, unreadIds, true),
    children: children.map((c) => ({ id: Number(c.id), agent: c.agent, title: c.title })),
  };
}

const MSG_COLS = 'id, role, author, text, sources, tools, created_at, proactive, kind, link, reply_to';
/** Saved messages as the screen shows them: files (owner only), reactions, and reply counts for top messages. */
async function viewMessages(db: Db, user: HqUser, msgs: any[], unreadIds: Set<number> = new Set(), counts = false) {
  const ids = msgs.map((m) => Number(m.id));
  // Files are the owner's only (Alex 2026-11-29).
  const [files, reacts, replies] = await Promise.all([
    user.role === 'owner' ? filesForMessages(db, ids) : Promise.resolve(new Map<number, ChatFile[]>()),
    reactionsFor(db, user.id, ids),
    counts ? replyCounts(db, ids) : Promise.resolve(new Map<number, { n: number; last: string }>()),
  ]);
  return msgs.map((m) => {
    const mid = Number(m.id);
    const rs: Reaction[] = reacts.get(mid) ?? [];
    const rc = replies.get(mid);
    return {
      id: mid, role: m.role, author: m.author, text: m.text, sources: m.sources ?? [], tools: m.tools ?? [], created: new Date(m.created_at).toISOString(), files: files.get(mid) ?? [],
      // An agent's own message (not an answer): its kind, the HQ route it is about, and whether it was new when opened.
      ...(m.proactive ? { proactive: true, kind: m.kind ?? 'update', ...(m.link ? { link: m.link } : {}), ...(unreadIds.has(mid) ? { unread: true } : {}) } : {}),
      ...(rs.length ? { reactions: rs } : {}),
      ...(m.reply_to ? { replyTo: Number(m.reply_to) } : {}),
      ...(rc ? { replies: rc.n, lastReply: rc.last } : {}),
    };
  });
}

/**
 * One reply thread (Alex 2026-11-30): the top message it hangs under and its replies. Same access as the chat.
 * A reply's id opens the thread it is in.
 */
export async function readReplies(db: Db, user: HqUser, messageId: number) {
  const m = (await db.query(`SELECT m.id, m.thread_id, m.reply_to FROM hq_chat_messages m WHERE m.id=$1`, [messageId])).rows[0];
  if (!m) return null;
  const th = await loadThread(db, Number(m.thread_id));
  if (!th || (user.role !== 'owner' && th.user_id !== user.id) || !canTalkTo(user, th.agent)) return null;
  const rootId = m.reply_to ? Number(m.reply_to) : Number(m.id);
  const rows = (await db.query(`SELECT ${MSG_COLS} FROM hq_chat_messages WHERE thread_id=$1 AND (id=$2 OR reply_to=$2) ORDER BY id`, [th.id, rootId])).rows;
  const view = await viewMessages(db, user, rows);
  const parent = view.find((x) => x.id === rootId);
  if (!parent) return null;
  return {
    threadId: Number(th.id), agent: th.agent as AgentName, mine: th.user_id === user.id, readOnly: th.asked_by !== 'user' || th.user_id !== user.id,
    parent, replies: view.filter((x) => x.id !== rootId),
  };
}

// ---------- Batch 4b: suggested questions, changing daily ----------
// Alex, 2026-11-27: suggested questions per agent that change every day. Each agent has a pool;
// the day (New York) and the agent pick them (the same all day, a different mix tomorrow), plus
// at most 1 built from live data (the client with the most replies waiting, the next campaign
// that is due, a late task, a failed run). Ledger and Sienna are owner-only (the route checks).
export const QUESTION_POOLS: Record<AgentName, string[]> = {
  Ada: [
    'Which agent had problems this week?',
    'What needs me first today?',
    'Which tasks are late or stuck, and who owns them?',
    'What did the team finish yesterday?',
    'Ask Atlas which campaigns are past 60%',
    'Which client needs my attention most this week?',
    'What is waiting on me, and what happens if I wait a day?',
    'Give me the 3 things to fix this week, most important first.',
  ],
  Atlas: [
    'Which campaigns are past 60%, and which have a next campaign ready?',
    'Any bounce rates over 2.5%?',
    'Which client is furthest from their promised meetings this month?',
    'Which campaign has the best reply rate right now?',
    'Which clients have no campaign sending today?',
    'What should the next campaign be for our weakest client?',
    'Which inboxes are resting, and when do they come back?',
  ],
  Scribe: [
    'Which offers are getting the most success?',
    'Which industries does Dulcy target best?',
    'Which subject lines get the most replies?',
    'Which first lines get interested replies, not just replies?',
    'Which campaign copy should we rewrite first?',
    'What do the best follow-ups have in common?',
  ],
  Scout: [
    'Hyper-personalised vs regular lead lists: which works better?',
    'Which lead source gives the lowest bounce rate?',
    'Which job titles reply the most?',
    'Which lists are almost used up?',
    'Which company sizes book the most meetings?',
    'Where do our bounces come from: the list or the inboxes?',
  ],
  Echo: [
    'How did replies come in this week?',
    'What would tighten interested → booked?',
    'How many replies are waiting for approval?',
    'Which replies came in overnight?',
    'Which objections come up most, and how do we answer them?',
    'Which interested leads have not booked yet?',
  ],
  Riley: [
    'Did any engine job fail in the last 24 h?',
    'Which automations broke this week, and are they fixed?',
    'Is the reply sync working?',
    'What fixes are waiting for my OK?',
    'Which system breaks most often?',
    'Is anything running late or stuck right now?',
  ],
  Cole: [
    'What was the score of my last sales call?',
    'Where do deals leak: show rate, qualify rate or close rate?',
    'Which objection cost us the most deals?',
    'Which deals should I follow up on this week?',
    'What should I practise before my next call?',
    'How many calls does it take to close one client?',
  ],
  Ledger: [
    'How much did we spend on tools this month?',
    'Which invoices are unpaid?',
    'What is our cash position this week?',
    'Which purchases are waiting for my yes or no?',
    'Which tools could we cut?',
    'How does this month compare with last month?',
  ],
  Sienna: [
    'Which video ideas have real demand this week?',
    'What should I post this week?',
    'Which content did best last month?',
    'Which script is ready to record?',
    'What are people asking about cold email right now?',
    'Which clip should become a Short?',
  ],
};

/** A small stable hash (FNV-1a) of a string. */
function hash(x: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < x.length; i++) { h ^= x.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
/** A seeded shuffle (mulberry32). Pure. */
function shuffled<T>(xs: readonly T[], seed: number): T[] {
  let a = seed || 1;
  const rnd = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

/** What live data can turn into a question today. */
export interface QuestionFacts {
  /** The client with the most replies waiting for approval, and how many. */
  topReplies?: { client: string; n: number } | null;
  /** Clients with a campaign past 60% and no next campaign (Atlas's open "Plan next campaign" tasks). */
  nextCampaigns?: string[];
  /** The most late task the person may see. */
  lateTask?: { agent: string; title: string } | null;
  /** The agent's last failed run (last 24 h). */
  failedKind?: string | null;
  /** Money decisions waiting (owner only). */
  moneyWaiting?: number;
}

/** Live questions for one agent, from today's facts. Pure. */
export function liveQuestions(agent: AgentName, f: QuestionFacts): string[] {
  const out: string[] = [];
  const top = f.topReplies && f.topReplies.n > 0 ? f.topReplies : null;
  if (agent === 'Echo' && top) out.push(`${top.client} has ${top.n} repl${top.n === 1 ? 'y' : 'ies'} waiting: which should go first?`);
  if (agent === 'Atlas' && top) out.push(`How is ${top.client}'s health?`);
  if (agent === 'Atlas' && f.nextCampaigns?.length) out.push(`When does the next campaign for ${f.nextCampaigns[0]} start?`);
  if (agent === 'Ada' && f.lateTask) out.push(`Why is ${f.lateTask.agent} late on "${f.lateTask.title.slice(0, 60)}"?`);
  if (agent === 'Ada' && top && !f.lateTask) out.push(`${top.client} has the most replies waiting: is anyone on it?`);
  if (agent === 'Ledger' && (f.moneyWaiting ?? 0) > 0) out.push(`What do you recommend on the ${f.moneyWaiting} money decision${f.moneyWaiting === 1 ? '' : 's'} waiting?`);
  if (f.failedKind && agent !== 'Ada') out.push(`Why did ${f.failedKind} fail, and is it fixed?`);
  return out;
}

/**
 * Today's suggested questions for one agent: up to 1 live question first, then from the pool.
 * The pool is walked in a fixed per-agent order (seeded by the agent), starting at a new place each
 * day (seeded by the date), so it is the same all day, changes tomorrow, and every question comes
 * up within a few days. Pure.
 */
export function dailyQuestions(agent: AgentName, ymd: string, facts: QuestionFacts = {}, n = 4): string[] {
  const live = liveQuestions(agent, facts).slice(0, 1);
  const order = shuffled(QUESTION_POOLS[agent].filter((q) => !live.includes(q)), hash(`hq-questions:${agent}`));
  const take = Math.min(Math.max(0, n - live.length), order.length);
  const day = Math.floor(Date.parse(`${ymd}T12:00:00Z`) / 86_400_000);
  const start = Number.isFinite(day) ? (((day * take) % order.length) + order.length) % order.length : 0;
  return [...live, ...Array.from({ length: take }, (_, i) => order[(start + i) % order.length])];
}

/** Read today's facts (cheap; a source that fails is left out) and pick the questions. */
export async function suggestQuestions(db: Db, at: HqAirtable | undefined, user: HqUser, agent: AgentName, now = new Date()): Promise<{ agent: AgentName; date: string; questions: string[] }> {
  const date = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const wantsDecisions = agent === 'Echo' || agent === 'Atlas' || agent === 'Ada' || agent === 'Ledger';
  const [decisions, tasks, fails] = await Promise.all([
    at && wantsDecisions ? pendingDecisions(at).catch(() => []) : Promise.resolve([]),
    agentTasks(db, undefined, false).catch(() => []),
    db.query(`SELECT kind FROM jobs WHERE status='failed' AND updated_at > now() - interval '24 hours' AND kind LIKE ANY($1) ORDER BY id DESC LIMIT 1`, [jobPatternsFor(agent)])
      .then((r) => r.rows as { kind: string }[]).catch(() => [] as { kind: string }[]),
  ]);
  const replies = new Map<string, number>();
  for (const d of decisions) if (d.pile === 'Replies' && d.client) replies.set(d.client, (replies.get(d.client) ?? 0) + 1);
  const top = [...replies].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const late = tasks.filter((t) => t.overdue && (canSeeMoney(user) || !OWNER_ONLY.includes(t.agent))).sort((a, b) => b.daysLate - a.daysLate || a.id - b.id)[0];
  const facts: QuestionFacts = {
    topReplies: top ? { client: top[0], n: top[1] } : null,
    nextCampaigns: tasks.filter((t) => t.agent === 'Atlas' && t.status !== 'done' && t.key.startsWith('plan-next:')).map((t) => t.client).filter(Boolean),
    lateTask: late ? { agent: late.agent, title: late.title } : null,
    failedKind: fails[0]?.kind ?? null,
    moneyWaiting: canSeeMoney(user) ? decisions.filter((d) => d.pile === 'Money').length : 0,
  };
  return { agent, date, questions: dailyQuestions(agent, date, facts) };
}
