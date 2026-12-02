# Rules vs code audit — 2026-12-02

**Scope.** Every dated rule in `rules/RULES.md` from 2026-11-17 to 2026-12-02 (plus `rules/decisions-log.md` where it adds a number), checked against the committed code at **commit `9c37178`** (`engine/src/**`, `engine/test/**`, `hq/web/src/**`). Read-only audit: nothing was changed or run. The code was read, not the comments or GUIDE.md alone. Where a rule's code could not be found or was not read in depth, it says **CAN'T TELL** and what was looked at. **While this audit ran, the parallel "full access" build landed as commit `e95f3cc`** (Run Change cards, `airtable_query`, `emailbison_get`, `propose_change`). The tables below are for `9c37178`; every "HEAD" below means `9c37178`. What `e95f3cc` changes is in the section "Landed during the audit (e95f3cc)" near the end: it closes part of gaps 1, 2 and 5, and none of the others. All line numbers are `9c37178`'s. Many stages run as a dry run unless listed in `LIVE_STAGES` on the server (`engine/src/config.ts:652,803`); whether a stage is live is CAN'T TELL from the repo.

## Summary

Counts (rows in "Rule by rule"; one row can hold two closely linked rules):

| Status | Rows |
|---|---|
| IMPLEMENTED | 121 |
| PARTIAL | 12 |
| MISSING | 3 |
| CAN'T TELL | 42 |
| No code side | 26 |
| Superseded (later rule named) | 10 |
| **Total rows** | **214** |

Note: IMPLEMENTED means the code for the rule exists at the cited lines. It does not prove the stage is live on the server or that every edge case works. Most CAN'T TELL rows are HQ screens or files that were not read in full in this pass.

Top 10 gaps, most harmful first:
1. **No single "do any change" Decision card in HEAD.** Agents can only trigger 17 fixed card actions (`decisions/loop.ts:25`) plus 4 safe writes (`hq/chatWrites.ts:48-98`); no generic create/update/delete or EmailBison write from a card. (`e95f3cc` adds Run Change for Airtable, EmailBison and engine jobs only.)
2. **Reads are capped and per-system:** `airtable_lookup` 50 rows with no paging and only an allowlist of main-base tables; EmailBison only campaign get/find (15 workspaces, 20 hits); no Slack, Make, Xero, Calendly, Drive or Cheap Inboxes read in chat.
3. **`start_plan` in chat starts a plan with no card** (`hq/chatPlan.ts:62-71`), against the 12-02 rule that anything an agent starts from chat goes through Alex's card.
4. **Tasks only follow Airtable "Decision rec…" cards** (`hq/taskWaits.ts:79,307`); a non-Fix-it task waiting on Alex with no card stays "Waiting on you" (`taskWaits.ts:131`); Send / Wise cards are never followed.
5. **ask_agent is narrow:** at most 2 per answer, an asked agent can't ask anyone, write, see cards or read Gmail; no asks on phone calls (`hq/chat.ts:59,250,254,260-261,455`).
6. **Approving an "Action None" card only starts that card's own agent routine** (`decisions/loop.ts:142-152`); agents without a routine (Atlas, Cole, Echo, Scout, Scribe, Ledger, Ada) do nothing unless a linked task exists.
7. **Scout and Scribe never get their own task cards** for a campaign; only Atlas's "New campaign" task is made (`hq/generators.ts:212-213`).
8. **Request changes cannot change what a card runs:** the generic reviser copies Action Input unchanged; Echo reply cards and Send cards are outside it (`hq/cardRevise.ts:20-34`, `hq/decisionFeedback.ts:10-28`).
9. **Cartel (Google Chat) and Twenty West (Discord) exceptions are not in code:** nothing stops `draft_slack_post` / Slack watches treating them as Slack clients (`hq/chatSlackPost.ts:13-52`; no "Google Chat" / Discord client rule found).
10. **EmailGuard spam check before upload is not built** (`stages/campaignControl.ts:85` lists it as "not checked yet"); the HQ buy form also still offers `.info` domains (`hq/deliverabilityBuy.ts:25`).

## Rule by rule

| Date | Rule (≤15 words) | Status | Where (file:line) | What's missing (≤25 words) |
|---|---|---|---|---|
| 11-17 | No send/launch/spend/delete/client change without Alex's OK | IMPLEMENTED | decisions/loop.ts:25,135-185; hq/chat.ts:91; hq/chatWrites.ts:15 | Live vs dry run per stage is server config (LIVE_STAGES): can't tell from repo. |
| 11-17 | A draft or "prepare" is not approval | No code side | — | — |
| 11-17 | Never state unverified client counts or proof | No code side | (RULES.md fed to chat, hq/chat.ts:433) | — |
| 11-17 | No keys/tokens/passwords in repo; agents never read secrets | IMPLEMENTED | hq/chatLookup.ts:9-10; hq/chatEngine.ts:21-48,130 | — |
| 11-21 | Claude may spend credits on Dulcy test lists | Superseded | by 12-02 prepaid-credits rule | — |
| 12-02 | Prepaid credits OK for approved work; real money needs Alex | IMPLEMENTED | hq/autoApprove.ts:43-58; hq/chatPlan.ts:150-151 | — |
| 12-02 | Mobile = LeadMagic Mobile Finder; business = DiscoGen | IMPLEMENTED | leadlist/phones.ts:5-16; hq/generators.ts:159-160 | — |
| 11-21 | Claude may write Airtable without prompts | No code side | (.claude/settings.json) | — |
| 11-22 | No credit cap on DiscoLike | IMPLEMENTED | config.ts:769; context.ts:177 | — |
| 11-23 | ContraGen not on one list; legacy endpoints retire | Superseded | by 11-24 "Contacts: one way only" | — |
| 11-23 | Contact Source options and how Alex picks | Superseded | by 11-24 "Contacts: one way only" | — |
| 11-23 | Every engine change updates GUIDE.md | CAN'T TELL | engine/GUIDE.md (change log has 12-02 entries) | Process rule; check each PR touches GUIDE.md. |
| 11-23 | Times to Alex in US Eastern | IMPLEMENTED | hq/chat.ts:434; hq/urgentCalls.ts:95 | Spot-checked only. |
| 11-23 | MillionVerifier/LeadMagic jobs named after the list | IMPLEMENTED | stages/verify.ts:236,312,433; providers/leadmagic.ts:102 | — |
| 11-23 | Default Contacts Run; MV always after; LeadMagic only when ticked | IMPLEMENTED | stages/contactsFind.ts:44; providers/discolike.ts:76-87; verify/leadmagic.ts:6-13 | — |
| 11-30 | Check client file, records, Close, Slack threads before UNKNOWN | PARTIAL | hq/chat.ts:86,93-94 (prompt only) | Chat agents have no tool to read Slack channels/threads or clients/*.md; Close only for 4 agents. |
| 11-30 | Claude Code starts plans via Campaign Plan Requests table | IMPLEMENTED | airtable/planRequests.ts:3; cli.ts:108 | Not read in depth. |
| 11-30 | Auto-approve toggle per agent; purchases/payments/deletes always wait | IMPLEMENTED | hq/autoApprove.ts:37-58,87; decisions/loop.ts:87-96 (step 1b) | Only Airtable Decisions; Send cards (hq_chat_sends) are outside it. |
| 11-30 | Auto-approve: default off, waiting cards included, n8n-off allowed | IMPLEMENTED | hq/autoApprove.ts:7-16,43-52 | — |
| 11-30 | Cut-off Claude call asked once more; paid data never repeated | IMPLEMENTED | context.ts:99-101; worker.ts:114-119 | — |
| 12-02 | Anything an agent starts from chat = a Decision card, Alex's own tap | PARTIAL | hq/chatPlan.ts:171-202; hq/decisions.ts:137,153; decisions/loop.ts:24 | start_plan (chatPlan.ts:62-71) still starts a plan directly, no card. |
| 12-02 | Rested / spam / 0-a-day inbox is not "Available" | IMPLEMENTED | hq/sendingAccounts.ts:32; hq/deliverability.ts:208 | — |
| 11-30 | Capacity from 60% trigger + reserved inboxes; adding to running = last resort | CAN'T TELL | hq/sendingAccounts.ts:11,35 ("Reserved Next" label) | No code found that reserves inboxes at 60% or guards "last resort". |
| 11-30 | High bounce: codes → blacklist → 50% group → SEG exclude | IMPLEMENTED | campaign/bounceDiagnosis.ts:94,144; campaign/bounceBreakdown.ts | — |
| 11-25 | Account health loop: <60% rest a week, retest, replace (buy needs ✅) | IMPLEMENTED | stages/accountHealth.ts:1-9,161,254 | Replacement purchase runs via n8n flow (not verified). |
| 11-25 | Bounce investigation method (codes, domain/copy/account, gateways) | IMPLEMENTED | campaign/bounceDiagnosis.ts:94,144 | — |
| 11-24 | Temporary Skip Bounce Pause on 10 campaigns | No code side | (Airtable data) | — |
| 11-23 | Campaign Center on engine: Launch/Pause, top-up rule, busy-inbox warning | CAN'T TELL | hq/centerActions.ts, hq/centerParity.ts (not read in full) | — |
| 11-18/11-23 | Pause >4% at 35%+, watch >2.5%, Skip Bounce Pause honoured | IMPLEMENTED | campaign/bounce.ts:2-17; stages/bounceCheck.ts:23-54 | — |
| 11-18 | Failed campaigns restart automatically; engine time limits | PARTIAL | stages/index.ts (deadlineMs per stage) | No code found that restarts a failed EmailBison campaign. |
| 12-01 | Engine never switches EmailBison workspaces | IMPLEMENTED | providers/emailbison.ts:9,50,106; agents/reconcile.ts:397 | — |
| 11-18 | Credit caps 100,000 per job and per 24 h | IMPLEMENTED | config.ts:764 | Per-24h cap not re-checked. |
| 11-18 | Top-up rule (interested main driver) | IMPLEMENTED | campaign/topup.ts:3,55; campaign/perfText.ts:14,21 | — |
| 11-17 | >4% = PM task + email to Alex | Superseded | by 11-30 "Where Alex hears" (HQ / push / urgent call) | — |
| 11-17 | Interested rate = interested ÷ replies | IMPLEMENTED | campaign/perfText.ts:14,95-101 | — |
| 11-17 | ~60% completion → plan next campaign | IMPLEMENTED | agents/campaignPlan.ts:2; agents/ada.ts:120 | — |
| 12-02 | Any non-client list goes under Dulcy Free Campaigns | PARTIAL | hq/chatPlan.ts:88,188-191 | Only chat start_list checks; New campaign / other list paths don't. |
| 12-02 | List-only goal = the leads asked, not the 2,000 ladder | IMPLEMENTED | hq/chatPlan.ts:150-152; hq/listSize.ts:21 | — |
| 12-02 | Change requests stack (copy and plan) | IMPLEMENTED | agents/scribe.ts:329; agents/campaignPlan.ts:253 | — |
| 12-02 | Revenue reaches DiscoLike exactly; no employee cap unless asked | IMPLEMENTED | stages/filterGenerate.ts:86-88; leadlist/requirements.ts:158-175; leadlist/filterTune.ts:53 | — |
| 12-02 | Hard requirements = filters; soft signals only counted | IMPLEMENTED | leadlist/requirements.ts:8-9; hq/generators.ts:156 | — |
| 11-18 | Company fit check is code-based, no LLM | CAN'T TELL | searched "bad fit" / fit code | Fit stage not located by search. |
| 11-18 | Days between emails default 2 | IMPLEMENTED | campaign/airtableCopy.ts:127; campaign/rules.ts:75-79 | — |
| 11-17 | Run stages through Airtable managed screens / gates | No code side | — | — |
| 11-17 | First sample 100; approve at 80% usable | IMPLEMENTED | stages/companySample.ts:96; stages/companyExpand.ts:231 | — |
| 11-17 | Company fit and contact fit reviewed separately | IMPLEMENTED | agents/campaignPlan.ts:1257-1259; hq/generators.ts:176-177 | — |
| 11-17 | No second paid AI review after contact search | CAN'T TELL | stages/contactsFind.ts (header only) | — |
| 11-17 | DiscoLike is the default lead database | IMPLEMENTED | stages/contactsFind.ts:44 | — |
| 11-20 | Never pay MillionVerifier twice for an email | IMPLEMENTED | stages/verify.ts:236,312; context.ts:99 | — |
| 11-17 | MV first; catch-all never "Good" | IMPLEMENTED | verify/leadmagic.ts:6-13,99 | — |
| 11-17 | Copy: no spintax client-facing; EmailGuard spam check before upload | PARTIAL | stages/campaignControl.ts:85 | EmailGuard spam check is listed as "not checked yet": not built. |
| 11-17 | Don't buy new .info sender domains | PARTIAL | hq/deliverabilityBuy.ts:25; agents/onboarding.ts:562 | HQ buy form still offers .info. |
| 11-17 | Allocate senders only after final lead count | CAN'T TELL | — | Not located. |
| 11-18 | Engine launches by itself when all checks pass | IMPLEMENTED | agents/campaignPlan.ts:1032,2250; stages/campaignControl.ts | — |
| 11-20 | Generic emails follow chooseCompanyEmail | IMPLEMENTED | verify/rules.ts:229; sources/sheet.ts:104 | — |
| 11-20 | Contact Source has two options | Superseded | by 11-24 "Contacts: one way only" | — |
| 11-20 | Filter AI gets only listed client fields | CAN'T TELL | agents/planFacts.ts:22,46 | Filter-generation field list not located. |
| 11-23 | Lead List Center = list only; Deep Review checkbox | CAN'T TELL | hq/centerParity.ts (not read in full) | — |
| 11-23 | Never change targeting without asking Alex | No code side | — | — |
| 11-23 | Generate Filters: 60% labels, soft goal, widen, never geography | IMPLEMENTED | stages/filterGenerate.ts:31; leadlist/filterTune.ts:53 | Widening steps not re-checked line by line. |
| 11-24 | Generate Filters probes real search depth | IMPLEMENTED | stages/filterGenerate.ts:187-190 | — |
| 11-24 | Contacts: DiscoLike Contacts Run only | IMPLEMENTED | stages/contactsFind.ts:44 | — |
| 11-24 | QA can't pass without campaign copy | CAN'T TELL | searched QA / copy wording | Guard not located. |
| 11-24 | ALL CAPS company names get normal capitals | IMPLEMENTED | campaign/rules.ts:119-122 | — |
| 11-24 | Agents work alone; Alex approves only the final step | Superseded | by 12-02 full-access rule | — |
| 11-24 | Decision messages short (issue → fix → yes/no) | IMPLEMENTED | decisions/loop.ts:31-46 | — |
| 11-24 | Spam inbox: rest 1 week, retest, replace | IMPLEMENTED | stages/accountHealth.ts:161,254 | — |
| 11-24 | Campaign agent end to end after approval | IMPLEMENTED | hq/generators.ts:167-196 | — |
| 11-23 | Employee ranges snap to DiscoLike steps | CAN'T TELL | searched snap / size steps | Not located. |
| 11-23 | Unsubscribe link always off | IMPLEMENTED | campaign/airtableCopy.ts:122; campaign/rules.ts:100-103 | — |
| 11-23 | Daily limits sized to inboxes (80% new leads) | IMPLEMENTED | campaign/airtableCopy.ts:135-146 | — |
| 11-28 | Ladder guard rails; >4,000 companies needs Approve List Size | IMPLEMENTED | agents/campaignPlan.ts:1811,1836-1858 | Rule 1 (fixed rungs) replaced 11-30. |
| 11-28 | Check TAM after filters, before the sample | IMPLEMENTED | agents/campaignPlan.ts:9,1193 | — |
| 11-21 | Enrichment fallback phrase, never blank | IMPLEMENTED | stages/enrichment.ts:40-45 | — |
| 11-30 | List size by yield math, not goal ÷ 4 | IMPLEMENTED | config.ts:300,767; agents/campaignPlan.ts:1737 | — |
| 11-30 | Several plans per client (cap 5); start from chat | IMPLEMENTED | campaign/siblings.ts:4,29; agents/campaignPlan.ts:841 | Chat start now conflicts with 12-02 card rule (see above). |
| 12-02 | Sizes are final verified leads; engine back-engineers companies | IMPLEMENTED | hq/listSize.ts:21; hq/chatPlan.ts:97,113 | — |
| 12-02 | List-only names "[CLIENT] ICP, FILTERS - SOURCE" | IMPLEMENTED | hq/chatPlan.ts:103-108,178 | — |
| 12-02 | Goal = this campaign's inbox share × business days; never guessed | IMPLEMENTED | agents/planFacts.ts:134-211 | Read headers and sizing only. |
| 12-02 | At Risk inboxes used and counted | IMPLEMENTED | agents/campaignPlan.ts:1947 | — |
| 11-30 | Lookalikes first, then filters; "TAM used up" only when true | CAN'T TELL | leadlist/expandMore.ts:132 | Not read in depth. |
| 11-30 | Missing company name looked up, not cut | IMPLEMENTED | leadlist/qaFix.ts:1,178-186 | — |
| 11-30 | MillionVerifier stall at 95%/30 min: stop, use checked | IMPLEMENTED | stages/verify.ts:11-14 | — |
| 11-29 | Inboxes per part = leads ÷ days ÷ limit; Atlas picks | IMPLEMENTED | campaign/rules.ts:239; agents/planFacts.ts:147-163 | — |
| 11-29 | Hand-built campaigns pick inboxes, build, launch after spintax | IMPLEMENTED | agents/campaignPlan.ts:1032,2250,2391 | — |
| 11-30 | After Skip client approval, engine presses spintax | IMPLEMENTED | agents/campaignPlan.ts:2250 | — |
| 11-29 | No client review for Dulcy; one email card for Free Campaigns | IMPLEMENTED | agents/freeCampaign.ts:7,32,140; decisions/loop.ts:24 | — |
| 11-30 | List goals sized by industry and 2 weeks of sending | CAN'T TELL | agents/planFacts.ts | Industry guide numbers not found in code. |
| 11-24/11-25 | Echo follows each client's Reply Agent settings | IMPLEMENTED | agents/settings.ts:35-98 | — |
| 11-24 | Claude may press Approve when Alex says so | No code side | — | — |
| 11-24 | Airtable and Slack reply approvals mirror, send once | IMPLEMENTED | decisions/loop.ts:128-132 | — |
| 11-24 | AI replier lives in Airtable | Superseded | by 11-30 / 12-01 HQ replier rules | — |
| 11-24 | Draft mode: Client Handling threads stay with client | CAN'T TELL | — | Not located. |
| 11-17 | AI drafts review-only by default | IMPLEMENTED | agents/settings.ts:35-98 | — |
| 11-17 | Honour unsubscribes and stop requests | CAN'T TELL | agents/stopList.ts (exists, not read) | — |
| 11-17/11-25 | Two specific times; booking link last resort | IMPLEMENTED | agents/draftRules.ts:2-6,61 | — |
| 11-17 | Price question wording | No code side | — | — |
| 11-25 | Follow-up every 3 days; replies within 1 hour | IMPLEMENTED | agents/followupPlan.ts:10 | 1-hour reply time not verified. |
| 11-17 | Josh sends normal replies; tricky ones to Alex | No code side | — | — |
| 11-27 | Echo books the agreed time on the client's calendar | IMPLEMENTED | agents/booking.ts:7 | — |
| 11-28 | No lost conversations; Atlas drafts replier settings card | IMPLEMENTED | agents/reconcile.ts:1; agents/replierSetup.ts:42; decisions/loop.ts:25 | — |
| 11-28 | Untracked replies, Echo catch-up 14 days, rewrite limits | IMPLEMENTED | agents/echoCatchUp.ts:18-19; agents/untrackedFilter.ts:1-6; hq/inboxRewrite.ts:27-28 | — |
| 11-30 | Meeting times in the prospect's time zone | IMPLEMENTED | agents/prospectTz.ts:1-8,119 | — |
| 12-01 | OOO / check back later: one follow-up, 7 days if no date | IMPLEMENTED | agents/laterFollowup.ts:57-119 | — |
| 12-02 | Follow-up later = Auto-send / Draft / Skip | IMPLEMENTED | agents/laterFollowup.ts:7,134; agents/followups.ts:156-158 | — |
| 12-01 | A rewrite that can't be made says why | CAN'T TELL | hq/inboxRewrite.ts (header only) | — |
| 12-01 | Same-day call requests go to the client | IMPLEMENTED | agents/settings.ts:37-38,97 | — |
| 12-01 | Delegated replies follow the replier mode | IMPLEMENTED | agents/settings.ts:35-36,96 | — |
| 12-01 | Echo answers with specifics | No code side | (prompt) | — |
| 12-01 | Inbox tags = reply type | CAN'T TELL | hq/inbox.ts (not read in full) | — |
| 12-01 | Replier goal "Other" + sign-up sheet | IMPLEMENTED | agents/settings.ts:39,87,98 | — |
| 11-30/12-01 | Replier page matches Airtable Reply Agent; every setting used | CAN'T TELL | hq/replier.ts (not read in full) | — |
| 12-01 | Member (Josh) sees Ada/Echo cards and own items only | IMPLEMENTED | hq/agents.ts:92-93; hq/decisions.ts:105 | — |
| 12-02 | No canned follow-up phrases; real paragraph spacing | IMPLEMENTED | agents/draftRules.ts:72-81; agents/replies.ts:34 | — |
| 11-17 | Content pillars; Raw clips never split-screen; counts are examples | No code side | — | — |
| 11-28 | Content workflow and final clips live in HQ | CAN'T TELL | hq/contentActions.ts, hq/contentReview.ts (not read) | — |
| 12-02 | Agents = employees, full read access, ONE Decision card runs any change | MISSING | hq/chat.ts:102-114,444-455; decisions/loop.ts:25 | No generic card or tool in 9c37178; reads capped. e95f3cc adds Run Change (Airtable, EmailBison, engine only): would be PARTIAL. |
| 12-02 | A fix covers every case | PARTIAL | hq/taskWaits.ts:131; hq/agents.ts:26; hq/chatPlan.ts:62-71,188 | Narrow builds still present: see top gaps 3-9. |
| 12-02 | Atlas manages; Scout/Scribe show their own cards and steps | MISSING | hq/generators.ts:212-213; hq/campaigns.ts:118 | Only Atlas gets a plan task; Scout/Scribe have labels, no tasks. |
| 12-02 | A task waiting on Alex follows the card its note names | PARTIAL | hq/taskWaits.ts:79,131,307 | Only "Decision rec…" cards; Send/Wise cards and To-do asks not followed; non-Fix-it tasks kept. |
| 12-02 | Every agent asks every agent; never "sent" unless a tool did it | PARTIAL | hq/chat.ts:96-98,115,259-270,455 | Max 2 asks; asked agent can't ask; no asks by phone; "sent" check is prompt only. |
| 11-24 | 9 active agents | IMPLEMENTED | hq/agents.ts:5 | — |
| 11-24 | Claude business only; Alex's weekly rhythm | No code side | (scheduler.ts:4 Friday ideas) | — |
| 11-20 | Claude runs end-to-end tests on Dulcy lists | No code side | — | — |
| 11-20 | Dulcy agency lists default 1-200 employees | CAN'T TELL | — | Not located; may conflict with 12-02 "no employee cap unless asked". |
| 11-18 | Claude may merge own PRs after tests | No code side | — | — |
| 11-17 | Old roster lines (Forge, Pixel…) | Superseded | by 11-24 "9 active" | — |
| 11-17 | Bounce/health checks belong to Atlas, not Riley | IMPLEMENTED | stages/bounceCheck.ts:46; stages/bounceAgent.ts:253 | — |
| 11-17 | Build agents one at a time; small steps; simple answers | No code side | (hq/chat.ts:85 prompt) | — |
| 11-25 | Ledger may write to Xero | Superseded | by same-day "Ledger checks" rule | — |
| 11-25 | Ledger checker mode; Friday reconcile in Chrome | IMPLEMENTED | config.ts:697 (LEDGER_PREP_WRITE off) | Daily 3-day flag not read. |
| 11-25 | Atlas starts next campaign; 2 Alex approvals; client approves copy | IMPLEMENTED | hq/generators.ts:172-187; agents/campaignPlan.ts:2 | — |
| 11-25 | Copy: proof, ask, 2 angles; offer what we can do | No code side | (Scribe prompt) | — |
| 11-25 | Claude may switch EmailBison workspaces (MCP) | No code side | — | Engine side: see 12-01 row. |
| 11-25 | Lead Flo inactive; Cartel P.S. OK | No code side | — | — |
| 11-25/27/28 | Riley prepares fix; n8nPatch applied on ✅ | IMPLEMENTED | stages/index.ts:102; agents/rileyN8n.ts:144,389 | Make/Airtable automation fixes have no engine path. |
| 11-25 | New campaign gets free healthy inboxes; launch order | IMPLEMENTED | agents/campaignPlan.ts:1947,2105 | — |
| 11-25 | Ada orchestrates; own to-do lists; team check in brief | IMPLEMENTED | agents/ada.ts:5,62-63,144; hq/team.ts:79 | — |
| 11-25 | Riley checks once overnight | Superseded | by 11-28 "agents start instantly; hourly backup" | — |
| 11-25 | Echo always approves within client office hours | CAN'T TELL | agents/settings.ts | Office-hours send gate not read. |
| 11-25 | Reports saved to HQ; reply cards approved in HQ | IMPLEMENTED | hq/reports.ts; hq/decisions.ts:113-118 | — |
| 11-25 | Booking: read each client's shared calendar | CAN'T TELL | agents/calendar.ts (not read) | — |
| 11-25 | HQ checked on phone and desktop | CAN'T TELL | hq/web | UI not run. |
| 11-25 | Problem → Data → Fix reporting | No code side | (prompt) | — |
| 11-25 | Inbox agent named Echo; sean ids kept | IMPLEMENTED | hq/agents.ts:26; agents/sean.ts | — |
| 11-26 | Automatic AI call on positive replies stays off | No code side | (n8n) | — |
| 11-25 | Agent work on agents' own lists; Atlas owns bounce/rests | IMPLEMENTED | stages/accountHealth.ts:22-27; hq/generators.ts:213 | — |
| 11-29 | Progress bars from real steps; estimates from history | IMPLEMENTED | hq/taskProgress.ts:27; hq/taskLink.ts:23 | — |
| 11-26 | Agents may push their own branches | No code side | — | — |
| 11-27 | HQ replaces tools; no Airtable links; status names | IMPLEMENTED | hq/web/src/pages/AgentWork.tsx:26-27; hq/deliverability.ts:74-76 | Client dropdown not checked. |
| 11-27 | Warm-up never off, except resting inboxes | CAN'T TELL | hq/pushWatch.ts:393 | "warm-up off (resting)" exception not located. |
| 11-27 | Money owner-only everywhere | IMPLEMENTED | hq/chat.ts:64-65; hq/chatLookup.ts:11-12,91-101; hq/agents.ts:29-30 | — |
| 12-01 | Client card numbers: one 30-day window | IMPLEMENTED | hq/clients.ts:155 | Spot-checked only. |
| 12-01 | One ongoing chat per agent | IMPLEMENTED | hq/agentMessages.ts:50; hq/agentThreadsMerge.ts | — |
| 12-01 | Ledger lowers estimates for inactive clients | CAN'T TELL | hq/ledgerEstimates.ts (not read) | — |
| 11-27 | New client inbox ramp 5/10 → 10/20 → 15/30 | IMPLEMENTED | hq/inboxLimits.ts:13-14,36; scheduler.ts:256 | Proposes only; Alex applies. |
| 11-28 | Menu, To-do, round 4 UI items | CAN'T TELL | hq/web | UI not run. |
| 11-28 | Sender box names match Airtable | IMPLEMENTED | hq/sendingAccounts.ts:6,35 | — |
| 11-28 | Dulcy and Dulcy Free Campaigns never merged | IMPLEMENTED | hq/clients.ts:5,88 | — |
| 11-28/11-29 | Won in Close → Airtable; signed contract = Won both | IMPLEMENTED | stages/index.ts:96; providers/close.ts:9; hq/signedWon.ts | Dry run until sales.won_sync is live. |
| 11-29 | Delete campaigns / lead lists in HQ (typed DELETE) | IMPLEMENTED | hq/web/src/pages/campaign/CenterParity.tsx:225,699; hq/centerParity.ts:12 | Person-only button; no agent card can delete. |
| 11-28 | Agents start instantly; hourly backup | IMPLEMENTED | agents/fire.ts:4-31; scheduler.ts:224 | 20 starts/hour per agent cap. |
| 11-28 | One command connects every tool (hooks connect) | CAN'T TELL | agents/rileyN8n.ts:15,389 | cli not read. |
| 11-28 | Write back at once; timers only backup | CAN'T TELL | — | Too broad to verify statically. |
| 11-27/11-30 | Phone notifications: kinds, limits, per-person defaults | CAN'T TELL | hq/push.ts:13 (header only) | — |
| 11-28 | Voice = chat by voice; never acts | IMPLEMENTED | hq/chat.ts:374-382; hq/voice.ts:55-58 | — |
| 11-29/12-01 | Urgent calls only to Alex; texts to client logins; limits | IMPLEMENTED | hq/urgentCalls.ts:18,42-44,95; hq/portalNotify.ts:17 | — |
| 12-01 | Every text reads cleanly on a phone | CAN'T TELL | hq/smsFormat.ts (not read) | — |
| 11-30 | Phone talk-back is read-only, max 2 rounds | IMPLEMENTED | hq/chat.ts:353-356,455,463 | — |
| 11-29 | Chat files both ways, owner only, bounded | IMPLEMENTED | hq/chat.ts:71-78,241-246 | — |
| 11-29 | Deploy needed: To-do, banner, one push | IMPLEMENTED | config.ts:557; hq/push.ts:13 | — |
| 11-30 | Decisions for big things; chat for the rest; Slack client-only | IMPLEMENTED | config.ts:47 (SLACK_OFF); stages/bounceCheck.ts:171 | — |
| 11-30 | Decision cards: short facts; approval 1/2 formats | CAN'T TELL | agents/campaignPlan.ts card builders (not read) | — |
| 11-27 | Cole keeps Close probability/value current | IMPLEMENTED | agents/cole.ts:6,19 | Live only with cole.close_update. |
| 11-28 | Inbox cost $2.50 a month | IMPLEMENTED | hq/clientProfit.ts:6,118 | — |
| 11-27 | Bounce not headline; soft bounce = 4xx; dates with slashes; bulk edits | CAN'T TELL | — | Not checked. |
| 11-27 | Launch asks once in HQ; Pause instant | CAN'T TELL | hq/web/src/pages/campaign | Not checked. |
| 11-28 | Plaid: saved balances; paid refresh at most every 30 s | CAN'T TELL | hq/plaid.ts (not read) | — |
| 11-29 | Calls start on the earpiece; Twilio pause before speaking | CAN'T TELL | hq/web/src/pages/voiceSession.ts (not read) | — |
| 11-29 | Airtable pacing per base; wait out 429 | IMPLEMENTED | providers/airtable.ts:17; worker.ts:67 | — |
| 11-29 | EmailBison key exposure: no rotation | No code side | — | — |
| 11-29 | Onboarding flow, duplicate guard, auto emails, passwords | CAN'T TELL | agents/onboarding.ts:23,562,756 (parts) | Not read in full. |
| 11-29 | Apify scrapers off | No code side | (n8n) | — |
| 11-29 | HQ Sales off sheets; calculator rules | CAN'T TELL | hq/pricingCalc.ts (not read) | — |
| 11-29 | "Launch next campaign by <date>" | IMPLEMENTED | hq/campaignStatus.ts:81; hq/campaigns.ts:175 | — |
| 11-29 | Sales history reads itself, no button | IMPLEMENTED | scheduler.ts:285; stages/index.ts:98 | — |
| 11-30 | Talk about a card in chat; Agreed line goes with approval | IMPLEMENTED | hq/cardChat.ts:4-28,159-217; decisions/loop.ts:151-152 | Only the chatting agent's own cards. |
| 11-30 | Portal accounts link themselves; email proven first | IMPLEMENTED | hq/server.ts:407,437; hq/portalAutoLink.ts | — |
| 11-30/12-01 | Client notifications per login and channel | IMPLEMENTED | http.ts:62-63; config.ts:448,861 | — |
| 11-30/12-02 | Results: emails per interested and per meeting; high reply rate | IMPLEMENTED | campaign/perfText.ts:1-21,82-107; campaign/topup.ts:3 | — |
| 11-30 | Claude approves list-building cards on real campaigns | No code side | — | — |
| 11-30 | "Waiting on you" only with a real card; every task worked | PARTIAL | hq/taskWaits.ts:46-55,131 | Non-Fix-it tasks without a card are kept; generic worker needs Riley's routine. |
| 11-30 | Agents watch their areas and message Alex | IMPLEMENTED | hq/watches.ts:128-167 | — |
| 11-30 | Org chart: Echo reports to Atlas; campaign cards from Atlas | PARTIAL | hq/agents.ts:22,26; agents/campaignPlan.ts:972,1573,1721 | Echo reportsTo Ada and Ada manages Echo. |
| 11-30 | Talk like Alex | IMPLEMENTED | hq/chat.ts:433 (alexVoice) | Prompt. |
| 11-30 | Agents do routine internal writes themselves; payroll card | IMPLEMENTED | hq/chatWrites.ts:5-17,33,48-98; hq/payroll.ts | Only 4 write kinds; none for asked agents or phone. |
| 11-30 | HQ numbers real; one booking rule; estimates are work time | CAN'T TELL | hq/taskProgress.ts:27 | Booking-rule unification not checked. |
| 11-30 | Sales items are Cole's, not Atlas's | CAN'T TELL | — | — |
| 11-30 | Project tasks section under To-do | IMPLEMENTED | hq/projectTasks.ts:1; hq/needs.ts:579 | — |
| 11-30 | Campaign metric alerts = note, no card, no push | CAN'T TELL | — | — |
| 11-30 | No-shows first calls only; canceled ≠ no-show | IMPLEMENTED | hq/noShowWatch.ts:39,174 | — |
| 11-30 | HQ Sales funnel; Approve once | CAN'T TELL | — | — |
| 11-30 | Client portal never shows another client's data | CAN'T TELL | hq/portal.ts (not audited) | — |
| 12-01 | Dulcy target 30-40 meetings is config | IMPLEMENTED | config.ts:922-929 | — |
| 12-01 | KPIs: own-reply clients = interested; Free = none | CAN'T TELL | hq/clients.ts, hq/replier.ts | — |
| 12-01 | No "Airtable" or person names in product text | IMPLEMENTED | hq/chat.ts:87; hq/web/src (no UI strings found) | Engine messages spot-checked only. |
| 12-01 | Claude may switch EB admin for read checks | No code side | — | — |
| 12-01 | PPC billing: PPQC clients only, once per meeting, no-shows never, Xero draft, card | IMPLEMENTED | agents/ppcBilling.ts:12,171-190,222-249,313-331; hq/autoApprove.ts:48-49 | — |
| 12-02 | PPC calls billed in the period held | IMPLEMENTED | agents/ppcBilling.ts:249 | — |
| 12-02 | Wise clients need the Wise link before Approve | IMPLEMENTED | agents/ppcBilling.ts:313,331; hq/decisions.ts:55-58,77 | — |
| 12-02 | Human Marketing via Ramp, never emailed | IMPLEMENTED | agents/ppcBilling.ts:190,330 | — |
| 12-01/12-02 | Scroll Stop, Human, Cartel terms and retainers | No code side | (agreement records) | — |
| 12-02 | Every card works the same on Request changes | PARTIAL | hq/decisionFeedback.ts:10-28; hq/cardRevise.ts:1-34 | Echo reply and Send cards excluded; generic revise keeps Action Input, so notes can't change what runs. |
| 12-02 | Cartel = Google Chat, Twenty West = Discord, not Slack | MISSING | hq/chatSlackPost.ts:13-52 | No code knows the two exceptions; drafts must go to Alex to paste. |

## Narrow limits in agent tools

All in HEAD `9c37178`. "Full-access rule" = RULES 2026-12-02: every agent reads anything in connected systems, no row/day limits; every write goes through one approval card.

| Limit | Where | Why it breaks Alex's full-access rule |
|---|---|---|
| No generic write tool or card: agents can't propose create/update/delete in any system | hq/chat.ts:102-114,444-455; decisions/loop.ts:25 | Each change needs a one-off tool/action; the 12-02 rule asks for one card type. |
| Decision cards can run only 17 fixed actions (14 stages) | decisions/loop.ts:25 | Anything else is "Unknown action: nothing done" (loop.ts:142-145). |
| Approved "Action None" card only starts that card's own agent routine | decisions/loop.ts:142-152; agents/fire.ts:70-76 | Agents without a routine do nothing after Alex approves. |
| Safe writes: only 4 kinds (PM task done/snooze/reassign, own HQ task, comment note, duplicate alert) | hq/chatWrites.ts:48-98 | No other record can be changed, even internal ones. |
| Safe writes: 5 tasks per call, snooze ≤60 days, undo ≤7 days | hq/chatWrites.ts:33 | Hard caps. |
| Safe writes off for asked agents and phone calls | hq/chat.ts:254,441 | An agent asked by a coworker can't do its own routine work. |
| Members may only touch PM tasks assigned to them; reassign owner-only | hq/chatWrites.ts:158,166 | Role cap (may be intended). |
| `update_my_task` only on the calling agent's own tasks | hq/chatWrites.ts:210 | A manager (Atlas) can't move Scout/Scribe tasks. |
| `airtable_lookup`: max 50 rows, no offset / paging | hq/chatLookup.ts:193,280,341 | "No 50-row limits" is named in the rule. |
| `airtable_lookup`: only an allowlist of main-base tables; values cut at 600 chars, answer 10,000 | hq/chatLookup.ts:48-102,194-195 | Other tables and bases (e.g. Inbox Placement Tests base) unreadable. |
| Owner-only tables/fields hidden from members | hq/chatLookup.ts:11-12,91-101 | Role cap (intended: money owner-only). |
| `list_clients`: Active only, 100 rows | hq/chat.ts:130 | Inactive/past clients unreadable here. |
| `list_campaigns`: top 60 by progress | hq/chat.ts:144 | Cut list. |
| `pending_decisions`: 40 cards | hq/chat.ts:149 | Cut list. |
| `open_tasks`: 25 per box | hq/chat.ts:153 | Cut list. |
| `recent_activity`: max 14 days, 60 rows | hq/chat.ts:158-159 | "No 30-day limits" is named in the rule. |
| `reply_counts`: 365 days, 20,000 rows | hq/chat.ts:166,171 | Hard cap. |
| `engine_jobs`: 20 rows | hq/chat.ts:187 | Cut list. |
| `agent_todo`: 40 tasks; done tasks only last 7 days | hq/chat.ts:202; hq/team.ts:79-80 | History cap. |
| `agent_reports`: 10 | hq/chat.ts:210 | Cut list. |
| Every tool result cut at 12,000 chars; 20 history messages | hq/chat.ts:58,60 | Long answers silently cut. |
| Tool rounds per answer: default 4 (`HQ_CHAT_MAX_ROUNDS`) | config.ts:864; hq/chat.ts:463 | decisions-log 12-02 says 4 → 8; code default is still 4 (server env CAN'T TELL). |
| `ask_agent`: 2 per answer; an asked agent can't ask anyone | hq/chat.ts:59,260-261 | Coworkers can't chain asks. |
| Asked agents lose cards, plans, Gmail, chat search, drafts, files, writes | hq/chat.ts:437-455 | A coworker answer can't use the same tools. |
| Phone call: read tools only, 2 rounds | hq/chat.ts:455,463 | Intended (a call never acts), but no ask/lookups beyond TOOLS. |
| EmailBison in chat: only campaign get/find; settings allowlist | hq/chatBison.ts:73-76,133-136 | No leads, replies, senders, sequences, tags; no writes (no pause/resume/add leads). |
| EmailBison: scans 15 workspaces; find returns 20 | hq/chatBison.ts:18,96,121,128-130 | Clients past 15 unseen. |
| Close: only Ada, Cole, Echo, Atlas; search 10 leads; 50 activities | hq/chatClose.ts:10,32,51; hq/chat.ts:238 | Riley, Scout, Scribe, Ledger, Sienna can't read Close. No Close writes. |
| Engine + n8n tools: only Riley and Ada | hq/chatEngine.ts:256; hq/chat.ts:218,445 | Other agents can't read jobs/logs/n8n. |
| `engine_sql`: owner only, 50 rows, 5 s, 10,000 chars | hq/chatEngine.ts:165,170,174,179 | Hard caps. |
| `engine_errors` ≤14 days; `engine_logs` ≤7 days, 50 lines | hq/chatEngine.ts:75,107,111 | Day caps. |
| `engine_job`: 40 steps, 30 log lines; scrub cuts arrays at 20, keys at 60, depth 5 | hq/chatEngine.ts:43-46,59-60 | Data cut. |
| n8n: GET only; 50 executions; 50 workflow hits; 60 nodes; 10 pages | hq/chatEngine.ts:192,211,223,228,234 | No n8n change from chat or card except Riley's n8nPatch. |
| `chat_search`: owner only, not asked, 365 days, 30 messages | hq/chatEngine.ts:240,243-244; hq/chat.ts:447 | Caps. |
| Gmail: owner's own chat only, not asked; search 20 | hq/chat.ts:230,448; hq/gmail.ts:192 | Coworker asks can't read Gmail. |
| `draft_email`: only Ada, Cole, Echo, Atlas | hq/chatSend.ts:22,36-37 | Ledger, Riley, Scribe… can't draft an email card. |
| `draft_slack`: Atlas only, only redrafts a reply he suggested in that chat | hq/chatSend.ts:85-88; hq/chat.ts:450 | No general Slack message card. |
| `draft_slack_post`: Ada, Atlas, Echo; Active clients with a Slack channel only | hq/chatSlackPost.ts:13,31,38,47 | No internal channel posts; no Google Chat/Discord path. |
| `start_plan` / `start_list`: Ada and Atlas only, owner's own chat | hq/chatPlan.ts:28,63,172 | Scout can't start a list; start_plan skips the card. |
| `start_list`: needs `ATLAS_CAMPAIGNS=on`; ≤100,000 leads | hq/chatPlan.ts:175,182; hq/listSize.ts:21 | Cap. |
| Cards in chat: only the chatting agent's own open cards; owner only | hq/cardChat.ts:160-180; hq/chat.ts:250 | Ada can't show or link Atlas's card. |
| `attach_file`: owner only, 3 per answer | hq/chat.ts:242-243 | Cap (probably fine). |
| No chat tool at all for Slack read, Make, Xero, Mercury, Plaid, Calendly, Drive/Sheets, Cheap Inboxes, Fathom | hq/chat.ts:102-114,444-455 (tool list) | "Read anything in connected systems" is not possible for these. |
| Task sync: 40 Decision reads per run; 300 waiting tasks; 50 no-worker; 30 stalls | hq/taskWaits.ts:54,283,369-370,380-381 | Batch caps; large backlogs move slowly. |
| Task sync follows only "Decision rec…" notes; only Fix-it tasks get deploy/choice/other handling | hq/taskWaits.ts:79,90,131,307 | Other task kinds and card kinds are not followed. |
| Plan tasks only for Atlas | hq/generators.ts:212-213 | Scout/Scribe never show their own work. |
| Agent routine starts: 20 per hour per agent | agents/fire.ts:31,177-178 | Throughput cap. |

## Actions agents can't take

The only Decision actions that run something (HEAD `decisions/loop.ts:25`): Send Reply, Resume Campaign / Remove Inboxes and Resume (bounce fix only), Approve Purchase, Approve Campaign Plan, Approve Contact Sample, Approve List Size, Approve Campaign Copy, Email Free Campaign, Apply Riley Fix (engine retry or n8nPatch), Switch Off n8n Workflows, Apply Reply Settings, Approve Onboarding Purchase, Start No Show Sequence, Send / Mark PPC Invoice Paid, Start List Only. Plus Send cards from chat (email via Gmail/Close, Slack reply, Slack post, Wise payroll). Agents have **no** card or tool to:
- Create, update or delete any Airtable record outside the 4 safe writes (decisions-log 12-02: Cole's approved delete had no action; Claude did it by hand).
- Pause, resume (outside a bounce fix), launch, edit sequence/copy, change limits, add/remove leads, or delete an EmailBison campaign; any EmailBison write at all from chat.
- Write to Close (except the live-gated Won sync and Cole's probability/value update stages).
- Post to internal Slack channels, DM, or reach Google Chat / Discord clients.
- Change Make scenarios or Airtable automations through the engine (Riley does these by hand after ✅).
- Add n8n credentials, triggers or webhooks (n8nPatch excludes them by rule).
- Delete a campaign or lead list (HQ button for a person only).
- Write to Xero beyond PPC invoices; any Mercury, Plaid, Calendly (outside Echo booking), Drive/Sheets or Cheap Inboxes action outside the purchase cards.
- Make a generic "Action None" card from chat (only routines write those), or change a card's action through Request changes.

## Landed during the audit (e95f3cc)

Commit `e95f3cc` ("Full access with one approval gate…") landed while this audit ran. Quick read of its diff only (`git diff 9c37178 e95f3cc`); not re-audited line by line.
- **Adds:** `propose_change` for every agent in chat (not phone calls), making a "Run Change" card (`agents/runChange.ts`): up to 20 steps of Airtable create / update / delete on known tables, any EmailBison POST / PUT / PATCH / DELETE in one workspace, or any engine job (purchases and money jobs blocked). `airtable_query` (counts / sums over all history, up to 100,000 rows), `emailbison_get` (any EmailBison GET), Close and engine tools for all 9 agents, `recent_activity` to 365 days, `engine_jobs` 100, `agent_reports` 50. Approved "Action None" cards can be followed by a Run Change card that runs on the same approval (`decisions/loop.ts` step 1c).
- **Narrows gaps 1, 2, 5** (generic card, reads, asked agents can now propose changes). Rule "ONE Decision card runs any change" would move from MISSING to PARTIAL.
- **Still open after e95f3cc (unchanged files or same lines):** Run Change has no Close, Slack, n8n, Make, Xero, Calendly, Gmail or Cheap Inboxes steps; `airtable_lookup` still 50 rows (`chatLookup.ts:193`); no Slack read tool; `MAX_ASKS` still 2 and an asked agent still can't ask; `start_plan` still starts with no card (`chatPlan.ts:71`); tasks still follow only "Decision rec…" and keep non-Fix-it tasks (`taskWaits.ts:132` in e95f3cc); no Scout/Scribe tasks; Echo still reports to Ada; Request changes unchanged; Cartel / Twenty West exception, EmailGuard check and `.info` unchanged.

## How to verify

1. `cd /home/user/dulcy-os && git checkout 9c37178` for the tables above; `git diff 9c37178 e95f3cc` for the section on what landed during the audit.
2. Tool list and caps: `grep -n "name: '" engine/src/hq/chat*.ts engine/src/hq/gmail.ts engine/src/hq/cardChat.ts` and `grep -nE "Math.min\(|slice\(0, [0-9]+\)|MAX_|LIMIT [0-9]" engine/src/hq/chat*.ts`.
3. Card actions: `grep -n "^const ACTIONS" engine/src/decisions/loop.ts | tr ',' '\n'`; task sync: read `engine/src/hq/taskWaits.ts:79-135,300-330`; start_plan: `engine/src/hq/chatPlan.ts:62-80`.
4. Org/tasks: `grep -n "reportsTo\|manages" engine/src/hq/agents.ts`; `grep -n "agent: 'Atlas', key" engine/src/hq/generators.ts`.
5. Tests: `cd engine && npm test` (tsc + node --test over `dist/test/*.test.js`; relevant: `hqChatLookup`, `hqChatEngine`, `hqCardChat`, `taskWaits`, `hqAutoApprove`, `decisions`).
