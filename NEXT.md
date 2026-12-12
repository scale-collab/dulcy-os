# Where we are (update this at the end of every session)

## Instagram stories go live Mon 2026-12-14 (set up 2026-12-11)
- Dec 14 to 23 stories approved: 9 sequences, 45 frames, 9:00 AM to 5:00 PM ET. Check after 9:00 AM ET Mon Dec 14 that frame 1 of "The Eight Check Gate" is Posted.
- Instagram login is a Facebook login (EAA, Facebook Login for Business), so the engine needs `IG_API_URL=https://graph.facebook.com/v24.0` (added 2026-12-11). Checked: account id 17841402158373176 = alexander.woung; instagram_content_publish granted.
- Login replaced 2026-12-11 with a Meta Business **system user** login (the existing admin system user "okay", also used for WhatsApp), expiry **Never**. Checked: it reads alexander.woung. Nothing to renew. Deleting or resetting that system user stops Instagram and WhatsApp.

## NEXT (Alex 2026-12-11): agents that work like real employees
1. Step 1 building now: no small lookup cap for any agent, search inside every n8n workflow, Make connected to HQ read-only (Alex adds MAKE_API_TOKEN on the server).
2. Step 2: one brain per agent. The daily repair run and chat Riley share one memory (Alex: "if I ask Riley what did you fix the other day, it should know"). Every HQ agent runs on the same full setup as Claude Code, knows who it reports to and who it talks to.
3. ~~Urgent item: a serious client-negative message → Atlas calls Alex~~ **Built 2026-12-11, not deployed:** upset, billing dispute ("billed for 5 calls, 2 no-showed, relook?") or wants to leave/cancel/pause → Atlas's urgent call (routine "today's call no-showed" never calls). Sources: client Slack channels + client emails (Gmail, sender matched to an active client). Nothing for Alex to set; deploy.
5. ~~Engine GPT calls are not in the AI usage log~~ **Done 2026-12-11:** every OpenAI call is now in ai_usage (Ledger shows Claude vs OpenAI; OpenAI prices are estimates to check against platform.openai.com/pricing), plus one HQ alert a day over AI_SPEND_ALERT_USD (default $40). Also built: Make fixes through an "Apply Make Change" card (Riley proposes, Alex's ✅ applies, undo kept); Alex to switch on: add `riley.make_apply` to LIVE_STAGES.
6. **Deep work built 2026-12-11 (not deployed yet):** big HQ chat jobs go to the agent's own routine and the answer lands in the same chat. **Alex to do:** set up Atlas, Cole and Ada routines once (engine/deploy/ROUTINES.md: create routine, block send/delete/activate tools, API trigger, `read -s` the URL and token into .env, deploy). Riley and Sienna already work.
4. ~~Ada comes to Alex first~~ **Built 2026-12-11, not deployed:** Ada texts Alex when something needs him (a card holding up a send/launch, a card over 4 working hours, a client message unread 1 h, something stuck), urgent-call quiet hours, 3 a day, one text per 30 min, no overlap with urgent calls. On once urgent calls are set up; HQ switch "Ada texts me first", `ADA_TEXTS=off`, `ADA_TEXTS_PER_DAY`. Replies to her text are not routed to Ada's chat yet.
7. Alex 2026-12-11: no deep-work routines for Echo, Scribe, Scout or Ledger for now.

## Airtable → Postgres, step 1 (Alex 2026-12-10: "Yes start it")
- **Live and checked (Alex, 2026-12-10 23:42):** 57 tables, 93,645 rows, all read in full, secrets not copied. Disk 87% used, 4.8 GB free.
- **Attachments done (Alex's check, 2026-12-11 00:42 UTC):** 551 of 551 files on the server (202 MB), 0 failed. 57 tables, 93,698 rows. Onboarding's 2FA yes/no question copied.
- **Order (Alex 2026-12-11):** build steps 2-5 in Postgres first. HQ keeps reading Airtable; it switches over slowly, part by part, only once everything is built and confirmed. Step 2 "agent area" (Alex 2026-12-11) = 4 tables that move fully to Postgres: Decisions, Activity Log, System Issues, Dulcy Reply Agent Events. Tasks is not in step 2.
- **Step 2 DONE (Alex, 2026-12-11).** Activity Log (12:25 PM ET, 2,187 rows), System Issues (1:18 PM ET, 186 rows), Decisions (1:18 PM ET, 1,057 rows) now read and write in Postgres; checks were SAME (any DIFFs were rows Josh changed minutes before). Their Airtable views no longer update: use HQ. Undo: `airtable-area back <table>`. Watch `airtable-area status` for late rows (an agent still writing Airtable).
- **Reply Agent Events moved to step 3 (Alex, 2026-12-11):** it is the email-thread history and checkpoints, still written by n8n (16,925 rows, newest 1:28 PM ET 2026-12-11), not by the engine. It moves with the email history in step 3, when the engine replaces that n8n workflow. Nothing changes until then; n8n keeps writing it in Airtable.
- **Step 3 MOVED (2026-12-12, 12:38 AM ET Emails, 12:47 AM ET Events).** `check emails` all 16 formulas SAME, `check events` all 3 SAME. Moved: Emails 42,069 rows, Reply Agent Events 17,056 rows, 0 changed during the copy. First bridge pull on Emails: 65 rows. The engine now reads both from Postgres; writes still go to Airtable first. Undo: `airtable-area back emails` / `back events`.
- **Step 3 BUILT (2026-12-11).** Emails and Reply Agent Events can move to Postgres in bridged mode: engine reads from Postgres, writes still Airtable first, n8n/automation changes pulled every 30 s, single-row reads live. To do (server): deploy, `airtable-area check emails`, `move emails`, `check events`, `move events`, then `status` (bridge pull time, no error). Undo: `airtable-area back <table>`. n8n and the Airtable buttons are unchanged. **Step 4 (needs Alex per item):** move the outside writers to the engine, then drop the bridge; list and order in `automations/emails-writers-2026-12-11.md`.
- **Emails check run 2026-12-11 (Alex):** 8 of 16 formulas differed. 1 real bug, fixed: a cleared rich-text cell counted as text (11 rows). 1 check bug, fixed: two different first-10,000s were compared. The rest were timing: rows created minutes before the check, and rows on the 24-hour line. 1 row still to confirm: recLtUB0gneMMVN57. Next: redeploy, check again, then `move emails` if only brand-new rows differ.
- **Step 4 (Alex OK 2026-12-11): writers 1 and 3 built, both OFF.** Bounces (`ENGINE_BOUNCE_WRITES`, `inbox.bounce_write`) and untracked replies (`ENGINE_UNTRACKED_WRITES`, `inbox.untracked_write`; going live posts in client Slack channels: Alex's OK). Writer 2, Manual Emails Sent, and n8n's history writer (DulcyCanonicalHistoryAdmissionV2, Reply Agent Events) built 2026-12-12, OFF (`ENGINE_MANUAL_SENT_WRITES`, `inbox.manual_sent_write`). Next: switch all three on in dry run and compare with n8n for a day; then live one by one with Alex's OK, turning the matching n8n workflow off at the same time.
- **Plan:** 1 live copy, 2 agent area, 3 replies, 4 campaigns/lead lists, 5 clients/sales/rest, 6 Airtable read-only for a month, then cancel. Josh uses only HQ; Softr is gone; Airtable buttons unused, its automations still used.

## TODAY 2026-12-10 (after Alex reviews the round-7 deploy)
1. **Twenty West: retarget old interested leads** (carried from 12-08, not done 12-09): new campaign for every Interested lead older than 60 days, sent from Twenty West's accounts until ~12/19. Atlas builds it; Alex approves.
2. **Later, not now:** Ada's agent lines as proactive department-head reports (RULES 2026-12-10).

## FIRST THING 2026-12-09 (Alex, 12-08)
1. **Twenty West: retarget old interested leads.** New campaign for every Interested lead older than 60 days, sent from Twenty West's accounts while they still work (about 11 days left, until ~12/19 when Twenty West goes Inactive). Atlas builds it; Alex approves before launch.
2. **Cartel: Hair campaign = hair RESTORATION only, no salons.** Alex talks to Atlas tomorrow; change the targeting and copy. Client (Marketing Cartel) said he will look at the current version.
3. **Human Marketing:** Alex approves "Zack's 5 copy points only" card, then Atlas removes the repeated "Happy to send it to whoever should see it." line in Scorecard Email 3; dedupe + {HERO_PRODUCT}/{PRODUCT_CATEGORY} check (Atlas ran it 12-08 night). Then resubmit both to Zack.
4. **Sending at full speed?** Check daily sends:
   - Dulcy (12-07): 2,688 sent (12-01: 992). 3 active campaigns incl. the new US B2B Manufacturers (Free Buyer List).
   - Global Media Group (12-07): 966 sent from 100 inboxes (cap 15/day each = 1,500). Some inboxes still at 0/day; Alex thinks the 48-hour hold ends 12-09. Check they're back to 15.
   - MJJ: 6 new campaigns launched 12-07: 1,140 sent, 29 replies, 5 interested, 3 bounces (0.3%).

## PARKED: Sienna watches social comments (Alex 2026-12-10: "lets do this after the system is fully working")
- Start only once the content autopilot runs end to end on its own.
- Plan: YouTube (free Google API key from Alex) + Reddit (public) first; Instagram later (Meta API connect). X is paid, LinkedIn not possible.
- Sienna reads new comments a few times a day, sorts them (question, lead, praise, spam), drafts replies; nothing is posted without Alex's OK; leads get flagged.

## NEXT FOCUS (Alex, 2026-12-04): more lead sources per list. Not now, next.
- Problem: lists end small (MJJ #33 857, #34 543 even after generic on + LeadMagic recovery; target ~1,000 per campaign). DiscoLike stays the base; pair it with other tools for bigger lists.
- Data to start from: both MJJ lists are near market size (2,592 and 2,072 usable companies), so the gap is contacts per company, not companies. The Custom Mail Server filter also cuts 419 and 329 leads (kept on purpose: SURBL, custom/small servers took 86% of MJJ spam bounces).
- Options to compare (cost per verified lead, overlap with DiscoLike): Apollo, Clay waterfall, LeadMagic people search, Prospeo / FindyMail style finders. Engine: a second contact source per list, deduped by email, then the same MillionVerifier step.
- Built 2026-12-04 (PR #406): Find Contacts pressed again runs a second DiscoLike search (max coverage) once per company under target. Measure its yield on MJJ #33/#34 first.

## Open (2026-12-03 ET night): CI (8) cleanup done
- **Gap FIXED and live (2026-12-04, deployed, engine commit 1e5b02b):** a ✅ on a Run Change card that creates or updates a System Issue now approves it and starts Riley right away.
- Domain Provider backfill DONE (2026-12-04, Alex approved): 75 set to Porkbun, 490 set to CheapInboxes (checked against Alex's Cheap Inboxes sheet, 1,015 domains, and his Porkbun list, 407). 25 dulcymedia*.com domains: old Porkbun domains Alex no longer owns, set to Porkbun (Purchase Status set to Cancelled 2026-12-04, Alex). Riley's original step 4 (mark ~590 as Porkbun) was wrong and was not used.

## Pick up here (2026-12-03 ET afternoon): campaigns restarted fresh
- Running (plan cards come to Alex after each 100-company sample): GMG #26 Consumer Tech, #27 Beauty, #28 Home & Consumer Goods, #29 Mobile Apps & Games, #30 Sports ($10M+, no employee cap, no call CTA). Human #31 Product Page Video, #32 AI Search top-up (Shopify hard filter; Joel approves thesis). MJJ: Southern manufacturing FL+GA and US manufacturing submitted 12-03 (exclude Custom Mail Server; January production). MJJ US repair (plan 11) is at MJJ for approval.
- MJJ open: all 50 sending domains on SURBL (live check 12-03; delisting dropped 12-03, see decisions-log); custom/small servers take 86% of spam bounces. Repair copy tweak from the 12-03 call (qualify in email: repair types + monthly volume, ballpark price; no form link first). Campaign 604: re-verify, exclude Custom Mail Server, resume (Alex's tap). Riley: add SURBL to the domain blacklist check; find why the sending domain appears as a URL in the email body.
- Cartel: 10 reply drafts with real outlines in clients/drafts/cartel-replies-2026-12-03.md (not in git). Blocked on: who pays ad spend, Wilbur's open times. Hold the pending Vocational campaign. Next 3 campaigns to decide.
- Campaign plans don't add phone numbers yet (only list-only plans do): MJJ asked for phones with new lists.

## Pick up here (2026-12-02 ET afternoon) — start of a new chat
- Last merged: PR #353 (list requirements as filters, two-number results, inbox-share goal) and PR #354 (Echo reply paragraph spacing + canned-phrase check on Echo drafts only). Tests 1,633 pass, 0 fail.
- **Alex runs (deploy + switch):** `cd /opt/dulcy-os && git pull && cd engine/deploy && (grep -q 'leadlist.requirements' .env || sed -i '/^LIVE_STAGES=/ s/$/,leadlist.requirements/' .env) && cd /opt/dulcy-os && bash engine/deploy/deploy.sh`. Confirm LIVE_STAGES also has leadlist.phones, leadlist.enrich, campaign.list_only_start.
- XLR8 list-only (plan 25) moving: at `sample` 2026-12-02 1:55 PM ET (cap 538 companies). Plans 20-24 stopped by Alex (stale: Twenty West 20/22, Human 21/23 duplicates, GMG 24 on hold). 19 stuck (needs review), 16-18 stuck (old schema error); leave them.
- On branch claude/festive-clarke-xe5v4m, NOT merged (Alex: nothing else changes today): `campaign-plan-stop <ids>` + a plan stopped mid-planning stays stopped. Merge after tests when Alex says go.
- Human plan 9 list: `requirements-recheck 9` (dry run) → `--yes`; then Alex approves. Not yet sent to the client.
- Scroll Stop Consumer Tech (plan 8) + Sports (plan 13): restart with $10M+ revenue (raw dollars), no employee cap. Reject the old approval-2 cards, start new plans via Atlas chat.
- Remind Alex: approve Dulcy Manufacturers; reject Twenty West cards; Kid Dangerous invoice (`ppc-billing --client "Human Marketing" --week 2026-11-20 --yes`); Human INV-0051 → Ramp; Cartel $1,250 reinstall on Commas.
- Offered, not approved: generic agent "press a button" tool via Decision cards; full agent-to-agent chain.

## Portal live review fixes (2026-11-30 night)
- Built: cross-client leak fix (+ guard on every portal table, + reply check guard), each lead once, client's own people out, all-time pipeline, Softr-style lead cards and lead page with the conversation, drag and drop stages, Interested → meeting, emails per meeting, Book / Book another, notifications X + gear. See engine/GUIDE.md "Live review changes".
- **Alex runs:** `docker compose exec engine node dist/src/cli.js portal-leads-cleanup` (list), then `--apply` (marks PORTAL-HIDDEN, never deletes). Alex decides on the Emails row `rec83By7Z5F8fFB2f` (Joseph LaPointe, says Human Marketing / workspace 72 but is Twenty West's: Echo could reply to it from the wrong workspace).

## Later
- Lead detail: attach LinkedIn data and AI caller call feedback when available

## Open after 12-01 (all builds live, commit 27e155c)
- Friday: content review with Sienna.
- Done 2026-12-01: Alex rotated the old EmailBison admin token.
- 12/19: set Twenty West Inactive.
- Check runs of the 2 scheduled own-key Airtable automations (Daily Total Campaign Data 6 am, Fetch Campaign Data Auto 9 pm) and the WON webhook on its next use.

## Pick up here (2026-12-01 ET morning)
- Alex: deploy, then `portal-leads-cleanup --unhide`, then the dry-run list → Claude checks it before any `--apply`. Portal not announced to clients until then.
- Emails row rec83By7Z5F8fFB2f (Joseph LaPointe copy under Human Marketing): ask Alex before deleting.
- Scribe plans 5 and 11: check they moved (cut-off fix only covers new attempts); `campaign-plan-continue <id>` if not.
- Fix date-dependent test hqClients "owner: deals from the P/L sheet…" (month order at the Dec 1 rollover).
- Riley routine can't git commit (7 times): fix its permissions.
- Content review with Alex (Sienna).
- Per-workspace EmailBison keys: one-time server command copies each client's key from Workspace IDs "EmailBison API" into the server .env (EMAILBISON_KEY_<workspace>, never printed); switch inbox.reconcile + bounce check to the client's own key (ends the shared-key mix-ups: portal leak, bounce wrong workspace, Human tracker lock).

## System complete for now (2026-11-30 night, Alex)
- All 11-29/11-30 review items built, tested (1,420 pass, 0 fail) and merged to main (PRs #311, #312, #313).
- Open on Alex: Dulcy Sign agreement expiry 14 → 30 days (his own app, sign.dulcy.io; he's changing it). Slack app cleanup (audit running). Content review next.

## 2026-11-30 evening review (Alex)
- Building now: plan view on Campaigns simplified like Decisions; Atlas's take = WHY + expected success; list goals by industry + 2-week math; signed agreements → Cole; 165 rest tasks → 1; voice mode writes on; to-do mini calendar; PM tasks section back; reaction buttons stay + centered; LinkedIn search before phone finder (needs SERPER_API_KEY).
- **Saved for later:** Wise payroll ($200 every 2 weeks, one-tap card). Not building today (Alex 11-30).
- Done: Zack Email Signature Photo linked to Human. Duplicates (13) came from old n8n/Airtable alert automations; Riley card stops them.

## Overnight 2026-11-28 → 11-29 (Alex asleep)
Running (each merges to the branch when done; one deploy in the morning):
1. Close Won → Airtable Sales Data sync (dry run until `sales.won_sync` is in LIVE_STAGES).
2. Final clips approval in HQ + Gamma link box + resource PDF in Alex's slide style (may need an n8n Decision card).
3. Voice talk with agents in HQ Chat (VOICE=on to switch on).
4. Phone-size pass of every HQ page.
5. Inbox prep (thread readability, replier settings link, old link drafts → "Have Echo redo it", Echo live strip).
6. Campaign + Lead List Center parity with Airtable (table in hq/center-parity-2026-11-28.md).
7. Riley: n8n/Make audit → automations/audit-2026-11-28.md (move-to-engine order, deactivation Decision cards; nothing changed).
Then: Content Center parity check (after 2), and a full QA pass over every round 1-5 feedback item.
Scheduled: 11/28 3 pm ET check of the 149 pending EmailGuard scores.

Last updated: 2026-11-27 (evening)

## Pick up here (end of 2026-11-27)
- **HQ walkthrough done; all 6 build batches merged and deployed** (PRs #202-206; 499 tests). Feedback list: `hq/feedback-2026-11-27.md`. Xero connected (Dulcy Media). Close key on server.
- **Next session: the Inbox** (Alex's last and biggest HQ item): thread readability (spacing, email 1/2/3), AI replier settings in Inbox (route `#/clients/<id>/replier`), Echo watched live (left on).
- **Waiting on Alex:**
  - Check HQ after deploy: Clients MRR ≈ $7,745, Twenty West ≈ 11 meetings, Sales Hottest from Close, View as member hides money.
  - Riley's 2 MJJ cards (payment name matching, onboarding checkbox) in Decisions → Fixes; approve or reject.
  - 18 real decisions: 9 campaigns over 4% bounce, 2 campaign plans, 6 Riley, 1 Sienna.
  - Scheduled tasks can't push to the repo (creator watch lost its first run; learnings recovered by hand): add scale-collab/dulcy-os to the creator watch, Riley and Sienna scheduled tasks. vidIQ out of credits (transcripts): top up needs Alex's ✅.
  - Proposal: A/B owner vs generic email (500+ each side) on one list.
  - Which menu items to drop (only reordered so far). Inbox limit edits are dry run until `inbox.limits` is in LIVE_STAGES.
  - Optional Airtable fixes: Monthly Fee (GMG, MJJ, Cartel, Twenty West), Client Type (MJJ, Cartel), Client End Dates.
- **HQ desktop round 2/3 merged (2026-11-27 night, PRs #214-#217, 572 tests):** Today (Do now, grouped campaigns, scorecard), Decisions arrows, View as in Users, Campaigns/Lead lists rebuilt like the Airtable centers with their buttons + sending-accounts box, Deliverability (bulk limits, SMTP codes, placement bands, costs, Buy), Sales (Cole updates Close, period charts, Close pipeline + funnel, pricing, capacity fix), Team agent conversations. Account-health date-field bug fixed (Riley checking inboxes possibly stuck at 0/day). **Next: Alex deploys + switch-on lines; then mobile pass; then Inbox.** Open question: Launch/Pause without confirm (RULES 11-23)?
- **Phone notifications live (2026-11-27):** Web Push from HQ (decisions, agent messages, urgent, good news; always on; Josh own items; Slack kept). Test push reached Alex's iPhone. Riley n8n fixes live (`riley.n8n_apply`); Approve = agent does it.
- **Echo reply cards:** 118 stale ones cleared 2026-11-27 (Josh handles replies by hand meanwhile).

## Done 2026-11-27 (live)
- **Echo books meetings itself:** prospect picks a time → live re-check → booked on the client's calendar (Google event + Meet + invite, or Calendly booking) → confirmation reply; follows each client's approval mode (all are approval now: one card books + sends). Airtable marks WON / Booked Meeting. Phone from Airtable or signature fills Calendly's phone question.
- **Calendars done (Alex, 2026-11-27):** test meetings cancelled, Google verification video submitted (waiting on Google), client calendar links sent from HQ.
- **All 6 calendars set up:** Google, Calendly (tested, booked), Outlook (Entra app + secret saved), HubSpot (project app 64024527 uploaded, keys saved; dulcy.io domain verified in the HubSpot developer account 2026-12-04 via a Porkbun TXT record `hubspot-developer-verification=…` on the root: never delete it or the full install warning returns. Seen 2026-12-04 on a fresh install: the screen shows "by dulcy.io" and a yellow "not reviewed or approved by HubSpot" banner, and HubSpot STILL shows the red "Connecting an unverified app" box where the installer types "I accept the risk". Zack (Human Marketing) will not install until that goes. Only a Marketplace listing removes it. PARKED (Alex 2026-12-04): the listing needs 3 (not 2) active installs in real, non-Dulcy HubSpot accounts used in the last 30 days; Alex has no 2-3 businesses to ask yet. Do NOT create our own accounts to count as installs (false statement to HubSpot). When Alex names businesses: write the ask, make a connect link each, then draft the listing (text, setup doc, demo video, ToS/privacy/support links) and submit; review starts within 10 business days. Until then Zack books via his own HubSpot meetings link, which needs 3 active unaffiliated installs; only Human Marketing uses HubSpot today; unlisted cap 25 installs), Cal.com and GHL (client pastes own key). Outlook tested 2026-11-27 (booked Mon Nov 30 9 AM ET on info@dulcymedia.com, Teams link; test workspace recTestOutlook001: cancel that meeting). Cal.com tested 2026-11-27 (booked Mon Nov 30 9 AM ET, Cal Video; recTestCalcom0001: cancel it). HubSpot tested 2026-11-27 (booking accepted, Test Prospect contact created in HubSpot; new account had no calendar/video set up, so no event ID or video link came back; recTestHubspot001). GHL tested 2026-11-27 on Alex's own GHL (booked Tue Dec 1 2 PM ET, Google Meet; recTestGhl0000001: cancel it). All 6 calendars pass a real booking. GHL tip: the Private Integration must be made inside the sub-account, not agency settings; test with `P=<provider>` invite via the engine container (test IDs recTestHubspot001, recTestCalcom0001, recTestGhl0000001). Echo now offers :00/:30 times when the calendar returns 5-minute steps.
- **Calendars:** Google app published (calendar.events.owned added, sensitive → video + verification still to submit); Calendly OAuth app live. Dulcy's Calendly connected; test booking succeeded (Tue Dec 1 11 AM ET, cancel it).
- **Privacy policy** on dulcy.io: section 9 "Calendar Data" (Google + Calendly, Limited Use).
- **Client portal v3** (3 tabs) on hq.dulcy.io/portal; switch portal.dulcy.io from Softr when tested.
- **Twenty West:** EmailBison check of 40 threads matched Airtable (no missed follow-ups); waiting for Pete's meeting + Bea's log.

## Done 2026-11-26 (merged; live after Alex deploys)
- **HQ:** Inbox (5 tabs, thread edit/send/skip) + per-client AI replier settings; Campaigns (needs action first, pipeline, campaign page + Activity log); Deliverability (sick first, inboxes, placement freshness, domains); Team agent task lists + Ada's daily stale-task check; Needs you yesterday/today/tomorrow. All read-only except the existing reply buttons and owner-only replier settings.
- **Sean renamed Echo** (internal ids and SEAN_* settings unchanged).
- **Automation audit** (`automations/audit-2026-11-25.md`): 143 n8n + 79 Make; about half unused or duplicate. Ignition Dev Make scenarios paused. AI caller off for now (Alex runs `FIX=ai-call-off`). Batch 1 clean-up waiting for Alex's yes.
- Josh sent the HQ sign-up link on Slack.

## Done 2026-11-25 (live on the server)
- **Inbox replier (Echo):** every per-client Reply Agent setting honoured (send modes, confidence, max automatic, always-review types, OOO, nudge, office hours); out-of-office / not-interested first replies only where the client turns them on. All 8 clients still Approval Required.
- **Dulcy HQ (hq.dulcy.io):** Today, Decisions (reply edit + send), To-do, Team, Chat, reports; redesign, Dulcy logo, Dulcy purple. Slack still on (SLACK_REPORTS / SLACK_DECISIONS) until Alex trusts HQ.
- **Content (Sienna):** ideas Friday 7 AM for both channels (main 3, Raw 5) from web research, prospect questions and Agency Ignition (Discord bot reads 38 channels; quiet server); scripts/hooks/titles/thumbnail idea/Gamma outline within 30 min of approval; editing style guide + GPT brief; scheduled "Sienna: video editor" every 2 h 8 AM-8 PM (check → fix → reject → Needs Review; never posts).
- **LeadMagic:** parallel single Email Finder calls (bulk ran ~19 rows/min; ticket T-1619 sent to the team).

## Next (proposed order)
1. Watch the first live campaign plans (GMG, Twenty West) through approvals; part 3 (spintax → inboxes → build → launch) has never run live.
2. Check Sienna's first editor runs (first 2026-11-25 4:39 PM ET) and tune the rules from what Alex approves/rejects.
2b. Browser posting test (2026-12-06, Claude Code on Alex's Mac with Claude in Chrome; nothing posted): LinkedIn ok, X ok (typed, screenshot, discarded). Reddit blocked: Claude in Chrome refuses reddit.com ("not allowed due to safety restrictions"). Works only from Claude Code on the Mac (cloud sessions can't reach Chrome). Left: `/chrome` "Enabled by default", save a `/post` command, Reddit route: Claude writes, GPT posts via Airtable handoff (`agents/gpt-reddit-poster.md`; `Subreddit` field added and 7 drafts filled 2026-12-06; automation `wflMVBdEJTynAEmiZ` fills new ones, Alex to turn it on; Alex to create the ChatGPT scheduled task and paste `agents/gpt-context.md`), then build the "Approve & post everywhere" trigger on the Mac.
2c. Content bug check fixes (2026-12-06, see engine/GUIDE.md change log): X/LinkedIn Mac Chrome poster built (`agents/mac-social-poster.md`). Installed on the Mac and loaded (checks every day 10:07-17:07; first run answered `Nothing due`). Next: Alex tests one sample main video end to end (DaVinci route), then records 4 main + 8 Raw. Not fixed yet: n8n errors don't show on the video (Riley chat only); n8n story times saved as UTC (HQ shows them as written); 3 story writers can pick the same photo; OpusClip posts never move Scheduled → Published (no link, no stats); stats are typed by hand; Sienna's "best videos" mixes Shorts; no weekly content results card; ideas backlog cleared 2026-12-06 (62 older test-run ideas archived, 12 from Dec 6 kept; list of the 62 in rules/decisions-log.md); 27 old Nov X/LinkedIn rows still "Scheduled" (never posted, untouched).
3. Content steps left: repurposing pack in Alex's voice (X, LinkedIn, Reddit, blog/newsletter); proof of posting (Published/Failed + URL; 17 old "Scheduled" items unconfirmed); real thumbnails + Gamma docs on approval; folder → Frame.io auto upload.
4. HQ left: walk through HQ together and start daily use; test the portal at hq.dulcy.io/portal, then switch portal.dulcy.io from Softr; HQ-safe campaign buttons; then switch Slack reports/decisions off. (Sales, Content and portal screens built 2026-11-26/27; calendars done 2026-11-27.)
4b. Automation clean-up: batch 1 (60% task maker, LinkedIn, unused Make, stubs) on Alex's yes; batch 2 (old lead-list/campaign n8n pipeline) once HQ Campaigns is in daily use.
5. Riley known issues: content webhooks without auth, duplicate teleprompter workflow, ~100 n8n webhooks without auth, keys in n8n/Airtable scripts.
6. Friday 2026-11-27: compare the GPT vs Claude creator watch, then switch the GPT task off. Saturday: first account-health check.
- Open with Alex: Lead Flo LinkedIn password + 2FA change (found in old SOPs); copy of the 32 deleted Dulcy campaigns if he has it; Outbound Funnel Math re-record (with GPT, then Sienna).


## Daily Run page (built 2026-11-25)
- Project Management interface → **Daily Run** (page pag4oy80YbYDAOj4C, custom element blk5lFNbkRRBFd7gF; Riley can rebuild from `airtable/custom-elements/daily-run/README.md`).
- Step 1: pick a pile (Replies · Campaigns · Fixes · Money · Other) or "Do them all"; one card at a time; Approve / Reject / Skip (keys A/R/S); progress bar. Approve = same as ✅ in Slack (Status Approved; Echo replies also press Approve Draft on the Emails row so the engine sends once).
- Step 2: "Start my day": Tasks table one at a time (overdue → due today → in progress, then priority); Start (timer) / Pause / Complete / Skip. Modelled on James Higgins's "Single Action" feed (call 2026-10-22).

## Dulcy HQ: our own app (Alex, 2026-11-25, vision; start in the background, keep it simple)
One private place instead of many Airtable interfaces, Slack DMs, bots and tools. Airtable stays the database behind it.
1. **Today:** decisions to swipe (per person: Alex, Josh…), to-do list ranked Eisenhower-style (urgent/important; stale "done" tasks cleared), Ada's brief, talk to Ada (and any agent) with chat history, agent reports.
2. **Clients:** one screen with every client's results (email now; LinkedIn, AI caller, direct mail later), health, notes for today. Replaces Clients & LTV (wrong: shows 3 active), Email Campaigns, inbox/domain/warm-up/placement dashboards.
3. **Work areas:** Campaigns, one Inbox (replaces 6+ reply pages), Sales (contracts, agreements: same flow, better screens), Content (OpusClip etc.).
4. **People + permissions:** Josh sees only his part (no keys, no money). Later: the client portal in the same app (send.dulcy.io is EmailBison's white-label, separate login: check later).
- Clean-up alongside: old/redundant n8n, Make and Airtable automations; unused pages (Client Offers, Internal Lead Requests…).

## Project ideas (Alex, 2026-11-25, later)
- **Own CRM** (move off Close?): not needed now; James built his in Lovable + Railway.
- **Client portal, vibe-coded**: the free portal plan was taken away and now costs money; rebuild it ourselves (Lovable/Softr-free stack TBD).

## Next up (Alex, 2026-11-25)
1. Switch on and check Atlas, Cole (needs FATHOM_API_KEY) and Sienna (morning list in `reports/morning-2026-11-25.md`).
2. Then, in the terminal together: **campaign creation**, **inbox management** (Echo AI replier improvements, pinned earlier), and the **Content Center**.

## Now (2026-11-24)
- **End-to-end done from the Airtable pages** on "[Dulcy Free Campaigns] new end to end testttt" (pet e-com): Generate filters → first 100 → Expand (2,011 companies, 1,957 usable) → contacts (1,518) → Verify (1,127 Good: 850 direct + 277 generic) → Skip enrichment → QA Passed (Ready) → spintax (n8n) → Build Campaign → EmailBison drafts **654** (Generic, 277) and **655** (Direct, 850), 1 inbox each, **not launched**. Launch/Pause was tested on 2026-11-23 (campaign 653).
- **Alex decides:** launch or delete drafts 654/655 (they carry sample copy).
- **Built today (engine):** Generate filters for every niche (500-company pull, labels only at 60%+, sub-industry alone, soft 3,000-lead goal, auto-widen size first); business model + example sites only when they fit; Expand switches to MAX_COVERAGE when BALANCED runs out; live line-by-line progress (Expand, Contacts, Verify); Lead List Stage follows the steps; contacts = DiscoLike Contacts Run only; ALL CAPS company names fixed at build; Build stops on empty copy variables; QA still needs the copy (Alex's correction).
- **Server (2026-11-24):** updates installed + reboot, disk 74.5% (n8n keeps 7 days of runs now), keys for phone + PC (via GitHub keys).
- **Next / open:** 1) Real search-depth check in Generate filters: built 2026-11-24. 2) Fallbacks: already built 2026-11-21 (each variable's FALLBACK section in the enrichment prompt; the engine fills blanks/Not Found); enrichment now reports found vs fallback per variable. 3) Auto-tidy finished lists (keeps the engine DB small). 4) Switch the main pages to the engine versions. 5) Bounce check live (needs the server setting names). 6) n8n memory cap 6144 → 3072 and Hetzner backups (Alex, optional). 7) Old n8n lead tables (~3 GB, used until 2026-11-21): keep 2-4 weeks, then export and remove; maybe import the ~300k old email checks into the engine.
- **PINNED (Alex 2026-11-25): Echo AI replier improvements — come back after the account health loop + activity log are done.**
- **Echo LIVE (2026-11-24 evening):** drafts every 10 min onto the Emails rows (Reply Queue) + Slack (channel C0B581HNSMR); one engine sender for all clients (REPLY_SENDER=on); old n8n replier (6 workflows) switched off by Alex; 249 old OpenAI drafts cleared (State Skipped). First run: 8 drafts (3 ready to approve, 5 need Alex's input).
  - **Follow-ups built (2026-11-24):** Echo drafts due follow-ups (Slack ✅ / Approve). To switch on: FIX=followup-arm-off in n8n, then SEAN_FOLLOWUPS=on in the server .env, deploy.
  - Next: add Human Action / Custom Reply / Echo fields to the Reply Queue page; Calendly selectable in the calendar button (service already supports it; needs a Calendly OAuth app); GoHighLevel + HubSpot providers in services/dulcy-calendar (code on branch calendar-import); Google OAuth app out of test mode.
- **Backlog from Alex (2026-11-24), in his words, to plan with the agents:**
  - Agents (Riley, Atlas, Echo…) as real triggered agents, not just skills: Decisions loop (Slack ✅/❌ + Airtable log) first.
  - n8n audit: list every workflow, what is active, what moves to the engine; tag each "engine", "n8n only" or "n8n + engine".
  - Analytics: daily 3 AM stats sync is fine; check it. Inbox placement tests often fail: check. Bounce counts in Airtable are too low vs EmailBison: investigate. Verifier breakdown stats (share of replies by MillionVerifier / LeadMagic / DiscoLike): check whether still active.
  - Google Sheet shared with the client at approval: set to Commenter automatically.
  - Store city, state, zip, country and full address on every lead (for LinkedIn, direct mail and callers later).
  - Project management table: agents create/update tasks as they work, with the agent (Claude) as owner and status moving with the workflow.
  - HeyReach: test once Alex reactivates it.
  - Content center (Sienna): plan with Alex.
  - LeadMagic slow bulk (19 rows/min): support says bulk jobs have their own queue limits and the priority call does nothing; they ask Alex to message them in-app (signed in) quoting ticket T-1619. Engine option: run single Email Finder calls in parallel (300/min limit) instead of bulk.
- **To do later:** header auth on the n8n sync-bison-senders webhook; EmailGuard + claims-vs-proof are not automatic launch checks yet; missing company names should be filled from the company list automatically.

## Done
- Repo is the memory: CLAUDE.md, rules/RULES.md, rules/decisions-log.md, five skills, SOPs, client index, channel evidence, pricing.
- 15 n8n workflow snapshots (local, not verified live) with plain-English maps.
- Build-error playbook from the 10 recent alerts: `rules/build-error-playbook.md`.
- One "dulcy-os" account skill proposed to Alex (needs his save click).
- Live n8n export: all 158 workflows, cleaned: `automations/n8n-live-2026-11-17/` (replaces the old snapshots).
- Airtable: schema of 53 tables, 50 interface pages, the 4 custom screens' code, and all 51 automations with scripts: `airtable/`.
- Make.com: all 79 scenarios (28 on) in `automations/make-2026-11-17/`. 2 errors in 30 days. The sales process (Calendly → Close → Airtable → Slack) runs in Make.
- Found: Lead List "stage 01/02" = `Company and Contact Review - Adaptive Refinement` + `Company Expansion Worker`. The lock sub-workflow `JXPiiC2XLCvxCRqzEKk_0` = `[Campaign Center] Coordinate Replenishment Cycles`.

## Still missing from ChatGPT / Alex
- Josh's inbox process (how he works replies day to day)
- Reply Agent settings values (schema and code are saved; the settings records were not read)
- Client goals and approved price ranges: see each file in `clients/` (many still UNKNOWN)

## URGENT (found 2026-11-17 while building client files; Alex decides)
- Lead Flo asked in Slack today to cancel effective today and refund $375 plus the last payment. Not answered.
- Bounce over 4% on campaigns still marked Active: Dulcy (2), Twenty West Internal (6 of 8), MJJ (3 of 4), Marketing Cartel (all 5). The rule is to pause and investigate. Atlas checks live EmailBison first: the Airtable status may be stale.
- Marketing Cartel Email 1 P.S. lines may contain unverified proof claims ("doubled enrollments", rehab admissions). Check whether they're live.
- Scroll Stop GDPR erasure request (2026-11-17), plus the appointment-audit list they requested.
- Human Marketing: an SMS "stop calling" reply; confirm suppression.
- Lead Flo Event Rental campaign targets all of the USA; the client wants Southern California only.

## To verify / Alex decides
- Make Booked Meeting: Calendly lead source can arrive in quotes (`"Google"`) and break the Airtable step; the scenario stopped on 2026-11-12. Fix = clean the value. Also: answers are read by position (fragile).
- Make: failed runs are not kept for retry (incomplete executions off on all 28 active). Fix = turn on for the sales scenarios.
- Make reply webhook queue 650/667 full, its scenario off. One of 34 EmailBison client workspaces probably still sends replies to Make. Check each workspace's webhooks.
- Webhooks: checked 2026-11-17. ~100 of 106 webhook workflows have no auth (only 4 use header auth, 2 check a secret in code). Lead List 03-06, Inbox Manager and Reply Agent intakes are open to anyone with the URL. Fix = add header auth. Alex decides.
- Hardcoded keys still live: 13 n8n workflows plus 6 Airtable scripts have API keys typed in (EmailBison, HeyReach, Synthflow, Fanbasis and others). Fix = move them to credentials or secrets and rotate. Alex decides. List: `automations/n8n-live-2026-11-17/README.md` and `airtable/automations/INDEX.md`.
- Where the over-4% bounce auto-pause runs: not found in Airtable automations or by search in n8n. UNKNOWN.
- All 158 n8n workflows show active and updated 16:30-16:44 UTC today. UNKNOWN what changed.

## Parked (low priority)
- EmailGuard in the Claude desktop app: config is in place, but the `emailguard-mcp` program is not installed on Alex's Mac. The install steps are on app.emailguard.io/integrations/emailguard-mcp (login needed). Not needed for cloud sessions; EmailGuard already works there. Parked 2026-11-17.

## Agent build (one at a time, Alex approves each)
- [x] All 13 built 2026-11-17: Ada (main session) + 12 sub-agents in `.claude/agents/`, skills in `skills/`.
- [x] Closers.io library fully read (198 lessons) → Cole (+ Pixel ads, Harper hiring, Ledger finance pointers). Echo has Dulcy reply history (6 months), creator methods and Drive SOPs. Pixel/Lex/Ledger/Harper expanded from Alex's zip.
- [ ] Still UNKNOWN: Josh's daily routine and approvals (Echo), Reddit format, the 7FSA course beyond 5 docs (Cole).
- [x] Reply conflicts answered by Alex 2026-11-17 (see RULES). Still open: mock-call interviews yes/no (Harper).
- [ ] Alex reviews each agent and corrects it.

## ▶ Pick up here (engine, 2026-11-20 night)
**Live on the engine:** Airtable buttons (Generate filters, sample, expand, refit, find contacts, verify, Build Campaign). Proven live on Med Spas: full list + Generic/Direct drafts 651/652 (not launched). Generate filters live test running on `recHKbyinpOdWgjW9` ([Dulcy] B2B Marketing Agencies, 1-50 Empl, USA (Engine)); next: 100-company sample, then stop for Alex's review.
**Next builds, in order:** DiscoGen deep review + ContraGen (rule: below the people-per-company target, not only empty companies), LeadMagic fallback (needs `LEADMAGIC_API_KEY` in the server .env), enrichment, automated QA.
**Alex:** delete the unused "ContraGen" option in Lead Lists > Contact Source (Airtable tools can't remove options).
**Riley (handed off 2026-11-20, Alex OK):** (1) paste the n8n filter-step fix, `automations/n8n-patches/filtergen-client-fields.md` (stops the whole client record, incl. API key fields, going to OpenAI); Riley's tools are read-only, so whoever opens the n8n editor pastes it; (2) the one-off spintax failure at line 72 (execution 1405070).

## Earlier (engine, 2026-11-18 afternoon)
**Step 3 (campaign build) is PROVEN LIVE.** Job 12 built test campaign **649** ("ENGINE TEST 2 - do not launch - Manufacturing Direct", Dulcy workspace 2): 3 emails (2 days apart, follow-ups threaded), 226 leads uploaded, 52 added, 174 skipped by EmailBison (already in sequence in other Dulcy campaigns; the engine never forces parallel sending), 2 senders attached and connected, draft, not launched. Checked directly in EmailBison.
Earlier test campaign 648 had landed in client workspace 80 (Brilliant Jewelers) before the per-call workspace switch existed. Cleaned up with Alex's OK (226 test leads, 1 variable, campaign queued for deletion; lead list 776 removed by hand).
Campaign 649 stays as a draft unless Alex wants it deleted.
Still open: rotate the MillionVerifier key (pasted in chat 2026-11-18). Delete lead list 776 in workspace 80 by hand if not done.
**WHOLE PIPELINE PROVEN LIVE (2026-11-20):** companies → contacts → verify → campaign. Campaign 650 (Dulcy workspace) built with 951 verified leads + 10 Dulcy CI senders, draft, waiting for Alex to review and launch. Next to build: ContraGen fallback for companies with no contacts (76% had none), Airtable buttons + write-back (so runs start from Airtable, not the server command line), bounce check report-only run.
**Lead lists company stage PROVEN LIVE (2026-11-18):** sample → expand → refit on the Dulcy Manufacturing plan (recSampleTest0001): 1,067 companies, Tier 1 97 / Tier 2 964 / Cut 6 (99% usable), one batch, sheet https://docs.google.com/spreadsheets/d/19Yw3MgY6CBLzYZxRzW2_HlJf4TWymO7PdN_M-2Z_p1A. Fit = ONE AI call per list (OpenAI gpt-5.6-luna) → list profile → code checks every company. Next: 4,000 run (Alex's ladder 100 → 1k → 4k → 10k), then the contacts stage.
Earlier: **Lead lists step 5a (company sample) PROVEN LIVE** (job 15): Dulcy Manufacturing plan, 100 companies, 94% usable, Passed (old: 98.3%). 6 dropped with reasons. Next: 5b expand companies (batches with DiscoLike's rolling exclusion list) → needs Google Sheets WRITE access (or keep lists in the engine DB), then contacts.
Other options: bounce check report-only run (`cli.js bounce dulcy`, needs `EMAILBISON_TEAM_DULCY=2` in the server .env), the DiscoLike company stage (needs a DiscoLike key on the server), or Airtable wiring and write-back (needs an Airtable token).

**Built overnight 2026-11-18 (code + tests only, nothing live; 72/72 tests):**
- Step 4 **top-up** (`campaign.topup`): Alex's KPI rule first (interested 15%+ of replies; bounce/reply/progress are watch flags), connected senders, count vs Airtable, same upload checks as the build, added vs skipped measured once the total settles.
- **Bounce check** (`bounce.check`): pause over 4% at 35%+ progress, watch over 2.5%, re-checked every run, pause confirmed, Slack summary. Report-only until `LIVE_STAGES` includes `bounce.check`; optional timer `BOUNCE_CHECK_EVERY_MIN`.
- Step 5 groundwork, **fit check as code** (`engine/src/leadlist/fit.ts`): drops only obvious bad fits with a reason (exclusion lists, excluded words/industries, known size/country outside range, directories/marketplaces/staffing/etc. unless targeted, residential vs commercial-only), keeps maybes, sample gate Passed ≥80% / Needs Review ≥70%, contact-country exclusion by the person's country.
- **Next to build:** the company sample → expand stage on DiscoLike using this fit check (needs the DiscoLike API calls from the old workflow and a DiscoLike key on the server), then contacts, enrichment, QA. Then wire Airtable buttons and write-back (needs an Airtable token).

## Main project (Alex, 2026-11-17): reliable lead engine
Goal: scrape leads → build lead lists → create campaigns, without daily errors. Built as a small app on the Hetzner server (subdomain), with Airtable as the screen. Move the Lead List Center and Campaign Center core out of n8n one stage at a time. `dulcy-lead-worker` is reference only.
- **Plan approved 2026-11-18** (`engine/PLAN.md`); all 7 decisions answered. Step 1 (skeleton, dry-run) **done 2026-11-18**: `engine/`, 11/11 tests pass. **Deployed 2026-11-18** on the Hetzner server (`/opt/dulcy-os`, read-only GitHub deploy key "hetzner"), health OK, dry-run on, `127.0.0.1:8090`. **Live at https://engine.dulcy.io** (Coolify Traefik, HTTPS; unsigned requests get 401). Server note: disk 81% full (~7 GB free), restart pending (not done, would interrupt n8n). Step 2a **Verify stage built 2026-11-18** (shadow mode, 26/26 tests): same MillionVerifier rules as old 03, upload once per list, automatic status checks, strict results, nothing written to Airtable yet. Sheet reader built (read-only service account, domain-wide delegation as scale@dulcy.io; 34/34 tests). MillionVerifier key + 100k caps are on the server. Google service account set up 2026-11-18 (org policy override for key creation on project dulcy-engine only; domain-wide delegation, Sheets read-only). **Side-by-side test 1 PASSED 2026-11-18**: UK SMEs `rec57bNGAIVQJDwPD` matched the old workflow exactly (327 good / 218 risky / 59 bad / 43 final direct / 284 final generic, 604 emails). **Test 2 PASSED on the final lists 2026-11-18**: Jonathan New England `rec7kI6F11bEHwBvC` (6,074 emails) matched good 3,185 / bad 1,032 / final direct 1,925 / final generic 1,260 exactly. One known, deliberate difference: 2 emails with an identity conflict (one email shared by two people, or one person with two emails) are held for review by the engine instead of being verified; the old workflow verified them and they came back Risky (risky 1,857 old vs 1,855 engine). Neither reached the final lists either way. **Step 2 (Verify) is proven in shadow mode.** **Step 3 (campaign build) code done 2026-11-18** (`campaign.build`, 51/51 tests with fake EmailBison): find-or-create with name reconcile, import checks until Processed with exact counts, lead count vs Airtable before creating, sender cap + exact match, never launches. Alex approved ONE live test build in Dulcy's workspace (2026-11-18): `engine/deploy/tests/engine-test-build.json` (340 leads, never launched). Steps: add `EMAILBISON_KEY_DULCY`, dry-run, then `LIVE_STAGES=campaign.build`, live run. UNKNOWN to confirm live: the campaign and lead-list list endpoints (`GET /api/campaigns`, `GET /api/lead-lists`) used for name lookups. Lists: UK SMEs `rec57bNGAIVQJDwPD` (old: 327 good / 218 risky / 59 bad) and Jonathan New England `rec7kI6F11bEHwBvC` (old: 3,185 / 1,857 / 1,032). Then write-back.

## Next work, in order (Alex decides)
1. Finish the foundation as the missing items arrive.
2. Top Up fix: reconcile-one-import action, then move CSV prep out of n8n.
3. Logging of full response bodies on EmailBison/HeyReach calls.
4. Build the 60%-alert "next campaign" flow (review brief -> Scout/Scribe -> managed Airtable stages -> stop for Alex's approval).
5. Move heavy Airtable script logic into small server code.

## Server disk (2026-12-10, 92% full)
- Cause: n8n's Postgres volume is 16 GB. 8.8 GB is n8n run history (kept 11 months: pruning was never on; set EXECUTIONS_DATA_PRUNE=true + MAX_AGE=168 in Coolify compose 2026-12-10, n8n restarted). Next: once old runs are gone, VACUUM FULL execution_data to return the space.
- About 5 GB more in the same database: schemas `two_copy_local` and `original_batch_api` from the OLD n8n Lead List Center / top-up pipeline (the engine replaced it). Still used by switched-on old n8n workflows (e.g. "[Lead List Center] Prepare Saved Contact Decision Revision", "Lead List Center — Contact Processor", "Top-up existing EmailBison campaign"). Do not drop until those workflows are confirmed unused and archived (Alex's OK).
- Done: 19 unused anonymous Docker volumes removed (2.6 GB); deploy script now clears all build cache.
