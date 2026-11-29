# New-client onboarding map: signed client → first campaign live

Read-only mapping, 2026-11-29. Nothing was changed: no n8n edits, no Airtable writes, no purchases, no commits.
Sources: n8n (all 132 workflows listed and searched, 8 read in full), Make team 629049 (list only), Airtable automation exports (`airtable/automations/`), `airtable/SCHEMA.md`, `engine/src`, `hq/web/src`, `rules/RULES.md`, Atlas skill, SOPs 146 / 038 / 109 / 110.

## Summary

- **Today onboarding is 6 n8n workflows, 4 Airtable automations and a lot of manual work.** Signing (3 paths) → `[2.2 POSTCALL] Onboarding Pt1` (EmailBison + EmailGuard workspaces, Slack channel, Airtable client record, 14 client tasks, Xero, 2 client emails) → `Fanbasis Transaction Successful` (payment) → onboarding form → `[2.3 POSTCALL] Onboarding Form Complete` → domain purchase (`Instant Client Domain Purchasing v4`, needs Alex's ✅) → 14-day warm-up → first campaign.
- **"[2.2 POSTCALL] Onboarding Pt2 Payment Received" / "tasks - purchase domains" was not found.** Not among the 132 n8n workflows (by name or node name), not in Make, not in the repo exports. UNKNOWN: archived, renamed, or in another n8n project. The other agent's diagnosis of "Invalid input for 'Client'" should confirm the workflow ID.
- **The engine and HQ already do about a third of it:** contract drafts (HQ), the "Start onboarding" flag on Sales, the buy → quote → ✅ purchase path (HQ Deliverability), the inbox ramp (`atlas.ramp`), the AI reply settings draft (`atlas.replier_draft`), portal logins, and the first campaign plan (`campaign.pipeline` "new:" trigger).
- **The missing piece is one onboarding owner.** Nothing ties the steps together, checks they all happened, or tells Alex what is still open. Atlas can take that role first, without buying or sending anything.
- **Problems found (read-only):**
  1. 2.3 never ticks `Onboarding_form_submitted`. The "Update record" node and both RevReply nodes are not connected to anything. The "prep 90 day calendar" task node is not connected either.
  2. Pt1 has 3 unconnected nodes: "create emailguard api1", "client task - create make.com" and "task - create linkedin mger".
  3. Pt1 has no duplicate guard, and 3 signing workflows can call `/webhook/startonboarding`. A second call would create a second EmailBison workspace, Slack channel and client record.
  4. Pt1 sends 2 emails to the client through Close (status "outbox") with no approval.
  5. The domain-renewal task probably never fires. Pt1 sends the Airtable record ID, but the renewal workflow filters on the EmailBison number `{ID}`. UNKNOWN: I did not check executions.
  6. The purchase checkout uses one hard-coded Cheap Inboxes `integration_id` for every client. UNKNOWN: which EmailBison workspace new inboxes land in.
  7. The Onboarding Form automation sets every mailbox password to a fixed, predictable pattern (redacted here). That is predictable, and the passwords are also copied in plain text to Workspace IDs → Logins.
  8. The `campaign.pipeline` "new:" trigger starts a plan for any Active + Paying client with no campaign. It does not wait for the form, the inboxes or the warm-up.
- **Plan:**
  - **Phase 1 (M, about 2-3 days of build):** Atlas posts ONE onboarding card per new client. It holds the setup checklist, what is missing from the client, and the full purchase order with a real Cheap Inboxes quote (a quote is free).
  - **Phase 2 (M-L):** on ✅ the engine runs the safe steps: the purchase for that exact quote, tasks, ramp limits, warm-up date and the replier draft.
  - **Phase 3 (L):** the engine takes over Pt1 and 2.3, and those workflows are turned off after 2 clean shadow runs.

## The flow today (in order)

```
Contract signed (Dulcy Sign / SignWell)  ──►  /webhook/startonboarding  ──►  [2.2 POSTCALL] Onboarding Pt1
Fanbasis payment  ──►  Fanbasis Transaction Successful  (ticks Initial Payment Received)
Client fills Airtable Onboarding form  ──►  Airtable "Onboarding Form" automation  ──►  [2.3 POSTCALL] Onboarding Form Complete
Domain Purchase Request (Airtable/HQ)  ──►  Generate Domain IDeas  ──►  n8n v4 quote  ──►  Alex ✅ Approve Purchase  ──►  n8n v4 checkout (charges card)
Warm-up 14 days (manual checks)  ──►  atlas.ramp limits  ──►  campaign.pipeline plan → approvals → campaign.launch
```

## Step table

Legend for "Can Atlas do it?": **Yes now** = the engine or HQ already does it. **Yes after build S/M/L** = small (under 1 day), medium (1-3 days), large (over 3 days). **No** = needs Alex.

| # | Step | Today (who / workflow / node) | Systems | Can Atlas do it? | Approval needed | Risks / notes |
|---|---|---|---|---|---|---|
| 0 | Contract drafted and sent | HQ "Draft contract" writes one Airtable Contracts row → Dulcy Sign draft. Alex approves and issues it. Old path: Airtable "New Client Intake" automation → n8n `Dulcy - SignWell Airtable Agreements` | HQ, Airtable Contracts / New Client Intake, Dulcy Sign, SignWell, Close | Yes now (draft only) | Alex sends (client-facing) | 3 signing paths still live (Dulcy Sign + 2 SignWell). The audit says merge them to 1 |
| 1 | Signed → Slack + Close + start onboarding | n8n `Dulcy Sign — Slack, Close and Verified Onboarding` (z3xaHn…): verifies the event, posts to #contract-events, sets Close to Contract Sent, POSTs `/webhook/startonboarding`. SignWell path: `Dulcy - SignWell Contract Events` (CJfFbr…) saves the signed PDF and calls the same webhook | n8n, Dulcy Sign, SignWell, Slack, Close, Airtable Contracts | Yes after build S (the engine can read the Contracts row / Dulcy Sign status and start its own onboarding record) | None (internal) | Each path can trigger Pt1. Pt1 has no "already onboarded" check |
| 2 | Close: deal moved, Slack "Contract signed" | Pt1: Find leads → Slack #contract-events → Update opportunity (stat_cFdp…) | Close, Slack | Yes after build S | None (internal) | Opportunity pick logic is in a long inline expression |
| 3 | Emails to client: "agreement completed" + "portal invite" | Pt1: 2 Close email activities (templates tmpl_dxPb…, tmpl_TeZc…), sender scale@dulcy.io, status `outbox` = sent at once | Close | Yes after build S (draft both on the card) | **Alex ✅** (client-facing) | Sent automatically today with no approval. Under Atlas they go on the onboarding card. Portal invite target (Softr or portal.dulcy.io) is UNKNOWN |
| 4 | Private Slack channel + invites | Pt1: create `<company>-dulcy` (private), invite 6 team members, Slack Connect invite to the client email | Slack | Yes after build M (needs Slack channel-create + inviteShared scopes on the engine's Slack app; UNKNOWN if it has them) | Client invite = client-facing → on the ✅ card | SOP 109: Slack is the only client channel |
| 5 | EmailBison workspace + API token + members | Pt1: create workspace (send.dulcy.io), create API token "Dulcy OS", invite Josh (editor), invite client (role client) | EmailBison | Yes after build M | Client invite → on the ✅ card. Workspace creation is internal | RULES 11-18: Alex does not want new workspace keys made by agents. Pt1 already makes one per client, so confirm with Alex. The token lands in Workspace IDs → EmailBison API (agents never read it) |
| 6 | EmailBison webhooks (9) | Pt1: email added, disconnected, interested, replied, untracked, manual sent, campaign fails, warm-up, bounced → n8n URLs | EmailBison, n8n | Yes after build S (`hooks connect` already wires EmailBison for existing workspaces) | None | These feed the Inbox, so without them replies are lost (RULES 11-28 "no lost conversations"). `inbox.reconcile` is the backup |
| 7 | EmailGuard workspace | Pt1: create EmailGuard workspace. Its API-token node is not connected | EmailGuard | Yes after build S | None | The domains get added to EmailGuard later in step 15 anyway |
| 8 | Airtable client record | Pt1: create Workspace IDs row (Name, EmailBison ID, Status Active, EmailBison API, Slack Channel, channel checkboxes) + link Client | Airtable Workspace IDs | Yes after build S | None (internal; record creation goes through the engine, not raw field edits by agents) | Pt1 sets Status Active at once. Client Type (Paying) is set by whom? UNKNOWN. That decides when `campaign.pipeline` sees the client as "new" |
| 9 | Xero contact + P/L sheet row | Pt1: Xero create contact → Google Sheet "Email to ID" row | Xero, Google Sheets | Yes after build S (Ledger owns it) | None (internal books) | Fanbasis creates a second Xero contact when the sheet lookup misses |
| 10 | Internal + client tasks and starter docs | Pt1: Tasks "Set Up Private IP Workspace" (assignee rec0uiat…). 14 Client Tasks (invite team, sign up for portal, partnership course, onboarding form, book 3 onboarding calls, resources, LinkedIn, landing page, pre-call VSL, reminder items, CRM access, calendar, sales script, sales tracker). 5 Documents (template links) | Airtable Tasks, Client Tasks, Documents | Yes after build S | Client Tasks show in the portal, so they are client-facing. The list itself is standard, so one ✅ on the card covers it | The task text mentions Make.com and Motion (old SOP). Ask Alex which tasks stay |
| 11 | Domain renewal reminder | Pt1 → `/webhook/domainexpire` → `Domain Expire Renewal PM Task` waits 330 days → creates "Purchase New Domains" task | n8n, Airtable Tasks | Yes after build S (Cheap Inboxes read gives purchase dates; renewal = yearly anniversary, RULES 11-28) | None (a reminder). The renewal purchase itself needs ✅ | Likely broken: Pt1 sends a rec ID, the filter matches numeric `{ID}`. 330-day n8n waits are fragile |
| 12 | Extra channels: LinkedIn, Direct Mail, AI caller | Pt1 Switch: LinkedIn → HeyReach workspace, invites, API key, 2 webhooks, Airtable IDs, task. Direct Mail → task. AI Employee → Synthflow outbound + inbound assistants + task | HeyReach, Synthflow, Airtable | No for now. Only cold email works (CLAUDE.md); LinkedIn, mail and the AI caller need fixes or a decision | Alex decides per client | Keep in n8n until those channels are fixed |
| 13 | Payment received | n8n `Fanbasis Transaction Successful` (bDwVoN…): Slack, fee, Xero contact + bank transaction, Sheet, Client Invoices row, tick Initial Payment Received. `Fanbasis Payment Failed` handles failures | Fanbasis, Xero, Airtable, Slack, Sheets | Partly now. HQ Sales reads paid / not paid (Airtable + Xero). Booking money stays in n8n | None (internal books) | Matches the client by name or email domain. Repeat-payer bug is open (Riley card recnLiGmjkQHTXQHK). API key sits in node headers (Alex declined rotation 11-28) |
| 14 | ? "[2.2 POSTCALL] Onboarding Pt2 Payment Received" → "tasks - purchase domains" | **Not found** in n8n or Make (see Summary). Its error "Invalid input for 'Client'" is being diagnosed by another agent | UNKNOWN | — | — | Probably creates a "purchase domains" task linked to the client. The error suggests a bad Client link value (e.g. a name or empty value instead of `[recId]`). UNKNOWN until the ID is known |
| 15 | Onboarding form | Client fills the Airtable form (Onboarding table). Reminders every 3 days are manual (SOP 146). Airtable automation "Onboarding Form": 50 suggested domains from the website, email pattern + password, POST all fields to n8n 2.3. "Softr x Airtable Link" links Onboarding ↔ Workspace | Airtable, portal | Yes after build S: Atlas tracks it and drafts reminders. The portal already lets the client edit answers | Reminders are client-facing → ✅ each (or a standing OK from Alex) | Password = a fixed pattern (redacted) (predictable). The form holds LinkedIn password and 2FA fields, which agents must never read |
| 16 | Form complete → internal tasks, prompts | n8n `[2.3 POSTCALL] Onboarding Form Complete` (46dGpr…): Slack, tasks (Inbox Manager, Offer, pre-call email sequence, "Create Offer Validation Campaigns" due +14 d), Claude writes an "Inbox Manager Prompt" doc, AI Employee branch updates Synthflow | Airtable, Slack, Anthropic, Synthflow | Yes after build S. The replier draft (step 20) replaces the RevReply / "Inbox Manager Prompt" part | None | `Onboarding_form_submitted` is never ticked (unconnected node). HQ works around it by counting the linked Onboarding record. RevReply is legacy (replier now lives in Airtable, RULES 11-24) |
| 17 | Client info: exclusions, calendar, assets | Manual: ask for the client's current customers (domain exclusion), pin the calendar in Slack, collect case studies / FAQs / profile photo (SOP 146). n8n `Refresh Client Domain Exclusions` reads the onboarding "do not contact" sheet | Slack, Airtable, DiscoLike | Yes after build S. Atlas lists what is missing on the card and in the client's Slack draft. Exclusion refresh is "should move to engine" (S) | Asking the client = client-facing → on the ✅ card | Calendar sharing is required so Echo can book (RULES) |
| 18 | Buy domains + inboxes | HQ Deliverability → Buy (or the Airtable screen) → Domain Purchase Request "Draft" → Quote ("Generate Domains" → Airtable "Generate Domain IDeas" → n8n v4 searches Cheap Inboxes, saves quote, "Ready for Approval") → **Alex ticks Approve Purchase** → n8n checkout in batches of 10-20 (charges card) → Domains + Email Accounts rows, EmailGuard add + blacklist check, Logins text | HQ, Airtable DPR / Domains / Email Accounts / Workspace IDs, n8n, Cheap Inboxes, EmailGuard | Yes now for create + quote (HQ Buy). Atlas can fill the request from the plan and onboarding (S) | **Alex ✅ for that exact quote total** (RULES: buying always needs ✅) | Needs Onboarding Full Name, ci_password, Suggested Domains, profile photo, pattern; it fails without them. Quote is valid 24 h. 2 inboxes per domain. Cost: $9.99/domain, $2.50/inbox/month. Package size per client = UNKNOWN (ask Alex) |
| 19 | Inboxes into the client's EmailBison workspace + warm-up | Cheap Inboxes pushes the mailboxes to the sequencer through the hard-coded `integration_id` (UNKNOWN which workspace). n8n `[Email Accounts] Track new email accounts`, `14 Day Warmup Period Ended - Notification`, `[Campaign Center] Sync EmailBison Sender Accounts` | Cheap Inboxes, EmailBison, Airtable | Yes after build S: Atlas checks the inboxes appear in the right workspace and sets the warm-up end date (= connect date + 14) | None (checks) | If the integration points to one fixed workspace, a new client's inboxes land in the wrong place. Confirm before Phase 2 |
| 20 | AI reply settings | Engine `atlas.replier_draft` (fires on the "new:" client trigger or HQ button): default template + onboarding answers + client file → one Decision card → `atlas.replier_apply` | Engine, Airtable Reply Agent Settings, HQ | **Yes now** | **Alex ✅** (RULES 11-28). Atlas never turns on automatic sending | Fires when the client is Active + Paying with no campaign, even if the form is not in yet. The draft is then thin |
| 21 | Inbox ramp | Engine `atlas.ramp` daily: 5 cold / 10 warm-up → 10/20 → 15/30 (RULES 11-27) | Engine, EmailBison, HQ | **Yes now** (proposes; Alex applies in HQ) | Alex applies | — |
| 22 | Portal access | portal.dulcy.io sign-up → owner links it in HQ → Users (or "Send setup link") | HQ, Airtable Portal Users | Yes now (owner presses link). Atlas can flag "client not linked yet" (S) | Sending the link = client-facing (Alex copies and sends) | — |
| 23 | Onboarding / kickoff call | Manual: book the first 3 calls, walk the client through Slack, portal, domains, roadmap (SOP 146/109). Cole has call prep | Calendly, Fathom, Slack | Yes after build S: Atlas prepares the call brief (onboarding answers + plan + what is missing) | Alex runs the call | — |
| 24 | "No silent days" updates in Slack | Manual daily updates Day 0-14 (SOP 110: accounts bought, warm-up day X/14, research, thesis) | Slack | Yes after build M: Atlas drafts the daily update | Client-facing → ✅ (or a standing rule from Alex) | — |
| 25 | Offer + client file | Scribe (offers, Forge folded in) from onboarding answers. Client file in `clients/` | Repo, Airtable | Yes now (Scribe drafts; Atlas picks) | Offer ✅ on approval 1 | Never reuse another client's facts |
| 26 | First campaign plan → list → copy | Engine `campaign.pipeline` "new:" trigger → `atlas.plan` → approval 1 (plan + ICP + 100 sample) → ladder → Scribe copy → approval 2 → client review in portal | Engine, Airtable Campaign / Lead List Center, DiscoLike, MillionVerifier | **Yes now** | Approval 1 + approval 2 (Alex), then the client's review | Starts before the inboxes exist. The list build can run during warm-up, which is fine, but the plan should say the launch date = warm-up end |
| 27 | Launch | Engine `campaign.launch` once every launch check in `engine/PLAN.md` passes (RULES exception 11-18) | Engine, EmailBison | **Yes now** | Covered by the launch-check exception | Needs warmed inboxes connected to the campaign (`campaign.senders`) |

## Phased plan

### Phase 1: Atlas prepares everything, ONE onboarding card (size M, about 2-3 days)

Nothing is bought or sent in this phase. Atlas only reads, quotes and drafts.

1. **New engine stage `atlas.onboard_prepare`** (M). It starts when a Contracts row is Completed, or when a client is Active + Paying with no onboarding record yet. Duplicate guard: one onboarding per client, keyed by the Workspace IDs record.
2. **Checklist with live status** (S). For each step in the table it shows done / missing / failed, read from Airtable, Close, EmailBison, Slack and Cheap Inboxes (read-only). Examples: "EmailBison workspace 47 exists ✔", "9 webhooks ✔", "Form: not in (sent 2 days ago)", "Calendar: not shared". The same list is shown on the HQ client page as "Onboarding".
3. **Purchase order** (S). Atlas creates the Domain Purchase Request as Draft (the existing HQ Buy path), presses Quote (free), and puts on the card: N domains × 2 Google inboxes, the domain names, the total today, the monthly cost and the warm-up end date. If the onboarding fields are missing (Full Name, Suggested Domains, password, photo), the card says so instead of quoting.
4. **Drafts on the same card** (S). The client welcome / portal invite email, the Slack intro, the missing-items ask (exclusion list, calendar, assets) and the client task list.
5. **ONE Decision card "Onboard <client>"** with buttons: ✅ approve all · approve purchase only · request changes · ❌. The replier settings card stays separate (it already exists).

**Alex must provide:**
- The standard package: how many domains/inboxes per plan or retainer level. UNKNOWN today.
- Which Pt1 client tasks and documents stay (Make.com and Motion are mentioned in old text).
- Whether client emails / Slack invites may go out on the one ✅, or each separately.
- The Pt2 workflow ID, once the other agent finds it.
- Confirmation of where Cheap Inboxes `integration_id` sends new inboxes (which EmailBison workspace).

### Phase 2: on ✅ the engine runs the safe steps (size M-L, about 3-5 days)

1. **Purchase** (S). Tick Approve Purchase for that exact quote, through the existing `deliverabilityBuy` approve path. The total must match; an expired quote (24 h) is re-quoted and re-asked. n8n v4 still does the checkout.
2. **After the purchase** (S-M). Check the Domains and Email Accounts rows, confirm the inboxes appear in the client's EmailBison workspace, set the warm-up end date, set ramp limits (5/10), post the internal Slack note, and draft the client's "accounts bought, warm-up started" update.
3. **Client-facing items** (S). Send only what the ✅ named. Until a safe send path exists, hand Alex or Josh the ready-to-paste text (as the Free Campaigns rule does).
4. **Tasks** (S). Create the approved Client Tasks / Tasks set and tick `Onboarding_form_submitted` when the form is in, through a Riley n8n fix card or the engine.
5. **Gate the first plan** (S). `campaign.pipeline` "new:" waits for the form, and the plan's launch date = warm-up end.
6. **Daily status** (M). Atlas checks the checklist daily, retries failed steps (status check first, no paid re-runs), and drafts the "no silent days" update.

### Phase 3: retire the n8n onboarding chain (size L, about 1-2 weeks including shadow runs)

1. **Port Pt1's internal steps to the engine** (M-L): EmailBison workspace + members + webhooks (`hooks connect`), EmailGuard workspace, Slack channel, the Workspace IDs record, Xero contact (Ledger), tasks and docs, and the renewal reminder from Cheap Inboxes dates.
2. **Port 2.3** (S): tasks, plus the replier draft replacing the RevReply / Inbox Manager prompt.
3. **Merge the 3 signing paths into 1** (Dulcy Sign), per the 11-28 audit.
4. **Shadow mode.** For 2 new clients, the engine runs the steps in dry run beside n8n and compares results. Then Riley turns off Pt1, 2.3 and Domain Expire Renewal on Alex's ✅. Disable them; do not delete them. They stay as rollback.
5. **Keep in n8n** (per the audit): Fanbasis payment flows, `Instant Client Domain Purchasing v4` (spends money; it already works through ✅), and the HeyReach / Synthflow / direct-mail branches until those channels are fixed.

**Alex must provide for Phase 3:**
- His OK for the engine to create EmailBison workspaces and their API token (RULES 11-18 says he does not want new workspace keys).
- Slack app scopes for channel creation and Slack Connect invites, if missing.
- His ✅ on each Riley deactivation card.

## Open questions (UNKNOWN)

1. Where "[2.2 POSTCALL] Onboarding Pt2 Payment Received" lives (ID, project, or whether it is archived).
2. Which EmailBison workspace Cheap Inboxes `integration_id 9a3b6dd2…` pushes inboxes to.
3. Who sets Workspace IDs → Client Type = Paying for a new client, and when.
4. The package size (domains/inboxes) per client plan.
5. Whether the domain-renewal flow has ever created a task (execution history not checked).
6. Where the Close "portal invite" template points (Softr or portal.dulcy.io).
