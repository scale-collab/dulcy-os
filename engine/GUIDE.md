# Lead Engine: User Guide

How the Dulcy lead engine works from start to finish, in plain words.
**Keep this file current:** every engine change updates this guide in the same pull request (rule 2026-11-23).
Technical details for developers are in `README.md`.

Last updated: 2026-11-30 (portal walkthrough round 1: "<Client> × Dulcy" header, HQ greeting, Next meeting with Dulcy, Needs your review, campaign groups, period picker, pages load in 0-3 s instead of 10+ s; client notification settings in the portal, per client, all on by default; MillionVerifier stall: stop waiting at 95%+ after 30 minutes without progress; before: 2026-11-29 (HQ Today paints in about a second, the Deploy needed banner shows live; Dulcy's own Skip-client-approval campaigns launch by themselves after the spintax; hand-built campaigns pick inboxes, build and launch by themselves after the spintax; round 9 follow-ups: client approval prepares the sequence by itself, "Launch next campaign by", calculator one decimal, Echo's reply cost, signed contract = Won in Close and Sales Data; before: HQ round 9 Sales, Onboarding (Atlas), Phase 1)

---

## 1. What the engine is

The engine builds lead lists and campaigns. It replaces the old n8n list workflows.

- It runs on our Hetzner server (`/opt/dulcy-os`).
- You drive it from **Airtable**: pick an action in the **Engine Action** field on a Lead List record (or press its button on the Engine page). The engine checks Airtable every 30 seconds, picks up the action, and runs it.
- It writes progress back to Airtable: **Engine Status** and **Engine Message**.
- Contacts and final leads go into the list's **Google Sheet** (tabs: Engine Companies, Contacts, Contacts (Cut), Final Direct, Final Generic, QA Review).
- It **never launches or sends** a campaign by itself. Launch is a separate button in the Campaign Center (section 2b) and runs every launch check first.

---

## 2. The steps, in order

| # | Engine Action | What it does | Paid? | What you check |
|---|---|---|---|---|
| 0 | **Generate Filters** | Reads the list's ICP and client context and writes DiscoLike search filters (the old n8n "Generate filters"), checks the plan is big enough for the lead goal and widens it by itself if not. See section 2a. | Small (500 DiscoLike records = about $1, + 1 AI call; the size checks are free) | The filters and the size line in the message look right |
| 0b | **Check TAM** (automatic in the campaign pipeline; also the button, any time) | Counts how many companies the saved filters match (DiscoLike's free count) and writes it to **TAM Check**, with a plain note when it is small for the size goal. In the campaign pipeline it runs by itself right after Generate Filters, before the sample (Alex, 2026-11-28). | Free | The TAM line on Source & ICP |
| 1 | **Run Company Sample** | Pulls up to 100 companies with the filters and checks each one for fit. Shows how many companies match in total. | Yes (up to 100 companies) | Sample quality, then tick the sample approval box |
| 2 | **Expand Companies** | Grows the approved sample to the **Expansion Target** (number of usable companies). Never pulls the same company twice. In the campaign pipeline the target comes from yield math (goal ÷ expected leads per company × 1.2, then only the shortfall; see "The list ladder" under Campaign creation). | Yes (per company) | Usable count, shortfall if DiscoLike runs out |
| 2b | **Deep Review Companies** (optional, automatic) | DiscoGen web review of each company against your deep-review prompt. Fails are cut. **Runs by itself** after the sample (first 100) and after each expand (the rest) when "Use DiscoGen Deep Review" is ticked and a prompt is written; there is no separate button. | Yes | AI Company Review tab |
| 3 | **Find Contacts** | Finds people at the Tier 1/2 companies (see section 3 for the options). Before the contact sample is approved it searches 100 companies; after, all the rest. | Yes | Usable %, then tick contact approval |
| 3b | **Deep Review Contacts** (optional) | DiscoGen persona review of each contact. Only a clear "yes" stays. | Yes | Contact Review tab |
| 4 | **Verify and Finalize** | First applies the list's **SEG Rule / SEG Providers** (Exclude SEGs; see "SEG filter" below): contacts on the ticked mail systems are cut before anything is paid for. Then checks emails with MillionVerifier (and LeadMagic for risky ones when "Use LeadMagic" is on), then writes **Final Direct** and **Final Generic**. Never checks the same email twice. Jobs in MillionVerifier and LeadMagic are named after the lead list (list name + a short code). | Yes (per new email; SEG-cut contacts cost nothing) | The SEG line, good / risky / bad, final lead count |
| 5 | **Prepare Enrichment Prompt** / **Run Enrichment** (optional), or **Skip Enrichment** | Turns your plain-English "Custom Variables Requested" into a DiscoGen prompt, then fills those columns (e.g. city, niche). Blanks get a short phrase that fits the email copy. | Yes (Skip: free) | The new columns in the Final tabs. **Skip Enrichment** moves a verified list straight to QA (e.g. Dulcy's own lists) |
| 6 | **Run Automated QA** | Structural checks on the final rows (company, email, first name, verification, copy variables). Passed = Lead List Stage "Ready". | Free | QA Review tab |
| 7 | **Build Campaign** | Builds the EmailBison campaign as a draft: leads, copy, senders, schedule. **Never launches.** | Free | The draft in EmailBison |

**Refit Companies** (any time, free): re-checks every saved company with the current profile, e.g. after you change the thesis. (Not on the Lead List Center screen.)

**Check TAM** (any time, free): the TAM Finder on Source & ICP. Counts how many companies match the saved filters (DiscoLike's free count); the engine answers within about 30 seconds. Market size only, not a lead count.
- **Automatic between the filters and the sample (Alex, 2026-11-28):** "The TAM should be run after the filters and before the 100 companies, to make sure of the filter size." In the campaign pipeline (Atlas's plans), once Generate Filters is done the engine runs Check TAM by itself (engine step `leadlist.tam`, "Check TAM" in HQ's stage history and the activity log), then presses Run Company Sample. It uses the same code as the button, so HQ and the Airtable TAM Finder show the answer the same way.
- **The note** (TAM Check `notes`, shown under the TAM line in HQ) compares the count with the size goal Generate Filters used (count x 60% real vs companies needed), e.g. "TAM 1,240 companies (~744 real) — small; filters were widened as far as allowed. Goal ~7,500 companies (3,000 leads)." or "TAM 18,400 companies (~11,040 real) — big enough. ...".
- **Never blocks:** if the count fails (DiscoLike down, rate limited, filters not countable), TAM Check says `error` with the reason and the sample starts anyway (the filter stage already widens a small plan). If the check has not finished after 15 minutes, the sample starts too.
- **Free in every mode:** no credits; like the button it runs and writes TAM Check in dry run as well (it writes only that field). Nothing to switch on: it runs when the campaign pipeline does.

**Restart Companies** (Company Review, free): start the company list over. The engine first backs up every company, contact and review of the list, then clears them and the sheet tabs, and resets the approvals, counts, verify and QA. Next step: run the first 100 companies again (free if the filters did not change). Emails already checked by MillionVerifier are never paid for again.

**Build Campaign** belongs to the Campaign Center, not the Lead List Center (Alex, 2026-11-23).

### SEG filter: SEG Rule / SEG Providers now actually filter (Alex, 2026-11-30)
Alex: "if 50% of the bounces are custom mail servers, then we just exclude custom mail servers from the list, which is an option when we create campaigns." The option is on the Lead List (Lead List Center → Exclude SEGs): **SEG Rule** and **SEG Providers**. Before 2026-11-30 nothing read them, so they filtered nothing.
- **Where:** at the start of **Verify and Finalize**, before MillionVerifier and LeadMagic. A cut contact is never paid for. Contacts and company inboxes (Final Generic) are both checked.
- **How a contact's mail system is found:** the email's domain (no email yet: the company domain) → its MX record (DNS, 5 s limit, 16 at a time, cached 7 days; "no MX" 1 day) → the same classifier the bounce card uses, in the SEG Providers words: Google, Outlook (Microsoft 365), Mimecast, Proofpoint, Barracuda, Zoho, Cloudflare, StackCP, **Custom Mail Server** (cPanel / Exim mail.<their-domain>, SpamExperts / antispamcloud, mtaroutes, siteprotect, GoDaddy, Rackspace and other small hosts), **Other** (gateways with no choice of their own: Cisco, Sophos, Symantec, Trend Micro, Forcepoint, Fortinet, Hornetsecurity, SpamTitan, Mailprotector, Zix, Trustwave).
- **The rules (all 4 choices of SEG Rule):** **Exclude Selected** = cut the ticked providers. **Include Selected** = keep only the ticked providers. **Review Selected** = cut nothing; the ticked ones are counted "to review". **Allow All** or empty = off (no DNS lookups). A rule or provider the engine does not know is ignored with a warning in the message; a rule with no provider ticked does nothing.
- **Never cut on unknown:** no MX, or DNS gave no answer = unknown, kept and counted ("2 unknown mail system kept (1 domain with no DNS answer)"). If DNS finds nothing for 20+ domains, nothing is cut and the message says so (run Verify again later; emails already verified are not paid twice).
- **What you see:** the Engine Message starts with e.g. "SEG filter (Exclude Selected: Custom Mail Server, StackCP): 312 cut (Custom Mail Server 290, StackCP 22)". HQ → Lead Lists shows the same line under the list (before the first Verify: "SEG Rule: Exclude Selected (Custom Mail Server); applied at Verify and Finalize"). Each contact's mail system is stored; SEG-cut contacts move to the sheet's **Contacts (Cut)** tab with Cut Reasons "SEG excluded: <provider>".
- **Change your mind:** set SEG Rule to Allow All (or untick a provider) and press Verify and Finalize again: the SEG-cut contacts come back to Contacts and only they are verified (the rest are reused). Changing SEG Rule after Verify does nothing until Verify runs again (Build Campaign reads the Final tabs Verify wrote).
- **Campaign plans:** when Alex's brief or Request changes says e.g. "exclude custom mail servers" (or "no Mimecast", "no SEGs"), or Atlas's plan lists `exclude_mail_systems`, the new Lead List gets SEG Rule = Exclude Selected + those SEG Providers. "Exclude companies on Google Ads" is not a mail exclusion.
- **Dry run:** the message says what would be cut and the credits for the rest; nothing is stored or moved.
Code: `engine/src/leadlist/segFilter.ts`, `engine/src/campaign/mailSystem.ts` (the shared classifier and MX lookup), `stages/verify.ts`, `airtable/bridge.ts` (reads the two fields), `agents/campaignPlan.ts` (leadListFields). Tests: `engine/test/segFilter.test.ts`.

### MillionVerifier stuck near the end: the engine stops waiting (2026-11-30)
Live: MillionVerifier job 32694659 sat at 97% of 822 emails for 60+ minutes and the list waited forever.
- **The rule:** while Verify and Finalize waits on MillionVerifier, it remembers the file's percent and when it last moved. At **95% or more** (`MV_STALL_PCT`) with **no progress for 30 minutes** (`MV_STALL_MIN`) the file is stalled. Any move of the percent restarts the 30 minutes. Below 95% it keeps waiting as before (the job's time limit still applies).
- **What it does then:** (1) stops the file in MillionVerifier (their free "stop a file in progress" call, `GET /bulkapi/stop?file_id=`; a 404 tries `/bulkapi/v2/stop`; `MV_STOP_PATH` overrides the path); (2) downloads the results for what MillionVerifier checked (free); (3) every email it did not check is **not verified**: left out of Final Direct / Final Generic, counted (Pending), and its contact moves to **Contacts (Cut)** with the reason **"not verified: MillionVerifier stalled"**. **An unverified email is never sent.**
- **Never pays twice, never re-uploads:** the stalled file is not uploaded again. A failed stop or download waits one poll and tries again (up to 10 times in a row, then the list goes to Needs review with the reason); waiting never uses an attempt.
- **What you see:** the Engine Message, e.g. "MillionVerifier stalled at 97% for 30 min: used 797 checked emails, 25 left out unverified; verified: 700 good, 60 risky, 37 bad; 700 final leads". While it waits near the end, the progress shows "Stall watch: no progress for 12 min (stops waiting at 30 min)".
- **The left-out emails later:** press Verify and Finalize again. The cut contacts come back, the checked ones are reused from the stopped file, and **only the left-out emails** are uploaded (new credits for those only). Once checked, they leave Contacts (Cut).
- **Dry run:** a stalled file is not stopped; the list goes to review with the line.
Code: `engine/src/verify/stall.ts`, `stages/verify.ts`, `providers/millionverifier.ts` (`stop`). Tests: `engine/test/mvStall.test.ts`.

### 2a. What Generate Filters does (one press, every niche)

It works the same way for pet e-com, roofers, med spas, manufacturers, jewelry, software, agencies, DTC brands and anything else. Nothing in it is a hard lock: it never fails because a list is small.

1. **Looks at 500 lookalike companies.** One paid DiscoLike search (500 companies, about $1) using only your targeting sentence, example domains if the list has any, country/state, employee range, business model (only when the sentence says B2B) and "no lead-gen sites". The 50 most similar go to the AI keyword review (as before).
2. **Industry labels only when they fit.** For every DiscoLike industry and sub-industry label, the engine counts how many of the 500 companies carry it (a label counts when DiscoLike scores it 0.5 or more).
   - **60% or more** of the companies: the label is used as a filter.
   - Several labels at 60%+: they are **either/or** (a company needs any one of them, never all).
   - **A sub-industry at 60%+ is used on its own** (with its parent industry, which DiscoLike narrows to it). Other industries at 60%+ are **held back**: whole industries come in completely (any-of), e.g. med spas: Medspa 97% + Consumer services 79% gave 402,000 (every salon) instead of the med spas. Held-back industries are the first widening step if the list is too small (live test, 2026-11-24).
   - **Business model and example sites follow the same rule** (live pet e-com test, 2026-11-24): a business model is used only if 60%+ of the companies have it (an explicit "B2B" in the sentence always stays); example sites come only from companies that carry a label that passed, and none are added when no label passed. The list's own example sites are always kept. Before this, the 5 most similar companies were added blindly (five pet shops for a pet e-com brand list) and B2B came in from the top-2 models.
   - **None at 60%:** no industry filter at all. The lookalike text, examples and keywords do the targeting.
   - The message shows the numbers, e.g. "Labels used (either/or): E-COMMERCE 90%. Skipped (under 60%): PET_PRODUCTS_BRAND 40%."
   - This replaces the 2026-11-23 "ecom adds E-COMMERCE" rule: E-commerce is used when the companies really are e-commerce (60%+), and skipped otherwise.
3. **Size goal (soft).** The **lead goal** is:
   - with a linked campaign: all its inboxes' daily limits added up x 14 days / 3 email steps (every linked campaign counts, also a Generic/Direct split; each inbox once; an inbox with no daily limit counts 15). Example: 7 inboxes x 15 = 105 a day -> 490 leads.
   - no campaign (or no inboxes yet): **3,000 leads**.
   - Companies needed = lead goal / 0.4 (about 0.4 final leads per company). 3,000 leads -> ~7,500 companies.
   - DiscoLike's free count is an upper bound; **real = about 60%** of it (Alex: 50-70%).
3b. **Real search depth** (Alex, 2026-11-24). The free count cannot use the targeting text, so it can overstate a lot (pet e-com: 23,065 counted, the search only reached ~2,000). When the count looks big enough, the engine checks how deep the real search goes (as far as Expand can: MAX_COVERAGE) with about 8 one-company test searches (a few cents), and uses the smaller number. The message then says e.g. "Free count 23,065, but the real search only reaches ~2,000 companies → expect ~2,000 real". Searches deeper than 10,000 (the API limit for this check) show "10,000+" and the count decides. Auto-widen uses the same check, so a niche like this widens when it is really short.
4. **Auto-widen when too small.** If the expected real companies are fewer than needed, the engine widens **one step at a time**, re-counts (free) and stops as soon as it is enough:
   1. widen the employee range one DiscoLike step on each side (e.g. 11-200 -> 1-500): this keeps the niche (jewelry test: 2,969 -> 20,646),
   2. drop the sub-industry labels (the held-back whole industries come in instead),
   3. drop the industry labels,
   4. drop the business model,
   5. keep only the top half of the homepage keywords.
   - **Country and state are never widened** (geography is the client's choice).
   - At most 5 extra free counts. If it is still short, the widest version is saved and the message says so. You can still run the sample.
5. **The message** starts with the result, e.g. "Goal 3,000 leads (default) → needs ~7,500 companies. Free count 18,400 → expect ~11,040 real. Big enough: no widening needed. Labels used (either/or): ... Skipped (under 60%): ...". The same numbers are in the job result (`sizing`, `labels`).
6. **Dry run** spends nothing: no DiscoLike search, no AI call, no count. It shows what it would pull and the goal.

Unchanged: employee ranges snap to DiscoLike's size steps, "between X and Y" works, exclusions in the sentence, the Airtable fields written.

Settings (server .env, optional): `FILTER_ANALYSIS_COMPANIES` (500, max 1000), `DEFAULT_LEAD_GOAL` (3000), `LEADS_PER_COMPANY` (0.4), `COUNT_YIELD` (0.6).

**Sample fit (Run Company Sample):** 80%+ usable = Passed, 70%+ = Needs Review, under 70% = Failed. These labels are a **warning, never a lock**: a low sample says "Below 80% fit (warning): review before approving". Expand needs only the approval tick, and nothing on the engine blocks Expand or Find Contacts because of the sample status.

### 2b. Campaign Center (Campaigns table)

Tick **Runs on Engine** on the campaign, then pick an **Engine Action** (or press its button). The engine answers in **Engine Status** and **Engine Message** on the same campaign, like a lead list. A campaign split into "- Direct Emails" and "- Generic Emails" parts is handled as one: the button works on both parts.

| Engine Action | What it does | Changes EmailBison? | What you check |
|---|---|---|---|
| **Build Campaign** | The same build as on the lead list (the campaign must link exactly one lead list). Drafts only, **never launches**. | Creates drafts | The draft(s) in EmailBison |
| **Launch Campaign** | Pressing it is your go-ahead (no "are you sure" box). The engine first runs every launch check below. **If any check fails, nothing launches** and Engine Message says which one failed (Slack gets an alert). If all pass, it starts each part and checks EmailBison shows it running. Then Workflow Stage = Live and Campaign Status = Active. A part that is already running is left as is ("already live"). | Yes | Engine Message lists every check as PASS or FAIL |
| **Pause Campaign** | Pauses right away and checks it is paused. A part that is already paused, a draft or completed is left as is. Never restarts anything. | Yes | Engine Message |
| **Update Senders** | Makes the campaign's inboxes in EmailBison match its **Email Accounts**: adds the missing ones, removes the extra ones. EmailBison only allows this on a paused campaign, so a running one is paused, changed and started again. An inbox that is not connected is a **warning only**. | Yes | The inbox count in Engine Message |
| **Top Up Campaign** | Adds the **Top-up Lead List** (Ready, QA Passed) to the running campaign: Final Direct leads to the Direct part, Final Generic to the Generic part. Only when the top-up rule passes: **interested 15%+ of replies** (the main driver). Reply rate under 2%, bounce of 4% or more and progress under 60% are shown to watch, they don't block. Never uploads the same list twice. | Adds leads | Top-up Status, Added, Skipped (already in the campaign), Failed, Last Run, Message |

**Launch checks** (all must pass):
1. **Copy approved:** Workflow Stage is Approved, Build Ready, Launch Ready or Live, or Campaign Approval Source is set, or Client Approval Exception is ticked.
2. **Lead list ready:** exactly one lead list linked, its stage Ready or Uploaded and QA Passed.
3. **EmailBison campaign ready** (each part): in the right workspace, has leads, has email steps, has at least one inbox and every inbox is connected.
4. **Client active:** a client is linked and its Status does not say cancelled, paused, inactive or churned (empty counts as active).

Not checked by the engine yet (do these yourself before pressing Launch): the **EmailGuard spam check**, and that every claim in the copy is in the client's approved proof.

**Top-up numbers** come from the campaign's own fields: reply rate = Unique Replies / Emails Sent, interested rate = Interested / Unique Replies, bounce = Bounced / Emails Sent. No replies yet = no top-up.

**Bounce check across all clients** (2026-11-24): with `BOUNCE_CHECK_WORKSPACES=all` the engine uses the Dulcy key to check **every workspace it can reach** (35 today), one after another, every `BOUNCE_CHECK_EVERY_MIN` minutes. Over 4% at 35%+ progress = paused (when `bounce.check` is in LIVE_STAGES; otherwise report-only), over 2.5% = watch. One Slack alert lists each campaign with its workspace; a workspace that cannot be read is listed, never stops the others.

**Skip Bounce Pause:** when ticked on a campaign, the engine's bounce check never pauses it (for a just-launched campaign where 1 early bounce looks like 10%). It still shows in the watch alert.

**Dry run:** until a button's stage is switched on on the server (LIVE_STAGES), it runs as a dry run: all checks run, nothing changes in EmailBison, and Engine Message starts with "Dry run".

---

## 3. Contacts: one way only (DiscoLike Contacts Run)

**Since 2026-11-24 there is no choice to make** (Alex: remove the old way). Every list finds contacts with the **DiscoLike Contacts Run**: DiscoLike's database first, then web search for companies with nobody, then a real-time email check. Only people with a checked email are delivered and paid for (1 cent each).

- The Contact Source dropdown is gone from the Lead List Center page.
- A list that still has an old value ("DiscoLike", "DiscoLike + ContraGen", "ContraGen") uses the Contacts Run anyway; the message says "Legacy DiscoLike contact options are retired: used the DiscoLike Contacts run".
- The old code stays in the engine (tested) only so nothing breaks; DiscoLike retires those endpoints on 2026-12-31. `LEGACY_CONTACTS_END` in the server .env would bring them back; don't, unless Alex asks.
- Every DiscoLike endpoint the engine uses stays after 2026-12-31. If DiscoLike marks one as retiring, the engine logs "DiscoLike says this endpoint is being retired".

**Known limit:** about 28% of Contacts-run people (the ones found on the web, not in DiscoLike's database) have no DiscoLike person ID. Deep Review Contacts and person-level enrichment skip those people (company-level enrichment still works).

**Verify stays the same for every option:** MillionVerifier checks every email ("just making sure"), and **LeadMagic runs only when "Use LeadMagic" is ticked** (off by default).
- **LeadMagic speed (2026-11-25):** the engine sends one Email Finder lookup per person, about 40 at a time and at most 250 a minute (LeadMagic's limit is 300). About 14,000 people take about an hour, not 12 (LeadMagic's bulk queue ran at ~19 rows a minute, ticket T-1619). Same credits. A lookup that errors stays Risky and is not retried; a refused key or no credits stops the job, and the answers so far are kept. Server switches: `LEADMAGIC_MODE=bulk` goes back to the bulk queue; `LEADMAGIC_CONCURRENCY`, `LEADMAGIC_PER_MIN`.

**What the live test showed (2026-11-23, 518 companies, 383 contacts, MillionVerifier on 366):**
- DiscoLike "Validated" (201): 82% good, 15% risky, **3.5% bad**. That's why MillionVerifier stays.
- DiscoLike "Validated (catch-all resolved)" (165): 79% risky. MillionVerifier can't check catch-alls, and only 1.2% came back bad. They are dropped today; keeping them needs a real-send bounce test first.
- Cost: about 2 cents per sendable lead (1 cent per delivered contact, ~54% MillionVerifier-good).

**Switching later is safe.** You can run 100 or 1,000 companies on "DiscoLike", then switch to "DiscoLike + ContraGen":
- ContraGen then runs **once** on the companies already searched that are under 5 usable contacts.
- DiscoLike is **not** searched again.
- Expanding later (to 4k, then 10k) only searches the **new** companies.
- Companies that a Contacts Run already searched are never sent to ContraGen, because the run already did the web research.

**Contact settings (Contact Filters JSON):**
- `results_by_company`: people per company (default 5).
- `relevance` (Contacts Run only): `max_relevance` (closest matches), `balanced` (default) or `max_coverage` (broader).
- The **Contact Persona DNA** field describes who to find (e.g. "owners, founders, CEOs"). The engine uses it for its own title check, and the Contacts Run sends it to DiscoLike as the people description.

### How a DiscoLike Contacts Run works
1. **Companies:** the engine sends the list's Tier 1/2 companies not searched yet (Tier 1 first), up to 10,000 per run. A 30,000-company list becomes 3 runs, one after another.
2. **The search:** DiscoLike checks its database, searches the web for missing people, and checks every email in real time.
3. **What comes back:** only people with a checked email, marked "Validated" or "Validated (catch-all resolved)". Catch-alls it cannot prove, guesses and failures are never delivered and cost nothing.
4. **Waiting:** the engine waits, checking every 30 seconds. Engine Message shows "running, N validated contacts so far".
5. **Saving:** it reads the results 100 companies at a time, runs our own contact check (wrong titles or countries are cut), and saves them to the Contacts tab.
6. **Never pays twice:** every company is marked as searched. A re-press or a retry reuses the same run.

---

## 4. Statuses and what to do

- **QA needs the copy** (Alex, 2026-11-24): Run QA checks every lead against the linked campaign's copy (each {variable} filled, emails Good, no duplicates). With no copy written yet it fails with "No populated final sequence steps": write the copy first, then Run QA. Build Campaign checks the same again and stops if a {variable} is empty for any lead.

- **Lead List Stage follows the work** (Alex, 2026-11-24): after Generate filters → Targeting, first 100 → Searching, Expand → Source Imported, Find Contacts → Contacts Ready, Verify → Verification, Skip Enrichment → QA, QA passed → Ready. It only moves forward: re-running an earlier step never pulls a list back (e.g. from Ready).

- **While Expand, Find Contacts or Verify runs**, the Engine Message shows a short block, one fact per line, updated as it goes (Alex, 2026-11-24), e.g.:
  ```
  Finding contacts (DiscoLike Contacts Run) · batch 1
  • Status: running
  • Companies: 85 of 100 done
  • Contacts found: 115 with a checked email
  • Time: 3 min so far · about 1 min left
  ```
  The time left uses the pace so far.
- **Expand never stops early just because the closer matches ran out:** if the search uses BALANCED (or MAX_RELEVANCE) and DiscoLike runs out before the target, Expand continues on MAX_COVERAGE and the message says "Search widened from BALANCED to MAX_COVERAGE". Every company is still fit-checked (pet e-com test, 2026-11-24: BALANCED stopped at 1,568 of 10,000).
- **Find Contacts and Verify** show the same kind of line: contacts "batch 4 of 12 done, 2,000 of 6,000 companies searched, 1,450 usable contacts so far, running 9 min, about 18 min left"; Verify "MillionVerifier job …: 40% complete (8,200 emails), running 6 min, about 9 min left" and the same for LeadMagic.

| Engine Status | Meaning | What to do |
|---|---|---|
| Queued | Picked up, about to start | Nothing |
| Running | Working | Nothing |
| Waiting | Waiting on a provider (MillionVerifier, a DiscoLike run, a rate limit). It carries on by itself | Nothing |
| Done | Finished. Engine Message has the summary | Check the result, then press the next step |
| Needs Review | Stopped on purpose so nothing is wasted (unclear paid call, failed provider task, unreadable answers) | Read the message. Usually fix the cause and press again; paid work is reused |
| Failed | Error (bad input, missing field, sign-in refused) | Read the message, fix, press again |

**Rate limits:** DiscoLike sometimes says "slow down". The engine waits and carries on, and Engine Message shows DiscoLike's reason. Two limits matter:
- DiscoLike allows only **3 running ContraGen/DiscoGen tasks per account**, and n8n shares those slots.
- Searches are limited per minute (our Company plan: 25 company or contact searches a minute).

---

## 5. Safety: what the engine always does

- **Never pays twice.** Every paid call has a receipt. A retry, a double click or a re-press reuses the earlier result.
- **Never launches or sends by itself.** Build Campaign makes drafts only. Only the Launch button launches, and only after every launch check passes.
- **Never repeats an EmailBison change.** Launch, pause, inbox changes and uploads each have a receipt; a retry reuses it.
- **Unsubscribe link always off** on every campaign, even if the campaign record ticks it (Alex, 2026-11-23); people opt out by replying.
- **Daily limits fit the inboxes.** Max emails per day = inboxes x each inbox's daily limit (e.g. 7 x 15 = 105). A bigger number copied from another campaign is lowered to that; a smaller one is refused (the campaign would stall). Max new leads per day = 80% of that unless set lower. If you raise the inboxes' daily limits later, raise the campaign's limits in EmailBison too.
- **No credit cap on DiscoLike.** The list size (Expansion Target) is the limit. MillionVerifier, LeadMagic and OpenAI keep the engine's safety caps.
- **One job per list and action at a time.** A second press of the same button while one runs is refused.
- **Keys stay on the server** (`/opt/dulcy-os/engine/deploy/.env`). The engine never reads Airtable's key or password fields.
- **Client lists:** credits are spent only with Alex's go-ahead. Claude may test on Dulcy's own lists.

---

## 6. Costs (DiscoLike Company plan, 2026-11)

| Item | Price |
|---|---|
| Company record (search, sample, expand) | $2 per 1,000 new companies; free again within 30 days |
| Contacts, "DiscoLike" (legacy, ends 2026-12-31) | $2 per 1,000 new contacts; free again within 30 days; emails not checked |
| ContraGen (legacy, ends 2026-12-31) | About $10 per 1,000 emails found, plus our own OpenAI and Serper usage |
| **Contacts Run (new)** | **$10 per 1,000 contacts with a checked email.** No company charge when searching our own list. Bad emails are free |
| MillionVerifier + LeadMagic | About $200 a month together (Alex). Under review: may be skipped for Contacts Run contacts if the live test shows DiscoLike's checks are accurate |

---

## 7. Server commands

SSH in: `ssh -o ServerAliveInterval=30 root@178.156.132.86`

| What | Command |
|---|---|
| Deploy a new build | `cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh` |
| See a job | `cd /opt/dulcy-os/engine/deploy && docker compose exec engine node dist/src/cli.js job <id>` |
| Cancel a waiting job | `cd /opt/dulcy-os/engine/deploy && docker compose exec engine node dist/src/cli.js cancel <id>` (works only while it is queued/waiting; a running job needs the engine stopped first) |
| Compare MillionVerifier with DiscoLike's own email check (free) | `cd /opt/dulcy-os/engine/deploy && docker compose exec engine node dist/src/cli.js mv-compare <recordId> <MillionVerifier job id>` |
| Print the Airtable table Claude Code uses to start a campaign plan (creates nothing) | `cd /opt/dulcy-os/engine/deploy && docker compose exec engine node dist/src/cli.js airtable-plan-requests-setup --print` |
| Stop / start the engine | `docker compose stop engine` / `docker compose start engine` (jobs pick up where they left off) |

---

## 8. Not finished yet

- **Catch-alls:** DiscoLike's "catch-all resolved" contacts are dropped by MillionVerifier (risky). Keeping them needs a real-send bounce test (Alex: not now).
- **More contacts:** wider people description, `max_coverage`, re-search companies that gave nobody (after the accuracy test).
- **Airtable:** move the engine buttons into the main Lead List Center. Add "DiscoLike Contacts Run" to the Contact Source dropdown choices.
- **Per-list cost:** show each list's DiscoLike cost in Airtable.

---

## 9. Change log
- **2026-11-30 (talk back on urgent calls):** Alex: "Is there a way I can talk to it? It just sounds like a pre-recorded message — I can't talk to Atlas, can I?" (said yes to a two-way call). After the alert the agent asks "Anything you want to know?" and listens (Twilio speech `<Gather>`); the alert's agent (Atlas / Riley / Echo / Ada) answers by phone in its own voice, 2–3 sentences, read-only, then listens again; ends on bye, 6 questions or 5 minutes. Actions asked by voice become an HQ To-do for Alex's tap, never done. The whole call is saved as the agent's HQ chat "Phone call <date>". Every webhook needs Twilio's signature, Alex's number and the call's own id; the link expires with the call. 12 s per answer, then "Give me a second". `URGENT_TALK=off` = one-way; needs `TWILIO_AUTH_TOKEN` and chat. Nothing to change in the Twilio console. About $0.15–0.45 a call. See "Talk back on urgent calls". Tests: `engine/test/hqUrgentTalk.test.ts` (7).
- **2026-11-30 (Alex portal walkthrough round 1):** header "<Client> × Dulcy" (just "Dulcy" for Dulcy); HQ's greeting; "Next meeting with Dulcy" (date and time, or Book a call); a **Needs your review** card on top of Home and Approve / Request changes on the review page (old Softr review links land there); All campaigns grouped Waiting for your approval · Live · Being prepared · Paused / Completed (collapsed); Campaign Status Inactive never shown to a client; contact line "Message us in your Slack channel with us, or email scale@dulcy.io" (`PORTAL_CONTACT_EMAIL`); a period picker (Last 30 days vs before stays the default; 7/90 days, month, quarter, quarter vs quarter, halves, year, custom dates; email from EmailBison per range, meetings from the Emails rows, LinkedIn and AI caller say they have no numbers by date); a top progress bar and placeholders while loading; per-client reads, a page waits only for its tables, background warmer for active clients: Home cold 10.5 s → 3.2 s (2.6 s with the server up), Onboarding 10.8 s → 0.3–0.9 s, warm 0 s. Shared-key EmailBison stats calls run one at a time. See "Round 1 changes" under the client portal. Tests: `engine/test/portalRound1.test.ts` (8), browser check `hq/web/scripts/portal-round1-check.mjs` (73 checks, desktop + iPhone 13), bench `engine/test/portalSpeed.bench.ts`.
- **2026-11-30 (dictate in HQ Chat):** Alex: "can we add an option between Talk and Send like a microphone that is for dictating, so I can just speak what I want, like Claude / ChatGPT have it." The chat composer now reads **Talk · 🎤 · Send** (desktop and iPhone). Tap 🎤 → it records with a live timer; **✓** stops and the words go **into the message box** at the cursor (after any text already there), **not sent**: edit, then Send. **✕** throws the clip away. Stops by itself at 2 minutes. Mic blocked or nothing heard → a short message. Talk is unchanged. Needs only `OPENAI_API_KEY` (not `VOICE=on`); without it the 🎤 is hidden. Only in Chat for now (Decisions "Request changes" and the Inbox reply editor have their own boxes). See "Dictate (the 🎤 in Chat)". Tests: `engine/test/hqDictate.test.ts`; browser check `hq/web/scripts/dictate-check.mjs`.
- **2026-11-30 (Client notification settings in the portal, per client, all on by default):** Alex: "inside the portal, same way as in our HQ, they go to settings and select what notifications they want … Leave them all on by default." Portal Account → Notifications has five switches (Interested lead, Meeting booked, Campaign needs your review / created, Campaign status updates, Daily summary), shared by every login of the client; the portal list and its badges hide the switched-off types; the client's HQ page shows them (owner changes, members read). Stored in Postgres (`client_notify_prefs`), copied as JSON to Workspace IDs → **Client Notification Prefs** (Long text; Alex/Claude creates it once; until then the save still works and HQ says the field is missing). n8n asks `GET /hooks/client-prefs/<rec>?type=<Type>` with the n8n hook secret and posts only when `send` is true; the 8 workflows to wire are listed under "Client notification settings". No n8n workflow is changed yet.
- **2026-11-30 (MillionVerifier stall: stop waiting at 95%+ after 30 minutes with no progress):** live job 32694659 sat at 97% of 822 emails for 60+ minutes and the list waited forever. Verify and Finalize now remembers each MillionVerifier file's percent and when it last moved (`mv_progress`). At `MV_STALL_PCT` (95) % or more with no move for `MV_STALL_MIN` (30) minutes it stops the file (free stop call, `GET /bulkapi/stop`, 404 → `/bulkapi/v2/stop`, `MV_STOP_PATH` overrides), downloads what was checked, and leaves every unchecked email out of Final (counted; its contact goes to Contacts (Cut), "not verified: MillionVerifier stalled"). Engine Message: "MillionVerifier stalled at 97% for 30 min: used 797 checked emails, 25 left out unverified". Never re-uploaded; a failed stop / download is tried again each poll (10 in a row → review). The next Verify reuses the stopped file's results and uploads only the left-out emails. See "MillionVerifier stuck near the end" in section 2.
- **2026-11-30 (SEG exclusion now actually filters):** the Lead List's **SEG Rule / SEG Providers** were never read, so "Exclude SEGs" cut nothing (MJJ's new lists rely on it). Verify and Finalize now looks up each contact's mail system (MX, cached, 16 at a time) with the bounce card's own classifier and applies the rule (Exclude / Include / Review Selected, Allow All) before MillionVerifier: cut contacts cost no credits, go to Contacts (Cut) as "SEG excluded: <provider>", and the counts lead the Engine Message and show in HQ → Lead Lists. Unknown (no MX / DNS failure) is never cut. Campaign plans set the fields when the brief says "exclude custom mail servers". The bounce card's "exclude" fix names the exact fields (and "Other" for gateways with no choice of their own) and says the next Verify cuts them. See "SEG filter" in section 2.
- **2026-11-30 (bounce breakdown on every bounce card, Alex's method):** Alex: "Anytime bounces are high, this is the answer we want to know before going ahead." Each bounce investigation now dedupes the notices by recipient, leaves soft bounces (4xx, Gmail "Delay") out of the hard math and says how many, sorts the hard ones into not found / blacklist (naming the list and which of our domains) / policy, groups the blacklist bounces by the recipient's mail system (MX, cached a day), and puts one table-like block first on the card and in the Activity Log. Fix: one mail system with 50%+ of the blacklist bounces → exclude it on the Lead List (**SEG Rule = Exclude Selected**, **SEG Providers = Custom Mail Server** for custom / small hosts); otherwise rest the named domains (3+ receivers first). The diagnosis's own counts now use the hard bounces only, one per recipient. Limit (fixed the same day, see "SEG exclusion now actually filters"): the Lead List flows did not apply SEG Rule yet. See "The bounce breakdown, first thing on every bounce card".
- **2026-11-30 (Claude Code can start a campaign plan):** Alex: "I'm giving you permission to go ahead and do it." New Airtable table **Campaign Plan Requests** (Alex creates it; `airtable-plan-requests-setup --print` prints the fields): a New row is started by the bridge with the same createPlan as HQ (same gates, cap and audit, actor "<Requested By> via Airtable request") and gets Started / Plan # / Engine Message, or Refused with the reason. See "Claude Code starts a campaign plan through Airtable".
- **2026-11-30 (rules, no code):** check the sources before saying UNKNOWN (client file, Airtable client records, Close, the client's Slack channel and threads): in RULES.md (which every HQ chat agent reads) and the Riley / Sienna runbooks. Capacity comes from the 60% trigger and reserved inboxes; adding inboxes to a running campaign is a last resort (one-time catch-up 2026-11-30: Dulcy 636/637, GMG 643/646).
- **2026-11-30 (Where Alex hears about things: agents message him in chat, fewer pings, Slack for clients only):** Alex: "Agents messaging me in chat, not only through Decisions — I agree. Decisions are for bigger things. Chat for everything else" and "I'm getting at least 100+ notifications a day … I'm very overwhelmed." (1) Agents post into their HQ chat with Alex (`agentMessage`): unread badges on the Chat tab, each agent and each chat; he answers in the same chat; at most one push per agent per 10 minutes ("Cole: 3 new"), none while he is in HQ, none in quiet hours. (2) Echo (clients) / Cole (Dulcy's own prospects) message him when a reply needs him or says ready to sign, with the draft and the card; Cole also for new incoming Close emails / SMS / calls on open deals, with a suggested draft (`COLE_INBOUND`, `COLE_INBOUND_DRAFTS`). Gmail is not connected (UNKNOWN). (3) Riley tells him about each new n8n error group in chat (deduped, counts), checks n8n at least every 15 minutes with the API key (`RILEY_N8N_WATCH_MIN`), shows "last check, N new today" on his page and says so if the check is 30+ minutes late; the exact change to switch off the "N8N Email Error" emails is documented as a Riley card for after one good day (n8n not changed). (4) Josh: desktop alerts for each new Inbox reply (browser notifications, "Turn on desktop alerts"). (5) Notification switches per person: Approvals, Agent questions and updates, Client and prospect messages, System errors, Urgent, Deploy needed, New replies, Good news, Steps, Desktop alerts; defaults Alex everything except New replies, Josh New replies only. (6) The engine's own Slack posts HQ covers are off by default (`SLACK_OFF`, default `alerts,reports,decisions`); inventory and Riley's list of n8n / Make Slack flows: `automations/slack-noise-inventory-2026-11-30.md`. New tables `hq_agent_msg_push`, `hq_riley_n8n_groups`; new columns on `hq_chat_threads`, `hq_chat_messages`, `hq_push_settings`. Details: "Where Alex hears about things". Tests: `engine/test/hqAgentMessages.test.ts`; browser check `hq/web/scripts/agent-messages-check.mjs`.
- **2026-11-30 (list size by yield math, not fixed rungs):** Alex: "it shouldn't every single time do 1,000, 4,000, 10,000, 20,000. It kind of depends, but you need to use this math... it's flat out unrealistic: you ended with 732 verified contacts and you did 3,000 divided by 4. Especially, this was agency space, so you got a lot more. Typically, for another type of company, you wouldn't. And it's important that we know when to use ContraGen and stuff like that." The first pull is now goal ÷ expected yield × 1.2 (agency / marketing / tech 0.9, measured; other B2B 0.5, an estimate; earlier lists in the same audience win; `LIST_YIELD_ESTIMATES` overrides), capped by the TAM. After each pull's contacts + verify it measures the yield (blended with the estimate under 20 verified leads) and pulls only the shortfall in one go. Guard rails kept: a test stops at its goal and goes past 4,000 companies only with your ✅ (the "Approve List Size" card now carries the computed number and the yield it rests on); a proven audience fills the client's sending capacity or the TAM; never below 2,000 unless the TAM can't supply it; new companies only. A measured yield under 0.5 adds a 💡 note (LeadMagic fallback / `max_coverage`, with their costs); nothing is switched on by itself. Contact source unchanged: new plans use the DiscoLike Contacts Run (ContraGen retired). Example: the 3,000-lead agency plan now pulls 4,000 companies in one go, not 750 (and not 1,000 → 4,000). See "The list ladder" under Campaign creation, part 1. Tests: `engine/test/ladder.test.ts`, `engine/test/campaignPlan.test.ts`.
- **2026-11-30 (Sales history stays current: a daily top-up from Close):** after the Close backfill is done, the engine's minute tick queues ONE small `sales.history` run a day (the first tick after 05:00 New York): it reads only what changed in Close since the last top-up, with a day of overlap: opportunities **updated** since then (new deals, new statuses, values, won dates; only deals inside the history's 4-year window) and the new status changes, plus the contact emails of newly won deals (at most 10). At most 20 Close pages a run, one every 0.35 s; a day with more goes on from its cursor in the next run (the next minute). Read only on Close; writes only HQ's `hq_sales_history*` tables. Same job and record as the backfill, so the two never run at once; never on page load. A failed top-up is tried again after an hour, at most 3 times that day (then the next day's). HQ's history line says "Topped up with new and changed deals once a day (last <day>)". Code: `hq/salesHistory.ts` (topupRun, autoTopup), `providers/close.ts` opportunitiesUpdatedPage (Close `date_updated__gte`), `scheduler.ts` salesHistoryTick.
- **2026-11-30 (HQ Campaigns and Clients never wait on Airtable; one Call Feedback read):** cold loads were 7.5 s (Campaigns) and 9.2 s (Clients). The same background refresher that keeps Today warm (`TODAY_REFRESH_MIN`, default 3 minutes; only while an owner used HQ in the last 30 minutes; never two at once) now, in the same cycle and one after another, also reads the Clients source (with the Call Feedback), the Campaigns source, the inboxes (the Campaigns page's inbox chips) and the money (P/L sheet, Xero); Today's own read then finds them cached, so the Airtable calls per cycle stay about what Today alone made, plus the inboxes read. Each copy is swapped in only when its new read is done (the page never sees an empty cache) and is served up to one refresh + 2 minutes. A warm Campaigns or Clients page answers with **0 Airtable calls**. After something changed (a press, a job end) the page waits at most ~1 s for the fresh read; if Airtable is slower it shows the last copy at once and reloads by itself when the fresh one lands. **Call Feedback** was read twice (Clients and Sales, separately); now one cached read serves both (Clients takes the rows with a Call Status, Sales the last 400 days). With the refresher off (`TODAY_REFRESH_MIN=0`) the pages read as before. Code: `hq/warm.ts`, `hq/callFeedback.ts`, the refresher in `hq/todayView.ts` (`alsoWarm`), wired in `hq/server.ts`.
- **2026-11-30 (bounce cards: one per campaign part, and they say PAUSED or STILL SENDING):** Alex saw the same bounce card twice in Decisions (e.g. "Bounce 4.83% on [Twenty West Media (Internal)] Food & Beverage … - Direct Emails: Spam problem", posted 11/27 ~00:01-00:04 UTC and again 11/30 ~00:03-00:07 UTC, both Waiting). **Cause:** the bounce check queues one investigation per campaign per 3-day window (its key is the day number ÷ 3, which rolls over at 00:00 UTC; 11/27 and 11/30 are both window starts), and each investigation made a new card without looking for the one already there (no restart or deploy involved). **Now** the investigation first reads the newest bounce card for that EmailBison campaign (Decisions, by its Action Input; one Airtable read) and: a card still **New / Waiting** is never doubled (if the bounce moved 1+ point or it got paused since, the open card's title and first line are updated instead); a card you **Rejected** is not posted again (only if the bounce later rises 1+ point, or it gets paused); a **closed** card (Approved / Done / Failed) gets a new one only when the bounce moved 1+ point or after 7 days. When it posts nothing, nothing else runs either (no inbox reads, no automatic fix). Every card's first line now says plainly **"PAUSED: the engine paused this campaign"** or **"STILL SENDING: not paused, because …"** (Skip Bounce Pause is ticked on it, or the bounce check is report-only here: `bounce.check` is not in `LIVE_STAGES`, so the engine does not pause), and the title says "…, PAUSED:" / "…, STILL SENDING:". Before, a report-only check that would have paused a campaign sent "Paused" to the card while it was still sending. The pause rule itself is unchanged (over 4% at 35%+ progress pauses only when `bounce.check` is live). Code: `stages/bounceAgent.ts` (bounceCardVerdict, lastBounceCard, pauseLine), `stages/bounceCheck.ts`.
- **2026-11-30 (Skip client approval → the engine presses Generate spintax):** Alex: "Yes have it press it for me." On a hand-built campaign of **Dulcy's own** workspace (EmailBison 2) that you approve with **Skip client approval**, the campaign pipeline (started at once by the Skip press in HQ; otherwise its next run) now presses **Generate spintax** for you: exactly what the button writes (the automation request, create_spintax, Workflow Stage "Spintax in Progress"; Campaign Status is never written), and first "Refresh from approved copy" when the review copy has split tests (Variant 1, Variant 2). After the spintax the launch steps go on as before (inboxes up to the cap → Build → Launch only when every launch check passes). **Once per approval:** pressing Skip client approval again in HQ is a new approval (engine table `hq_auto_spintax`; one approved in the old Campaign Center screen counts once); if the stage goes back to Approved for the same approval, nothing is pressed again (press it yourself on the Sequence tab). Never while a step runs on the campaign or the automation is still processing; a dry run only says "would press". Not for Dulcy Free Campaigns, a client's workspace or an Atlas plan (its plan asks for its own spintax). The Skip button's text in HQ says so. Code: `agents/campaignPlan.ts` dulcySkipSpintax, `campaign/approvedPrepare.ts` spintaxPress (one builder for every press), `hq/centerParity.ts` approve-prepare.
- **2026-11-30 (Several plans per client; start a plan from chat):** Alex: "I can't make 3 campaigns at once for the same client? That doesn't make any sense." The one-plan-per-client refusal is gone (New campaign and Atlas's own triggers): up to `PLANS_PER_CLIENT_MAX` (default 5) plans in progress per client. Two plans of one client never share a Campaign record, a company (sibling lists excluded from the sample and expansion) or an inbox (inboxes of campaigns on their way to live are taken). Ada and Atlas can start a plan from Alex's own chat (`start_plan`, the same as New campaign, audit "Alex via chat (<agent>)"), only when he asks. New env: `PLANS_PER_CLIENT_MAX`. Details: HQ → "Several plans per client, and starting one from chat".
- **2026-11-30 (Talk about a card in chat):** Alex: "we talk about it in the chat and then it remembers that so when I hit approve it knows." In an owner chat the agent links the chat to its own open card (asks "which one?" when two could match), keeps one short **Agreed** line (max 500 characters, newest wins, history kept) and can show the card in the chat with Approve / Request changes / Reject (the same routes as Decisions; only Alex's tap approves). On approve, the Agreed line is the instruction and the chat (last ~20 messages, max 1,200 characters) goes along as background: no-action cards (task + Riley/Sienna start, HQ or Slack), `riley.apply`, approval 1 → Scribe's brief, approval 2 → the free campaign email notes; other cards show it on the card only. No Agreed line = unchanged. Request changes stays. Owner only. New tables `hq_card_links`, `hq_card_agreed`; column `campaign_plans.chat_agreed`. Details: HQ → "Talk about a card in chat".
- **2026-11-29 (HQ Chat files, both ways):** Alex: attach documents, photos and PDFs in HQ Chat, and agents send files back (e.g. a client report). **📎** in the chat composer (also paste and drag on the computer; camera / photo library on iPhone), up to 5 files of 20 MB each per message; images (PNG, JPG, WebP, GIF), PDF, Word (.docx), Excel (.xlsx), CSV, TXT, Markdown. The type is checked from the file's content, not its name. HEIC: the iPhone sends JPEG through 📎; a HEIC that still arrives is turned into JPEG when the browser can, else refused with a message. The agent reads photos and PDFs directly and Word / Excel / CSV / text as text, within a per-message limit (10 MB of photos + PDFs, 40 PDF pages, 60,000 characters per file); a file over it is not read and the chat says so. Agents can attach a CSV, Markdown, text or simple PDF report to an answer (Open / Download in the thread). **Owner only; files stay in HQ; agents never send a file anywhere else.** New: table `hq_chat_files`, volume `chat-files` (**deploy step:** see "Chat files" under HQ). Details: HQ → "Chat files".
- **2026-11-29 (HQ Today never waits on Airtable):** the engine keeps Today's copies warm in the background (`hq/todayView.ts`): every `TODAY_REFRESH_MIN` minutes (default 3; 0 = off) it reads every part again (to-do, campaigns, this week, team check, decisions, sales calls, client health), and also soon after the Airtable bridge sees a change (debounced: at most once a minute). Never two refreshes at once. It skips while no owner has used HQ in the last 30 minutes (no Airtable calls overnight). Today then answers from the warm copy (no Airtable call at all); the "Showing the copy from…" line only shows for a copy older than 5 minutes, with that copy's own time. Something that changed (a press in HQ, a job end) still makes the next look read fresh, as before, and a refresh that finds something new reloads the open Today pages. The Airtable pacer is unchanged. Tests: `engine/test/todayWarm.test.ts`.
- **2026-11-29 (AI replier page, round 9 "Next: the replier settings", ready for Alex's walk-through):** no new behaviour. The page (`#/clients/<id>/replier`) now reads like the Inbox: plain labels and one short line per setting, grouped Who answers · Sending · Which replies Echo answers · How replies read · Office hours · Follow-ups · Calendar, a **Right now** line at the top, and the settings check under the setting it is about (`GET /hq/api/clients/<id>/replier` now also returns `mode` and `check`). Every setting was checked against Echo's drafting and the sender, one test each (`engine/test/replierSettings.test.ts`). Two were shown but not fully honoured and are fixed: (1) the not-interested courtesy reply could still be sent after switching it off in HQ (the old Response Settings JSON switch); (2) the company name and website never reached Echo when nobody was named to sign. List of every setting: "The AI replier page, setting by setting" under "AI reply settings per client".
- **2026-11-29 (Riley: switch off old n8n workflows, two cards):** two Riley cards, each posted **once** (never re-posted), action **Switch Off n8n Workflows**: (1) **"Switch off 21 duplicate n8n workflows (the engine does their work)"**: every row of `automations/n8n-map-2026-11-29.md` marked Duplicate except **N8N Email Error** (it is the Error Workflow of 144 workflows; n8n runs an error workflow whether it is on or off, so switching it off would change nothing; its fix is re-pointing those workflows); (2) **"Switch off the 35 Apify scraper workflows in n8n"** (Alex: Apify scrapers off for now, fixed later, never deleted). Each card lists the workflows by name and ID. On **Alex's ✅ only** (Josh's ✅ in Slack does not count; HQ refuses a member) the engine job `riley.n8n_switch_off` goes through the list one by one, 1.5 s apart: reads the workflow, and if it is on, **deactivates** it through the n8n API (never deletes, never edits anything inside). The card's result says which were switched off, which were already off and which failed (by name, with why); each outcome is kept in the engine table `riley_n8n_off` (with whether it was on before). Undo: switch it back on in n8n (Active toggle). The workflows come from the engine (`agents/rileyN8nOff.ts`), never from the card, so editing the card cannot switch off anything else. **Switch on:** Riley's collect run posts the two cards once `riley.n8n_switch_off` is in `LIVE_STAGES` (and `N8N_API_KEY` is set, `riley.collect` live); until then no card (a ✅ would only be a dry run that reads each workflow and changes nothing). Tests: `engine/test/rileyN8nOff.test.ts` (also checks both lists against the map).
- **2026-11-29 (Sales history reads itself):** Alex: "I don't need a button, just fix it." The engine now starts `sales.history` by itself: the scheduler's minute tick (and the first tick at boot) queues ONE run while the Close backfill has never finished (`hq_sales_history_state` not `done`), never while one is queued or running, never twice, never on page load, and never again once it is done. After each partial run the next tick (within a minute) queues the next one, until done. (Before, the job tried to queue its next run while it was still running, so the one-active-job rule refused it and the read stopped after the first run.) A failed read is tried again by itself after an hour, at most 3 times, and goes on from where it stopped (nothing is read twice). Needs HQ on and `CLOSE_API_KEY`; reads Close only, nothing is sent or changed. HQ → Sales → Numbers shows the progress ("Reading Close history: 1,234 deals so far. It goes on by itself."); the button is gone, only a quiet **Read again** link once it is done (to bring it up to date) and **Try again** if it stopped. Tests: `engine/test/salesHistoryAuto.test.ts`.
- **2026-11-29 (HQ Today is fast again; the Deploy needed banner shows live):** Alex: "HQ Today takes 30-45 s to load", and the phone push "Deploy needed: 1 change waiting" came but Today had no banner. **Cause, measured** (`engine/test/hqTodaySpeed.test.ts`: the real server, the real Airtable client and its pacer, a fake Airtable that counts requests): since the same day every Airtable request is paced (one start every 220 ms for the whole engine, to stop the 429s), and one cold Today load made **95 Airtable requests (21.4 s with the pacer alone)** before the first byte; jobs share the same pacer, and every live event made the open page load it all again. The banner only came inside that slow answer, which read the deploy state before the GitHub look (started by the same page load) had stored the batch. **Now:** every part of Today is read on its own and side by side; the answer comes within about 1 second: what is ready is fresh, a slow part comes from the last copy (marked "Showing the copy from …"), and on the very first look after a restart a part not read yet shows its own skeleton ("Do now" first; "Still reading sales calls and client health"); the page is told live when the rest is in (no reload, no button). Fewer requests: the weekly scorecard counts from the Clients Emails read Today makes anyway (its own 15-day read is gone), the pending decisions are one shared 15-second read (Today, Clients, Deliverability, the menu badges), the To-do's sales calls / client health start with the rest instead of after it. **Numbers (fake pacer, same sizes):** first paint 1.2 s cold (was 21.4 s), 0.8 s when the sources expired, 0.56 s again (2 requests); the whole cold read 81 requests / 18.2 s in the background (was 95 / 21.4 s before the first byte). The **Deploy needed banner** now loads itself (GET /deploy, one database read) and reloads within a second of the live event, also while the rest of Today is still loading; Today also ignores an older answer that lands after a newer one. Browser check: `hq/web/scripts/today-deploy-check.mjs` (desktop + iPhone 13; 28 checks, 12 fail on the old build). Other pages measured the same way, cold: Campaigns 33 requests / 7.5 s (its inbox index and campaigns are now read side by side), Clients 39 / 9.2 s; both use the caches Today fills, so after a Today look they answer from the cache. The Airtable pacing stays (it prevents the 429s).
- **2026-11-29 (Dulcy's own Skip-client-approval campaigns launch by themselves):** Alex said yes: a hand-built campaign of **Dulcy's own** workspace (Workspace IDs record Dulcy, EmailBison 2) that you approve with **Skip client approval** goes through the same launch steps as a client-approved one once you press **Generate spintax** (HQ or Campaign Center): spintax done → inboxes up to the cap → Build → Launch only when every launch check passes (any fail = nothing launched, it stops and says why). Same code and switch (`campaign.pipeline`, `ATLAS_CAMPAIGNS=on`), once per spintax request, never restarted while building, launching or live; one you built by hand first is left alone. The spintax stays your press (you may add split-test variants after the skip). **Dulcy Free Campaigns** (EmailBison 41) is not included: its prospect approves by email (RULES 2026-11-29). Client workspaces are not included either.
- **2026-11-29 (hand-built campaigns launch by themselves):** Alex: hand-built campaigns (not made by an Atlas plan) should, after the client approves and the spintax is done, also pick inboxes, build and launch by themselves, the same way Atlas's plan campaigns do. One code path now (`agents/campaignPlan.ts` `advanceToLive`, used by the plans and by `handBuiltLaunches`): spintax → warm-up hold → inbox pick (inboxTarget cap, free healthy inboxes, linked ones cut to the target, none = "Pick inboxes" card) → Build Campaign (failure = stop, no loop) → Launch Campaign (only when every launch check passes; a fail stops it and says why). It starts when the engine has prepared the client-approved sequence (campaigns it prepared earlier today start at the spintax too); built or launched by hand first = left alone; back in review = stops until the next approval. The bridge watches these campaigns' spintax and inbox pick, so they move on within 30 s. HQ campaign page: **Launching by itself** with the plan's step labels and progress. New engine table `hq_auto_launch`, CLI `hand-launch-resume <Campaign record id>`. Before: "build and launch stay with the buttons". Tests: `engine/test/handBuiltLaunch.test.ts`.
- **2026-11-29 (round 9 follow-ups, Alex's answers):** (1) **Client approval → sequence, by the engine:** on a hand-built campaign (no Atlas plan) the client's approval (portal "Approve Campaign" or Approval Source "Client approved", in Client Review) makes the campaign pipeline do the plan's own step (`campaign/approvedPrepare.ts`, one code path): the approved review copy into the sequence (every variant), Client approved recorded, spintax requested (Workflow Stage Spintax in Progress); build and launch stay with the buttons. Once per approval round (`hq_auto_prepare`); the bridge also notices an approval on a hand-built campaign. The Sequence tab's "Prepare sequence" button is gone; **Retry prepare sequence** shows only when that step failed (with why) or does not run on the server (campaigns off / pipeline dry run), and runs the same step. (2) **"Bulk done by" → "Launch next campaign by <date>"** (`campaignStatus.launchNextBy`): simulated day by day from the campaign's own settings (full daily volume = min(inboxes' daily limits, max emails a day), new leads a day, steps, days between emails, sending days); the date is the FIRST sending day that cannot send the full volume because no new leads are left: "after this day the inboxes have spare capacity" (Alex's example, 10,000 leads × 3 emails, 50 inboxes × 15 = 750 a day, from Mon 12/7: Thu 1/28). **Finishing** = on or past that day (only when the date is UNKNOWN: 99.5%+ contacted). (3) Paused stays Paused. (4) **Calculator:** new clients = meetings × show rate × close rate (close = signed of shows), one decimal, never rounded down (7 × 80% × 30% = 1.7); no separate qualified step. (5) **Reply handling = Echo's own AI cost per reply** (Live): every Echo Claude call (first replies, follow-ups, rewrites) stores its tokens in `echo_ai_usage` (counts only, no text); cost = last 30 days' tokens × the prices in the engine config ÷ replies drafted. UNKNOWN "measuring since <date>" until 20 drafts, and UNKNOWN naming the missing value until `CLAUDE_PRICE_INPUT_PER_MTOK`, `CLAUDE_PRICE_OUTPUT_PER_MTOK` (+ `CLAUDE_PRICE_CACHE_READ_PER_MTOK` / `CLAUDE_PRICE_CACHE_WRITE_PER_MTOK` when cache tokens are used; dollars per million tokens) are in `/opt/dulcy-os/engine/deploy/.env`; an UNKNOWN cost is left out of Dulcy's cost and the line says so. The sheet's $1 RevReply line is gone. (6) **Signed contract = Won in Close and Sales Data, in one step** (see "Won in Close → Won in Airtable"; `hq/signedWon.ts`, new Close write `markOpportunityWon`, status only). **Mark past deals Won** is now the catch-up: deals Won on one side only, either way (Close side from the history read from Close); on your confirm Won is set on the missing side, Close re-checked live first. Tests: `engine/test/hqFollowups1129.test.ts`, `hqRound9Campaigns.test.ts`, `salesRound9.test.ts`.
- **2026-11-29 (HQ round 9 Inbox + Users):** Inbox tags are fewer and coloured by meaning (amber = needs you, blue = waiting, green = good news, grey = info) with a one-tap **What the tags mean**; renamed: "Link, not times" → **Draft has link (not 2 times)**, "Not sent" → **Not sent: send failed**, the "Other" group now says what it is (**Follow-up 2 due**, **Out of office**, **Check back later**, **Wrong person**, **New reply**). One at a time shows one conversation only (no "Up next" list, no rules line, no "How it works" box), the email / campaign / inbox lines are spaced out, and every reply shows **Waiting 28 h** (from the prospect's last message; amber after 1 hour). **Echo learns from people's changes:** when Alex or Josh sends an edited version of Echo's draft from HQ Inbox, or asks Echo to rewrite with a note, it is kept per client (engine table `echo_lessons`: client, thread, Echo's draft, what went out or the note, who); Echo's drafting prompt for that client (first replies and follow-ups) carries the newest 6, after the real examples. The Reply Learning examples ("replies Alex approved") are now the newest 8 of the last 120 days (before, Airtable gave the oldest 8). No new send path: sending is unchanged. Users: the "Move old Softr portal users / Show who to invite" section is gone (Alex invites people himself).
- **2026-11-29 (Finances, HQ round 9):** (1) The M / C / P / O marks are gone from every expense line HQ shows (they were Alex's mandatory / optional, payroll and client marks). A company line now says where it counts, **Client operations** or **Business operations**, and the edit form has that choice. A money-only edit leaves the line's label as it is; a group change writes "(C)" for client operations and no mark otherwise (the only mark HQ still reads). Save now waits for the page to reread, so the totals, Biggest costs and the split all show the new figure the moment the form closes. (2) **Biggest costs** = the top 8 recurring company costs this month, each with the change from last month (+ in red, − in green, "same", "new"); UNKNOWN when last month was not kept. (3) **Every month** = Client operations, Business operations, Personal and All combined, one column per month (this month live; earlier months as HQ kept them). HQ keeps each month itself (new table `hq_finance_months`, one row per New York month, this month's row replaced on each owner read); months before 11/2026 are not known and not shown. The sheet's own split rows and every "P/L sheet / the sheet's total" wording are gone from Finances (Alex is moving off the sheet). Xero, Plaid and banks are still never written. Code: `engine/src/hq/finance.ts` (`cleanName`, `costGroupOf`, `labelFor`, `monthlySplit`, `biggestCosts`), `engine/src/hq/financeMonths.ts`, web `hq/web/src/pages/Finances.tsx`, `FinancesExpenses.tsx`; tests `engine/test/hqRound9Finances.test.ts`.
- **2026-11-29 (HQ round 9, Campaigns list + campaign page):** each campaign row has ONE status worked out from the real data (`hq/campaignStatus.ts`): Building · Ready to launch (built in EmailBison, not sending) · Live · Finishing (every lead had email 1, or past the bulk-done date: only follow-ups left) · Paused (Inactive before the end) · Completed; a 100% campaign no longer shows its stale "Build Ready" stage. A legend "What the statuses mean" sits under the list. Inboxes in a row: "100 inboxes" + one chip "23 need attention" (red with spam / warm-up off, amber otherwise; each inbox once); tap it for the counts and a Deliverability link. Campaign page: Good / Bad pills on replies, interested, meetings and bounce, plus emails per positive reply and per meeting; "EmailBison campaign #626" (each ID once, Direct / Generic parts labelled); **Bulk done by <date>**: the day 90% of leads × emails will have gone out, planned day by day from the campaign's own schedule (max emails and new leads a day, inboxes' daily limits, days between emails, sending days); UNKNOWN with the reason when a number is missing; "Next campaign: live since 11/28" instead of "Plan #4 live". Copy and Sequence use the old Campaign Center layout; the only approval buttons are Send for client approval and Skip client approval (what the client did is a status card; after a client approval the Sequence tab has Prepare sequence, the same server step as before). Sequence bodies show variables as `{FIRST_NAME}` (Airtable rich text returned them as `{FIRST\_NAME}`; the escapes are added back on save). Senders: placement = score + "tested 11/27" for every inbox, "older run" when it missed the newest weekly test. Pick sending inboxes works like the old screens (counts by state, number to select, select available / all / unselect, search, the cap from `campaign/rules.ts` inboxTarget with "Keep only N"). Variants open with Atlas's read: the leader within one email (interested ÷ replies, then reply rate) and the sample size ("Okay sample: 1,210 and 1,190 sent; 2,000+ each is needed").
- **2026-11-29 (HQ round 9, Sales / Cole):** (1) **Sales history from Close, 4 years back:** Numbers → "Read history from Close" queues the engine job `sales.history` (100 a page, one Close read every 0.35 s, at most 40 pages a run, continues in a new run until done; reads Close only, writes HQ's own `hq_sales_history*` tables; never on page load). The period picker (month / quarter / year vs the one before, custom up to 4 years) shows meetings booked (Close opportunities booked), show rate (showed of calls with an outcome), close rate (won of shows) and days to close (booked → won), plus a table per year; Sales Data's own booked count beside it as a check. Calendly's past meetings: UNKNOWN (the engine does not read them). The Capacity "Days to close" tile uses this history when Sales Data has no signed deal. (2) **Mark past deals Won (Cole, you confirm):** deals Won in Close or signed in HQ that Sales Data does not have as Won; tick, confirm, and only Stage, Deal Closed?, Deal Closed Date and an empty Offer Amount change (25 a press, an Activity row each; Close never changes). (3) **Call length from the calendar:** the calendar service now returns the linked meeting type's length (Calendly 45 min); capacity counts 45-minute slots; Capacity settings → Call length is only an override (empty = the calendar's). (4) **Pipeline and Funnel are one Pipeline view**; "now / before" read "This period / Previous period". (5) **Pricing calculator rebuilt** (no sheet read, no plan labels): one main input (meetings or new clients a month) + cost per service, average LTV, business net profit rate, owner take-home rate; it works backwards to emails, inboxes, domains, Dulcy's cost, margin, price and take, what the client pays and makes. Grey averages are live from the engine (campaign replies / interested / meetings, Sales Data show / qualified / close, $2.50 inbox) or a fixed default; tap one to change it for that screen. (6) **Contracts tab** in Sales (and a Contracts button at the top): deals ready for a contract with Draft contract, out for signature, signed. (7) **Fix it remembered:** "Have Cole fix it" (won in Close, not in Sales Data) and the Data to fix buttons now read "Already on Cole's list" after a refresh while the task is open. Deploy note: redeploy the calendar service too (`services/dulcy-calendar`) for the 45 min.
- **2026-11-29 (Onboarding (Atlas), Phase 1):** new `atlas.onboard_prepare`: one checklist per new client (11 steps read from Airtable, Close, EmailBison), Atlas's "Onboard <client>" task with real steps, a duplicate client → Riley issue, and when payment + form are in: one random mailbox password on the Onboarding record, a Draft purchase request through HQ Buy + the free quote, ONE "Onboard <client>" card. ✅ (`atlas.onboard_approve`) approves exactly that quote. Form reminders wait as ready-to-send text (no send path). The first campaign waits for form + call and launches the day warm-up ends (plan state `warmup_wait`). HQ client page: Onboarding section. Off until `ATLAS_ONBOARDING=on`; dry run until in `LIVE_STAGES`. See "Onboarding (Atlas)".
- **2026-11-29: inboxes per campaign = the old Campaign Center's cap.** When a plan reaches the build, Atlas gives the campaign at most what its list can keep busy: each part (Generic / Direct) up to leads ÷ 2 days ÷ 15 a day, rounded up (Dulcy test: 401 + 196 leads → 14 + 7 = 21), instead of every free inbox (it had 156 and the build refused). Too many already linked are cut to that number. A plan stuck after a failed build resumes at the inbox step with `docker compose exec engine node dist/src/cli.js campaign-plan-resume <plan id>` (no re-planning). n8n: `n8n-mcp-all --yes` switches "Available in MCP" on for every workflow, and every workflow the engine saves keeps it on.

- **2026-11-29 (Deploy needed):** HQ now tells you when code is merged on GitHub but not running on the server yet (before, Riley only said so in a Slack DM). To-do gets one item "Deploy needed: 5 changes waiting" with who made what (Riley / Sienna / Claude, from the merged branch names), up to 8 PR titles with links and a **Copy command** button; Today gets a small banner at the top; your phone gets one push per waiting batch. It goes away by itself after a deploy. Owner only. Needs a read-only `GITHUB_TOKEN` (one-time setup in "Deploy needed"); `deploy.sh` now bakes the running commit into the engine (`ENGINE_COMMIT`, also on `/health` as `commit`). See "Deploy needed".
- **2026-11-29 (Campaigns reads like the old Campaign Center):** Alex: "our old Campaign Center looked so nice and now the new one is too blah". HQ → Campaigns is now one row per campaign with the old columns: Progress (% + purple bar) · Total leads · Contacted · Emails sent · Emails / positive reply ("1 / 497") · Emails / meeting ("—" when none) · Replies · Bounces · Interested · Meetings (count, its % under it, a pill) · Actions. The name sits alone (2 lines, full name on hover / its page) with small chips: stage, one short issue chip (tap or hover for the full text), the sending inboxes ("100 inboxes" + spam / warm-up off / at risk / resting chips). The pills (Good · Ideal · Average · Not ideal · Bad) are the old interface's own bands (`airtable/custom-elements/campaign-center/source.tsx` kpiPresentation; the Campaigns table has no rating field): reply % of contacted <1 / <2 / <3 / <5 / 5+; interested % of replies <5 / <10 / <15 / <20 / 20+; meetings % of interested <10 / <20 / <30 / <40 / 40+; bounce % of contacted <1 Good … 4+ Bad. The engine reads the Bounced count and the table's own rate formulas (`hq/campaignKpi.ts`); nothing sent yet = "—", no pill. Pause (at once) and Launch (asks once more) on each row are the campaign page's existing engine buttons (owner only; the server checks again). Phone and tablet: a card per campaign, the same numbers in a 2-column grid. Past uses the same columns.
- **2026-11-29 (task progress and estimates; agents move their own tasks):** every agent task in HQ (Team, "Working on", the agent's page, a client's page; phone and desktop) has a slim progress bar and one line: "Step 3 of 5 · Testing the fix" (or the stage: Not started / In progress / Waiting on you / Done) and the estimate "Usually ~2 h · expected by 4:30 PM ET" from the agent's own past tasks (median of 3+, else "No estimate yet"). Never a percentage. The campaign pipeline fills its 17 real steps. Riley's and Sienna's routines now get a signed 72-hour update link per HQ task in each start and post in progress / steps / done to it; a task still "Not started" 30 minutes after its start is re-sent once. Task changes move open HQ pages live. See "Task progress and estimates".
- **2026-11-29 (urgent phone calls):** for something urgent the agent now phones Alex's mobile (only `URGENT_CALL_TO`, never a prospect or client) from the Twilio number in its own voice, then texts the HQ link: ready to sign / start / onboard (Echo, conservative), a meeting booked for today, a campaign auto-paused for bounces or a launch refused, Riley system down. Quiet hours 22:00-07:00 New York (push only; called at 07:00 if not handled; system down calls anyway), each item once, 3 calls an hour, 10 a day. HQ → Notifications → Urgent phone calls (owner only, Test call). Off until `URGENT_CALLS=on` and the Twilio values are set. See "Urgent phone calls".
- **2026-11-29 (voice: the first Call Ada tap, the call greeting):** the first Call Ada tap on a phone no longer closes the call (it was re-made with Today's header when Today's data arrived; calls now live in one `VoiceHost` outside the pages); while iPhone asks for the mic the call waits, and "denied" is a message on the call screen. Every call opens with the agent greeting you (New York time of day, "Alexander" / the member's first name, 13 phrasings per agent, never one of its last 3, made ahead so it plays ~0.2 s after the tap, saved in the chat, once per call). Route `POST /hq/api/voice/greet`, table `hq_voice_greetings`. See "Talk to the agents". Tests: `engine/test/hqVoiceGreeting.test.ts`, browser check `hq/web/scripts/voice-call-check.mjs`.

- **2026-11-28 (no lost replies + AI reply settings per client):** new engine job `inbox.reconcile` (Echo): 15 minutes after each EmailBison reply webhook and every hour, it checks every reply of the last 7 days has its Airtable Emails row, creates the missing ones the way the n8n intake does, adds a newest reply a row missed, and lists replies whose client or campaign is unknown (HQ `GET /hq/api/inbox/reconcile`: "N replies recovered today"). Dry run until `inbox.reconcile` is in LIVE_STAGES. New read-only settings check (`GET /hq/api/clients/<id>/replier/check`, `GET /hq/api/clients/replier/check`). New-client setup: Atlas drafts the client's AI reply settings (safe defaults) and posts one card; ✅ writes them (`atlas.replier_apply`), Request changes posts round 2, ❌ keeps the defaults. See "No lost replies" and "AI reply settings per client" and `hq/inbox-engine-2026-11-28.md`.
- **2026-11-28 (the SOP list ladder):** Alex: "It's 3000+. Also at the end it's very rare to find 4 valid contacts per company. Look at my original SOP." and "a minimum of 2,000–3,000 leads, but the idea is as many as possible … if this was a full campaign I'd want to go all the way, like 10/20k". The lead list no longer pulls lead goal ÷ 4 companies: it climbs 1,000 → 4,000 → 10,000 → 20,000 → TAM, measuring verified leads per company after each rung. Proven audience (top off) = as many as the TAM and the client's inboxes allow; a test = 2,000+ and stops at the first rung that reaches it, past 4,000 companies only with your ✅ (new Decision "Approve List Size", engine step `campaign.ladder_approved`, plan state `approval_ladder`). Each rung searches and pays for new companies only. HQ shows the ladder on the lead list page; pushes say "Expand companies to 4,000". See "The list ladder" under Campaign creation, part 1.

- **2026-11-28 (everything writes back at once; HQ updates live):** Alex: "as soon as something finishes it should write back automatically … 9 minutes is a valuable amount of time." Every job end now kicks the Airtable bridge and the Decisions loop (always, with or without the Airtable webhook), so results, card result lines and new cards land in seconds; a plan step that presses a button gets its next job started at once; the worker wakes the moment a job is queued; a plan waiting on the client, the spintax or an inbox pick moves within 30 s of the change (was 5 minutes); a client's answer in the HQ portal starts the pipeline at once. HQ drops its cached copy of what changed and every open page updates itself (no refresh). See "Everything writes back at once" and `hq/instant-audit-2026-11-28.md`.
- **2026-11-28 (HQ code scrub, `hq/code-scrub-2026-11-28.md`):** an error after a voice answer has started streaming now ends that answer (it threw a second time past every catch, which can stop the whole engine process); a JSON body of `null` or a number answers 400 instead of 500; `?limit=-1` / `2.5` and over-long ids answer normally; Clients "This month" / profit periods, meetings counted per period, and the portal's upcoming meetings and "feedback due" use the New York day (the UTC day turned over at 7-8 pm ET: on the 30th, "This month" showed December). Tests: `engine/test/hqCodeScrub.test.ts`.
- **2026-11-28 (Check TAM before the sample):** the campaign pipeline runs Check TAM (free count) right after Generate Filters and before the first 100 companies, writes it to TAM Check (same shape as the button) with a plain "small" note when needed, and never blocks on a failed count. New plan state `tam` ("Check TAM"), engine step `leadlist.tam`. See "Check TAM" in section 2.
- **2026-11-28 (money needs Google sign-in):** `MONEY_REQUIRES_GOOGLE=on` (off by default) makes every owner money route need a Google sign-in session (Google 2-step); a password session gets "sign in with Google to see money" and a card with a sign-out-and-use-Google button. See "Money needs Google sign-in".
- **2026-11-28 (HQ round 6):** Today's "emails sent this week" reads EmailBison (the Airtable Email Analytics table it read had no rows after 2026-08-14, so it said 0); Ada's brief has its detail back; Finances lists and edits every P/L sheet expense line (personal and company); Plaid reads saved balances by default and live ones only on Refresh live balance; Agent conversations shows real hand-offs. See "HQ round 6".
- **2026-11-28:**
  - **HQ round 6** (Alex): each agent its own voice (table in "Talk to the agents"); **Mute** during a voice talk; a light-green **Call Ada** button on Today; a **brief** box on New campaign that Atlas plans from; **Request changes** on every Decision card (back to the agent that made it); Issue / Checked / Proposed as short readable lines. See "HQ round 6".
  - **One command connects every service** (Alex: "all the tools should be connected to the agents"): `hooks connect` (dry run) then `hooks connect --yes` wires EmailBison (every workspace with a key), Close and n8n (credential, error workflow, and cards for the n8n changes); secrets are made and kept sealed in Postgres (`hook_secrets`). Alex's part is Slack and Fathom only (`hooks secret slack|fathom`, hidden). HQ → Team → Connections shows each source. See "Agents start instantly (engine)" → Set it up.
  - **Agents start instantly** (Alex): Echo, the bounce check, Riley, Cole, the Won sync, Sienna's scripts, the campaign pipeline (Atlas plans, Scribe copy), Atlas's to-do list, Ledger's purchase check, account health, the Airtable buttons and the Decisions loop now start on their event (webhook `/hooks/<source>`, an HQ action, or another job finishing), with an hourly backup sweep instead of their timers once each webhook is set up. Set-up and the full table: "Agents start instantly (engine)".
- **2026-11-24:**
  - **Generate Filters works for every niche** (section 2a, Alex's goal of 2026-11-23): 500 lookalike companies for the analysis (was 20); industry labels only when 60%+ of them carry them (either/or; none = no industry filter); a soft lead goal (campaign inboxes x 14 / 3, else 3,000 leads); auto-widen in a fixed order with free counts, never geography; the message shows the goal, the count, the labels with their numbers and what was widened.
  - The "ecom adds E-COMMERCE" rule is replaced by the 60% label rule.
  - A sample under 80% fit now reads as a warning ("Below 80% fit (warning): review before approving"); it never blocks Expand.
- **2026-11-23:**
  - "ecom", "e-commerce", "DTC", "online store" or "Shopify" in the targeting sentence adds E-commerce as an either/or industry next to the product industry (Alex: or, never and).
  - Employee ranges snap to DiscoLike's size steps (1-10, 11-50, 51-200, 201-500, ...): "10 to 200" = 11-200 (Alex).
  - Fixed: Generate filters ignored "between 10 and 200 employees" (only "10-200" / "10 to 200" worked), so no employee filter was set.
  - New: **Campaign Center buttons on the engine** (section 2b): Build, Launch (all launch checks first; any fail = nothing launched), Pause, Update Senders (pause, change, start again when running), Top Up (top-up rule from the campaign's numbers). The bounce check now honours **Skip Bounce Pause**.
  - New: **Check TAM** on the engine (free count, replaces the n8n TAM workflow), **Restart Companies** (backup, then clear and reset), **Skip Enrichment** (to QA without writing the stage directly). Deep review of companies runs by itself when its box is ticked.
  - Fixed the Engine page error ("No field with ID ... in table 'Lead Lists'"): the page no longer reads the table's hidden primary field. The page now also has Contact Source and Use LeadMagic.
  - Build Campaign sizes the daily limits to the campaign's inboxes. A limit copied from a bigger campaign (live: 2,325 a day on 7 inboxes) is lowered to what the inboxes can send.
  - Tested live: launch, then pause, of a built campaign works (test campaign 653: 0 emails sent, then deleted).
  - From 2027-01-01 legacy contact options automatically use the Contacts run; DiscoLike retirement headers are logged as warnings.
  - **DiscoLike Contacts Run is the default Contact Source** (also when the field is empty). The legacy options run only when picked on purpose. MillionVerifier stays after it; LeadMagic only when ticked.
  - Fixed: the Contacts tab could miss contacts or have gaps (a ContraGen batch and the next DiscoLike batch could share a batch number; rows were written at fixed places that shifted after cuts). Every Find Contacts press now ends with a clean rewrite of Contacts and Contacts (Cut) from the engine's saved contacts.
  - MillionVerifier and LeadMagic jobs are named after the lead list.
  - New server command `mv-compare`: compares MillionVerifier's verdicts with DiscoLike's email check.
  - New Contact Source "DiscoLike Contacts Run" (DiscoLike's new one-step contact search).
  - A later switch to ContraGen never re-pays companies a Contacts Run already searched.
  - DiscoLike's own email status is kept on each contact.
  - A Find Contacts run that saved contacts but failed writing the Sheet now catches up on the next press.
  - Rate-limit messages show DiscoLike's reason.
- **2026-11-22:**
  - No credit cap on DiscoLike.
  - DiscoLike rate limits make the job wait instead of failing.
- **2026-11-21:**
  - DiscoGen deep review for companies and contacts.
  - Enrichment fallback phrases that fit the email copy.
  - Verify keeps enrichment columns.
- **2026-11-20/21:**
  - Full list path on the engine: filters, sample, expand, contacts, ContraGen, Verify (MillionVerifier + LeadMagic), automated QA, Build Campaign.

## Decisions (Slack ✅/❌), added 2026-11-24

**What it is:** how agents ask Alex. An agent (or anyone) adds a row to Airtable **Decisions** with Status **New**. Within 30 seconds the engine posts it to Alex's Slack decisions channel (ID C0B581HNSMR):

- one short message: who and what, **Issue**, **Checked**, **Proposed**, then what happens on ✅ (if anything);
- the long details go in the thread.

**Deciding:** the bot pre-adds ✅ and ❌ under each message (needs the `reactions:write` scope); tap one. The bot's own reactions never count. Only Alex's and Josh's reactions count. ❌ wins if both are there. You can also set Status to **Approved** or **Rejected** in Airtable.

**What happens next:** Status becomes Approved, Decided By/At are filled, the action runs, and **Result** plus a thread reply say what happened (Done / Failed). Approved with no action = just recorded.

**Actions so far:** **Send Reply**: sends the approved text in the prospect's EmailBison thread (reply-all, right workspace). Action Input: `{"workspaceId": 66, "replyId": 123, "message": "...", "emailsRecordId": "rec…", "latestReplyAt": "…"}`.
- Never sent twice for one decision.
- If the prospect wrote again after the draft, nothing is sent: it asks for a redraft.
- Dry run until `decision.send_reply` is in LIVE_STAGES.

**Server settings:** `SLACK_BOT_TOKEN` (required), the bot invited to #dulcy-decisions.

## Campaign numbers in Airtable, added 2026-11-24

Every bounce check (every `BOUNCE_CHECK_EVERY_MIN` minutes, all workspaces) also writes each campaign's live EmailBison numbers into Airtable **Campaigns**, matched on **ID**:
- Emails Sent, Unique Replies, Interested
- Bounced, Total Leads Contacted, Progress

This covers paused campaigns too, and runs every day of the week. Only records whose numbers changed are written. The bounce check message says how many were updated. A failed write never stops the check. (Before this, two Airtable automations did it Sun–Thu only, so Bounced looked too low.)

## Echo: replies drafted for you, approved in Airtable or Slack (2026-11-24)

**What happens:**
1. **Find.** Every `SEAN_EVERY_MIN` minutes Echo finds interested replies waiting on Dulcy from the last 14 days. It skips threads the client handles, and threads that are booked or closed.
2. **Draft.** Echo drafts each answer with Claude, using:
   - your rules, Echo's skill, your Drive SOP findings and the creator methods;
   - the client's own file;
   - that client's real threads that **booked a meeting**;
   - the replies you approved before.
3. **Times.** Two real open times come from the client's own connected calendar, never a time already offered to another prospect in the last 3 days. If there's none, Echo uses the client's saved booking link. When the prospect picks a time, Echo books it (see "Echo books the meeting itself" below).
   - **Per-client controls (Inbox Manager → Dulcy Reply Agent screen):** Echo follows each client's own settings:
     - **Enabled** off → Echo drafts nothing for that client (Lead Flo, cancelled).
     - **Reply Controls → Client reply handoff:** *All replies* = the client answers its own replies, Echo stays out (MJJ). *After first agent reply* = Echo answers once, then the client takes over (no follow-ups).
     - **Reply types:** only the ticked types get a draft; others are skipped with the reason shown.
     - **Response Style:** tone, length, agent name, goal, language, templates per reply type, and the **Inbox manager instructions** box (your custom prompt for that client).
     - **Not-interested reply:** on → one courtesy reply following its instructions; off → no reply.
     - **Knowledge Base links:** the only links Echo may share (videos, decks). Add the link there and Echo can send it.
     - **Follow-ups tab:** the plan (steps, delays) and the follow-up instructions box.
     - **Calendar:** booking link, and the switches to stop offering times or links.
4. **Where the draft lands.** On the reply's row in Airtable (Reply Queue): Draft, State "Needs Approval", Intent, **Echo Reason**, and **Echo Needs Your Input** when a fact is missing. It is also posted to Slack.
5. **Catch-up: nothing waits forever (Alex, 2026-11-28).** Every Echo run (each new reply, and the backup sweep at least **every hour**, whatever `SEAN_DRAFT_BACKUP_EVERY_MIN` says) looks at every reply of the last **14 days** that still has no draft and drafts it, the longest waiting first (up to `SEAN_MAX_PER_RUN`, 20, a run).
   - **One bad reply never blocks the rest.** If one fails (Airtable refuses the write, Claude's answer is unusable, no client file for that workspace), Echo notes it and drafts the others. Next run it tries that one again.
   - **Three strikes.** After **3** failed runs on the same message Echo stops trying it. The Inbox shows **"Echo couldn't draft: <reason>"** on that thread (and a red "Echo couldn't draft" tag); the Activity Log gets one row ("Echo couldn't draft 1 reply after 3 tries: a person answers it"), and Riley gets it as a System Issue (`riley.collect`). Answer it in EmailBison yourself. If the prospect writes again, that is a new message and Echo tries it afresh.
   - **An outage is not the replies' fault:** a rate limit, a connection error, or every reply in a run failing the same way does not count as a try; the run fails and is retried (and Riley sees the failed job).
   - **Never two drafts for one message:** a reply Echo already handled, or a row that already holds a draft for this exact message (waiting for approval or being sent), is left alone.
   - **Client settings still apply:** Approval Required = a draft that waits for a person; client handles its replies = nothing drafted.
   - Kept in the engine's table `echo_draft_failures` (the Emails record id, the reply time, the error; no prospect data).

**Approving.**
- **Airtable:** Human Action = **Approve Draft** (sends the draft) or **Send Edited Reply** (sends Custom Reply).
- **Slack:** ✅ presses the same Approve. ❌ (or Skip in Airtable) skips.

**Sending.** One sender for every client. It sends once, to the prospect only, with the client's CC/BCC from the Reply Agent settings. It refuses when:
- the prospect wrote again;
- the thread has newer messages;
- our side already answered;
- a [GAP] marker is left in.

**After sending:**
- Interested threads are set to **Scheduled** with a **Due At** (the first follow-up). Not-interested, stop and booked threads show **Sent** and get no follow-ups.
- Last Email Sent = By Dulcy.
- A Reply Learning row is saved as **Approved**, and Echo learns from it.
- **Echo learns (round 9, 2026-11-29), in 3 lines:** (1) every reply a person sends through the engine sender saves a Reply Learning row (Echo's draft + what went out); (2) every edit sent from HQ Inbox and every "Ask Echo to rewrite" note is also kept per client (`echo_lessons`); (3) when Echo drafts for that client it reads the newest 8 approved replies (last 120 days) and the newest 6 HQ changes, and copies their style, never their facts.
- The Slack thread says "Sent".

**Always mirrored.** Sent or skipped from either Airtable or Slack shows in both.

**Switches (server .env):**
- `SEAN_EVERY_MIN` (0 = off) plus `sean.draft` in LIVE_STAGES (otherwise a dry run: Claude is not called).
- `REPLY_SENDER=on` plus `reply.send` in LIVE_STAGES. Only after the old n8n replier is off (`automations/n8n-fix.mjs`, FIX=replier-off).
- `CALENDAR_READER_TOKEN` for client calendars.
- `SEAN_FOLLOWUPS=on` for follow-ups (below). Only after the old n8n follow-up timer is off (FIX=followup-arm-off).

### Echo follows each client's send settings (2026-11-25)
Echo reads every setting on the client's Reply Agent settings row (Inbox Manager → Dulcy Reply Agent).
- **Default Mode.**
  - *Approval Required* (every client today): every draft waits for your Approve or ✅. Nothing changes from before.
  - *Auto High Confidence:* Echo sends by itself only when its confidence is at or above **Minimum Auto Confidence** (92% today).
  - *Autopilot:* Echo sends by itself.
- **Routing groups (per reply type):** a group's mode wins over the Default Mode. *Do Not Reply* types (Unsubscribe, Hostile) are always skipped.
- **OOO Mode = Auto Send:** out-of-office replies may go out by themselves.
- **Always Require Human Review:** the ticked reply types always wait for you, whatever the mode.
- **Max Automatic Replies:** at most this many automatic sends per thread (3 today). After that, you approve.
- **Not Interested Nudge:** ticked → one courtesy reply to "not interested".
- **Out-of-office and not-interested first replies** are drafted only for clients that turn them on: out of office when *Out of Office* is a ticked reply type (or OOO Mode = Auto Send); not interested when the Not Interested Nudge is on. An out-of-office reply is one or two lines, no pitch, and the first follow-up waits until the day after their return date.
- **Office hours** (Timezone, Office Start/End, Exclude Weekends, Exclude US Holidays): automatic sends wait for the client's office hours. Replies you approve go out at once.
- **Never sent automatically:** a draft that needs your input, has a [GAP] or placeholder, or a client that is switched off. All the sender's checks still run.
- **What you see:** an automatic send has no ✅ card. It shows in the Activity log ("Auto-reply queued") and the Slack/Airtable thread says "Sent (approved in auto-send, client settings)". It is not saved as a reply you approved, so Echo doesn't learn from its own sends.
- **Off switch (server .env):** `SEAN_AUTO_SEND=off` → every reply waits for a person, whatever the settings say.

### Echo's follow-ups (2026-11-24)
Your rule: keep following up on a positive reply until they answer or say stop.
1. **When.** A thread is Scheduled with a Due At after every reply we send. Out-of-office and check-back-later replies keep the return date the old intake gave them.
2. **Draft.** When Due At passes and the prospect still hasn't answered, Echo drafts the next follow-up. Each one must have a real reason: their open question, the promised next step, or one new true point. Never "just bumping this". Out of office: welcome back + the open point.
3. **Approve.** Same as replies: the draft lands on the row (Reply Queue) and in Slack as "Follow-up N to …". ✅ or Approve sends it. Nothing goes out without you.
4. **How many.** The client's **Follow-up Plan JSON** (Reply Agent settings: steps with a delay and what each should do). No plan saved: 3 follow-ups at 2, 3 and 5 business days. Then one polite close-the-loop note 7 days later, then the thread is marked **Thread Complete**. A plan with `enabled: false` means no follow-ups for that client.
5. **Stops.** Any answer from the prospect, a stop or unsubscribe, booked/closed, Not Interested, DNC or client-handled. If the prospect wrote, it becomes a normal reply for Echo. If someone already followed up by hand after the draft, the sender refuses to send a second one.

### Echo books the meeting itself (Alex, 2026-11-27)
Your words: "If they respond 'yes, could we do Wednesday at 5 PM' and it's still available, the AI agent should say 'you're all squared away' and have it automatically book."

**How it works:**
1. **The prospect picks a time.** One of the 2 times Echo offered ("Wednesday at 5 works"), or their own exact day and hour ("could we do Thursday 10:30?").
   - Echo works out the exact slot in the client's time zone.
   - It checks it: the day they named matches; 1 hour to 30 days away; inside the client's office hours; not a weekend or US holiday if the client turned those off.
2. **Live check.** Echo asks the client's own calendar if that slot is still free.
   - **Free:** the draft is a short confirmation: "Hi Jane, you're all set for Wednesday, Dec 3 at 5:00 PM ET. A calendar invite with the video link is on its way."
   - **Taken or outside hours:** the draft offers 2 other specific times. Never a booking link unless nothing else works.
   - **Vague** ("sometime next week", "Tuesday works" with no hour): 2 specific times, no booking.
   - **No calendar, or connected before booking existed:** the draft says "Wednesday, Dec 3 at 5:00 PM ET works. I'll send the calendar invite over shortly." A person sends the invite. You get one HQ ask per client: "Reconnect <client>'s calendar so Echo can book meetings".
3. **Approval.** Same as every reply, per client (Reply Agent settings):
   - *Approval Required* (the default): **one card**, "Book Wed Dec 3, 5:00 PM ET + send confirmation". One approve (Airtable, Slack ✅ or HQ Send) does both, in that order: book, then send.
   - *Autopilot / Auto High Confidence*: Echo books and confirms by itself, inside office hours only.
   - A "send the invite by hand" draft always waits for a person.
4. **Booking** (job `calendar.book`):
   - The calendar service checks free/busy again right before booking.
   - **Google:** an event on the client's main calendar, the prospect invited, a Google Meet link. Google emails the invite.
   - **Calendly:** a booking on the client's chosen meeting type. Calendly sends its own confirmation.
   - **Outlook / Microsoft 365:** an event on the client's main Outlook calendar, the prospect invited, a Teams link when their account has Teams (work accounts; a personal Outlook.com account gets no video link). Outlook emails the invite.
   - **Cal.com:** a booking on the client's chosen event type. Cal.com sends its own confirmation.
   - **GoHighLevel:** the prospect is added (or updated) as a contact, then an appointment on the client's chosen calendar. GoHighLevel's own confirmations and workflows run.
   - **HubSpot:** a booking on the client's chosen meeting link. HubSpot sends its own confirmation and logs the meeting on the contact.
   - A required question on the booking form that Echo can't answer truthfully (a dropdown, a consent checkbox) stops the booking with a clear reason: make that question optional in the client's tool.
   - Same approval never books twice (fixed booking key). It books only on the thread's own client calendar.
   - **If the time is gone or the booking fails, nothing is sent.** The draft changes to 2 other times and a new card comes back.
5. **After booking**, the Emails row gets what a booked meeting always gets:
   - **Opportunity Status = WON.** Your existing Airtable automation "Webhook to Make for WON" then sets Pipeline Stage, tags the EmailBison lead "Meeting Booked", adds 1 to the campaign's Meetings Booked, and posts "New Meeting Booked" to the client's Slack (Make "[9.0 CLIENT] Booked Meetings").
   - **Pipeline Stage = Booked Meeting.**
   - **Date of Call Booked** = the call's day.
   - **Meeting Booked At** = when it was booked.
   - Follow-ups closed, an Activity Log row ("Meeting booked: Jane Doe at Acme, Wed Dec 3, 5:00 PM ET").
   - Then the confirmation goes out through the normal sender.
6. **HQ Inbox:** a draft that books shows "Books Wed Dec 3, 5:00 PM ET". A booked thread shows "Booked: Wed Dec 3, 5:00 PM ET (Google Meet)" with an **Open** link.

**Client settings it follows:** Default Mode, routing groups, Minimum Auto Confidence, Max Automatic Replies, Always Require Human Review (same as replies), and Timezone, Office Start/End, Exclude Weekends, Exclude US Holidays (when a meeting may be booked). The calendar's own rules (working days, hours, meeting length, buffer, notice) apply on top.

**Switches (server .env):** `calendar.book` in LIVE_STAGES (until then, an approve is a dry run: nothing is booked or sent), and `CALENDAR_BOOKER_TOKEN` (without it Echo drafts "I'll send the invite over").

#### What Alex must do (once)
1. **Google Cloud console** (the OAuth app the calendar service uses):
   - Google Auth Platform → **Data Access** → Add or remove scopes → add `https://www.googleapis.com/auth/calendar.events.owned` ("See, create, change and delete events on Google calendars you own"). Save.
   - It is a **sensitive** scope. **Verification Center** → submit for verification: a short justification ("Dulcy's reply agent books the meeting time a prospect agreed, on the client's own calendar, with a Google Meet link and the prospect invited; it reads free/busy to offer open times") and an **unlisted YouTube demo video** showing the consent screen and a booking.
   - Until Google approves, clients see an "unverified app" screen. They click **Advanced → Go to (app)**. This works for up to 100 users.
2. **Calendly developer app:** tick users:read, event_types:read, availability:read, scheduled_events:read, **scheduled_events:write** (this one books), locations:read. Save.
3. **Every connected client reconnects once.** HQ → client → AI replier → Calendar → **Get calendar link** → send it. Until then their status says "Connected – reconnect to allow booking" and Echo drafts "I'll send the invite over".
4. **Booker token + deploy** (SSH in: `ssh -o ServerAliveInterval=30 root@178.156.132.86`), after this branch is merged to main:
   ```
   cd /opt/dulcy-os && git pull
   # 1. a new token only the engine holds; it can book, nothing else
   TOKEN=$(openssl rand -hex 32)
   cp /opt/dulcy-calendar/data/private/config.json /opt/dulcy-calendar/data/private/config.json.bak-$(date +%F)
   python3 -c "import json,sys; p='/opt/dulcy-calendar/data/private/config.json'; c=json.load(open(p)); c['bookerToken']=sys.argv[1]; json.dump(c,open(p,'w'),indent=1)" "$TOKEN"
   # 2. deploy the calendar service code
   cp /opt/dulcy-calendar/app/calendar-http.mjs /opt/dulcy-calendar/app/calendar-http.mjs.bak-$(date +%F)
   cp services/dulcy-calendar/*.mjs /opt/dulcy-calendar/app/
   docker restart dulcy-calendar
   docker logs --tail 5 dulcy-calendar        # expect "Calendar connection service ready"
   # 3. the engine: token, then the live stage
   echo "CALENDAR_BOOKER_TOKEN=$TOKEN" >> /opt/dulcy-os/engine/deploy/.env
   # edit LIVE_STAGES in that .env: add calendar.book (comma-separated, next to sean.draft and reply.send)
   bash engine/deploy/deploy.sh
   ```
   - The calendar service's `/calendar/admin/*` routes are not public (Traefik leaves them out); the engine reaches them inside the Docker network.
   - A failed connect or booking now writes one line to `docker logs dulcy-calendar` with the route and the reason (no tickets, codes or emails).

#### More calendars: Outlook, Cal.com, GoHighLevel, HubSpot (2026-11-27)
HQ → client → AI replier → Calendar → **Get calendar link** now offers 6 calendars: Google Calendar, Outlook / Microsoft 365, Calendly, Cal.com, GoHighLevel, HubSpot Meetings. Echo reads open times and books on all 6 the same way.

| Calendar | How the client connects | Setup on your side |
|---|---|---|
| Outlook / Microsoft 365 | Signs in with Microsoft | Once: a Microsoft (Entra) app, below |
| HubSpot Meetings | Signs in with HubSpot | Once: a HubSpot developer app, below |
| Cal.com | Pastes an API key on our page | Nothing |
| GoHighLevel | Pastes a Private Integration token + Location ID | Nothing |

**Status in HQ / `calendar-test`:** "Connected – booking allowed", "Connected – reconnect to allow booking" (a permission is missing), or "Reconnect required" (the key was deleted or access expired). Then send the client a new link.

##### 1. Microsoft app (Outlook / Microsoft 365), once
1. Go to **entra.microsoft.com** (sign in as Dulcy's Microsoft admin) → **Applications → App registrations → New registration**.
   - Name: `Dulcy Calendar`.
   - Supported account types: **Accounts in any organizational directory (Any Microsoft Entra ID tenant – Multitenant) and personal Microsoft accounts (e.g. Skype, Xbox)**. Booking works for both kinds; personal accounts just get no Teams link.
   - Redirect URI: platform **Web**, `https://n8n.dulcy.io/calendar/callback`.
   - Click **Register**.
2. **Overview** → copy the **Application (client) ID**.
3. **Certificates & secrets → Client secrets → New client secret**. Description `dulcy-calendar`, expiry 24 months → **Add**. Copy the **Value** (not the Secret ID); it is shown once. Put a reminder in your calendar to renew it before it expires.
4. **API permissions → Add a permission → Microsoft Graph → Delegated permissions** → tick **offline_access**, **User.Read** (usually already there) and **Calendars.ReadWrite** → **Add permissions**. No application permissions. You don't need "Grant admin consent" for Dulcy's own tenant.
5. **Branding & properties** → Publisher domain `dulcy.io` (verify it if asked). UNKNOWN: some client companies block apps from unverified publishers. If a client sees "Need admin approval", their IT admin approves "Dulcy Calendar" once (Enterprise applications → Admin consent requests), or you finish **Publisher verification** (needs a Microsoft Partner ID).
6. Put the ID and secret on the server (below, `PROVIDER=microsoft`).

##### 2. HubSpot developer app, once
1. Go to **developers.hubspot.com** → sign in to (or create) Dulcy's **developer account**.
2. **Apps → Create app** (a public app, left unlisted; no Marketplace listing).
   - **App info:** name `Dulcy Calendar`.
   - **Auth** tab: Redirect URL `https://n8n.dulcy.io/calendar/callback`.
   - **Scopes** → add as **Required**: `scheduler.meetings.meeting-link.read` (meeting links and their availability), `crm.objects.contacts.write` (a booking creates the contact) and `oauth` if it isn't already there.
   - **Create app** / Save. Copy the **Client ID** and **Client secret** from the Auth tab.
   - UNKNOWN: HubSpot is moving apps to its new "projects" developer platform. If your account only offers that, create the app there with the same redirect URL and the same 3 scopes as required scopes.
3. Put the ID and secret on the server (below, `PROVIDER=hubspot`).

##### 3. Put a client ID and secret on the server (Microsoft or HubSpot)
SSH in (`ssh -o ServerAliveInterval=30 root@178.156.132.86`), then run this once per provider. Neither value is shown on screen or saved in the shell history:
```
PROVIDER=microsoft          # or: hubspot
cp /opt/dulcy-calendar/data/private/config.json /opt/dulcy-calendar/data/private/config.json.bak-$(date +%F-%H%M)
read -r -p "Client ID: " CID; read -r -s -p "Client secret: " CSEC; echo
CID="$CID" CSEC="$CSEC" PROVIDER="$PROVIDER" python3 -c "import json,os; p='/opt/dulcy-calendar/data/private/config.json'; c=json.load(open(p)); c.setdefault('apps',{})[os.environ['PROVIDER']]={'clientId':os.environ['CID'],'clientSecret':os.environ['CSEC']}; json.dump(c,open(p,'w'),indent=1)"
unset CID CSEC
python3 -c "import json; print(sorted(json.load(open('/opt/dulcy-calendar/data/private/config.json'))['apps']))"   # expect your provider in the list
docker restart dulcy-calendar
docker logs --tail 5 dulcy-calendar        # expect "Calendar connection service ready"
```
Deploy the new code first (after this branch is merged to main):
```
cd /opt/dulcy-os && git pull
mkdir -p /opt/dulcy-calendar/app/bak-$(date +%F) && cp /opt/dulcy-calendar/app/*.mjs /opt/dulcy-calendar/app/bak-$(date +%F)/
cp services/dulcy-calendar/*.mjs /opt/dulcy-calendar/app/
docker restart dulcy-calendar
bash engine/deploy/deploy.sh               # the engine and HQ (new provider list)
```
Cal.com and GoHighLevel work right after the deploy: there is nothing to add to `apps`.

##### 4. What the client does (Cal.com and GoHighLevel)
The link's page shows these steps too.
- **Cal.com:**
  1. Sign in to Cal.com as the invited email.
  2. **Settings → Developer → API keys → New** (or **+ Add**). Name it `Dulcy`, choose **Never expires** (or the longest option), **Save**.
  3. Copy the key (it starts with `cal_`) and paste it on the Dulcy page.
  4. Pick the event type and their time zone. The event type's own hours, length and buffers decide the times.
  - The key must belong to the invited email, or the page refuses it.
  - To stop Dulcy: delete the key in Cal.com.
- **GoHighLevel** (Twenty West):
  1. Open the sub-account that has the booking calendar.
  2. **Settings → Private Integrations → Create new Integration**, name `Dulcy`.
  3. Tick **View Calendars** (calendars.readonly), **View Calendar Events** (calendars/events.readonly), **Edit Calendar Events** (calendars/events.write) and **Edit Contacts** (contacts.write). **Create**, then copy the token.
  4. Paste the token and the **Location ID** (Settings → Business Profile, or the part after `/location/` in the address bar) on the Dulcy page.
  5. Pick the calendar and the time zone.
  - UNKNOWN: GoHighLevel's exact scope labels may read slightly differently. The scope codes in brackets are the ones that matter.
  - GoHighLevel shows no account email for a token, so the check is that the token works on that Location ID, plus the one-time link.
  - Without Edit Calendar Events / Edit Contacts, the first booking is refused and the status says "reconnect to allow booking". Then they make a new token with all 4 scopes and use a new link.
  - To stop Dulcy: delete the Private Integration.

## No lost replies: the reply check (Echo, `inbox.reconcile`, 2026-11-28)
Your words: "we don't lose any conversations."

**What it does.** The n8n "[INBOX MANAGER] Receive Replies from EmailBison" workflow writes every reply to the Airtable Emails table. If that webhook or run is lost, Echo and HQ Inbox never see the reply. The reply check looks in EmailBison itself:
1. **Reads** each workspace's replies of the last **7 days** (the Dulcy key + switch-workspace, like the bounce check; at most 20 pages of 15 per workspace; 0.3 s between reads; one retry after a 429, then that workspace waits for the next run).
2. **Checks** each conversation (workspace + lead + campaign, the same key n8n uses) has its Emails row.
   - **Captured:** the row is there with this reply. Nothing to do.
   - **Missing:** no row. It is created with the same fields the n8n intake writes (lead, campaign, client, reply id, Latest Reply, Last Email Sent By Prospect, …). EmailBison says interested → Lead Status Interested + New Interested; "remove me" → Not Interested; otherwise no status (n8n's "Not sure"). Echo then starts at once and drafts (for approval, as always).
   - **Behind:** the row is there but the newest reply never reached it. Latest Reply, the reply id and Last Email Sent By Prospect are written (what n8n's "Update record" does). Do Not Contact rows are left alone.
   - **Untracked (Alex, 2026-11-28):** an EmailBison "untracked reply" (someone who is not a lead in the campaign wrote: a forward to a colleague, a reply to the client's own outreach) whose client is known. The existing filter runs first: automatic replies and newsletters are skipped, then the same classifier the n8n "[INBOX MANAGER] Bison Untracked Replies" intake uses (one Claude call per reply, never twice for the same reply) drops spam, promotions and other people's cold emails. The rest is written the way that intake writes it (Campaign Name "Untracked Reply", the client, Lead Status Interested / Not Interested / Out Of Office / none for "not sure"), one row per sender. HQ Inbox shows it under **New replies**. Without an Anthropic key the filter cannot run, so the reply is only listed (never written unfiltered).
   - **Unmatched:** the workspace is not in Workspace IDs (no client: it would be **Unsorted**), or its campaign is not in Airtable. Nothing is written; it is listed in HQ for a person.
   - **Skipped:** bounces, automatic replies (out of office) and newsletters: n8n files or drops those itself on purpose.
3. **Leaves new replies alone:** a reply under 10 minutes old is the n8n intake's (it may still be working on it).
4. **Never twice:** every write is claimed in the engine's database first, so two runs never create the same row. At most 50 rows created and 50 updated a run; the rest next run.

**When it runs.**
- 15 minutes after each EmailBison reply webhook ("Contact Replied / Interested / Untracked Reply"), for that workspace only (after n8n had its turn). A burst of replies = one check.
- Every hour for all 35 workspaces (the backup sweep), webhooks set up or not.

**Where you see it.**
- HQ Inbox (engine side: `GET /hq/api/inbox/reconcile`): "N replies recovered today", the recovered threads (7 days), the **unmatched** list (who, which workspace, why, a link to the EmailBison inbox), and the last run.
- Activity Log: one row per run that found something (Echo: "Inbox check: 2 replies recovered, 0 updated, 1 unmatched").

**Switch it on (Alex, once).** It runs now as a **dry run**: it reads EmailBison and lists what is missing, writes nothing. To let it write the missing rows, add `inbox.reconcile` to `LIVE_STAGES` in the server `.env` and redeploy. `INBOX_RECONCILE=off` stops it. Settings: `RECONCILE_DAYS` (7), `RECONCILE_MAX_PAGES` (20), `RECONCILE_GRACE_MIN` (10), `RECONCILE_MAX_WRITES` (50), `RECONCILE_PACE_MS` (300), `RECONCILE_DELAY_MIN` (15), `INBOX_RECONCILE_BACKUP_EVERY_MIN` (60).

**Never:** it writes only our own Airtable Emails table. Nothing goes to EmailBison, Slack, a client or a prospect.

## Onboarding (Atlas), Phase 1 (Alex, 2026-11-29)
Your flow: agreement → client signs → payment → onboarding form + onboarding call → then domains/inboxes are bought → first campaign, launched the day warm-up ends. Atlas now keeps that in one place. **Nothing is bought without your ✅ on that exact quote.**

**What starts it.** A new client: an active, paying Workspace IDs record made in the last 45 days (n8n Pt1 makes it at signing). Also on these events, at once: `/hooks/airtable` or `/hooks/n8n` with `{"event":"client_signed" | "payment_received" | "onboarding_form" | "onboarding", "wsRec":"rec…"}`; HQ → the client's page → **Start onboarding**; and the moment n8n writes the quote on Atlas's purchase request (the Airtable bridge looks every 30 s). Backup: once an hour.

**One per client, never twice.** One checklist per client (keyed by its main Workspace IDs record and its name). A second signal finds the same checklist, the same card and the same purchase request. If Atlas sees **two client records** (two Workspace IDs records that are not the "(internal)" copy, the same onboarding website on another record, or two EmailBison workspaces with the client's name), it opens a **Riley System Issue**, writes it to the Activity Log and on the card, and buys nothing until one record is left.

**The checklist (11 steps, read from the real sources; UNKNOWN when a source can't be read):**
1. Signed: the Dulcy Sign contract (completed), else the Pt1 client record.
2. Payment received: Initial Payment Received, or a paid Client Invoice.
3. Onboarding form submitted: the linked Onboarding record has answers (n8n 2.3 never ticks the box).
4. Onboarding call booked / done: Client Meetings ("onboarding" / "kick-off"), then Close meetings. Calendly is not read; if neither shows it, press **Mark onboarding call done** in HQ.
5. Package size: your number (HQ **Set package**, or "Domains: 40" in Request changes on the card) → the signed contract's scope ("40 domains / 80 inboxes") → else **default 50 domains / 100 inboxes — confirm** (marked Missing so you see it).
6. Quoted · 7. Purchase approved: the Domain Purchase Request Atlas made.
8. Inboxes live: the client's Email Accounts in its own EmailBison workspace (another workspace = a problem; a live EmailBison check when the key is on the server).
9. Warm-up end date: the latest warm-up start of the inboxes + 14 days.
10. AI reply settings card (`atlas.replier_draft`, now only once the form is in, so it is never thin).
11. First campaign plan, with its launch day.
It shows on the client's page in HQ (**Onboarding**, phone and desktop; the price only for you) and as Atlas's task **"Onboard <client>"** with a real "Step 6 of 11" bar. The standard emails (thank-you, portal sign-up) and the Slack channel stay with n8n Pt1; the checklist only shows whether they went out (Close email templates; Slack Channel field).

**The purchase (free quote only).** When payment **and** form are in and nothing is missing, Atlas:
- sets **one random strong mailbox password** for the client (20 characters) on the Onboarding record, the field the existing n8n purchase flow copies to the request and to every inbox. It is never stored in the engine, returned, logged, shown in HQ or put on a card; HQ only says "set by Atlas". It waits 10 minutes after the form (the Airtable "Onboarding Form" automation writes its own password on submit). A client that already has inboxes keeps its one password.
- makes the Domain Purchase Request (**Draft**, Google, .com) through the same path as HQ → Deliverability → Buy, and presses **Quote** (free: n8n picks the names and asks Cheap Inboxes).
- If the form misses **full name (first + last), suggested domains, profile photo or the email name pattern**, nothing is quoted and the card says exactly which ones.
- An existing client that already has domains/inboxes gets the checklist but **no purchase and no card** (MJJ rule). A purchase request already open for the client is never doubled.

**The card: ONE "Onboard <client>" in Decisions (Campaigns pile; only you see and decide it).** It has the checklist, the quote (N domains × 2 inboxes, the domain names under More details, total today, monthly cost, good for 24 hours), the warm-up end and what ✅ does.
- **✅** = `atlas.onboard_approve`: ticks **Approve Purchase** on exactly that request, the same as Approve in Deliverability. It refuses (buys nothing, says why) if the request or total changed or the quote is over 24 hours old. Only your ✅ counts (Josh's does not).
- **❌** = nothing is bought.
- **Request changes** "Domains: 40" = new package; Atlas re-quotes the same request and the card updates.
- A refreshed quote (expired after 24 h, or a new size) **updates the same card**; if the price changed and the card was already in Slack, it is posted again so the ✅ you give is for the price you saw. A ✅ pressed before there was a quote buys nothing; when the quote arrives the same card comes back.

**Form reminders.** Every 3 days from the payment day, at most 4, stopped as soon as the form is in (SOP 146 step 2). **The engine has no approved way to email a client**, so they wait on the client's page as ready-to-send text with **Copy reminder**. You decide the send path.

**The first campaign.** The campaign pipeline's new-client trigger now **waits for the form and the onboarding call** (a client Atlas onboards starts here once both are in, even before its Client Type says Paying). The plan builds the list and copy right away and gets **launch = the warm-up end day**; after spintax it waits (state "Waiting for warm-up to end") and on that day picks the inboxes, builds and launches (the normal launch checks still run). Clients that were not onboarded by Atlas behave as before.

**Mailbox password in the Airtable form automation:** Riley gets a System Issue with the exact change for the "Onboarding Form" automation (script step 2, field ci_password: random password, only when empty). Airtable automations can't be changed from the engine; until you make it, Atlas overwrites the password per new client.

**Switch it on (Alex, once):** `ATLAS_ONBOARDING=on`. Until `atlas.onboard_prepare` is in `LIVE_STAGES`, Atlas only keeps the checklist and its task (nothing written to Airtable: no password, request, quote or card). Add `atlas.onboard_approve` to `LIVE_STAGES` so ✅ ticks Approve Purchase. To start the events from Airtable/n8n, add a step that POSTs the event above to `/hooks/airtable` or `/hooks/n8n` (a Riley card; the hourly sweep works without it).

**Code:** `engine/src/agents/onboarding.ts` (checklist, card, purchase, gates), `engine/src/hq/deliverabilityBuy.ts` (shared Buy steps), `hq/web/src/pages/OnboardingPanel.tsx`. Table `client_onboarding`; `campaign_plans.launch_not_before`. Tests: `engine/test/onboardPrepare.test.ts`.

## AI reply settings per client: the check and Atlas's new-client setup (2026-11-28)
Your words: "make sure the AI reply settings work for every specific client the way that we want" and "it's important that Atlas can do this when we start a new client."

**The settings check (read only).** For each client's Reply Agent settings row it names, in plain English, what is **missing** (empty: Echo falls back to a default nobody chose), **invalid** (Echo or the sender cannot use it) or worth a look (**warning**):
- send mode, minimum confidence, max automatic replies (per thread; there is no per-day field), always-review types (at least Cost Objection);
- out-of-office handling, the not-interested nudge (on but Not Interested not ticked = never drafted);
- office hours (time zone, start, end, end after start);
- tone, length, the client's rules (inbox manager instructions), who signs (agent name), company name and website;
- the booking link when there is one (must be a web address), and the JSON settings the sender reads (CC/BCC, routing, follow-up plan).
- One client: `GET /hq/api/clients/<id>/replier/check`. Every active client (incomplete first, Dulcy and Dulcy Free Campaigns separate): `GET /hq/api/clients/replier/check` ("3 of 6 active clients have incomplete AI reply settings: …"). It never changes a value.

**Atlas sets up a new client.**
1. **When:** the campaign pipeline's new-client trigger (an active paying client with no campaign sent yet), once per client. Or press "Have Atlas draft them" in HQ (`POST /hq/api/clients/<id>/replier/draft`, owner only).
2. **Draft (`atlas.replier_draft`):** the default template (the n8n "04 Provision Client" defaults) + the onboarding answers (who takes the sales calls = who signs, company, website, calendar link, what they sell, who they sell to, guarantee, time to results) + the client file. A value already on the client's row is kept. Safe defaults: **Approval Required**, every reply type always reviewed, 0 automatic replies, out-of-office for approval, no nudge, 09:00–17:00 New York, no weekends or US holidays. Pricing from onboarding is never put in the reply rules (price questions go to you). What it can't find is written UNKNOWN.
3. **One card in Decisions:** "Approve AI reply settings for <client>", the settings in short lines.
   - **✅** writes them to the client's settings row (`atlas.replier_apply`; creates the row when there is none). A setting someone changed after the draft is kept.
   - **Request changes:** write lines like `Tone: Professional`, `Booking link: https://…`, `Signed by: Jane Doe`, `Office hours: 8:00-16:30`; any other text is added to the client's rules. Atlas posts round 2 at once; the old card closes.
   - **❌** nothing is written; the defaults stay.
4. **Never automatic:** send mode and out-of-office stay Approval Required whatever a note says. You switch automatic sending on yourself in Clients → AI replier.

**Switch it on (Alex, once):** add `atlas.replier_draft` (posts the card) and `atlas.replier_apply` (✅ writes the settings) to `LIVE_STAGES`. Until then both are dry runs: the job result shows the draft, nothing is posted or written. The new-client trigger needs the campaign pipeline on (`ATLAS_CAMPAIGNS=on`).

### The AI replier page, setting by setting (HQ → Clients → <client> → AI replier, 2026-11-29)
Each setting has a plain label and one line saying what it does. At the top, **Right now** says what happens with this client's replies today (the same line as the Inbox panel: Off / Draft only / Approval / Approval + some auto), and the settings check shows under the setting it is about ("Empty: …", "Fix: …", "Look: …"). Every setting below is honoured by Echo's drafting or the reply sender (tested one by one in `engine/test/replierSettings.test.ts`):
- **AI replier on** (Enabled): off = Echo writes nothing for this client.
- **Who answers replies** (Reply Handoff Mode): Dulcy answers / Dulcy answers first, then the client / the client answers all of them (Echo then writes nothing).
- **Send mode** (Default Mode): every draft waits for an OK (default) / sends by itself when Echo is sure / sends by itself. Sending by itself also needs `SEAN_AUTO_SEND` (on) and the reply sender live.
- **How sure Echo must be (%)** (Minimum Auto Confidence): only for "sends when sure"; under it, the draft waits.
- **Most automatic replies** (Max Automatic Replies): per conversation; then a person answers (0 = never by itself).
- **Always wait for a person** (Always Require Human Review): these reply types wait for an OK whatever the send mode.
- **Out-of-office replies** (OOO Mode): wait for an OK / answer and send by itself.
- **Reply types Echo answers** (Enabled Reply Types): only ticked types get a draft; none ticked = all except out-of-office and not interested (they have their own switches).
- **Courtesy reply to "not interested"** (Not Interested Nudge): one short polite answer; off = no reply. (Fixed 2026-11-29: the old Inbox Manager also kept this switch in Response Settings JSON and Echo read either, so "off" in HQ could still send it; the page now shows what Echo really does and switching it off clears both.)
- **Tone**, **Length**: how Echo sounds and how long a reply is (not set = Echo's usual style).
- **Signs as** (Agent First / Last Name), **Company name**, **Company website**: who signs and whose company Echo writes for. (Fixed 2026-11-29: with nobody named to sign, the company name and website never reached Echo; now they do.)
- **Instructions for this client** (Company Context Override): what they sell, what not to say; Echo follows these over its usual style.
- **Office hours** (Timezone, Office Start / End, Exclude Weekends, Exclude US Holidays): only replies that send by themselves wait for them; an approved reply goes out at once.
- **Follow-up instructions**: extra rules for follow-up emails only.
- **Booking link** (Calendar Link): used only when no open calendar time can be read, or the prospect asks for a link.
- Read only (set in Airtable): copies on each reply (CC/BCC), per-type rules (routing groups), the follow-up plan, the goal, templates, approved links, the calendar connection.

## Bounce agent (Atlas, 2026-11-25)
Follows Alex's method (RULES.md 2026-11-25). Over 4% bounce = pause and investigate.
1. **When.** Every bounce check: each campaign it pauses, or flags over 4% with Skip Bounce Pause ticked (once every 3 days per campaign).
2. **Step 1, the bounce codes.** Reads the campaign's bounce notices (up to 5 pages) and sorts each by its code: *not found / verification* (5.1.x) or *blocked / spam* (5.7.x), mailbox full, other. Top codes are listed.
3. **Step 2, if it is spam: domain, account or copy.**
   - **Account:** blocks pile up on a few inboxes → On ✅ those inboxes are removed and the campaign resumes.
   - **Domain:** blocks cluster on one of our domains (across its inboxes), notices name a blacklist / reputation / SPF-DKIM-DMARC, or the inboxes send from risky domains (.info…) → check the domains in the Spam Center, plan new .com domains.
   - **Copy:** blocks spread evenly over all inboxes and domains → review the copy (links, tracking, spam words) and run a placement test.
4. **Step 3, where the bounces land.** Each bounced address's mail server is looked up (MX record): Google, Microsoft 365, a security gateway (Proofpoint, Mimecast, Barracuda…) or a custom mail server. If 50%+ of the bounces land on one gateway / custom server → stop sending to those recipients.
5. **Verification** causes (list) and gateway removals change leads, so they are proposed only. ✅ runs only: remove the burned inboxes and resume, or resume (too early to judge). After a fix, Skip Bounce Pause is ticked (the bounce % counts every email so far).
6. **Check one campaign by hand** (posts nothing): `docker compose exec engine node dist/src/cli.js bounce-check-campaign <workspaceId> <campaignId>` (add `--post` to post it to Slack).
7. **Switch:** `bounce.investigate` and `bounce.fix` in LIVE_STAGES.

### The bounce breakdown, first thing on every bounce card (Alex, 2026-11-30)
Alex: "if our bounces are too high, this is the strategy: first look at the bounce codes. If it's 'doesn't exist', it's a verification issue. If it's spam or blacklist, next look if there's a majority — like if 50% of the bounces are custom mail servers, then we just exclude custom mail servers from the list, which is an option when we create campaigns. Anytime bounces are high, this is the answer we want to know before going ahead."
Every investigation now works this out before anything else and puts it first on the card ("What was checked") and in the Activity Log:
1. **One row per recipient.** The campaign's bounce notices (bounced folder, up to 5 pages) are deduped by recipient. **Soft bounces are left out** of the math and counted: any 4xx code with no 5xx, or a delay / retry notice (Gmail "Delivery Status Notification (Delay)", "will retry", "try again later"). The rest are the hard bounces.
2. **Each hard bounce is one of three:** *not found* (5.1.1, user unknown, address couldn't be found… = verification); *blacklist / reputation* (the list is named: SURBL, URIBL, Spamhaus DBL, Spamhaus ZEN/SBL/XBL, Barracuda BRBL, SpamCop, Sophos XL, SORBS, Invaluement, Mailspike, Cloudmark, Microsoft block list S3140/S3150, or "reputation (no list named)"; and **which of our sending domains** the notice names, e.g. SURBL "A URL in this email (ourdomain.com) is listed on surbl.org"; a notice that names none counts against the domain that sent it, marked "not named"); *policy / other* (Mimecast "envelope blocked", content policy, mailbox full…).
3. **Blacklist bounces by receiving mail system**, from each recipient domain's MX record (DNS lookup, 5 s timeout, cached a day, 8 at a time; the same classifier as the Lead List SEG filter): Google · Microsoft 365 · Mimecast · Proofpoint · Barracuda · Cisco Secure Email · Sophos · other gateways (Symantec, Trend Micro, Forcepoint, Fortinet, Hornetsecurity, SpamTitan, Mailprotector, Zix, Trustwave) · Zoho · Cloudflare · **Custom / self-hosted or small host** (cPanel / Exim mail.<their-domain>, SpamExperts / antispamcloud, mtaroutes, siteprotect, GoDaddy secureserver, Rackspace, StackCP and every other host).
4. **The fix on the card:**
   - mostly not found (50%+ of the hard bounces) → verification: re-verify the leads not yet contacted (unchanged);
   - blacklist / reputation, and **one group has 50%+ of the blacklist bounces** (at least 3) → **"Exclude <group> from the list"**: on the Lead List set **SEG Rule = Exclude Selected** and tick **SEG Providers** (Custom / small host = **Custom Mail Server**, StackCP hosts also **StackCP**; Mimecast, Proofpoint, Barracuda, Zoho, Cloudflare have their own choice; a gateway with no choice of its own = **Other**, which covers every such gateway); Lead List Center → "Exclude SEGs". The next Verify and Finalize cuts those leads before MillionVerifier (see "SEG filter" in section 2). Then remove those leads not yet contacted from this campaign (they are already in EmailBison: by hand);
   - otherwise → **"Rest the named domains"**, the ones blocked by 3+ different receivers first (with the number of receivers each). Google or Microsoft 365 with 50%+ is not "exclude Google": they are most of a normal list, so the card says so and rests the domains.
   The card title then says e.g. "Spam problem: blacklist, 70% of those bounces on Custom / self-hosted or small host". A one-account cause (rested automatically) and "too early to judge" keep their own fix; the block is still on the card.
5. **Built 2026-11-30:** Verify and Finalize reads SEG Rule / SEG Providers and cuts those leads, with this same classifier (`engine/src/campaign/mailSystem.ts`; "SEG filter" in section 2). The card's fix also carries the exact field writes (`fix.fields`: SEG Rule / SEG Providers by field ID). The custom / small host grouping comes from the MX only; how the list's own "ESP Breakdown" names a host is UNKNOWN.

Example block:
```
Bounce breakdown (Alex's method): 48 notices → 41 recipients; 6 soft (4xx / delay, will retry) left out → 35 hard.
  Not found (verification)  8   (23%)
  Blacklist / reputation    24  (69%)  lists: SURBL 15, Spamhaus DBL 6, Reputation (no list named) 3
  Policy / other            3   (9%)
  Our domains in blacklist bounces: ourdomain1.com 15 (12 receivers), ourdomain2.co 6 (4 receivers)
  Blacklist bounces by receiving mail system (MX):
    Custom / self-hosted or small host  17  (71%)
    Google                              4   (17%)
    Microsoft 365                       3   (13%)
→ Exclude Custom / self-hosted or small host mail servers from the list: 71% of the blacklist bounces (17 of 24) land there. On the Lead List set SEG Rule = Exclude Selected and tick SEG Providers: Custom Mail Server (Lead List Center → Exclude SEGs); the next Verify and Finalize cuts those leads before MillionVerifier. Then remove those leads not yet contacted from this campaign.
```
Code: `engine/src/campaign/bounceBreakdown.ts` (pure), `stages/bounceAgent.ts` (withBreakdown, mxFor with the cache). Tests: `engine/test/bounceBreakdown.test.ts` (SURBL, Spamhaus DBL / ZEN, Gmail Delay, 5.1.1, Mimecast fixtures), `engine/test/bounceAgent.test.ts`.

## Account health loop (Atlas, 2026-11-25)
Alex's rule (RULES.md 2026-11-25). Replaces the n8n "[Email Accounts] Automated Spam Protocol", which never processed a test.
1. **When.** Every `ACCOUNT_HEALTH_EVERY_MIN` minutes the engine reads new inbox placement tests (Inbox Placement Testing, created after `ACCOUNT_HEALTH_FROM`, default the Friday 2026-11-27 tests). The bounce agent uses the same rest when one account causes a campaign's bounces.
2. **Under 60% → rest.** Daily limit set to 0 (1 if EmailBison refuses 0), old limit saved in *Previous Daily Limit*, Spam Protocol Stage *Resting 7 Days*, Retest Due = 6.5 days later (so the next Friday test is the retest; for a rest from a placement score it is never later than 00:00 New York on the next Friday, so a score EmailGuard finished on Saturday is still retested by the next Friday run). Automatic; Slack summary.
3. **Next weekly test.** 60%+ → old limit restored, *Recovered*. Under 60% → the domain's blacklist result (from the weekly EmailGuard check on Domains) is read, a **Replace Domain** record goes to the Spam Remediation Queue (1 .com domain at $9.99 + 2 Google accounts via Cheap Inboxes) and a Slack decision. **✅ ticks Approve Purchase**; the n8n "Approve Domain Replacement" flow prepares the purchase request and the card is charged only after the final approval in Buy Domains & Inboxes.
4. **Activity log.** Every step (rest, recover, replacement, approval) is written to the Activity Log, linked to the account, its campaigns and the client.

## Activity log (2026-11-25)
Airtable table **Activity Log**: one row per step, with When, Agent (Atlas, Echo, Engine…), Type (Detected, Diagnosed, Fixed, Waiting for approval, Approved, Step done, Step failed) and links to Campaign, Lead List, Email Account and Client. Written by: every finished lead list and campaign job (sample, contacts, verify, build, launch, pause, top up…), the bounce check (pauses), the bounce agent (diagnosis and automatic fixes) and the account health loop. Each Campaign and Lead List record has the linked **Activity Log** field; the Campaigns interface has an **Activity Log** page with dropdowns per campaign / lead list / account / client.

**Bounce agent, automatic fixes (Alex 2026-11-25):** when one account is the cause, it is rested for a week and the campaign is resumed without waiting for ✅; "too early to judge" resumes too. The Slack post then says "Fixed: …". List, copy, domain and gateway fixes stay proposals.

## Ada, the morning brief (2026-11-25)
Every weekday at `ADA_BRIEF_HOUR` (default 8 AM ET) the engine posts one brief to `ADA_CHANNEL` (default Alex's Slack DM, from the Dulcy Agents bot). Read only. Spec: `agents/ada-morning-brief.md`.
Each area has its one-line status and, under it, the detail (Round 6, 2026-11-28: "the brief got short"):
- **Waiting on you:** open decisions (replies / follow-ups, bounce, purchases) and the oldest one; then **by agent** ("Echo 5, Atlas 2") and the **5 oldest titles** with their agent and age.
- **Overnight (24 h):** new interested replies per client, meetings booked, replies sent, drafts waiting.
- **Campaigns:** over 4%, watch (2.5-4%), paused in 24 h, past 60% (plan the next one), almost done; then **which campaigns** (client: campaign and the bounce or % sent) for watch, paused, past 60% and almost done.
- **Accounts:** resting, to replace, purchases waiting; at zero it says "none resting, none to replace".
- **Team check:** one line per agent: ran fine, failed (which job, why) or no runs (RULES 2026-11-25). HQ Today shows this in its own Team check block, so the Today card leaves it out.
- **What the agents did (last 24 h):** "Atlas: 9 things done" per agent, then one line each with what they were ("• Atlas: 3× Account rested 7 days · Launch: done").
- **Top 3** things only Alex can unblock. **Fridays:** weekly scorecard per client (interested, booked, sent; this week vs last).
- **Agent work** (2026-11-25): every agent task that is late (past its due date) or stuck (no update for 2+ days), one line each, at most 5 ("• Atlas: New campaign for MJJ (no update for 3 d) → re-queued"). A stuck task with an engine job behind it is re-queued through the normal queue (only when the brief runs live). Nothing late: one line, "every task is on time and moving".
- Switch: `ADA_BRIEF=on` and `ada.brief` in LIVE_STAGES. Today's calendar is not in v1 (the engine has no calendar read yet).

## Ledger, the accountant (2026-11-25)
**What it does (read only, never pays or moves money):**
- **Saturday report** (9 AM ET, to your Slack DM). From Xero it shows:
  - the cash in each bucket;
  - money in this week and the month so far, with its source (Commas/Fanbasis, PayPal, Wise and so on);
  - the **split check**: each bucket's share of what came into Entry Checking, against 40/30/15/10/5, with a ⚠️ when a bucket is more than 2 points off;
  - **spend this month against the OPEX cap** (40% of income so far), with the top costs;
  - invoices more than 7 days late, bills due in 14 days, lines waiting to be reconciled;
  - the next 14th/28th payout: Owner's Comp, card balances, Tax → HYSA.
  - It ends with a top 3.
- **Purchase yes/no.** Post a question with a price in the decisions channel, e.g. "Should I buy Clay $349/mo?". Ledger replies in the thread within about 5 minutes:
  - ✅ Yes, ⚠️ Yes, but (recurring cost, a vendor you already pay, or little room left) or ❌ No (over the cap);
  - plus `OPEX room this month: $x → $y after this`.
  - It never says yes to paying from Tax or Profit. Treasury is always "Alex's call".
  - It only answers Alex and Josh, in top-level messages.
- **Numbers come from Xero, as reconciled.** Xero already has every Mercury bucket, all 4 cards and the payment processors, so there is no Mercury key.

**Setup, once:**
1. Put `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET` in `deploy/.env`, then deploy.
2. Log in to Xero:
   - Run `docker compose exec engine node dist/src/cli.js xero-connect` and open the link.
   - Click Allow (pick Dulcy Media). The page that follows doesn't load; that's expected.
   - Copy the address from the browser bar and run `xero-connect "<that address>"`.
3. Check: `docker compose exec engine node dist/src/cli.js ledger-report` prints the report without posting it.
4. Switch on, in `.env`:
   - `LEDGER=on`
   - `LEDGER_CHECK_EVERY_MIN=5`
   - add `ledger.report,ledger.check` to `LIVE_STAGES`
   - then deploy.
5. The purchase check reads channel messages, so the Slack bot needs `channels:history`, plus `groups:history` if the channel is private.
   - If the check job fails with `missing_scope`, add the permission at api.slack.com → your app → OAuth & Permissions → Bot Token Scopes, then reinstall the app.

**Try a question without posting:** `ledger-ask "Should I buy Clay $349/mo?"`.

**If Xero says "invalid_grant":** the login has expired (60 days unused, or the app was disconnected). Run `xero-connect` again.

### Ledger reconciles (2026-11-25)
**Why it works this way:** Xero's API cannot tick "reconcile" (Xero's own rule). So every morning (`LEDGER_PREP_HOUR`, default 7 AM ET) Ledger reads Mercury and **creates the exact entry each line needs in Xero**. Xero's auto-reconcile then matches the bank-feed line to it, or you click OK once.

**What each Mercury line becomes:**
- **Transfer between buckets** (Entry → OPEX and so on): a Xero bank transfer.
- **Payout from Commas/Fanbasis, PayPal, Wise, Stripe, Whop or GoCardless**: a transfer from that clearing account (for example Fanbasis Holding → Entry Checking).
- **A client paying exactly an open invoice**: a payment on that invoice, so it shows as paid.
- **Money out to a payee you coded before**: spend with the same account code.
- **Everything else, asked in Slack once:**
  - AmEx payments (which card?);
  - new payees;
  - deposits that match no invoice.

  Code those in Xero once, and next time Ledger copies how you did it.

**Safety:**
- Ledger never deletes, voids or edits.
- A line already in Xero (same account, same amount, within 3 days) is left alone.
- Every line is handled once (`ledger_entries` table), and Xero's Idempotency-Key stops duplicates on a retry.

**Cards (AmEx, Chase):** the API can't see them. Use Xero's auto-reconcile plus bank rules.

**Setup:**
1. Add `MERCURY_TOKEN` (Read Only) to `.env` and deploy.
2. Run `xero-connect` again. Ledger now asks Xero for write permissions; click Allow.
3. Preview, which writes nothing: `docker compose exec engine node dist/src/cli.js ledger-prep`
4. Do it for real:
   - add `ledger.prep` to `LIVE_STAGES` and deploy;
   - run `ledger-prep --live` once, or wait for the daily run (needs `LEDGER=on`).

**The Saturday report** now shows cash, money in and the split **live from Mercury**, plus how many reconciliation questions are still open.

### Ledger checker mode (default, 2026-11-25)
**Why:** Xero's API and the Xero connector can't see the Reconcile screen, and auto-reconcile isn't on Dulcy's plan. So Ledger **never writes to Xero** (`LEDGER_PREP_WRITE=off`, the default).

**Every day at 7 AM ET:**
- Ledger compares every Mercury line with Xero.
- Lines still not in Xero after 3 days are posted **once** to Alex in Slack, with what each one should be (e.g. "should be a transfer Entry Checking → OPEX").
- Every run checks them again. Once a line is reconciled, it's marked as in Xero.

**Every Friday:** in Chrome, open Xero and tell Claude "reconcile Xero" (routine in `agents/ledger-reconcile-chrome.md`). It clicks OK only on Xero's clear suggestions and lists what it skipped.

**Check now, from the server:** `docker compose exec engine node dist/src/cli.js ledger-prep` (shows the lines, posts nothing).

**To switch it on:** add `ledger.prep` to `LIVE_STAGES` and set `LEDGER=on`. The prep runs once Mercury is set.

## Atlas, Cole and Sienna (2026-11-25, built overnight)
All three are **off until switched on**, and **post only when their stage is in `LIVE_STAGES`**. None of them sends anything to a client or prospect, or publishes anything.

### Atlas: client health (Mondays, `ATLAS_HOUR`, default 9 AM ET, to your DM)
**Each active client gets:**
- retainer, months in and LTV;
- interested and booked this week vs last week;
- the last 30 days vs the client's calls-booked KPI;
- the **interested → meeting rate** (the Twenty West lesson);
- campaigns: active, over 4% bounce, past 60%.

**The light:**
- 🔴 when there's no active campaign, meetings are under half the KPI, or fewer than 10% of 20+ interested replies became meetings.
- 🟡 for the smaller warnings, including **monthly fee missing in Airtable**: no fee is invented.

**At the top:** MRR, average retainer, average months and average LTV. **At the end:** a top 3.

**Try now (posts nothing):** `docker compose exec engine node dist/src/cli.js atlas-health`

**Switch on:** `ATLAS=on`, and add `atlas.health` to `LIVE_STAGES`.

### Cole: sales-call reviews (needs `FATHOM_API_KEY`)
**What it does:**
- **Finds the calls:** every `COLE_EVERY_MIN` (default 60) it reads new Fathom calls from the last 7 days. It skips internal ones, Claude classifies the rest, and only **sales** calls are reviewed, at most 3 per run.
- **The review** goes to your DM, in Jackson Anderson style:
  - a score;
  - **pacing measured from the transcript**: your talk %, longest stretch and questions asked;
  - each stage scored;
  - what worked, with quotes;
  - **3 fixes**, each with "you said / say instead";
  - objections against Closers.io;
  - missing beliefs, the next step agreed, and one drill.
- **The follow-up email draft** goes in the thread. You edit it and send it yourself.
- Each call is reviewed once.
- **Close (2026-11-27):** after the review Cole sets that prospect's Close opportunity likelihood and the price pitched on the call. Live only with `cole.close_update` in `LIVE_STAGES` (and `CLOSE_API_KEY`); details under HQ → Sales → "Round 3".

**Setup:**
1. In Fathom, go to Settings → API Access and create a key.
2. Add `FATHOM_API_KEY=` to `.env`.
3. Set `COLE=on` and add `cole.review` to `LIVE_STAGES`.

**Run now:** `docker compose exec engine node dist/src/cli.js agent cole.review`

### Sienna: content (Friday ideas, scripts as soon as you approve)
**Friday morning (`SIENNA_IDEAS_HOUR`, default 7 AM ET), ideas for the next Friday:**
- Sources: web research (Reddit is one of many), Dulcy's own prospect questions (last 30 days) and **Agency Ignition** (your Discord: last 30 days of every text channel the bot can see, or only `SIENNA_DISCORD_CHANNELS` if set; needs `DISCORD_BOT_TOKEN`). Ideas for both channels: the week's videos plus spares (main 4, Raw 8 today).
- Claude **searches the web** (YouTube views and comments, LinkedIn, X, Reddit, forums; not Reddit alone) for what B2B agency owners and founders are asking now.
- It then adds **2 × your weekly video count** ideas to the Content Center:
  - Status "Review", Idea Decision "Needs Review", source "Generated Idea" (so they show in the Content Center's idea queue);
  - an Idea Score;
  - the evidence URLs and why it's rising now, in the qualification reason.
- Ideas that duplicate an existing title are skipped. You get a Slack list.
- **Pick the ones you want: approve them in the Content Center with a recording date** (the old "Record This Week" tick still works).

**As soon as you approve an idea** (checked every 30 minutes; ideas approved in the last 14 days, not recorded yet), it gets (Production Stage "Script", the same stage the screen uses):
- a teleprompter **script** in your voice, learned from your recent transcripts;
- 3 titles and 3 hooks;
- a thumbnail idea;
- a Gamma outline;
- a YouTube description;
- a **"check before recording"** list of any claim you must confirm.

Production Stage becomes "Script Ready". Nothing is posted.

**Switch on:** `SIENNA=on`, and add `sienna.ideas,sienna.prep` to `LIVE_STAGES`.

**Run now:** `agent sienna.ideas`, or `agent sienna.prep`.


## Campaign creation, part 1: Atlas plans the next campaign (2026-11-25)

**What starts it:** a client's active campaign passes 60% sent, or a paying client has no campaign yet. One new plan per check, at most 2 waiting at once (`CAMPAIGN_PLANS_MAX_OPEN`, Atlas's own triggers only). Since 2026-11-30 a client with a plan in progress still gets plans for its other triggers, up to `PLANS_PER_CLIENT_MAX` per client.

**What happens, by itself:**
1. **Atlas plans.** Reads the client's offer (Airtable), client file, past campaigns and the last 120 days of interested and objection replies. Picks the move with your SOP numbers (interested per email vs the agency average, campaigns with 500+ sent):
   - 70%+ of the average → top off with lookalikes;
   - 60–70% → top off, flagged;
   - below 60% → same offer, new vertical;
   - below and locked into one industry → new offer or copy test;
   - no data yet → first campaign.
   Writes one thesis (ICP, one pain, dream outcome, proof, structure) with **2 Email-1 angles**. Proof it can't find is written `UNKNOWN: ask Alex`, never made up.
2. **Creates the Campaign and Lead List records** and presses **Generate Filters**.
3. **Checks the TAM** (free DiscoLike count of the saved filters, written to TAM Check with a note if it is small; Alex, 2026-11-28), then **presses Run Company Sample** (first 100 companies, about $1). A failed TAM count never stops the plan. See "Check TAM" in section 2.
4. **Approval 1 in Slack:** plan + ICP + sample result (fit / not fit) + **the goal** ("Goal: as many as possible (proven audience)" or "Goal: 2,000+ (new industry test)") and **the planned companies with the math** (e.g. "3,000 leads ÷ est. 0.9 leads/company × 1.2 = 4,000 companies"). ✅ = sample approved + **Expand companies to that number** pressed (see "The list ladder" below). ❌ = stops; nothing more is spent.

   **The list ladder: yield math, not fixed rungs (Alex 2026-11-28, changed 2026-11-30):** "it shouldn't every single time do 1,000, 4,000, 10,000, 20,000 … you need to use this math". The list size comes from the **yield** (verified leads per usable company), never from "4 contacts per company" (the old lead goal ÷ 4 gave a 3,000-lead plan 750 companies and ended with 732 contacts, ~0.9 per company) and no longer from fixed rungs.
   - **Before anything is measured (the plan and the first pull):** companies = **goal ÷ expected yield × 1.2** (safety margin), up to the next 100, capped by the TAM. Expected yield by audience (Atlas reads it from the plan's targeting / ICP):

     | Audience | Expected yield | Where it comes from |
     |---|---|---|
     | Agency / marketing / tech services | **0.9** leads/company | measured on the Dulcy agency list (783 usable → ~700 verified) |
     | Other B2B (manufacturers, industrial, local services, roofers, …) | **0.5** leads/company | **estimate** (conservative) until a list in that audience measures it |

     If earlier lists in the same audience have measured yields (100+ usable companies), their pooled number is used instead of the table. The table can be changed on the server: `LIST_YIELD_ESTIMATES={"agency_tech":0.9,"other_b2b":0.5}`. Examples: 2,000 leads of agencies = 2,700 companies; 3,000 = 4,000; 2,000 roofers = 4,800.
   - **After each pull's contacts + verify:** the yield is measured on everything so far. Short of the goal = pull **only the shortfall, in one go**: + (leads short ÷ measured yield × 1.2) NEW companies. A measurement resting on fewer than 20 verified leads is blended with the estimate (it is too small to trust alone). The note on the plan and the list shows the math: "Measured 0.9 leads/company on 783 companies → 700 leads; short 2,300: 2,300 ÷ 0.89 × 1.2 = 3,117 more companies → going to 3,900". Each pull = Expand Companies (new target) → Find Contacts (only the new companies) → Verify and Finalize (only new emails are paid).
   - **Goal by campaign type** (from Atlas's move):
     - **Top off / lookalike (proven audience):** as many as possible, within what the client's connected inboxes can send in a campaign run (daily cold limits x 14 days / 3 steps; never under 2,000): sized by the math to fill that. With no inbox number: the whole TAM in one pull (TAM unknown: sized for 2,000 first, then measured). Your plan approval covers all of it.
     - **New vertical, new offer or copy test, first campaign (a test):** 2,000 leads (more only if the plan says so), stops once the goal is met. The first pull stays within 4,000 companies; **past 4,000 companies it asks you first** with a Decision card carrying the computed number, e.g. "Expand to 7,200 companies (yield 0.3/company measured on 4,000 companies)?": ✅ = it expands; ❌ = the list keeps its size and goes on to the copy and QA.
   - **Never below 2,000 leads unless the TAM can't supply it:** a target past the TAM goes to the TAM and says "Projected ~900 leads at 3,000 companies (the TAM) still misses the 2,000 goal"; DiscoLike out of matches = the list ends there and the plan, the list and approval 2 say "The TAM can't supply more: 1,530 leads, short of the 2,000 goal".
   - **Low yield (measured under 0.5 leads/company):** the plan, the list, the size card and approval 2 add a 💡 note with what could raise it and what it costs: tick **Use LeadMagic Fallback** on the Lead List (LeadMagic credits, 1 per email found, inside the engine's LeadMagic caps) and/or set `"relevance": "max_coverage"` in Contact Filters JSON (the Contacts Run returns more people per company, a looser fit; DiscoLike bills per contact record, ~$0.002 each on the 2026-11-23 test). **Nothing is switched on by itself;** what is already on is left out of the note.
   - **Contact source:** new plans leave Contact Source empty, which is the **DiscoLike Contacts Run** (includes DiscoLike's web research); the legacy ContraGen is retired (RULES 2026-11-23/24), and a list still set to a legacy option uses the Contacts Run too.
   - **Scribe writes the copy at the same time** (from approval 1); the build waits until the list is done (goal met, TAM used up, or you kept the size).
   - **HQ:** the lead list page shows a "List size · yield math" card (goal, planned companies, companies pulled, leads vs goal, yield, the estimate used before measuring, every pull so far, the low-yield note); the plan card shows the goal and the last note; step notifications say "Expand companies to 3,900".
   - **Older plans** (made before 2026-11-30) keep their saved pulls; their next verify measures the yield and pulls only the shortfall the new way.

5. **After ✅, two things run at once:**
   - **The list:** Atlas presses each Lead List button in order: Find Contacts (sample of 100 companies; 70%+ usable continues by itself, lower asks you in Slack), Find Contacts (all), Verify and Finalize, then (once the copy is in) **Prepare Enrichment Prompt + Run Enrichment** when the copy uses custom variables (at most 2, e.g. {KEYWORD}, each with a fallback), otherwise Skip Enrichment, then Run Automated QA.
   - **The copy (Scribe):** reads its playbook (`skills/scribe-cold-email-copywriter/references/playbook.md`: your SOPs, the Source of Truth, your course docs and copy audits, the 2026 house style, and the results of 410 real campaigns), the top/bottom 10 campaigns, every script already run for that client, the client file, the approved plan and the client's real replies. Writes Email 1 as **2 variants (the 2 angles)** plus the follow-ups. A second pass reviews it like you would and fixes what it finds; code checks the hard rules (30-75 words, 1-3 word subject, no links, no call ask, no banned phrases, only {FIRST_NAME}/{COMPANY}). The copy goes in the Campaign's (Review) fields (Email 1 as "Variant 1 / Variant 2", the Campaign Center format) and the sequence fields. Workflow Stage = Internal Review.
6. **Approval 2 in Slack:** the full copy + list numbers. ✅ = Atlas presses **Send for approval** (Client Review, 48-business-hour clock); your existing automation emails the client the portal link. ❌ = Scribe waits for your notes: `campaign-copy <plan> "<what to change>"`. Two exceptions (Alex, 2026-11-29), told apart by the plan's **Workspace IDs record**, never by a name (a Dulcy campaign called "… (Free 1,000 Leads)" is still Dulcy's own):
   - **Dulcy** (Dulcy's own workspace, EmailBison 2): **no client review.** ✅ goes straight to step 7's "Then, by itself" (spintax → inboxes → build → launch), as if the client approved. Nothing goes to the portal (no Client Review, no 48-hour clock). The plan card, the Activity Log and the Campaign's Approval Source say "Client review skipped: Dulcy's own campaign". A Dulcy plan that was already waiting in client review moves on at the next pipeline run.
   - **Dulcy Free Campaigns** (free campaigns for prospects, EmailBison 41): **no portal; the prospect gets an email.** ✅ = Atlas drafts one email to the prospect: a short note, every email of the sequence, the lead list link (view only) and "reply OK or tell me what you'd like changed". It posts ONE Decision card, **"Email the free campaign to <prospect>"**, with the whole draft readable. Who the prospect is: an email address in your New campaign brief, written `Jane Doe <jane@acme.com>` (Close fills in the name and company when connected; read only). None found = the card says **UNKNOWN** and asks you; press **Request changes** and write it. Request changes with other notes = Atlas rewrites the note and the ask (never the copy or the link) and a new card comes back. ❌ = nothing is sent; the copy waits for your notes.
     **Nothing is sent without your ✅ (only yours counts on this card: Josh's ✅ in Slack or HQ does not), and the engine never sends it:** it has no approved way to send from your own email (no Gmail or SMTP; EmailBison only replies inside a cold-email thread), so ✅ puts the **ready-to-paste email and the recipient** in the card's result (Decisions / the Slack thread, and the plan card in HQ). You send it from your inbox. Check the sheet is shared "Anyone with the link: Viewer" first (the engine does not change sharing). Then the plan waits for the prospect's answer: **no 48-hour auto-approve** for free campaigns. When they say OK, press **Prospect said OK** on the plan (Campaigns → New campaigns being made) and it goes on to spintax → inboxes → build → launch. If they want changes, press **Rewrite copy with notes** with their notes: approval 2 comes back, then a new email.
7. **The client** approves in the portal (or it auto-approves after 48 business hours). Then, by itself: the approved copy goes back into the sequence fields → **spintax** (the same button) → the client's **free healthy inboxes** (Healthy or ungraded, connected, not resting, warmup 70+, not in another Active/Uploaded campaign; none free = it asks you) → **Build Campaign** → **Launch Campaign**, which goes live only if every launch check passes. Plan state `live` = done. If the client asks for copy changes, Scribe rewrites with their notes and approval 2 comes back to you. List changes come to you.

If a step fails, the plan stops (`stuck`, the reason shows in `campaign-plans`). Retry a set-aside plan with `campaign-plan-retry <id>`.

**Hand-built campaigns (no Atlas plan) go live by themselves too (Alex, 2026-11-29).** When the client approves a campaign you built by hand, the engine puts the approved copy into the sequence and asks for the spintax (as before), and then does step 7's "Then, by itself" through the **same code** as a plan (`advanceToLive`): spintax done → (a new client in onboarding waits for the warm-up end day) → inboxes: at most what its lead list can keep busy (the old Campaign Center's cap; already linked inboxes are cut to that number; none linked = the client's free healthy inboxes; none free = the same **"Pick inboxes"** card) → **Build Campaign** (a failed build stops it and says why; no loop) → **Launch Campaign**, live only if every launch check passes (any fail = nothing launched; it stops, the Activity Log and the launch report say why). It never builds a campaign twice: one built or launched by hand first (Campaign Status Uploaded / Active / …) is left to you ("Built by hand"), one sent back to the client stops ("Back in review") until the next approval starts it again. The campaign page shows **Launching by itself** with the plan's own step labels ("Step 15 of 17: Inboxes · Needs inboxes"). After fixing a stop: `docker compose exec engine node dist/src/cli.js hand-launch-resume <Campaign record id>` (back at the spintax step), or press Build / Launch in Campaign Center yourself. Same switch as the plans (`ATLAS_CAMPAIGNS=on`, `campaign.pipeline` in `LIVE_STAGES`); state per campaign in the engine table `hq_auto_launch`. **Dulcy's own campaigns with Skip client approval (2026-11-29; 2026-11-30):** no client approval to wait for, so the same steps start once the spintax is asked for on a hand-built campaign of Dulcy's own workspace that you approved with Skip client approval; since 2026-11-30 the engine presses Generate spintax itself right after the skip, once per approval (never for Dulcy Free Campaigns or a client).

**See plans:** `campaign-plans`. **Rewrite copy:** `campaign-copy <plan id> "<notes>"`.

**Switch on:** `ATLAS_CAMPAIGNS=on`, and add `atlas.plan,campaign.pipeline,campaign.plan_approved,campaign.contacts_approved,campaign.ladder_approved,scribe.copy,campaign.copy_approved` to `LIVE_STAGES` (plus `campaign.build` and `campaign.launch`, already live).


## Where Alex hears about things (Alex, 2026-11-30)

Alex: "Agents messaging me in chat, not only through Decisions — I agree. Decisions are for bigger things. Chat for everything else: agents' questions, updates." And: "I'm getting at least 100+ notifications a day from clients and all these different tools. I'm very overwhelmed."

**The plan:** HQ is the one place for what needs Alex. Slack is for client channels only. Josh gets desktop alerts in the HQ Inbox for new replies. n8n error emails go off only once Riley reliably tells Alex first ("I never want to see an error in my email first").

| What happens | Where Alex hears it | Push switch (HQ → Notifications) |
|---|---|---|
| A card needs his yes/no (fix, campaign, money, content) | Decisions | Approvals |
| An agent has a question or an update | **Chat**, from that agent (unread badge) | Agent questions and updates |
| A reply needs him (Echo's question for him, "ready to sign") | **Chat**: Echo (a client's campaign) or Cole (Dulcy's own prospects), with Echo's draft and the card | Client and prospect messages |
| A new incoming email / SMS / call on a deal in Close | **Chat**: Cole, with a suggested reply draft | Client and prospect messages |
| A new n8n error | **Chat**: Riley, once per error group | System errors |
| A failed engine run | Team → that agent | System errors |
| A reply draft waiting in the Inbox | Inbox (Josh) | New replies (Josh on, Alex off) |
| Bounce over 4% / paused, inbox in spam, warm-up off | Campaigns / Deliverability (+ urgent call) | Urgent problems |
| New code waiting for the server command | To-do + Today | Deploy needed |
| A meeting booked, a client signed or paid | Today | Good news |
| A lead list / Campaign Center step finished | Campaigns | Step-by-step updates |

**Gmail is not connected to the engine (UNKNOWN):** nothing in HQ reads Alex's own inbox, so an important email there is not told to him by an agent. EmailBison replies (Echo) and Close (Cole) are.

### Agents message you in chat
- An agent posts into its chat with you: its **inbox chat** ("Messages from Riley", one per agent, made on the first message) or a **new chat** per item (Echo / Cole open one per prospect, titled "Nick at ProTech: …"). Each message is marked **Question**, **Update** or **Needs you**, may have **Open in HQ** (the item it is about) and, for a reply, the Decision card with Approve / Request changes / Reject.
- **Unread** until you open that chat: a badge on the Chat tab (phone bottom bar and computer menu), on each agent in Chat, and on each chat in the list. Chat → an agent opens its chat with an unread message first. Answering in that chat reads it too.
- **You answer in the same chat; the agent carries on there.** It is the normal chat: the same read-only tools, nothing is sent, launched or changed from chat, only your tap on Approve approves a card.
- **Phone push:** at most **one per agent every 10 minutes**; more messages in between come as one ("Cole: 3 new"). **No push while you are in HQ** (any HQ tab you are looking at: the badge shows it instead; it is not pushed later). **No push in quiet hours** (the same hours as Urgent phone calls, default 22:00–07:00 New York): held, then one push per agent when they end; a message still waiting after 14 hours is left unread in HQ without a push. Each message follows your switch for its kind (Agent questions and updates / Client and prospect messages / System errors). The usual limits stay (one push a minute, 60 a day).
- Code: `engine/src/hq/agentMessages.ts` (`agentMessage(agent, text, {kind, link?, card?, to?, thread?, push?, dedupeKey?})`, unread, `flushAgentPushes`), presence `hq/presence.ts` `inHq()`; web `hq/web/src/chatUnread.ts`, `presence.ts` `useHqPresence`, `pages/Chat.tsx`.

### A reply or a Close message that needs you (Echo, Cole)
- **Echo** (`sean.draft`): when a prospect's reply needs you (Echo asks you something it must not invent: a price, a term, a change before signing, e.g. "Nick at ProTech: can we change something before signing?") or says they are ready to sign, Echo messages you in a new chat: who, what they said (their own words, the quoted thread cut), the client and campaign, what is needed, and its draft. The Decision card is in the message. **Dulcy's own prospects** (Dulcy's workspace) come from **Cole** instead. Nothing is sent until you approve. Replies Echo sends by itself (the client's auto mode) and normal drafts stay in the Inbox only (Josh).
- **Cole** (Close, `CLOSE_API_KEY`): every 10 minutes the engine reads the 15 most recently updated **open** opportunities (updated in the last 3 days) and their last 10 activities. A **new incoming** email, SMS or call (missed or answered) becomes one Cole message in a new chat: who, what they said, the deal (status, value) and a suggested reply draft. The first look only records what is there. Read only on Close: you reply from Close yourself. Drafts: the chat model, at most 5 a run and 30 a day. Switches: `COLE_INBOUND=off` (no Close watch), `COLE_INBOUND_DRAFTS=off` (messages without a draft). Code: `engine/src/hq/agentWatch.ts`, `agents/echoTellsAlex.ts`.

### Riley watches n8n errors
- Each `riley.collect` (on every n8n error webhook, and **at least every 15 minutes** while `N8N_API_KEY` is set: `RILEY_N8N_WATCH_MIN`, also once the webhooks are set up, because a dropped webhook must not hide an error) groups the n8n failed runs by **workflow + error text** (numbers and ids stripped). A **new** group (or one back after a quiet day) is **one Riley message** in your chat with Riley: "n8n: **Reply intake** failed: Timeout after 30000 ms. (3 runs) I'm on it: I'll find the cause and put the fix in Decisions → Fixes for your OK." A login, key, permission or quota error says **Needs you** (Riley never changes n8n logins). Repeats only raise the count. At most 10 messages per check; more come as one "And N more new n8n errors…". Dry run too (it only writes to HQ).
- **Riley's page** (Team → Riley) shows "Riley watches n8n errors: last check <time>, N new today (M failed runs)". Red when the check is **30+ minutes late**; Riley then says so in chat once per late stretch ("I haven't checked n8n for errors in over 30 minutes…").
- Off until `RILEY=on` and n8n is connected (`N8N_API_KEY`, or the n8n webhook secret); the page says which is missing. Code: `engine/src/agents/rileyAlerts.ts`; the check's cadence in `scheduler.ts`.

#### Switching off the n8n error emails (a Riley card, after one good day)
Today n8n emails errors through its error workflow **"N8N Email Error"** (`NtpwlzuP2tuJM6OC5U_m9`), the Error Workflow of about 144 workflows. **Do not change it yet.** When Alex confirms Riley's chat alerts worked for a full day (every error he saw by email was in Riley's chat first), Riley posts ONE card ("Apply Riley Fix", Fix Type **n8n change**) with this exact change, applied by the engine on Alex's ✅ (`riley.apply` → `rileyN8n.ts`, needs `riley.n8n_apply` in `LIVE_STAGES`):
```json
{"n8nPatch": {"workflowId": "NtpwlzuP2tuJM6OC5U_m9", "changes": [
  {"node": "<the email node, read from the workflow first>", "path": "$disabled", "old": false, "new": true}
]}}
```
- Only the **email node** is switched off (`$disabled`): the workflow itself stays on and stays the Error Workflow of the 144 workflows (n8n runs an error workflow whether it is active or not, so deactivating the workflow would not stop the emails). Its other nodes (the Postgres log) keep running. The node's name is not in our export (UNKNOWN): Riley reads the workflow and puts the real name in the card. If it has more than one email node, one change per node.
- Undo: `docker compose exec engine node dist/src/cli.js riley-n8n-rollback <System Issue record ID> --yes`, or switch the node back on in n8n.
- The full list of other Slack / email noise and what HQ covers: `automations/slack-noise-inventory-2026-11-30.md`.

### Desktop alerts for new replies (Josh)
- On a computer (Chrome, Edge, Safari; no app install, no phone push): while an HQ tab is open, each **new prospect reply** in the Inbox pops up as a desktop notification ("New reply: Maria at Acme", the client and what they said); a click opens that thread. More than 4 at once come as one ("6 new replies in the Inbox"). The same reply never pops up twice; what was there before is not shown.
- **Turn it on:** Inbox → **Turn on desktop alerts** (the browser asks: Allow). Or HQ → Notifications → **Desktop alerts for new replies**. Per person: **on for Josh** (members) by default, **off for Alex**; the browser's permission is per computer. Blocked by mistake: the lock icon left of the address → Notifications → Allow, reload.
- It uses the live stream HQ already has (`/hq/api/events`, "inbox" changes) and re-reads today's Inbox list. Code: `hq/web/src/desktopAlerts.ts`, `pages/DesktopAlerts.tsx`. Browser check: `hq/web/scripts/agent-messages-check.mjs`.

### Notification settings per person
HQ → Notifications, per person: **Approvals**, **Agent questions and updates**, **Client and prospect messages**, **System errors**, **Urgent problems**, **Deploy needed**, **New replies**, **Good news**, **Step-by-step updates**, plus **Desktop alerts for new replies**. Defaults: **Alex everything except New replies; Josh New replies only** (and his desktop alerts on). A switch you set is kept; an unset one follows the defaults. Josh's earlier settings were reset to the new defaults once (2026-11-30). Reply draft cards (the Replies pile) are now "New replies" pushes, not "Approvals". Failed engine runs are "System errors" (were "Urgent problems"); "Deploy needed" has its own switch (was "Agent messages").

### Slack: client channels only
The engine's own Slack posts that HQ covers are **off by default**: webhook alerts (failed jobs, bounce pauses, launch refused, account health), agent reports to Alex's DM (Ada brief, Atlas health, Cole review, Ledger, Sienna) and Decisions cards (decided in HQ; Slack ✅/❌ only works while that group is on). Switch: `SLACK_OFF` (default `alerts,reports,decisions`; `none` = all back on), or `SLACK_ALERTS` / `SLACK_REPORTS` / `SLACK_DECISIONS` = `on`/`off` for one group. Kept: Ledger's answer in the purchase-check channel (a Slack conversation). The engine never posted to client channels. n8n and Make flows that post to internal Slack channels (and the reply intake's @Alex mention in #bison-replies) are listed for Riley in `automations/slack-noise-inventory-2026-11-30.md`; switching any of them off is a Riley card and Alex's ✅.

### Client notification settings (portal, per client; Alex, 2026-11-30)
Alex: "inside the portal, same way as in our HQ, they go to settings and select what notifications they want. Some clients only want booked meetings, some only interested leads and booked meetings, some want everything. Leave them all on by default."
- **Where the client sets it:** portal → **Account → Notifications → "What we tell you about"**: five switches, **all on by default**. They are **per client, not per login** (the client's Slack channel is one channel): every login of the client sees and changes the same switches.

| Switch | Key | Airtable Client Notifications **Type** it covers |
|---|---|---|
| Interested lead | `interested` | `Lead` (title "New Interested Lead - …") |
| Meeting booked | `meetings` | `Booked Meeting`, `Call Feedback` (the reminder to give feedback after a call) |
| Campaign needs your review / created | `campaignReview` | a `Campaign…` type whose type or title says review / approve / created / ready |
| Campaign status updates | `campaignStatus` | any other `Campaign…` type (launched, paused, finished) |
| Daily summary | `summary` | the 9 AM / 3 PM Slack post "You have N new updates" (no list row) |

  Types outside the five (`System`, e.g. "Investment Failed"; `Task`; `Document`) are **always** shown and sent.
- **HQ:** Clients → a client → **Client notifications** shows the same switches, who changed them last ("Pat (portal)", "Alex (HQ)") and whether the Airtable copy worked. Josh (member) reads them; only Alex (owner) can change them there.
- **The portal list:** the notification list and every "N new" badge on the portal hide the types the client switched off (the rows stay in Airtable).
- **Where it is stored:** Postgres `client_notify_prefs` (the source; one row per client, found from any of its Workspace IDs records). Each save is also copied as JSON to **Workspace IDs → `Client Notification Prefs`** on every record of that client, e.g. `{"interested":false,"meetings":true,"campaignReview":true,"campaignStatus":true,"summary":false,"updatedAt":"2026-11-30T15:00:00.000Z"}`.
  - **Alex / Claude must create that field once:** table **Workspace IDs** (`tblcjRBGJEWh5KgOt`), field name **`Client Notification Prefs`**, type **Long text**. Until it exists the setting still saves (Postgres) and HQ shows "Airtable: field "Client Notification Prefs" is missing on Workspace IDs". Another name: `CLIENT_NOTIFY_PREFS_FIELD`; `off` = never write Airtable. An empty field means all on.
- **n8n: ask the engine (one HTTP node), not Airtable:** `GET <engine>/hooks/client-prefs/<Workspace IDs record id>?type=<Airtable Type or key>` with header **`X-Hook-Secret`** = the n8n hook secret (the same one the n8n workflows already send to `/hooks/n8n`; Make's works too). Answer: `{"client":"rec…","prefs":{…},"saved":true,"type":"interested","send":false}`. **Post only when `send` is true.** Without `?type=` there is no `send`, just `prefs`. A client that never saved = all on. Any record of the client works (its "(Internal)" one too). Wrong or no secret = 401; read only.
- **n8n workflows that must check before posting to the client's Slack channel (Riley wires them; none changed yet):**

| Workflow | ID | Check (`?type=`) | Gate which node |
|---|---|---|---|
| Send Client Notification Update (9 AM, 3 PM "You have N new updates") | `E8gGnzUQoNeqLWfE` | `summary`; and count only rows whose Type is on (`?type=<row Type>` per client, or the prefs JSON + the table above) | "Send a message" |
| [INBOX MANAGER] Manually Mark Reply as Interested - EmailBison | `bPc1ANniCluNn0tP` | `interested` | "Send to Client Channel" / "Send to Client Channel1" |
| [INBOX MANAGER] Manually Mark Reply as Interested - Heyreach | `DXhGRyuMSX0-VOu3eWlir` | `interested` | the "Send to Client Channel" nodes |
| [Dulcy Reply Agent] Dulcy approval-only intake v4 | `DulcyReplyClientPilotV4` | `interested` (a lead's reply waiting for the client) | "Notify Client Review Needed" |
| [Dulcy Reply Agent] Client draft-only intake | `DulcyClientDraftOnlyV1` | `interested` | "Notify Client Review Needed" |
| [INBOX MANAGER] Receive Replies + Handwrytten Direct Mail | `4xyu4gVL6gKjEHLW` | `interested` | the "Send to Client Channel" nodes |
| [Call Feedback] Request through Slack (Monday) | `EUZgnrL9hW37Lj4f` | `Call Feedback` (= meetings) | its Slack post |
| [Call Feedback] Request through Slack (Tue - Fri) | `FY_DhT_f7dTzrshWB5JFq` | `Call Feedback` (= meetings) | its Slack post |

  The Client Notifications **row** may still be written when a type is off (the portal hides it). Also seen in the exports, not on the list: Make "9.0 Client booked meetings" (`3250323`, writes Type `Booked Meeting`; whether it still runs is UNKNOWN) and the Airtable automation "Send Campaign for Client Approval" (emails Portal Users; would check `campaignReview`). Which flow posts campaign status updates to clients is UNKNOWN.
- Code: `engine/src/hq/clientNotifyPrefs.ts` (types, mapping, store, hook), `hq/clientNotifyRoutes.ts` (portal + HQ routes), `hq/portal.ts` (list filter); web `hq/web/src/notifyPrefs.tsx`, `portal/More.tsx`, `pages/ClientPage.tsx`. Tests: `engine/test/clientNotifyPrefs.test.ts`.

## Riley, systems repair (2026-11-25)

**What it does:**
- **Every 15 minutes:** the engine puts every failed, stuck (15+ minutes past its lease) or needs-review job into the Airtable **System Issues** table. n8n errors go in too, once `N8N_API_KEY` is set. It's one row per problem: the same error again raises Occurrences. A problem marked Fixed that comes back is reopened.
- **Every 2 hours, 8 a.m. to 8 p.m. ET:** Riley (a Claude scheduled task, runbook `agents/riley-session.md`):
  1. works out why each new issue happens;
  2. prepares the fix: a retry, a code fix on a branch (not merged), or an exact n8n / Make / Airtable change with a rollback;
  3. posts one Slack ✅/❌ per issue.
  Once a day he also sweeps Make and Airtable automation errors, and works one known open issue.
- **✅ on a Retry:** the engine re-runs the failed job right away.
- **✅ on an n8n fix (2026-11-27):** the engine makes the change in n8n itself, right away. See "How n8n fixes are applied" below.
- **✅ on a code fix:** on his next run Riley opens the PR, runs the tests, merges it, and DMs you: "Fixed: <title>. Please deploy: `cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh`". You only run that line on the server. If he can't push (the repo isn't attached to his scheduled task), his Slack report says so once.
- **✅ on a Make or Airtable fix:** Riley makes it live on his next run with his Make / Airtable tools, checks it worked, and marks it Fixed.
- **❌:** nothing changes.

**How n8n fixes are applied (2026-11-27):**
- Riley reads the workflow and writes the exact change on the System Issue: which workflow, which node, which setting, the value now and the new value.
- When you press ✅, the engine (it has the n8n key):
  1. reads the workflow again;
  2. stops if anything Riley read has changed since ("changed since diagnosis": nothing is changed, Riley looks again);
  3. saves the whole workflow as it was, in the engine (this is the rollback);
  4. saves the change in n8n, and switches the workflow off and on again if it was on, so n8n picks it up;
  5. marks the issue Applied, with what changed and the undo line.
- **What Riley can change this way (2026-11-28, Alex: "Riley should fix n8n herself, not give me click steps"):**
  - a node's settings (parameters), or one line inside a Code node;
  - a node's own settings: On Error (e.g. "Continue (using error output)"), Retry On Fail, Max Tries, Wait Between Tries, Always Output Data, Execute Once, Notes, on/off;
  - add a node (e.g. a Slack alert), or copy an existing node under a new name with a few settings changed;
  - connect or disconnect two nodes, including a node's error output;
  - workflow settings: Available in MCP, Error Workflow, Timeout, Save Execution Progress, who may call the workflow.
  The Decision card says each change in plain words, e.g. "add node 'Reply refused alert' (Slack)", "connect 'Validate Unique Email Identity' error output → 'Reply refused alert'". All changes in one fix go in together or not at all.
- It never touches passwords, keys, tokens or logins in n8n. A new node can only reuse a login the workflow already has (e.g. the same Slack connection as another Slack node). A fix that would add a new login, a new trigger or webhook, or anything with a key in it is refused, and stays a manual step for you (e.g. connecting a new OAuth account).
- **Undo:** on the server, `docker compose exec engine node dist/src/cli.js riley-n8n-rollback <System Issue record ID>`. It puts back the whole workflow as it was (added nodes and wires go, settings go back). That shows what it would put back; add `--yes` to do it. It refuses if someone edited the workflow again after the fix (add `--force` to put it back anyway). The issue goes to Fix failed so Riley looks again.
- Until `riley.n8n_apply` is in `LIVE_STAGES`, a ✅ only checks the change still fits, changes nothing in n8n, and Riley sends you the steps as before.
- Saving a fix keeps the workflow's "Available in MCP" setting as it was (so Riley can still read it afterwards).

**Switch on:**
- `RILEY=on`, and add `riley.collect,riley.apply` to `LIVE_STAGES`.
- For n8n errors and n8n fixes: `N8N_API_KEY` (n8n → Settings → n8n API → create key) and `N8N_BASE_URL` (default `http://localhost:5678`).
- For the engine to make n8n fixes on your ✅: add `riley.n8n_apply` to `LIVE_STAGES`.

**Switching old n8n workflows off (2026-11-29).** Two Riley cards, posted once each: the 21 duplicates the engine already replaces (from `automations/n8n-map-2026-11-29.md`) and the 35 Apify scrapers (off for now, fixed later). Your ✅ (only yours) makes the engine switch each one off through the n8n API, one by one: deactivate only, never delete. The card's result lists which were switched off, which were already off and which failed. To get the cards: add `riley.n8n_switch_off` to `LIVE_STAGES` (with `riley.collect` live and `N8N_API_KEY` set); Riley's next collect run posts them. Undo: switch the workflow back on in n8n.

## Agents start instantly (engine) (Alex, 2026-11-28)

Alex: "I don't want any agents to run on schedules; it should be an instant webhook type of thing." The engine's agents now start the moment their work arrives: a provider calls `https://engine.dulcy.io/hooks/<source>`, an HQ button is pressed, or another engine job finishes. No agent waits for a timer once its webhook is set up. (Claude cloud routines for Riley's and Sienna's sessions are a separate piece: `engine/src/agents/fire.ts`.)

**What starts each agent now**

| Job | Before (timer) | Now starts on | Connected by |
|---|---|---|---|
| Echo drafts (`sean.draft`) | every `SEAN_EVERY_MIN` | a prospect reply: the n8n reply intake wrote its Emails row (best: Echo reads that row), or EmailBison "Contact Replied / Interested / Untracked Reply" | `hooks connect`: EmailBison webhook + the n8n replies card (n8n is best: it posts after the Emails row is written) |
| Echo follow-ups (`sean.followup`) | every `SEAN_EVERY_MIN` | right after every reply, every sent reply or booking (engine), a manual send (n8n "Manual Emails Sent" or EmailBison "Manual Email Sent"); plus its due-time check every `SEAN_FOLLOWUP_EVERY_MIN` (60) because a follow-up acts when it is due | `hooks connect`: EmailBison + the n8n manual-sends card |
| Bounce check (`bounce.check`) | every `BOUNCE_CHECK_EVERY_MIN`, all 35 workspaces | a bounce (n8n "Bounce Data Tracker", which already gets every workspace's bounces, or EmailBison "Email Bounced"): only that workspace is checked, at once (it reads Skip Bounce Pause itself) | `hooks connect`: EmailBison + the n8n bounces card |
| Riley logs problems (`riley.collect`) | every `RILEY_EVERY_MIN` (15) | an engine job failing (inside the engine, always), the n8n Error Workflow, a Make error | nothing for engine jobs; `hooks connect`: the n8n errors card; Make: Riley's sweep |
| Cole call reviews (`cole.review`) | every `COLE_EVERY_MIN` (60) | Fathom "New meeting content ready" | Alex: Fathom (step 3 below) |
| Close → Airtable Won sync (`sales.won_sync`) | every `WON_SYNC_EVERY_MIN` (30) | a Close opportunity created or its status changed | `hooks connect` (Close webhook) |
| Sienna scripts (`sienna.prep`) | every 30 minutes | an idea approved: in HQ (always instant), or in Airtable's Content Center | HQ (instant); Airtable left as is |
| Campaign pipeline + Atlas plans + Scribe copy (`campaign.pipeline`, `atlas.plan`, `scribe.copy`) | every `CAMPAIGN_PIPELINE_EVERY_MIN` (5) and every minute | inside the engine: each list/campaign/plan step finishing, approvals 1 and 2, a plan created or rewritten in HQ or the CLI; outside: a campaign's status, progress or portal answer changing (Airtable) | inside the engine; Airtable left as is (hourly backup) |
| Atlas to-do list (`atlas.tasks`) | every 30 minutes | new campaign numbers (after each bounce check) or a campaign change in Airtable | none extra |
| Ledger purchase yes/no (`ledger.check`) | every `LEDGER_CHECK_EVERY_MIN` | a question posted in the Ledger check channel (Slack Events) | Alex: Slack (step 3 below) |
| Account health (`account.health`) | every `ACCOUNT_HEALTH_EVERY_MIN` | new placement results: n8n "Check Results", or the Airtable automation | `hooks connect`: the n8n placement card |
| Airtable buttons (Lead List Center, Campaign Center) | every `AIRTABLE_POLL_MS` (30 s) | the button press (Airtable automation), an HQ button, every engine list/campaign step starting and ending (its progress and result are written back at once), and every plan step that presses a button | HQ buttons + engine steps (instant, always, 2026-11-28); Airtable buttons keep the 30-second check |
| Decisions ✅/❌ and the Reply Queue buttons | every `DECISIONS_POLL_MS` (30 s) | a ✅/❌ in Slack (only that message is read), a decision or Reply Queue button in Airtable, a decision in HQ, every job ending (always, 2026-11-28: its result line and its new card go out at once) | Slack ✅/❌ instant once Slack is done; the loop keeps its 30-second check for Slack reactions (Airtable left as is) |

Unchanged (reports meant for a time of day): Ada's brief, Ledger's report and prep, Atlas health (Mon), Atlas ramp (daily), Sienna ideas (Fri).

**How it works**
- **Fast answer, work in the worker.** A webhook is checked, logged (`hook_events`, a one-line summary, never lead rows) and turned into a queue row; the answer comes back at once. The work runs in the engine's worker as always: `LIVE_STAGES` / `DRY_RUN` decide what is a dry run, exactly as before. Nothing is sent, launched or bought by a webhook that was not before.
- **A burst is one run.** 10 replies in a minute = 1 Echo run. If Echo is already queued, the new reply joins it. If Echo is running, it runs once more right after (it may have read before the reply came). If it just finished within the last 30 seconds (`INSTANT_WINDOW_SEC`), one catch-up run starts at the end of those 30 seconds, never more. The bounce check has its own 2-minute window per workspace (`BOUNCE_CHECK_WINDOW_SEC`, 120), because a busy workspace bounces every few seconds: the first bounce is checked at once, the rest at most every 2 minutes (the old timer was every 30 minutes).
- **Retries never double.** Slack, Fathom and Close resend an event with the same id; the engine starts it once.
- **Backup sweep.** A provider can drop a webhook, so each job still runs on its own every hour (Alex 2026-11-28: "yes, maybe sooner"; `<JOB>_BACKUP_EVERY_MIN`, e.g. `SEAN_DRAFT_BACKUP_EVERY_MIN=60`; `0` = off). Names: `SEAN_DRAFT_`, `BOUNCE_CHECK_`, `RILEY_COLLECT_`, `COLE_REVIEW_`, `SALES_WON_SYNC_`, `SIENNA_PREP_`, `CAMPAIGN_PIPELINE_`, `ATLAS_TASKS_`, `LEDGER_CHECK_`, `ACCOUNT_HEALTH_`, `AIRTABLE_BRIDGE_`, `DECISIONS_LOOP_` + `BACKUP_EVERY_MIN`.
- **Nothing breaks before set-up.** A source with no secret answers 404, and the jobs it feeds keep their old timer. Secrets live in Postgres (`hook_secrets`, sealed with a key from `ENGINE_SECRET`; `HOOK_SECRET_<SOURCE>` in `.env` still wins). A secret the engine made is *pending* (its webhook is accepted, its jobs keep their timer) until the provider really sends: `hooks connect` checked it, or its first signed event arrived. Then its jobs switch to instant + backup sweep, without a restart (the engine re-reads the table every 30 seconds). The Decisions loop stays on its 30-second check, because Airtable is left as is.
- **On switches** stay as they were (an old `*_EVERY_MIN` above 0 still means "on"); new plain ones: `SEAN=on`, `BOUNCE_CHECK=on`, `ACCOUNT_HEALTH=on`, `LEDGER_CHECK=on`. `WON_SYNC_EVERY_MIN=0` still switches the Won sync off.
- **Security.** Each source has its own secret. Slack, Fathom and Close sign every request and the engine checks the signature (and refuses anything older than 5 minutes). EmailBison, n8n, Make and Airtable send the shared secret in the `x-hook-secret` header (EmailBison cannot set headers, so for it alone the secret is the `?key=` in the URL). Wrong or missing = 401. Webhooks are served only on `engine.dulcy.io`, never on HQ or the portal.
- **Mercury:** Mercury does offer webhooks (`transaction.created`, signed `Mercury-Signature`), but a new bank transaction is not Ledger's purchase-check work: the yes/no answers a question posted in Slack, so that is its event. No Mercury webhook is used.

**Check it works:** `cd /opt/dulcy-os/engine/deploy && docker compose exec engine node dist/src/cli.js hooks` lists each source (connected, secret made and waiting, or none; events in 24 h, last one), each job (INSTANT + its backup sweep, or still on its old timer) and the last 10 events with the jobs they started. HQ → Team → **Connections** shows the same per source (Connected / Waiting for a card / Needs Alex, last event), without any secret.

### Set it up (Alex, once; about 10 minutes) (2026-11-28: one command)
Alex: "Yes, all the tools should be connected to the agents so they can use them when necessary." The engine now connects everything it has a key for by itself. Your part is Slack and Fathom, whose webhook screens have no API.

**1. See the plan (changes nothing):**
```
ssh -o ServerAliveInterval=30 root@178.156.132.86
cd /opt/dulcy-os/engine/deploy
docker compose exec engine node dist/src/cli.js hooks connect
```
It reads EmailBison, Close and n8n and prints what it would do. No secret is made, nothing is written anywhere.

**2. Do it:** `docker compose exec engine node dist/src/cli.js hooks connect --yes`
- **EmailBison:** in every workspace the key can switch into (the Dulcy key reaches all of them; Alex 2026-11-28), one webhook `Dulcy engine` → `https://engine.dulcy.io/hooks/emailbison?key=<the engine's secret>`, events Contact Replied, Contact Interested, Untracked Reply Received, Email Bounced, Manual Email Sent. It never adds a second one and never touches another webhook (if `Dulcy engine` is there with an old URL or fewer events, it is updated). Connected at once.
- **Close:** the webhook subscription (opportunity created / updated) through the Close API; the signature key Close returns is stored sealed and never printed. Connected at once. (If `HOOK_SECRET_CLOSE` is still in `.env` from before, it says so: delete that line, restart, run again.)
- **n8n:** creates the Header Auth credential `Dulcy engine hook` (header `x-hook-secret` = the engine's own n8n secret) and the workflow `Dulcy engine: errors to Riley` (inactive: n8n runs an error workflow without activating it). Every change inside an existing workflow becomes a **card** for your ✅ (one Decision per group: replies, placement results, bounces, manual sends, errors), each with an exact `n8nPatch` that Riley's n8n rule applies on ✅ and that `riley-n8n-rollback <issue> --yes` undoes. Errors: workflows with no Error Workflow get the engine's; the shared error workflow most of them already use gets one "Tell engine: error" node (so nothing that works today is re-pointed). The cards apply only with `riley.apply,riley.n8n_apply` in `LIVE_STAGES` (the command reminds you).
- **Airtable:** left as is. HQ replaced most Airtable buttons; the Airtable bridge keeps its 30-second check.
- **Make:** left to Riley's sweep (Make has no account-wide error webhook).
- At the end it prints a checklist: connected / waiting for a card (the Decision titles) / your 2 steps.

**3. Approve the cards** in Slack (✅) or HQ → Decisions → Fixes. Then run `hooks connect --yes` once more: it sees the changes live in n8n and marks n8n connected (the first n8n event does the same on its own).

**4. Slack** (api.slack.com/apps → **Dulcy Agents**, the app whose bot token the engine uses):
- Basic Information → App Credentials → **Signing Secret** → Show → copy. On the server: `docker compose exec engine node dist/src/cli.js hooks secret slack` and paste (nothing is shown).
- Then **Event Subscriptions** → On → Request URL `https://engine.dulcy.io/hooks/slack` (it must say Verified) → **Subscribe to bot events**: `reaction_added`, `message.channels` (add `message.groups` if the decisions or Ledger check channel is private) → Save Changes. If Slack asks, **Reinstall to workspace**. Scopes needed: `reactions:read`, `channels:history`. The bot must be in both channels.

**5. Fathom:** Settings → API Access → **Add webhook**: URL `https://engine.dulcy.io/hooks/fathom`, recordings **mine and shared with me**, event **New meeting content ready** → Save → copy the `whsec_…` secret it shows once. On the server: `docker compose exec engine node dist/src/cli.js hooks secret fathom` and paste (nothing is shown).

No restart is needed for any of it. Run `hooks connect` (without `--yes`) any time to see what is left; it is safe to run again and only adds what is missing.

**Secrets:** the engine makes its own (EmailBison, n8n; Make and Airtable when they are ever needed) and keeps every secret sealed in Postgres. They are never printed, logged, shown in HQ or put in a card, and you never copy one by hand. `hooks secret <slack|fathom|close>` is the only way to give it one, with hidden input.

**For Riley:** `engine/src/instant/` — `hooks.ts` (route `/hooks/<source>`, signature checks, the event map), `trigger.ts` (coalescing: queued joins, running → `job_reruns`, window request id `instant:<kind>:<record>:<slot>`, one `:tail`), `afterJob.ts` (engine-internal events, called by `worker.ts`), `hq.ts` (HQ actions), `kick.ts` (the bridge and Decisions loop as kickable loops), `jobs.ts` (which job listens to which source, old timer vs backup sweep). `scheduler.ts` keeps the calendar reports and the sweeps. Tables `hook_events` (30 days), `job_reruns` and `hook_secrets` (`secrets.ts`: sealed secrets, pending/connected; `connect.ts`: `hooks connect`, the n8n patches and cards). Riley's n8n rule (`agents/rileyN8n.ts`) lets a new HTTP Request node use only the engine's own `Dulcy engine hook` credential (by the id stored in `hook_secrets`), and allows an Error Workflow where none is set (rollback unsets it); `riley.apply` takes `{"issueIds": [...]}` for one card over several issues. Tests: `test/instantHooks.test.ts`, `test/hooksConnect.test.ts`.

## Everything writes back at once; HQ pages update live (Alex, 2026-11-28)

Alex (a sample finished at 3:51, the next step posted at 4:00): "Throughout the entire Dulcy HQ, as soon as something finishes it should write back automatically. It shouldn't have to wait for something to check it. 9 minutes is a valuable amount of time." Rule (RULES.md): as soon as something finishes it writes back and moves on; timers are only a backup. The full chain-by-chain list (before → after): `hq/instant-audit-2026-11-28.md`.

**In the engine (nothing to set up):**
- **Every job end writes back at once.** The Airtable bridge (results on the Lead List / Campaign record) and the Decisions loop (the card's Done/Failed line, the Slack thread reply, new cards to Slack) are kicked after every job, whether or not the Airtable webhook is set up. A list or campaign job also writes "Running" the moment it starts.
- **The next step starts at once.** A list step → the bridge writes it → the pipeline moves the plan on. A plan step that presses a button (Atlas making the list, the pipeline, approval 1, the contact sample, approval 2) → the bridge picks the press up in the same second. A failed step reaches the pipeline too (the plan shows stuck now). The worker starts a queued job at once (it no longer waits for its 2-second look).
- **Waits on someone else, 30 seconds instead of 5 minutes.** A plan waiting on the client's answer (Softr, the 48-hour auto-approve), the spintax workflow (n8n) or Alex's inbox pick: the bridge's 30-second loop looks at just those campaigns and starts the pipeline the moment one changes. A client's answer in the **HQ portal** starts the pipeline at once.
- **Still a 30-second look** (nothing can tell the engine yet): a button pressed in Airtable itself (use HQ's buttons, which are instant), a ✅ in Slack until Slack Events are on.
- The backup sweeps stay as they were (pipeline every 5 minutes, bridge and Decisions loop every 30 seconds, each agent hourly once its webhook is on).

**In HQ (nothing to set up):**
- A press in HQ starts its job at once and drops HQ's cached copy of what it changed, so the next look is fresh.
- **Pages update by themselves.** Each open tab keeps one live connection (`GET /hq/api/events`, the same sign-in). When something changes (a step finishes, a card arrives or is decided, a reply lands, an agent finishes), the page that shows it reloads its data within about a second: Today, Decisions, Inbox and threads, To-do, Campaigns, Lead List Center, a campaign, a lead list, Team, an agent, Content, Deliverability, Clients, Sales. The menu counts follow too. A card you are deciding in a deck, and a reply you are typing, are never reset.
- **Safe:** the live connection says only "this changed" (a topic and at most a record id), never data or keys. It needs the HQ sign-in; client (portal) logins get none; members never get Content, Sales, Finances or Ledger/Sienna events. It ends when the session ends. If it drops, pages fall back to a look every 60 seconds and it reconnects by itself.

**Code:** `engine/src/instant/live.ts`, `engine/src/hq/live.ts`, `engine/src/instant/afterJob.ts`, `engine/src/scheduler.ts` (`bridgeLoopTick`), `engine/src/worker.ts`, `hq/web/src/live.ts`. Tests: `engine/test/instantLive.test.ts`.

## HQ: your private app (Step 1 "Today", Step 2 "Clients" and "Deliverability", Step 3 "Inbox", "Campaigns", "Content" and "Sales", 2026-11-25/26)

**What it is:** one calm screen at **https://hq.dulcy.io**, on the phone or the computer. It runs inside the engine (same server, same code), and Airtable stays the database. Only people with an HQ login get in. Plan: `hq/PLAN.md`.

**Look:** a sidebar on the computer, tabs at the bottom on the phone (on the phone, Inbox has Team's place in the bottom bar; Team is the people icon at the top). Light or dark follows your phone/computer; the System / Light / Dark switch (bottom of the sidebar, or the screen icon at the top on the phone) pins one on that device.

**The tabs** (plus Users for you):
1. **Today**
   - First things: how many decisions wait on you, and the top 3 of **Needs you** in the "Do now" card (tap one to go straight to it).
   - Ada's brief: the two key lines first ("Waiting on you" and "Top 3"); tap for the rest.
   - Team check: one line per agent: ✓ ran fine, ⚠️ failed (which job and why), or ⚠️ decisions waiting on you.
   - Reports: every agent report as a short card. Tap one for the full text. A Cole call review opens on the score and the 3 fixes (what you said → what to say instead); the full review and the follow-up draft are one more tap away.
2. **Decisions:** one pile per owner (Alex, 2026-11-27): Replies = Echo; Campaigns = Atlas, Scribe, Scout; Fixes = Riley; Money = Ledger; Sales = Cole; Content = Sienna; Orchestrator = Ada. There is no "Other" pile any more. Money and Content are yours only. A client dropdown (active clients only, remembered) narrows the piles to one client. One card at a time, with a progress bar.
   - **Replies:** what they wrote, a link to the thread, and the draft in a box you can edit.
     - **Send:** sends the draft as it is (the same as ✅ in Slack).
     - **Send edited:** sends your edited text.
     - **Skip reply:** nothing is sent.
     - The engine's reply sender sends it from the right inbox and closes the card. HQ only presses the buttons on the Emails row (Human Action, and Custom Reply for an edit).
   - **Others:** Issue / Checked / Proposed / On approve, then Approve or Reject. The engine then runs the action, exactly as for a ✅ in Slack.
   - **Later** keeps a card for another time. Keys on a computer, in the same order as the buttons: R reject (or skip reply), S later, A approve (or send), E edit the reply (Esc to stop editing).
   - Every press shows a short result at the top (phone) or bottom (computer). **Reject / Skip reply** has **Undo** for 6 seconds: nothing is saved until then, and nothing is ever sent by a reject.
3. **Needs you** (was "To-do", Alex 2026-11-25: "this is what you need me to do", not another project manager). A short list of only what the agents need from you. Each card: the agent's face, one line, why, and **one** button. "Do now" and "When you can" (two columns on the computer, one list on the phone). The number on the tab counts items, not decisions.
   - **Decisions:** one card per pile, never one per decision ("Echo: 105 replies waiting for your OK", with the oldest age). The button opens that pile. Replies and Campaigns are "Do now", and so is any pile whose oldest card is a day old.
   - **Riley's manual fixes:** System Issues in "Waiting for Alex" with Fix Type "Manual (Alex)". The card shows the Why; **See steps** opens the Fix. When you've done it, **Open the decision** and approve it in Fixes so Riley checks it worked (HQ writes nothing to Airtable here). Its decision is not counted again in the Fixes card.
   - **Sign-ups waiting** → Approve (Users).
   - **Asks:** something an agent or a Claude session needs you to do, e.g. "Atlas: reply to Pete about Twenty West", "Setup: publish the Google calendar app" (with steps). **Done** clears it; **Not now** hides it until tomorrow or Monday 8 a.m. (New York).
   - A card disappears by itself when it's resolved: the pile is empty, the issue left "Waiting for Alex", the ask is done.
   - **An agent's task waiting on you with no decision behind it** (e.g. "Atlas: New campaign for MJJ · Stuck: … Retry: campaign-plan-retry 5"). Owner only. The agents' other tasks stay on their Team pages (tab 4).
   - **Order on Today** (Alex 2026-11-25, plain rules, no AI call on each load): "Do now" before "When you can"; inside each, **money and client-facing first** (a small Money / Client tag says why), then **the oldest**, then the agent's priority.
   - **Day switcher** at the top: **Yesterday · Today · Tomorrow** (with the dates, New York time).
     - **Yesterday** = what got handled, so you can see nothing was dropped: decisions you (or Josh) made, one card per pile ("3 replies handled · 2 sent · 1 skipped"); asks marked done; Riley's fixes; the tasks each agent closed (one card per agent, "See each one" lists them); sign-ups. Read only.
     - **Today** = what is due now (everything above).
     - **Tomorrow** = what comes back from **Not now** tomorrow, plus asks and agent tasks waiting on you that are **due tomorrow**. An ask can still be marked Done early.
     - Links: `#/needs/yesterday`, `#/needs`, `#/needs/tomorrow`.
   - Members see only the piles they can act on (no Money, nothing from Ledger or Sienna), asks sent to everyone, and no Riley manual fixes or sign-ups.
   - **Add an ask (server):** `docker compose exec engine node dist/src/cli.js ask add --agent=Atlas --title="Reply to Pete about Twenty West" --why="He asked twice for the October numbers." --action-url=clients --action-label="Open the client"`. Options: `--steps="1. ...\n2. ..."` (or `--steps-stdin`), `--action-url=` an HQ page (`decisions/Replies`, `users`, `clients`) or an `https://` link, `--priority=high` for "Do now", `--for=everyone` so members see it too, `--due=YYYY-MM-DD` (shown on that day, on Tomorrow the day before), `--client-facing` and `--money` (ranked first; Ledger's asks are always money), `--key=` to set the duplicate key (default: agent + title; the same key never adds a second ask, even after it was done). `ask list [--all]` and `ask done <id>`. In code: `addAsk(db, {...})` in `engine/src/hq/asks.ts`.
   - The old four-box to-do (below) is still at `#/tasks`, out of the menu.
   **Old to-do** (Airtable Tasks, open ones only; at `#/tasks`). It's sorted into four boxes:
   - **Do now:** urgent and important.
   - **Schedule:** important.
   - **Delegate:** urgent, not important.
   - **Later / drop:** the rest.
   - **Urgent** means overdue, due today or tomorrow, or Priority Urgent. **Important** means Priority Urgent or High, or Client Facing.
   - A task sitting in Review/QA for 7+ days asks "Done already?". Answer **Not yet** and it won't ask again for 7 days.
   - **Add a task** at the top. **▶ Start** gives you one task at a time with a timer, like the Daily Run.
4. **Team:** one card per agent: what it does, who it reports to, its status, decisions waiting and its tasks ("4 tasks · 1 stuck · 2 for you"). On top, **Agent work**: per agent the open tasks, how many are **late** (past their due date) and **stuck** (no update for 2+ days). Tap an agent to open it. Open one to see:
   - its **tasks** (Alex 2026-11-25: "the task should be assigned to them, and we could see and ask for progress"): each with its status (**Not started · In progress · Waiting on you · Done**), a one-line progress note ("Reading the bounce codes", "With the client for approval"), the due date, when it last moved, and "Open what it needs" when it waits on you. Tick to finish one by hand. The tasks done in the last 7 days fold open below. **Ask for an update** opens chat with that agent, the question already typed;
   - decisions waiting from it;
   - its reports;
   - its Activity Log rows;
   - its engine runs.
5. **Clients** (Step 2, 2026-11-25): one card per client, worst health first. It replaces the Airtable "Clients & LTV" page (that page shows 3 active because it only counts Client Type "Paying Client").
   - **Shown by default:** the active clients and Dulcy itself. The **Inactive** switch adds past clients (e.g. Lead Flo Marketing).
   - **One client, one card:** workspaces that are the same client count once: "Twenty West Media" (inactive) + "Twenty West Media (Internal)" (active), "Dulcy" + "Dulcy Free Campaigns". The rule: a Workspace IDs "Client" link to another record, otherwise the same name without "(…)" or a trailing "Internal" / "Free Campaigns". The active record leads; replies, meetings and campaigns of both add up.
   - **Health first (2026-11-27):** each card says **Safe / At risk / Needs attention**, judged on the meetings the client was promised (KPI): meetings booked in the last 30 days vs the KPI (a client in its first 30 days is judged on the days it has had). 100%+ = Safe, 50-99% = At risk, under 50% or nothing sending = Needs attention. No KPI on record = "KPI UNKNOWN". The KPI comes from the Workspace IDs client KPI, else the onboarding answer, else the internal KPI.
   - **One short insight per client:** Problem → Decision → what supports it (e.g. "Under KPI: 2 of 10 meetings" → "Echo: turn more interested replies into booked calls" → "30 days: 20,000 emails sent, 40 interested, 5% booked"). Replies waiting and bounce flags are not on Clients any more (they live on Inbox, Decisions and Deliverability).
   - **Results** come from EmailBison (Airtable "Email Analytics Overview", synced every night): emails sent, interested, meetings, **emails per meeting** (sent ÷ meetings), **emails per positive reply** and **interested → booked**. The "Results by client" table compares clients for a period (last 10 / 30 / 60 / 120 days, all time). Why not the Emails table: most bookings there are only marked WON / Booked Meeting with no booking date, so Twenty West showed 0 booked in 30 days (EmailBison: 11). The Emails count now also uses those rows (on their latest reply), and the higher of the two is used.
   - **Deals (owner only for amounts):** retainer, pay per call, or both. The amounts come from the **Dulcy Media P/L sheet** (read live, read only), else the signed agreements in `clients/*.md`, else Airtable. Airtable's Monthly Fee was stale ($2,900 on Global Media Group, who pay per call only), on the inactive Twenty West record, and empty for MJJ and The Marketing Cartel: that is why MRR showed $6,900 instead of $7,745. When Airtable disagrees, the client page shows one line for Atlas to fix. A missing Client Type is filled from the deal.
   - **LTV** = retainer × months paying + per-call rate × meetings booked (e.g. Human Marketing: 4.5 months × $1,500 + 6 × $250), with Xero's recorded revenue shown beside it (Xero had only $1,500 for Human Marketing). Open invoices are "coming up" (not due yet) or "late" (Xero), not "owes".
   - **Round 4 (2026-11-28):** no client dropdown on the overview; no "owner only" labels on screen (members simply never get the money). Every period dropdown has **Custom** (from / to dates, both days included; at most 3 years). **Results by client** has **People contacted** (unique leads emailed: EmailBison "Total Leads Contacted"). A Custom range for results asks EmailBison for those exact days (its workspace totals, one workspace after another, read only) and counts meetings booked in those days from the Emails table; it is kept 5 minutes.
   - **Agency numbers** with a period dropdown (this month, last month, last 3 / 6 / 12 months, this year vs the same days last year, Custom), each compared with the period before (Custom: the same number of days before): current MRR, active clients, new clients, clients lost, net new clients, monthly churn (lost ÷ active at the start ÷ months), average client LTV and average retention (all paying clients ever). Past clients with no end date in Airtable are left out of lost and churn (the screen says how many).
   - **Profit per client** (round 4; replaces the Money block, which moved to **Finances**): per active paying client, for the chosen period: **revenue** from the deal (monthly fee × months in the period + per-call price × meetings booked in it; not Xero payments) minus the known costs: **inboxes** (today's inbox count × $2.50 a month, Dulcy's real price) and **domains** (.com × $9.99 a year, RULES 2026-11-25; other endings show "price UNKNOWN"). **Leads and verification** say **UNKNOWN** (HQ has no per-client lead or MillionVerifier cost yet). Profit = revenue minus the known costs; nothing is guessed. Members get no money at all: the server leaves every amount out, and the money routes answer 403.
   - **Finances** (round 4, its own menu item right after Sales, owner only; on the phone: the card on Clients). **Company:** income and costs this month so far and last month, net, and the biggest cost lines, from **Xero's profit and loss** (not the hand-kept P/L sheet); retainers (MRR); open client invoices (Xero); business cards (from the P/L sheet, the only place card balances are today). **Personal:** Alex's own cards. The sheet does not say which card is personal, so only cards named **Robinhood** or **Discover** go to Personal (Alex named them); every other card stays under Company until Alex says otherwise. Read only; nothing from the sheet or Xero is stored. Cards and banks linked through Plaid show on Personal too and replace those sheet rows (see "Finances → Personal (Plaid)" below).
   - **Finances, round 5 (2026-11-28 evening).** **Personal cards** are now **Cash Preferred, Amex Gold, Chase Personal, Robinhood and Discover** (Alex). The name match is forgiving: any case, extra words, one typo per word (the sheet spells "AMEX Cash Perferred"); a card marked business ("(Bus)", "Business") always stays under Company, so "AMEX Gold (Bus)" is Company and "AMEX Gold" is Personal. The list is `PERSONAL_CARD_NAMES` in `engine/src/hq/finance.ts`. **Personal expenses:** the P/L sheet's personal block (the "Home" list on the `goal` tab: label, monthly amount, note) shows on Personal with the sheet's own total; a figure written only beside the amount column (e.g. HOA, paused savings) is shown as "beside the list" and, like in the sheet's total, not counted. Due days and phone numbers in the left column are never read out. **Both** (`#/finances/both`): one number per month, **Left over** = company income − company costs (Xero) − personal expenses (sheet total), for this month so far and last month, with its parts; any input that is not known makes it **UNKNOWN** and says which. Not counted: personal income outside Dulcy (UNKNOWN), card payments (the spending is already counted). **Drill-downs:** tap an open client invoice for its number, client, amount still owed, due date, days late, total, paid, line items and an "Open in Xero" link (`GET /hq/api/finances/invoices/<Xero InvoiceID>`, one read, client invoices only); tap a month's costs (or "Every cost line") for every Xero profit and loss cost line by section. **Ledger chat** sits beside the numbers (under them on the phone): it is the same chat as HQ Chat → Ledger (it opens the Ledger chat you had open last and keeps going in it), using the normal chat API. Everything stays read only and owner only (members and "view as" get 403).
   - **On a client page:** paying since, workspaces, the insight, **Ask Atlas** (opens Chat with "How is <client>'s health?" ready to send), results over time (10 / 30 / 60 / 120 days / all time), money (owner), **client results** (deals the client closed, ROI for the owner, call feedback with average stars, their onboarding form answers; never logins or passwords), campaigns, Waiting on you, Agent to-do and What happened. The Data check block is gone. The **AI replier settings** moved off the client page; they still open at `#/clients/<id>/replier` (Inbox links there).
   - **Speed and cost:** the Airtable reads are kept for 5 minutes for everyone; the refresh button re-reads (at most every 30 seconds). Atlas owns this data being right.
6. **Chat:** talk to Ada (default) or any agent. History is saved per agent.
   - Chat is **read only**: agents look things up in Airtable and the engine and say where the answer came from. Nothing is sent or changed from chat.
   - When an agent isn't sure, it says "Here's what I found" and who should handle it.
   - Ada can ask another agent for you. That conversation is saved: tap "Read Ada ↔ Atlas" under her answer, or History → "Ada's conversations with the team".
   - Cost: each answer makes at most 5 calls (4 look-up rounds) with capped length (`HQ_CHAT_MAX_ROUNDS`, `HQ_CHAT_MAX_TOKENS`).
   - **Talk** (2026-11-28): the same chat by voice. See "Talk to the agents (voice mode)" below (switch on with `VOICE=on`).

7. **Inbox** (Step 3, 2026-11-25): every reply thread for every client, straight from the Airtable Emails table. It replaces the Reply Queue and the reply pages in Airtable for daily use. HQ only reads and presses the same buttons; Echo's drafting and the engine sender are unchanged.
   - **Tabs** (with counts): **To approve** (Dulcy Reply Agent State = Needs Approval, follow-ups included), **Waiting on prospect** (we wrote last and a follow-up is Scheduled; shows the next follow-up date), **Booked** (last 60 days), **Handed to client** (Client Handling or Reply Ownership = Handoff, last 30 days), **Skipped** (last 30 days).
   - **Client chips** filter to one client (the Twenty West pair counts as one); a search box finds a name, company or words. 50 rows a page.
   - **Each row:** prospect + company, client, intent, age (or the next follow-up / booked date), one line of what they said, and flags: Follow-up N, **Link, not times** (the draft has a booking link), **Needs a fact** ([GAP]), **Not sent** (the sender refused; its reason is in the note), **Sending…** once pressed.
   - **Notes on top** (Problem → Data → Fix): replies not sent, drafts with a booking link instead of two times (per client), drafts over a week old.
   - **Tap a row:** their latest message, Echo's reason (and what Echo needs from you), **Offered times** when the draft has them, the draft in an editable box, and **Send / Send edited / Skip reply**: exactly the Decisions reply card's writes (Human Action Approve Draft / Send Edited Reply + Custom Reply / Skip, and the linked decision marked Approved/Rejected with who and when). The engine sender sends within a minute. A booking link in the draft shows a warning (RULES 2026-11-25: two times; a link only as a last resort); it does not block. A draft with a [GAP] can only go out edited. Below: the earlier messages, latest first, quoted text folded. **Open in EmailBison** opens the thread.
   - Keys on a computer: A send, R skip reply, E edit, Esc stop editing.
   - The list is read once a minute for everyone (refresh re-reads after 10 seconds). Members (Josh) can send and skip, like in Decisions.
   - **Inbox round (2026-11-28; where it differs from the lines above, this wins):**
     - **The thread reads as one conversation, oldest at the top, newest at the bottom** (a long one opens scrolled to the newest message). Each message is its own card: sender, email, date with slashes (11/24, 8:48 PM). The prospect's messages sit left with a blue edge; ours sit right in the accent colour. Their latest message is marked **Latest**. Quoted history is folded under **Show earlier quoted text**.
     - **Email 1 / Email 2 / Email 3:** our cold emails usually live only inside the prospect's quoted text; HQ pulls them out and labels each from the campaign's own step copy (Campaigns table, every version and spintax, matched by wording). When the copy can't be matched, they are numbered by the order they were sent (the page says so). Times in quoted headers carry no time zone, so they can be a few hours off.
     - **Echo's draft is the last box** (dashed border, "Not sent"), with the same **Send / Send edited / Skip reply** buttons as before; nothing about what they do changed.
     - **AI replier panel** on every thread: the mode for that client (**Off**: Enabled off or the client answers its own replies; **Draft only**: the engine reply sender is not live, so Send does not send yet; **Approval**: every draft waits for Josh or Alex; **Approval + some auto**: the client's own settings let some replies send by themselves inside office hours), the calendar state, and **Replier settings** (opens `#/clients/<id>/replier`). The Inbox header has **Replier settings** too: a menu of every client, or the one client you filtered to.
     - **Old drafts with a link** (filter on To approve, `#/inbox/links`): read only list of pending drafts that offer a booking link and fewer than two specific times, per client. Each shows the link, whether the calendar gave Echo no times when it drafted, whether the prospect asked for a link, and whether it needs a fact. **Have Echo redo it** (one, or **Have Echo redo all**) puts a task on Echo's list (Team → Echo, key `echo-redo:<record>`, with the engine job behind it) and queues Echo's normal drafting stage for that one thread with `{ redo }` (`sean.draft` for replies, `sean.followup` for follow-ups). Echo drafts it again with two open times from the client's calendar; the new draft replaces the old one on the same row and the same Decisions card. **A redo never sends and never auto-sends**, even for a client on Autopilot. It is a dry run until that stage is in `LIVE_STAGES`. A reply someone already answered by hand (Last Email Sent By Dulcy) is not redone: skip it instead. When Echo now thinks no reply is needed, the old draft is left as it was and the task says why.
     - **Echo live** (top of Inbox, read only, refreshes every minute): what Echo did in the last hour from its own run log (drafts written, needs your input, no reply needed, left to the client, redone), how many drafts wait for approval and the oldest, and Echo's last runs. "What Echo did" lists each one; tap to open the thread.
     - Members (Josh) see all of it and may ask Echo for a redo; no money is shown anywhere in the Inbox.
   - **Inbox redevelopment (Round 8, 2026-11-28; where it differs from the lines above, this wins).** Alex: "very usable for a VA … enough detail for me to look at any conversation and know exactly what's going on … we don't lose any conversations … see the AI-generated responses, and if you don't like one you can tweak/change it." Full write-up: `hq/inbox-redesign-2026-11-28.md`.
     - **Two ways in**, switched at the top of Inbox (remembered on that browser): **One at a time** (VA mode; the default for members like Josh, and for "view as member") and **All conversations** (the default for Alex). `#/inbox` opens your default; `#/inbox/queue` and `#/inbox/<status>` open one or the other.
     - **One at a time:** the drafts to send, one conversation per screen, biggest first: **Wants to talk** (interested, meeting request, or they agreed a time) → **Has a question** → **Has a concern** (price / process objection) → **Other** (follow-ups, out of office); inside each, the longest waiting first; a reply someone already answered from our inbox goes last (it most likely needs Skip). Each screen shows: how many are left, the client, our inbox it came to, the campaign, **the client's rules in one line** (tone · length · send mode · "Always a person: …" · calendar), **What happened** / **What happens next** in plain English, their latest message (with the whole conversation one tap away), Echo's question if it has one, Echo's draft in an editable box, and big buttons: **Send**, **Edit & send**, **Skip** (no reply is sent; 6 seconds to Undo), **Later** (to the end of the line). "Up next" lists the next six. Keys on a computer: **S** send, **E** edit, **X** skip, **L** later, **W** rewrite, **Ctrl/⌘+Enter** send while typing, **Esc** stop typing.
     - **Waiting for Echo's draft:** replies the prospect sent that have no draft yet are listed under the line (with Echo's own note when its run log has one, e.g. dry run; "Echo couldn't draft: <reason>" after 3 failed tries, see Echo's catch-up). **All caught up** shows only when nothing waits for a person or for Echo and the Airtable read was complete.
     - **All conversations:** dropdowns for **Status** (Needs reply = Draft ready + No draft yet · Waiting on prospect · Meeting booked · Handed to client · Closed (skipped or lost) · Unsorted · Everything), **Client** (active clients; then "Inactive clients" and "No client" when they have threads) and **Date** (today in New York, 7 days, 30 days, any time), plus search by name, company or email. A line under the filters adds the statuses up ("Needs reply 6 + Waiting 1 + … = 9 conversations ✓ all accounted for"): every thread read is in exactly one status. **No draft yet** is new: the prospect wrote last on an interested-type thread and no draft is pending (these used to be invisible). A skipped thread the prospect wrote to again goes back to No draft yet.
     - **Unsorted (needs a home):** replies that matched no client (workspace not in Workspaces) or have no campaign. They are counted inside the statuses, shown in an amber box with **Show Unsorted**, and still appear in the VA line when they need a reply.
     - **Categories like Airtable (Alex, 2026-11-28; where it differs from the two lines above, this wins).** The All conversations dropdown is now Alex's Airtable tabs: **Meeting requested · Interested · New replies · Follow-ups · Won · Lost**, then **Unsorted (no client)** and **Everything**, each with its count. Every conversation is in exactly one, and the line under the filters adds them up ("Meeting requested 1 + Interested 3 + New replies 0 + Follow-ups 2 + Won 1 + Lost 2 + Unsorted 1 = 10 conversations ✓ all accounted for · 1 with no draft yet").
       - **Won:** a meeting is booked (60 days). **Lost:** lost, not moving forward, or skipped with nothing to send (30 days). **Follow-ups:** we wrote last and a follow-up is planned, or a follow-up draft waits. **Meeting requested:** they asked for a meeting or agreed a time (a request is not a booking). **Interested:** interested, a question, or a price / process objection. **New replies:** everything else the prospect sent, including every **untracked reply** (someone outside the campaign wrote to a known client: tagged "Untracked reply").
       - **No draft yet** is a flag inside every category (the blue status tag on the row) and a second dropdown, **Any draft / No draft yet**, that narrows the category to those. A new untracked reply Echo does not draft (not an interested type, e.g. "who is this?") says so: a person reads it and answers in EmailBison if it needs one.
       - **Unsorted** is its own box (not counted inside a category) and holds only replies whose client cannot be determined. A known client with no campaign (e.g. Josh marked someone interested by hand) is in its normal category.
       - Replies that the filter set aside never show: automatic replies (out of office), spam, newsletters, not interested and bounced untracked replies.
       - Old links (`#/inbox/needs`, `#/inbox/approve`, `#/inbox/booked` …) still open the older status view. `GET /hq/api/inbox?tab=<meeting|interested|new|followups|won|lost|unsorted|all>&nodraft=1` returns `categories`, `noDraftBy` and `check` (the categories add up to the total).
     - **The thread page (full detail):** the summary on top; the conversation with Email 1 / 2 / 3, every reply both ways, times in New York (ET), and **Sent by** on our replies (AI auto, "Josh (VA)", Alex; blank when it was sent before history was kept or by hand in EmailBison); **Details** (client, our inbox, campaign, prospect, subject, status, lead status and stage, latest message); **AI replier settings that applied** (send mode, Echo's confidence for this draft vs the client's minimum, always-review types and whether this reply's type is one of them, tone, length, office hours, calendar, why this draft waits) with **Edit settings** (owner) / **See all settings** (member); **Draft versions** (each Echo draft, each rewrite with what was asked, each edit that went out, and "Show what changed"); **What happened, step by step** (Echo drafted, put it up for approval, who asked for a rewrite, who sent, edited or skipped, approvals made in Decisions).
     - **Editing a draft:** the box is the reply. Unfilled placeholders ("[case study link for …]", "{{first_name}}") are highlighted in the box and **Send stays off** until they are replaced (the server refuses them too, now on every Inbox send, with or without a Decisions card). Once edited: **See changes** (word by word against Echo's draft) and **Undo edits**. Hints under the box (never a block): word count against the client's length setting (Very Brief ≈ 40, Brief ≈ 60, Standard ≈ 100; under 40 books best), two specific times vs a booking link, template phrases ("hope this finds you well", "just checking in", "take your time"), more than one "!".
     - **Ask Echo to rewrite:** one tap (**Shorter**, **Friendlier**, **More direct**, **Offer two times**, **Answer the question first**) or type what to change ("offer Tuesday"). HQ queues Echo's own drafting stage for that one thread (`sean.draft` for replies, `sean.followup` for follow-ups) with the request; the client's settings, calendar times, placeholder guard and "a redo always waits for a person" all apply. The new version lands in the same box. **Nothing is sent by a rewrite.** Bounded (Alex confirmed 2026-11-28): **5 rewrites per conversation per day, 30 per person per hour** (a rolling hour; each is one Claude call); one at a time per thread. Josh may rewrite. The box shows what is left ("4 of 5 left today for this conversation · you have 24 of 30 left this hour"); at a limit the buttons switch off and the message says which limit, "per conversation per day" or "per person per hour". Dry run (nothing written) until that stage is in `LIVE_STAGES`; the box says so.
     - **Live, never under your fingers:** the line and each thread update by themselves. A new Echo version replaces an untouched box at once; if you edited, it waits behind **Use Echo's new version / Keep mine**. The conversation on screen in One at a time never changes to another one by itself; if someone else sent or skipped it meanwhile, it says **Already handled** with **Next**.
     - **Where it is kept:** table `hq_draft_events` (who did what to each draft; Echo's stages write its drafts and rewrites, HQ writes the presses and rewrite requests). API: `GET /hq/api/inbox?tab=&client=&when=&q=`, `GET /hq/api/inbox/queue`, `GET /hq/api/inbox/<id>` (now with versions, trail, settings, rewrite state), `POST /hq/api/inbox/<id>` (Send / Send edited / Skip, unchanged), `POST /hq/api/inbox/<id>/rewrite` `{ quick }` or `{ ask }`.
     - Sending is unchanged: only the Emails buttons / decide(); members never see money; nothing new sends automatically.
   - **AI replier** (client page → AI replier): the client's Reply Agent settings row in plain words, in six groups: **Sending mode** (on/off, who replies, send mode, minimum confidence %, max automatic replies, out-of-office replies), **Reply types** (which types get a draft, which always need a person, the "not interested" courtesy reply; routing groups read only), **Voice** (tone, length, name, company, website, your instructions), **Hours** (timezone, office start/end, weekends, US holidays), **Follow-ups** (the plan and CC/BCC read only; the follow-up instructions), **Calendar** (status, the booking link as a last resort, and **Get calendar link**).
     - Only you (owner) can change it; members see it read only. Save sends only what changed, checks it (times as HH:MM, a real IANA timezone, percent 0-100, known reply types, https links) and writes those fields to Airtable. Every save is logged (who, when, from → to) under **Changes** (table `hq_settings_log`).
     - Notes on top say what is off (Problem → Data → Fix), e.g. "Echo can't offer two times · times are switched off and the calendar is not connected · get the calendar link".
     - **Get calendar link** asks the calendar service for a one-time "connect your calendar" link for the client's email (Google Calendar or Calendly). You get **Copy** and **Email to client** (your mail app opens with "Connect your calendar so we can offer your prospects two real times: <link>"). HQ never sends email. It needs `CALENDAR_ADMIN_TOKEN` in the server `.env` (a calendar-service token allowed to call `/calendar/admin/request-invite`; the service's inviter token is enough). Without it the button is off and says so.

8. **Campaigns** (Step 3, 2026-11-25; after Inbox in the sidebar, the megaphone at the top on the phone). Alex: Airtable has too many campaign screens. Here what needs action comes first; everything else is one tap deeper. It replaces Campaign Center, Lead List Center and the email statistics screens for **looking**; their buttons stay in Airtable. **HQ changes nothing here** (no Airtable, n8n, Make or EmailBison write).
   - **Channel switch:** Email, LinkedIn, AI caller. LinkedIn and AI caller say **Channel paused** and why (only cold email works right now), not empty charts.
   - **Needs action** (default): one line per campaign with the reason and the agent that owns it, worst first:
     - **Pause** (Atlas): bounce over 4%. **Watch** (Atlas): bounce over 2.5%.
     - **Failed**: a lead list step failed (Scout) or a build/launch failed (Riley), with the engine's message.
     - **Stuck**: a campaign being built with no stage change in 3 days (owner = the step it is on: list → Scout, copy → Scribe, client review / launch → Atlas), or client review past its auto-approve time. "Stage change" = the latest of Status Last Modified, Client Review Submitted At, the Started/Completed/Updated times, the lead list's processing times, the engine's last job on the campaign or its lead list, and its campaign plan.
     - **Plan next** (Atlas): 60%+ sent and no next campaign plan.
     - **Client review** (Atlas): copy waiting for the client, with the date it was sent and when it auto-approves.
     - **Low interest** (Atlas): under 60% of the agency's interested-per-email rate, judged on 500+ sent (Alex's SOP numbers, the same as Atlas's campaign planning). The line shows both numbers per 1,000 sent.
   - **All live** (Campaign Status Active): leads used, sent, bounce, interested per 1,000, booked. **Building** (any other status except Completed / Inactive): the step it is on, when it last changed, who owns it. Drafts untouched for 30+ days are left out (a data note counts them).
   - **Pipeline:** one row of steps per campaign: List → Copy → Client review → Launch → Live → 60% → Next. From the fields the engine uses: Lead List Stage + QA (Ready/Uploaded and QA Passed = done), Workflow Stage, the approval fields (Approval Source, Client Approval Exception, Approval Decision), Campaign Status, Progress and the campaign plans. An Active campaign counts every step before Live as done.
   - **Client chips** filter everything; the Twenty West pair (and Dulcy + Dulcy Free Campaigns) count as one client, like Clients.
   - **Data notes on top** (Problem → Data → Fix, for Atlas to fix in Airtable): Active campaigns named "DRAFT", campaigns with no client link, Active campaigns for an inactive client, stage and status that disagree, drafts untouched for 30+ days.
   - **Tap a campaign:** the reasons, the steps, sent / replies / interested / booked / bounce % / leads used, its lead list, the engine (campaign plan, next plan, engine message), the **Stage history** (the engine's jobs on the campaign, its parts and lead lists, and its campaign plan states) and the **Activity log** (rows linked to the campaign or its lead list, newest first, details on tap). Buttons: **Open in Airtable** and **EmailBison** only (no HQ-safe campaign action exists yet, so none is invented).
   - **Speed and cost:** Campaigns + their lead lists + Workspace IDs are read in batches once a minute for everyone (refresh re-reads after 10 seconds). The Activity log reads the newest 500 log rows (shared) plus the campaign's own rows by name, each kept a minute. No money is read; members see the same screens without Ledger/Sienna log rows.
   - A split campaign's "- Direct Emails" / "- Generic Emails" records show as separate rows (each is its own EmailBison campaign with its own bounce).

9. **Deliverability** (2026-11-25): your inboxes and domains in one place. It replaces the Airtable Spam Center, Email Account Center, Domain & Inbox Inventory, Email Accounts / Warm Up, Inbox Placement Tests and Buy Domains & Inboxes screens. **Only what's sick shows first; the rest is one tap deeper.** In the sidebar after Campaigns; on the phone it's the envelope icon at the top. HQ only reads here: it changes nothing in Airtable, n8n, Make, EmailBison or EmailGuard and buys nothing. Buttons open the Decisions pile or the Airtable record.
   - **Four tabs:** Needs attention (default), All inboxes, Placement tests, Domains. The client chips filter every tab (the two Twenty West records count as one client). Inactive clients (e.g. Lead Flo) are left out.
   - **Needs attention:**
     - 4 tiles: healthy / watch / sick / resting inboxes (tap one to see those inboxes), and the same 4 numbers per client.
     - Notes on top (Problem → Data → Fix → Why, with who owns it), e.g. the placement scores being late (below).
     - One line per problem: the inbox or domain, the reason, the owner (Atlas or Riley), and **what the engine is already doing**, read from its own fields and jobs, e.g. "Rested 11-24, retest Fri 12-04 · limit 0 (was 30)", "Replacement waiting for your OK in Decisions", "Health loop rests it on its next run", "Nothing automatic: reconnect it in EmailBison".
     - A domain problem (blacklisted, expiring) is one line for the domain, not one per inbox.
     - Sick and resting show; **Watch** is folded underneath.
   - **When is an inbox sick?**
     - Sick: placement under 60% (the rest line), disconnected (Riley), warm-up stopped for causing bounces, warm-up score under 50, bounce over 4% (100+ contacted), its domain blacklisted or expired, failed its retest (replacement), Manual Review, or marked Spam in Airtable.
     - Watch: placement 60-74%, warm-up off or paused, warm-up score 50-69 (new campaigns need 70+), bounce over 2.5%, domain expiring within 30 days, a failed blacklist check or EmailGuard error (Riley), a health-loop error (Riley).
     - Resting: the health loop or the bounce agent rested it (Spam Protocol Stage "Resting 7 Days"). While it rests, its bad score or bounce doesn't count as sick (the rest is the fix); a disconnect or a blacklist still does.
     - The 60% / 4% / 2.5% lines are your rules. The watch lines (75%, 70, 30 days) are HQ's display choices, taken from the Airtable screens it replaces; say if you want them changed.
   - **All inboxes:** search (inbox, domain or client), status chips, grouped by domain, worst first. Each inbox shows placement, warm-up, bounce and daily limit, and the Airtable link.
   - **Placement tests:** the newest test per client and domain (the worst inbox is the domain's score; tap a domain for each inbox and Google / Outlook), and how fresh the scores are:
     - **Late scores warning:** red when the newest score is more than 7 days old, or when Friday's scores are still missing on Sunday; amber before Friday while no scores came in since the 11-25 audit (it found the n8n Inbox Placement "Check Results" workflow `xcteI9ofNLOqC0GO` no longer visible, and the health loop only reads tests from 11-26, so it needs Friday 11-27's). It goes away by itself when new scores land.
   - **Domains:** per client: each domain's inbox count (marked when not 2: every domain has 2 accounts), expiry, blacklist; replacements waiting (the Decide button opens Decisions → Campaigns) and open Buy Domains & Inboxes requests (Airtable link). Data gaps are noted on top (domains without a renewal date, inboxes without a Domains record, domains without 2 inboxes).
   - **Speed and cost:** one batched Airtable read for everyone (7 list calls plus the pending decisions, no per-row calls), kept 1 minute; placement tests (about 1,000 a week, last 21 days) are kept 10 minutes. Refresh re-reads after 10 seconds. Login passwords and money are never read.
   - Members (Josh) see it too.

### HQ Campaigns, round 5 (2026-11-28 evening)
Where this differs from the sections below, this wins.
- **Dulcy and Dulcy Free Campaigns are two clients** (EmailBison workspace 2 and 41; RULES.md 2026-11-28). Free Campaigns = free campaigns for prospects (e.g. Chop Shop), with 20 of Alex's inboxes. HQ never merges them: client lists (Clients, the campaign client picker, Lead lists), sender and capacity counts (the Sender accounts box), Deliverability per-client numbers, results per client and the client portal all count them apart. A Client link between the two records in Airtable is ignored on purpose. On Clients, Free Campaigns shows as "Free campaigns" (not billed, no money block). The Twenty West pair ("Twenty West Media" + "(Internal)") still counts once: that one is one client with two records.
- **The campaign header** is big and clear: the name as a large title; client and status as large pills (Active green; amber or red with a bounce flag); started / ended dates; the key numbers (Sent, Replies, Interested, Meetings, Bounce, Leads used) in large tiles, 2 across on the phone and 6 on a computer; the buttons in one tidy row under a line.
- **Past:** Show → "Past (finished)" lists Completed and Inactive campaigns that sent emails, newest ended first, with their final numbers (sent, leads, replies, interested, meetings, bounce, interested per 1,000). Read only: no buttons. It follows the client picker.
- **Atlas's take** (top of Overview): 2-3 sentences on how the campaign is doing, written by rules from its own numbers (Airtable, synced from EmailBison) against the agency average (campaigns with 500+ sent). It adds Atlas's own words only from what he stored: his campaign plan (why he picked the move) or his newest Activity Log note on the campaign (last 14 days). No AI call, nothing invented; a line under it says what it was built from.

### HQ Campaigns, round 4 (2026-11-28)
Where this differs from the sections below, this wins.
- **Sender accounts box = the Airtable Campaign Center's sender chips**, same names and order: Available, Sending, Releasing Soon, Reserved Next, Disconnected, Warming, then total senders. Sending = in a live campaign under 60% sent; Releasing Soon = only in live campaigns at 60%+; Reserved Next = in a built / launch-ready (not live) campaign; Warming = warm-up started under 14 days ago (a label of its own: it can overlap Sending or Reserved Next, as in Airtable); Available = the rest (connected). Spam / replace and at risk are not in this box (they are on Deliverability); a resting inbox says "resting (spam protocol)" in its row. Not ported from Airtable: reserving a top-up's inboxes while its upload is pending.
- **A campaign** is one compact card: name, client, status, the numbers in one strip, one small row of buttons (tap a grey one to see why it is off; Pause acts at once, every other button asks once), and the engine's answer in one line. Tabs: Overview, Copy, Lead list, Senders, Plan (Atlas's plan + strategy), History.
- **Copy:** each email looks like an email: subject (a thread reply shows "Re: <email 1 subject>"), body, then the signature and P.S. the build adds ("--", a rotating sign-off, {SENDER_FULL_NAME}, "<Sender Title>, <Brand Name>" from the client's Workspace IDs record; nothing is added when the body already has its own). Scribe's "Variant 1 / 2 / 3" become Version tabs. Variables show as `{FIRST_NAME}` (Airtable's Markdown escape `{FIRST\_NAME}` is removed); spintax shows its first option, hover for the others. "Show what EmailBison gets" opens the spintax sequence fields.
- **Senders:** every inbox has a placement cell: the score, its date when the inbox was not in the client's latest test ("80% · 11/20"), or "Not tested" with why. Why some inboxes have no fresh score: the weekly test does not cover every inbox (11/27: 947 of 1,100 active inboxes; 151 of Dulcy's 380 were left out); HQ keeps the newest score from the last 21 days.

### HQ Campaign Center + Lead List Center: full parity (2026-11-28)
Where this differs from the Round 2 section below, this wins. Alex: "make sure the full implementation of the campaign and lead list center". HQ now does what the two Airtable screens do; the item-by-item audit (84 rows: 33 had, 40 built, 6 partly, 3 missing, 2 left out on purpose) is `hq/center-parity-2026-11-28.md`.

**Campaign page tabs:** Overview · Copy · Sequence · Settings · Lead list · Senders · Variants · Plan · History · More (the round 5 header is unchanged).
- **Copy:** edit the review copy (Email 1-4 subject + body, thread reply 2-4; split tests with "Variant 1 / Variant 2" lines) and the **Approval** panel: Send for client approval (Client Review, auto-approves after 48 weekday hours), Mark changes requested, Approve + prepare sequence (once the client said Approve Campaign), Skip approval + prepare (the exception, with a tick).
- **Sequence:** the final sequence EmailBison gets (4 emails x variants A-J), Refresh from approved copy (the screen's Variant parser and its errors), Generate spintax (the Airtable spintax automation: create_spintax + the automation request, Workflow Stage = Spintax in Progress), add / delete a variant (never A).
- **Settings:** sending days, max emails / new leads per day, start / end time, time zone, start / end date, days between emails, plain text, Skip bounce notification, Skip bounce pause.
- **Senders:** Pick sending inboxes (only the client's own; an inbox busy in another campaign is a warning only), Select all free, Unselect all, Save; then Update senders (engine) if the campaign is built. Sync EmailBison senders (n8n).
- **Plan:** campaign name, approach, prep and launch dates, thesis, link or change the lead list (same client only), the client-wide pivots (new vertical, new offer).
- **Variants:** sequence performance per step and variant (Sequence Analytics), the leader by interested / replies.
- **More:** Top up · Create lead list (copies the targeting, excludes the attached lists' contacts, reuses an unfinished one; the KPI exception tick when interested is under 15% of replies), Clone (Draft copy, no list or inboxes), Clear saved status, Delete (type DELETE: Bison Action = Delete for the Airtable automation, which deletes EmailBison first, then the record; HQ never deletes itself).
- **Campaigns header:** New campaign (Atlas plans it, as before), **By hand** (the Airtable New Campaign form: a Draft campaign + its lead list, nothing runs), **Sync with EmailBison** (the full sync relay). **Lead lists:** **New lead list** (a Draft DiscoLike list on the engine).

**Lead list page, per tab:** Overview: name, Google Sheet link, link to a campaign, EmailBison list ID, email provider breakdown, Clear saved status. Source & ICP: targeting sentence, employee range, Use campaign thesis, the exact DiscoLike filters JSON. Company Review: sample size, usable company target, DiscoGen deep review (tick, prompt, extra requirements, results link). Contact Review: persona, contact sample size, contact filters JSON (people per company, seniority, countries / states). Verification: include generic / direct, LeadMagic recovery tick, email security gateway rule and providers, generic footprint. Enrichment: custom variables. QA: the check results and the manual QA status (the screen's gate: Passed only once the list reached QA and its workflow finished; it moves the list to Ready).

**How it works:** every Save and button writes exactly what the Airtable screen writes (`engine/src/hq/centerParity.ts`); engine stages stay on the engine buttons. You only (members see the same tabs read only); confirm on every write; a record with a step running refuses edits; each write logged (`hq_settings_log`, `center:<action>`).
**Server settings:** `BISON_SENDER_SYNC_WEBHOOK_URL` = the n8n sender-sync webhook (secret path; until set, the button says so and sends nothing). `BISON_SYNC_WEBHOOK_URL` overrides the sync relay (default: the relay the Campaign Center calls).
**Still in Airtable:** Delete lead list (waiting for your decision: the Airtable button deletes the record with no backup), third-party domain lists (file upload), "Use recommended" inbox count, the point-and-click filter and contact pickers (the JSON editors cover every key).

### HQ Campaign Center + Lead List Center (Round 2, 2026-11-27)
Where this differs from the Batch 3 section below, this wins. HQ → Campaigns is now the Airtable Campaign Center and Lead List Center, with their buttons.

**Campaign Center** (Campaigns → Campaigns)
- **New campaign** (top right, you only): pick an active client → Atlas plans the next campaign (the same campaign plan his 60% / new-client trigger makes, see "Campaign creation, part 1"). Before your OK it spends 1 AI call + about $2 of DiscoLike (filters + first 100 companies). Needs `ATLAS_CAMPAIGNS=on`. A client can have several plans in progress at once (up to `PLANS_PER_CLIENT_MAX`, default 5; see "Several plans per client, and starting one from chat").
- **Sending accounts** box per client (or all active clients): Sending now (in an Active campaign), Ready next (in a built, not launched campaign), Free to use (Atlas's free-inbox rule), Warming (warm-up score 50-69), At risk, Resting, Spam / replace, Not connected. Tap a number for those inboxes (cold and warm-up limits, warm-up score, placement, sent, bounce, campaign). Daily capacity = cold limits of every inbox that can send, vs used by live campaigns. "Nothing is sending for X" shows when a client has no inbox sending. All clients: one line per client, the ones with nothing sending first.
- **New campaigns being made**: each open plan with its step, the move, questions for you, and its buttons: Approve plan / Stop plan (approval 1), Find all contacts anyway (low contact sample), Approve copy + list / Reject copy (approval 2), Rewrite copy with notes. A Dulcy plan shows "Client review skipped: Dulcy's own campaign". A free campaign shows the email to the prospect (draft, then "Email for you to send") with Approve email to the prospect / Don't email it, then **Prospect said OK** once you sent it. Approvals answer the plan's own Decisions card (same as the Decisions screen); a rewrite is `campaign-copy`.
- **Campaigns by stage**, as in Airtable: Live, Launch ready, Approved (spintax and build), Client review, Internal review, Strategy draft, No stage. Each row: status, progress (or the step now), sent, replies, interested, meetings, bounce, sending inboxes. Test campaigns (by name) hidden unless "Show tests". From Today, `#/campaigns/live?how=well|pace|time|look` shows only that group.
- **A campaign** (tap it): Build campaign, Launch, Pause, Update senders, Top up; Automation status (the engine's answer, refreshed every 15 s while a step runs); tabs Overview, Strategy, Copy (the review copy, approval and client feedback, Scribe's notes, claims and flags, the sequence fields), Lead list (opens it), Senders, History.

**Lead List Center** (Campaigns → Lead lists): newest first. Test lists (name says test) and lists finished 60+ days ago are hidden unless ticked. Tap a list: next step, Automation status, tabs Overview, Source & ICP, Company Review, Contact Review, Verification, Enrichment, QA, each with its buttons: Generate filters, Check TAM (free), Run company sample, Approve company sample, Expand companies, Restart companies, Find contacts (sample), Approve contact sample, Find all contacts, Verify, Recover with LeadMagic, Prepare enrichment prompt, Run enrichment, Skip enrichment, Run automated QA. Build Campaign is on the campaign.

**How the buttons work:** each press writes exactly what the Airtable button writes (Runs on Engine + Engine Action, or the screen's approval tick, or the TAM request) and nothing else; the engine picks it up within ~30 seconds and runs every check. Every press shows what it does and spends, then needs Confirm. You only (Josh sees them disabled). A list or campaign with a step running refuses another press. Dry run until the stage is in LIVE_STAGES (the sheet says so). Each press is logged (hq_settings_log, action `center:<button>`).
**Comes next:** built 2026-11-28 (see "full parity" above).

### HQ Campaigns + Deliverability (Batch 3, Alex's walkthrough 2026-11-27)
Where this differs from the two sections above, this wins.

**Campaigns**
- Laid out like the Airtable **Campaign Center**: each row = campaign name, client, stage (e.g. Strategy Draft) and approach, status, **sending accounts** ("6 inboxes · 1 warm-up off · 1 at risk", from Deliverability), progress, sent, replies, interested, booked, bounce. Phone: one card per campaign.
- **Filters are dropdowns:** the shared client dropdown (active clients only, remembered; no Lucky DMs / Lead Flo), a Show dropdown (Needs action, Live, Building, All) and a search box.
- **Channel tabs:** Email, LinkedIn, AI caller, **Direct mail** ("not running yet").
- **Lead lists** (next to Campaigns, = the Lead List Center): every list being built, failed, or done in the last 60 days, per client: stage (step x of 11), companies / direct / generic / leads, who found and who verified the emails, linked campaigns. A list a client bought **without a campaign** shows as **List only**. Read only: building still runs through the Lead List Center buttons and the engine.
- **Pipeline** is folded into the rows: a building campaign shows its step bar (List → Copy → Review → Launch → Live → 60% → Next).
- **Tap a campaign:** Strategy (approach, planned launch, thesis), **Sending accounts** (each inbox with its status, limits and warm-up, worst first), stats, lead list, engine, history, Activity log. The only outside link is **Open in EmailBison**. No "Open in Airtable" anywhere.

**Deliverability**
- **Status names:** Healthy, At risk, Spam, Resting (no more Watch / Sick). **Warm-up OFF** on any inbox is a red flag, listed first in red.
- **Tabs:** Needs attention, All inboxes, Bounces, Verification, Placement tests, Domains. The client dropdown filters all of them.
- **Agent notes** at the top (e.g. "Friday's placement scores may not arrive") have **Have Riley fix it / I'll look** (the shared Fix it button: it puts the note on that agent's task list).
- **Inboxes per client** (under Needs attention) now says what it is: how many of each client's inboxes are in each status.
- **All inboxes:** columns cold emails per day, warm-up per day, warm-up placement (EmailBison's warm-up score), warm-up on/off, newest placement test, bounce. Search stays; the status filter is a dropdown. No Airtable links.
- **Domains:** renewal date; when Airtable has none, 1 year from the date added, marked "estimated". The blacklist cell says Clean / Listed (n) / Check failed / Checking / Not checked (with why, e.g. "Not added to EmailGuard monitoring yet"). Domains with no inbox are hidden.
- **Bounces** (the Spam Center charts, back): bounce codes, where bounces land (Google / Microsoft / security gateway / custom mail server; from the row's mail provider, else the bounce agent's MX lookup, at most 150 new domains per read, cached a day), what kind (address not found / blocked / mailbox full), hard vs soft, by campaign, by sending inbox. Filters: client, campaign, sending inbox, period (7 / 30 / 90 days). On top, **one conclusion**, e.g. "Most bounces are 5.1.1 'address not found' on custom mail servers → stop sending to custom mail servers and re-verify the list". Source: Emails rows with Lead Status Bounced (up to 5,000), kept 10 minutes.
- **Verification** (the old n8n job, which ran every minute forever, is replaced by an on-demand read kept 10 minutes): per campaign and verifier (each lead list's Direct / Generic verifier, or the bounced row's own tag), emails, contacted (from the old n8n cohorts when there, else estimated from the list mix), bounces and how many were "address not found". Mostly "address not found" on 10+ bounces with bounce over 2.5% = **verification problem** → re-verify before the next send.

**Edit inbox limits from HQ (owner only)**
- All inboxes → **Edit** on an inbox, or **Edit all <client> inboxes** with a client picked: cold emails per day and/or warm-up per day (0-50; empty = keep). Tick "I confirm" and Save.
- The engine job `inbox.limits` makes the same two EmailBison calls n8n's Bulk Controls flow makes (`PATCH /api/sender-emails/daily-limits/bulk`, `PATCH /api/warmup/sender-emails/update-daily-warmup-limits`), one call per workspace and value, in the inbox's own workspace, each with a receipt first (never written twice). Live runs then copy the new numbers onto Email Accounts and write one Activity Log row.
- Left alone: resting inboxes keep 0 cold until their retest (warm-up can still change), inboxes waiting for a replacement, inboxes with no Email ID in Airtable, and inboxes already at that number. The answer lists them.
- **Dry run until you switch it on:** add `inbox.limits` to `LIVE_STAGES` on the server (with `DRY_RUN` still true) and restart. Until then every save is a dry run: HQ shows "Dry run queued", nothing changes in EmailBison. Recent changes (dry and live) are listed under All inboxes.
- The request must carry `confirm: true` (the tick); members (Josh) get 403.

**New client ramp (RULES.md 2026-11-27)**
- 5 cold / 10 warm-up per day → after 1 week of sending 10 / 20 → after another week 15 / 30 (the cap).
- Atlas's daily check (`atlas.ramp`, once a day while HQ is on) looks at each active client whose first send was in the last 42 days (first send = its first live launch job, else when a sending campaign went Active). An inbox moves one step when the client has sent 7 days per step and the inbox's limits were not changed in the last 7 days; resting, replaced or custom-limit inboxes are skipped.
- Each step is **proposed**, never applied: an Atlas task "Ramp <client>: N inboxes to 10 cold / 20 warm-up", waiting for you, and a **New client ramp** card on Needs attention and All inboxes with **Apply**. Apply uses the same limit edit (confirm tick, dry run until `inbox.limits` is live). The task closes when the step is applied live, or when it is no longer due.

### HQ Deliverability, rounds 2 and 3 (Alex, 2026-11-27 evening)
- **Warm-up off is not always a problem.** When the spam protocol took an inbox out (Resting 7 Days, Status Resting, a 0 limit with the old limit saved, waiting for a replacement, Manual Review / Status Spam) or EmailBison paused it for bounces, warm-up off is **expected**: All inboxes shows "off (resting)" in grey. Only warm-up off **for no known reason** is the red flag (shown first, counted in the menu badge and phone pings). Atlas says it in one line on Needs attention, e.g. "Warm-up is off on 151 inboxes. 140 resting (spam protocol), 5 waiting for a replacement: expected. 6 off for no known reason: turn them back on." with **Have Atlas fix it**.
- **Bulk limit edits (owner only).** All inboxes → **Bulk edit limits** → tick inboxes (or a whole domain) or press **All N shown** (the client and status dropdowns and the search decide what is shown: per client, by status, or everything) → cold/day and/or warm-up/day → **Preview** (how many change, what is left alone and why; nothing changes) → tick "I confirm" → **Apply**. One engine job `inbox.limits` for all of them: the same EmailBison bulk calls as n8n Bulk Controls, at most 100 inboxes per call, a receipt per call (never written twice), the Email Accounts mirror 10 records per Airtable call, one Activity Log row. Up to 3,000 inboxes per edit. Per-inbox Edit is still there. **To make it live:** add `inbox.limits` to `LIVE_STAGES` in the server `.env` (keep the stages already there, comma-separated) and restart; until then every Apply is a dry run.
- **Bounce codes** are the SMTP codes (550, 551, 552, 553, 554, 421, 450, 451, 452…) with a plain meaning; the 5.x.x / 4.x.x code is the small detail under each (e.g. "550 hard Address does not exist · 5.1.1 ×30 · 5.7.1 ×10"). **Soft = any 4xx, hard = 5xx** (the code decides, the Bounce Type field only when there is no code). The conclusion line ("…→ a verification problem…") stays on top.
- **Verification:** see round 4 below (there is no "Other" any more).
- **Small stats row** on Bounces: sent (the campaigns sending in the period), replies, interested, meetings (in the period, from the Emails rows), bounces, and the campaign's bounce rate when one campaign is picked.
- **Placement tests** like the old Airtable screen (round 6: one row per Friday run, see round 6 below): one row per test date (11/27, 11/20…) with inboxes tested and how many scored 0-24, 25-49, 50-74, 75-100, with a bar. The header says "Last test 11/27 · Next test 12/4" (round 4: no weekday) (once Friday's scores are in, the next test is the following Friday).
- **Dates use slashes** everywhere on this screen (11/27; 3/10/2027 with the year).
- **Domains:** a card counts the domains with no real renewal date, with **Atlas's task** "Fill the renewal date on N domains" (made and closed by Atlas's daily `atlas.ramp` check; or press Have Atlas fix it). Real dates come from **Cheap Inboxes** when connected (below), else "estimated" (1 year from the date added).
- **Monthly cost (owner only):** domains, inboxes and the monthly inbox cost at the top and per client: inboxes × the Cheap Inboxes price, else **$2.50 per inbox** (RULES "Inbox cost"). Also `GET /hq/api/deliverability/costs` (owner only), for net profit per client on Clients later.
- **Buy (owner only):** Domains → **Buy domains + inboxes** → **Buy**: client, number of domains (2 inboxes each), Google or Microsoft, .com → saves the SAME Domain Purchase Requests record the Airtable Buy screen uses, Status **Draft** (nothing runs, nothing is bought). Then **Get quote** (Status Generate Domains: n8n picks the names and asks Cheap Inboxes for the price, no charge) → when it says "Waiting for your OK" with "$X today", tick and **Approve $X** (ticks Approve Purchase for that exact quote; HQ refuses if the quote changed). The Airtable automation + n8n then buy in batches and add the domains and inboxes. Each step writes an Activity Log row. Members see the requests without prices and cannot act.
- **Cheap Inboxes connection (optional, read only):** set `CHEAPINBOXES_API_KEY` in the server `.env` and restart. HQ reads `GET /domains` and `GET /mailboxes` on `https://api.cheapinboxes.com/v1` (never orders), kept 6 hours. UNKNOWN until tried with the real key: their header name and field names. Default header is `Authorization: Bearer <key>`; if their API wants another header, also set `CHEAPINBOXES_AUTH_HEADER` (e.g. `X-API-Key`). If the read fails, the Domains card says why and HQ keeps the estimate. Code: `engine/src/providers/cheapInboxes.ts`.

### HQ Deliverability, round 4 (Alex, 2026-11-28)
- **One line and one button instead of a long list.** Needs attention says e.g. "37 accounts have warm-up off unexpectedly" with **Have Atlas fix it** (the task's brief lists every account, with "disconnected" where it must be reconnected first). Inboxes and domains in spam: "12 inboxes and 1 domain in spam" with Have Atlas fix it (and Have Riley fix it for disconnected ones). Resting: one line, nothing to do. The accounts are behind **Show accounts**. Warm-up off that the spam protocol expects (resting, replacing, spam review, paused by EmailBison) is never counted. Pressing it only puts a task on the agent's list; buying still waits for your OK.
- **Verification never says "Other".** Who verified a list: its Direct / Generic Verification Provider, else the engine's route ("Generic → MillionVerifier · Direct → LeadMagic", "MV-first v2") or its MillionVerifier Job ID (= MillionVerifier), else the list-level Verification Provider, else **Not recorded**. **Client verified** = a campaign or list the client verified themselves: Airtable has no field for it, so put "client verified" in the campaign or lead list name (e.g. "[Isles] Boutiques (client verified)").
- **Verification loads faster:** it no longer waits for the Bounces tab's replies / campaign counters (two big reads), the lead lists are one read instead of up to 10, the bounced rows are shared with the Bounces tab, and opening Deliverability starts the Verification read in the background (kept 10 minutes).
- **Placement:** "11/27 run: 249 scored · 149 waiting for EmailGuard" (waiting = tests started but not scored yet, from the Tests table of the Inbox Placement Tests base, Status Pending with a Test ID, read only, kept 10 minutes). If the server's Airtable token cannot read that base, only the scored count shows (no error). Dates have no weekday ("Next test 12/4").
- **Cost note:** "Inboxes at $2.50 a month."

### HQ Deliverability, round 6 (Alex, 2026-11-28)
- **Placement: one report per Friday run.** n8n starts the tests every Friday afternoon; EmailGuard finishes some of them on Saturday, and those scores land with a Saturday date. HQ now puts every score in the Friday run it belongs to (the Friday on or before its New York day), never the day it arrived. The card reads "Inbox placement: 11/27 run · 398 started · 249 scored · 149 waiting for EmailGuard (scores came in 11/27 and 11/28)"; the table has one row per Friday run, the latest first and the earlier runs below as history (21 days = 3 runs). Started = scored + still waiting; a test n8n gave up on after 25 checks is in neither. The header says "Last run 11/27 · newest score 11/28 · Next run 12/4". Future runs show by themselves: on Friday 12/4 the 12/4 run appears at the top as soon as its tests are started (0 scored, N waiting) and fills in as the scores arrive; the 11/27 run moves to history. Senders: an inbox scored Friday is no longer marked "no newer score" because others were scored on Saturday.
- **Bounces, checked against EmailBison (11/28):** bounce rate = bounced / contacted x 100 (the Airtable "Bounced %" formula, the 2.5% watch / 4% pause). Campaign 551: EmailBison 38 bounced / 946 contacted / 2,698 sent = Airtable 38 / 946 / 4.02%, and 38 Emails rows with a bounce notice. Campaign 601: EmailBison 1,008 bounced (6.79%) but only 610 Emails rows with a notice. So the stats row now shows the bounce rate from EmailBison's numbers for the campaigns in view (not only for one campaign) and says when EmailBison counts more bounces than Airtable has notices ("EmailBison counts 1,008 bounced on it (lifetime); the codes below come from the 610 with a bounce notice"). The codes, kinds and landings still come from the notices. "EmailBison" in Email Sending Provider is the sender, not where the bounce landed: those rows get the MX lookup.
- **Verification:** a lead list linked to two campaigns (a top-up) is counted once in the per-verifier Emails total (it was counted once per campaign). New **Verify results** line: Good / Risky / Bad of the lists behind the campaigns shown, from each list's own Verification counts (written by the Verify stage on every run; catch-all and unknown are Risky; LeadMagic recoveries count as Good; client-verified lists left out). Lists are read live, so each new verified list adds to the counts. Each campaign also shows EmailBison's bounced count when it is higher than the notices in the period.

10. **Content** (2026-11-26; you only). The Airtable Content Center (Content OS → Content Center) as one simple area, with the same steps, field names and order, only simpler. You record every **Friday morning**: main channel 2 videos a week (Sienna proposes 4 ideas), Alex Woung Raw 5 a week (8 ideas). The targets come from Content Automation Settings → Videos Per Week. In the sidebar after Deliverability; on the phone it's the **Content card on Today** (no extra icon at the top). Members (Josh) never see it: the server answers 403.
   - **Layout (Batch 5, 2026-11-27):** five tabs that follow the Airtable Content Center: **Needs you**, **Content**, **Calendar**, **Friday**, **This week**. No "Open in Airtable" links any more. The one link left is **Approve in the Content Center** on final clips, because that approve runs an owner check HQ can't do yet.
     - **Content** = the Content Center's main view. Search, a channel dropdown (remembered on this device), a stage dropdown with counts, and "Show finished videos". Items are in the Content Center's order (earliest record or publish date first, undated last) with its own 10 stages: Idea, Script, Record, Edit, Finalize, Thumbnail, Upload, Clips, Distribute, Published. Tap an item for its page, the same blocks in the same order: stage and title, **Next step** (who and how; Approve / Reject right there for an idea), **Schedule** (idea review, score, record and publish dates), **Video** (script, recording folder, finished video, on YouTube), **Repurposing** (short-clips project, clips, post drafts), **Latest update / Needs attention**, and **Details** (production stage, statuses, editing route, idea source). On the phone the list and the item are two screens; from a tablet up they sit side by side. "Finished" = posted with proof and distribution done (HQ does not read the Content Distribution rows the Content Center also checks).
     - **Calendar** = the Content Center's recording and publishing calendar: purple = record, green = publish. Month grid from a tablet up, a list of days on the phone. Dropdowns for date kind and channel; items with no date are listed below. Ideas still waiting for you and finished videos are left out, like the Content Center.
     - **Data problems** now read Problem → Decision (with the owner) → what supports it; "why it matters" is one tap deeper.
   - **Round 4 (Alex, 2026-11-28):**
     - **"This week" tab removed.** The data problems are one line at the top of Needs you; open it for the list and one **Have Sienna fix it** button.
     - **Real channel names everywhere:** "Alex Woung" and "Alex Woung Raw" (never "Main" / "Raw"). The channel filter is **Both / Alex Woung / Alex Woung Raw**.
     - **Ideas to approve:** one closed dropdown per channel with its count; open one to approve or reject.
     - **Dates with slashes, no weekday** (11/27).
     - **Posted date:** a video on YouTube shows the day it was posted: YouTube Published At, else Publish Date, else the date YouTube gives in the channel's public feed (youtube.com/feeds/videos.xml; at most 2 reads, cached 1 hour, read-only). On the calendar it is a grey "Posted" chip, never under "No date yet". A data problem "Posted, but no posted date saved" asks Sienna to save the Publish Date.
     - **Each video's page:** one **Next step** box at the top (what happens next, where it happens, the one button), then **Script, hooks and Gamma outline** (Open script / Copy script / Copy outline), then **All steps** in order, each done / next / later with where it runs: *In HQ* (approve), *Sienna, automatic* (script by the next half hour; **Ask Sienna now** puts a task on her list, nothing is written to Airtable), *Content Center button* (Set up Frame.io, Sync Frame.io, Edit full video, Generate thumbnail, Prepare YouTube details, Create short clips, Generate posts: HQ can't press these yet, the button opens the Content Center), *By hand* (record and upload to the Frame.io Raw folder; post in YouTube Studio), or *Not automated yet* (the Gamma doc: copy Sienna's outline into Gamma and paste the link into the video's Notes).
   - **Round 5 (Alex, 2026-11-28: "I don't want what's in Airtable to stay in Airtable"):** the Content Center lives in HQ now.
     - **Every button on the video's page** (Next step box and All steps): Set up Frame.io, Sync Frame.io, Use OpusClip / Use DaVinci Resolve, Edit full video, Generate script, Generate thumbnail, Approve thumbnail, Request changes, Prepare YouTube details, Save the YouTube link, Create short clips, Check clip status, Choose where the posts go, Generate posts, Retry the posts. Each does what the Content Center's button does, the same way:
       | HQ button | What it does (same as the Content Center) |
       |---|---|
       | Set up Frame.io, Sync Frame.io | Content Automation Action "Sync Frame.io" → Airtable automation "Content OS Action Script" → n8n Frame.io Sync |
       | Edit full video, Create short clips | Content Automation Action "Submit to OpusClip" → n8n OpusClip Submit and Refresh (short clips only after the job identity check) |
       | Check clip status | Content Automation Action "Refresh Opus Clips" |
       | Generate posts | Content Automation Action "Generate Distribution Pack" → n8n Generate Distribution Pack |
       | Choose where the posts go | Requested Clip Count, Minimum Clip Score, Distribution Channels (then "Generate Distribution Pack" when clips exist) |
       | Use OpusClip / Use DaVinci Resolve | Editing Route "OpusClip" / "Manual Editor" |
       | Generate script | n8n webhook "[Content OS] Generate Teleprompter Script", body `{recordId, action: "Generate Script"}` |
       | Generate thumbnail | n8n "[Content OS] Generate Thumbnail", `{recordId, action: "Generate Thumbnail"}` |
       | Request changes (thumbnail) | n8n "[Content OS] Revise Thumbnail", `{recordId, action, changes, requestId, expectedThumbnailUrl}` (must answer 202 with the same request id) |
       | Approve thumbnail | Thumbnail Status "Approved" |
       | Prepare YouTube details | n8n "[Content OS] Prepare YouTube Details", `{recordId, action}`; if n8n answers with an error, the Content Center's own channel template |
       | Save the YouTube link | YouTube URL |
       | Retry the posts | n8n "[Content OS] Generate Distribution Pack", `{recordId, action}` (only while that run is stuck) |
       The same guards as the Content Center: nothing runs while another automation is in the field ("Running: Sync Frame.io" shows on the video), only approved ideas, no thumbnail change once on YouTube. Every press is logged in `hq_content_log`.
     - **Distribution** (on the video's page, once it is on YouTube or has posts): one row per platform (Instagram, TikTok, YouTube Shorts, Reddit, X, LinkedIn, blog, newsletter, as the video has them), each with the generated post to read and copy, **Approve** / **Needs changes** (Approval Status "Approved" / "Rejected"), and **Record the post**: link, posted date, views, likes, comments. Totals at the top (posted, views, likes, comments). The stats are kept in HQ (`hq_content_posts`); the link also goes to the draft's Published URL with Publishing Status "Published", as the Content Center's "mark as published" writes it. TikTok has no draft in the Content OS: post the short by hand and record it here.
       - **Approve never schedules or posts.** For an approved Instagram / YouTube Shorts post you can pick a time and press **Schedule**: HQ saves Scheduled At and calls the Content Center's scheduling flow ("[Content OS] Schedule Approved Social Posts", `{distributionRecordId}`; OpusClip posts it at that time). Reddit, X, LinkedIn and TikTok are posted by hand. Approving a newsletter prepares its preview (nothing is sent); approving a blog makes an unpublished Framer draft, as in the Content Center.
     - **Friday** walks each idea step by step: **1 Hook** (pick the one you'll say), **2 Script** (with checks, titles, thumbnail idea, Gamma), **3 Teleprompter** (full screen, big text that scrolls by itself; Space starts / stops, arrows change speed, Esc closes; the hook you picked, then the script), **4 Upload** (Raw folder link and the Sync Frame.io button). Then **Next idea**.
     - **Still in the Content Center:** approving a final clip (its approve writes Review Intent JSON and n8n checks in Airtable that you wrote it; HQ's Airtable token can't prove that). Resources (Gamma) stay paused, as in the Content Center.
   - **Parity (Alex, 2026-11-28: "the entire content center" in HQ):** everything else the Content Center has is in HQ now. Full list, item by item: `hq/content-parity-2026-11-28.md` (88 items: 55 already there (clip review included: Final review below), 31 added, 2 left out by rule).
     - **Settings** (Content → wrench): the Content Center's "Content scheduling settings" per channel: videos per week, spacing, manual-review score, minimum clip score, clips per week (Alex Woung stays 2 a week, 2 days apart), Reset defaults, Save. Save writes both Content Automation Settings records at once, the same fields (Enabled ✓, Auto Schedule Score unchanged); a channel without a record refuses the save.
     - **Add content idea** (Needs you and Content): Title, notes (Description), channel; written with Idea Decision "Needs Review" and Content Source "Manual Idea", like the Content Center.
     - **On each video:** "Content for" (the channel; an idea needs it before Approve; ideas without one show in Needs you as "No channel yet"), the Recording and Publish date boxes (only once approved), Regenerate script, the YouTube boxes (title, description, chapters: Generate missing details, Save YouTube details), the previous thumbnail, the link to all clip candidates in OpusClip (the clips themselves are in **Final review**), the Content Center's distribution-complete check, and **Delete this content record** (two presses; only the Airtable record; Frame.io files, OpusClip projects, YouTube videos and posts are kept; logged).
     - **Distribution extras:** Reddit's community (r/…, the same pick as the Content Center) with Open r/… and Copy title, Open the X composer / LinkedIn, the newsletter's email preview and Copy HTML, and the Schedule box starts at the Content Center's suggested time.
     - **The repurposing score** now comes from Settings (the channel's Minimum Clip Score), as in the Content Center; it is no longer typed per video.
     - **History:** Content → "Show older and rejected items" (the Content Center's "Hide older and completed history" unticked).
     - **Routes (owner only, same-origin writes, each logged in `hq_content_log`):** `GET/POST /hq/api/content/settings`, `POST /hq/api/content/ideas`, `POST /hq/api/content/items/<rec>/channel | dates | youtube | delete`, `GET /hq/api/content?history=1`. Code: `engine/src/hq/contentCenter.ts`, web `hq/web/src/pages/content/ContentCenterParts.tsx`.
     - **Clip review** (Refresh current preview, Approve reviewed copy, Reject copy) is HQ's **Final review** (`contentReview.ts`, below): one clip UI, not two.
     - **Set up once (Riley):** the webhooks have no password, so their addresses are secret and not in the repo. Put each full URL on the server as `CONTENT_HOOK_SCRIPT`, `CONTENT_HOOK_THUMBNAIL`, `CONTENT_HOOK_THUMBNAIL_REVISE`, `CONTENT_HOOK_YOUTUBE`, `CONTENT_HOOK_DISTRIBUTION`, `CONTENT_HOOK_SCHEDULE`, `CONTENT_HOOK_NEWSLETTER`, `CONTENT_HOOK_FRAMER`, or set `N8N_API_KEY` (and `N8N_BASE_URL`) and HQ reads each path once from the workflow's webhook node (joined to `CONTENT_WEBHOOK_BASE`, default `https://n8n.dulcy.io`). A button whose webhook isn't set says so and sends nothing. The field buttons (Frame.io, OpusClip, posts) need nothing extra.
   - **Needs you** (default): only what needs you.
     - **Ideas to approve**, grouped Main / Raw, newest first, each with Sienna's hook, angle and "why now", and who proposed it (Sienna, or the n8n Reddit intake).
       - **Approve** writes exactly what the Content Center's "Approve & schedule" writes: Idea Decision "Approved", Production Stage "Idea Approved", and Recording Date + Publish Date from the same scheduling rule.
       - **Reject** writes exactly what "Reject idea" writes: Idea Decision "Rejected" and both dates cleared.
       - HQ reads the record fresh first. It refuses a duplicate, an idea already decided, and an idea with no channel.
     - **Final videos to check:** only clips Sienna's editor passed (Clip Status "Needs Review" and Editorial Review Notes "Sienna QA: passed …"), grouped by video, with **Watch** and **Review and approve** (opens the video's page). Clips Sienna hasn't checked yet are only counted.
     - **Final review on the video's page (2026-11-28):** the finished full video and each final clip, with **Approve** / **Request changes** (with a note).
       - A clip's buttons do what the Content Center's do: **Get the current copy** = "Refresh current preview", **Approve this copy** = "Approve reviewed copy", **Request changes** = "Reject copy" + your note as a task on Sienna's list. HQ writes the same Review Intent JSON (same keys, same order) and calls the same n8n webhook ("[Content OS] Current Clip Review and Preview", `1IWw0WOC8gwgWvnVZbeKf`; `CONTENT_HOOK_CLIP_REVIEW` or read from n8n) with the same body `{recordId}`. n8n verifies the copy and writes Clip Status; nothing is scheduled or posted.
       - n8n only accepts a Review Intent whose Airtable author (Review Intent Author) is Alex (`team@dulcy.io`). After each write HQ reads that author back: Alex → n8n is called. Someone else (the engine's Airtable key belongs to another login) → nothing is sent and the page says "HQ can't approve clips yet" until the n8n change is live: `CONTENT_REVIEW_SECRET` on the server (32+ characters) and in n8n, plus the code change in `engine/src/hq/contentReview.ts` (`N8N_REVIEW_PATCH`; HQ then adds `source:"hq"` and an HMAC of the exact intent, and n8n counts a valid one as Alex).
       - The full video has no approval in the Content Center: **Approve** is saved in HQ's log only; **Request changes** puts your note on Sienna's list.
     - **Slides and resource (2026-11-28):** Gamma's API needs a paid plan, so **Make the resource** turns Sienna's Gamma outline into a branded document (`#/content/items/<rec>/resource`, the style of Alex's PDFs: dark cover, cream pages, lime numbers). **Download PDF** = the browser's print window ("Save as PDF"; 16:9 pages, one slide per page); **Copy as text**. Nothing is saved. The **Gamma link** box saves a hand-made Gamma link in the video's Notes (the old link replaced, else a "**Gamma link:**" line), where "Open Gamma" reads it.
     - **Other steps waiting on you:** choose the editing route, approve the thumbnail, upload to YouTube, choose where the clips go, review the posts. Tap one to open the video's page in HQ.
     - A one-line link to the data problems (they are on This week).
     - **Changes from HQ:** every approve and reject (who, when, each field from → to). Table `hq_content_log`.
   - **Friday:** the approved ideas for this Friday, Main / Raw, in recording order (recording date, then publish date). "1/2" means 1 of 2 has a script. It shows **one idea per screen** in big type, with numbered dots, **Previous / Next** (← → on a computer), hooks, the script (Raw: talking points), "check before recording", title options, thumbnail idea and the Gamma outline. The Gamma link shows once a real Gamma doc exists; until then only the outline. It includes leftovers from the last two weeks ("From an earlier week").
   - **Pipeline** (replaced by **Content** in Batch 5; the old #/content/pipeline link opens Content; the 8-stage key below still drives the counts): each video's stage, Idea → Approved → Script ready → Recorded → Editing → Final review → Final approved → Posted, from Idea Decision, Production Stage, Status, Script, Thumbnail Status, YouTube URL / Publishing Status and the clips' Clip Status. Filter by channel; tap a stage tile to see only that stage. Tap a row to see the Content Center's **next step**, who does it and which automation runs it. Rows with no date in the last 60 days are left out (counted). There is no client filter: these tables only hold your own channels.
   - **This week** (Mon–Sun, New York): per channel, ideas proposed (target 4 / 8), approved, recorded and posted (with proof) vs target. Then the data problems as Problem → Data → Fix → Why, with an owner:
     - rows "Scheduled" with no proof of posting (17 known);
     - an approved idea with no script after 1 day (with the last sienna.prep run; Riley owns it if that run failed);
     - clips waiting for Sienna's check;
     - main-channel recording dates that aren't a Friday;
     - ideas waiting 14+ days.
   - **Which HQ action leads to which automation:**
     | Step | Where | What runs |
     |---|---|---|
     | New ideas | automatic | engine `sienna.ideas` (Fri 7 AM) + n8n "[Content OS] Reddit … Weekly Intake" ×5 (Sat 9 AM) |
     | Approve / Reject idea | **HQ** (or Content Center) | the fields above; after Approve, engine `sienna.prep` (every 30 min) writes the script, hooks, titles, thumbnail idea, Gamma outline. No n8n flow reads Idea Decision |
     | Generate script by hand | **HQ** (round 5) | n8n "[Content OS] Generate Teleprompter Script" (2 copies; HQ calls `M6KIF3eRsCf3hQTIK3cNI` unless `CONTENT_HOOK_SCRIPT` says otherwise) |
     | Sync Frame.io / Submit to OpusClip / Refresh Opus Clips / Generate Distribution Pack | **HQ** (Content Automation Action field) | Airtable automation "Content OS Action Script" → n8n Frame.io Sync / OpusClip Submit and Refresh / Generate Distribution Pack |
     | Thumbnail, Revise thumbnail, YouTube details | **HQ** | n8n Generate Thumbnail / Revise Thumbnail / Prepare YouTube Details |
     | Clip approve / request changes | **HQ** (video's page; needs Alex's login on the key, or the n8n change) or Content Center | Review Intent JSON + n8n "[Content OS] Current Clip Review and Preview" |
     | Resource document (instead of Gamma) | **HQ** → Make the resource → Download PDF | nothing saved (Gamma link box: the video's Notes) |
     | Posts: approve, newsletter preview, Framer draft | **HQ** → Distribution | Approval Status; n8n Prepare Newsletter Preview / Publish Framer Blog Draft |
     | Posts: scheduling | **HQ** → Distribution → Schedule (approved Instagram / YouTube Shorts only, only when you press it) | Scheduled At + n8n Schedule Approved Social Posts |
     | Posted link and stats | **HQ** → Distribution → Record the post | Published URL / Publishing Status (drafts) + `hq_content_posts` |
   - **Clean-up for Riley (the same job twice), shown once in HQ:**
     - three script writers: `sienna.prep` + 2 copies of the n8n Teleprompter Script;
     - two idea sources: `sienna.ideas` + the 5 Reddit intakes;
     - final edits: Sienna's editor + the OpusClip buttons.
   - **Speed and safety:** one batched read for everyone (6 list calls plus one call per 50 rows of long text, no per-row calls), kept 1 minute; refresh re-reads after 10 seconds. HQ never posts. It schedules only when you press Schedule, and deletes a content record only when you press Delete and confirm (parity, 2026-11-28). It never calls OpusClip, Gamma, Frame.io, YouTube or Discord itself; n8n only through the Content Center's own webhooks, on your press.

11. **Sales** (Step 3, 2026-11-26; **owner only**, because it has money in it): Dulcy's **own** deals, from booked call to signed and paid, in one place. In the sidebar after Deliverability; on the phone it's the **Sales** card at the top of **Clients** (the top bar has no room for another icon). What needs action comes first; the pipeline and each deal are one tap deeper. **HQ changes nothing here** and calls no outside tool (no Close, PandaDoc, SignWell, Fanbasis, Fathom or Calendly): it only reads what Airtable already stores, plus Cole's reports.
   - **Top numbers:** booked, showed, closed (signed) and new MRR, this month so far vs last month (New York dates). New MRR = the monthly amount of the deals signed that month (on a pay-per-call deal, the monthly tech fee).
   - **Needs action** (default): one line per deal, with the reason and who owns it:
     - **Call today / tomorrow** (Cole), with **Cole's prep** when there is one (an HQ report of kind `call_prep`; Cole doesn't write preps yet, so it says "no prep from Cole yet").
     - **No outcome** (Cole): the call date passed and Sales Data still says "Audit Call Scheduled", or a call marked done 2+ days ago with no offer, contract or Call Feedback.
     - **Re-book** (Cole): a No Show or Reschedule (Sales Data or Call Feedback).
     - **Not signed** (Cole follows up): a contract sent 2+ days ago and not signed. **Your signature** (Alex): the client signed in Dulcy Sign and Dulcy's signature is missing. **Not sent** (Alex): a contract drafted and not sent.
     - **Not paid** (Ledger): signed, and no payment recorded in Airtable (Initial Payment Received, or a Successful / Paid Client Invoices row). With no client record, payment is UNKNOWN.
     - **Start onboarding** (Atlas): paid, and no onboarding form or start.
     - Calls and no-shows count for the last 30 days, contracts for 90; older ones are data notes, not today's work. An inactive client needs nothing.
   - **Pipeline** (30 or 90 days, by the call date): Booked → Showed → Qualified → Contract sent → Signed → Paid → Onboarded. Each stage counts every deal that reached it; tap a stage for the deals that are at it now. **Show rate**, **qualified** and **close rate** are exact counts ("7 of 10 showed"): show rate = calls whose date passed, canceled ones left out; close rate = signed of the calls that showed.
   - **How a stage is decided** (from what the Make and n8n flows write): Showed = Call Held? / Call Held Date (Fathom), or a stage like Call Done, Follow Up Call, Contract Sent (a No Show / Canceled / Reschedule stage wins over a stray Call Held? tick). Qualified = Offer Made?, Follow Up Call, or Call Feedback "Qualified". Contract sent = a SignWell / PandaDoc / Dulcy Sign agreement sent (or the Contract Sent stage). Signed = the agreement completed (or Won). Paid = see "Not paid". Onboarded = the client's onboarding form.
   - **Tap a deal:** contact and company; the calls with the links Airtable stores (Call Feedback's call link, the Fathom link on Cole's review); **Cole's review** (score and summary; tap for the 3 fixes); Call Feedback; each agreement (SignWell, PandaDoc or Dulcy Sign) with sent / viewed / signed dates; and payment and onboarding as a checklist (signed, paid, started, form, the client's tasks). Buttons: **Close**, **Airtable**, the **signing tool** and the **client record** only: no send, sign, charge or record change.
   - **How a deal is put together:** the Sales Data row; the agreements with the same email (New Client Intake, and Dulcy Sign contracts not marked Test Only), else the same company; an agreement with no Sales Data row is its own deal. The client record: the agreement's Workspace IDs link, else the same name.
   - **Data notes** (Problem → Data → Fix → Why, with the owner): Call Feedback with no status; Call Feedback "No Show" vs a held call; a No Show stage with Call Held? ticked; a signed deal with no client record or linked only by name; old calls still "Audit Call Scheduled"; a Sales Data stage behind the contract; agreements with no Sales Data row; contracts open for 90+ days; the two signing paths disagreeing (intake Draft, Dulcy Sign sent); no Sales Data row marked Won.
   - **Speed and cost:** six batched Airtable reads (Sales Data, New Client Intake, Contracts, Call Feedback and Client Invoices of the last 400 days, Workspace IDs), kept 1 minute for everyone; the client's tasks are read when you open a deal. Refresh re-reads after 10 seconds.
   - **Members (Josh) get nothing:** the server answers 403 to every Sales request, and the money is also cut on the server for anyone but the owner.
   - **What changed 2026-11-27 (Batch 4a)** (this wins over the lines above where they differ):
     - **Gone:** "Open in Airtable" links, SignWell / PandaDoc links (old signed agreements still count; never-sent SignWell drafts are ignored), client tasks, the "two signing paths" note. "Data notes" is now **Data to fix**: records that disagree, each with who fixes it at the source.
     - **One contract per deal:** the current agreement shows; the other records fold under "N other records (why)" (same agreement in two tables, replaced by the signed one, expired, draft never sent).
     - **Paid** also counts a payment in **Xero** (read only, when Xero is connected): an invoice with money paid or money received from a contact with the client's, company's or signer's name. **Onboarded** no longer waits on a recorded payment: a linked Onboarding record counts.
     - **Cole's next step** on every deal (one line from the stage, the contract and the latest call review) and the **latest call review** (score, hot/warm/cold, what was agreed).
     - **Hottest** tab: open deals ranked by said yes, contract opened or sent, Cole's hot call, waiting on us, Close stage and likelihood, and how recent the last touch is; each with the reasons, the last email/call/note and the next step. Needs **Close**: put `CLOSE_API_KEY` (Close → Settings → API Keys) in the server `.env` and restart. Without it the tab says **Connect Close** and ranks from contracts and Cole only. HQ only reads Close (5-minute cache, at most ~25 small reads).
     - **Numbers** tab: **Compare periods** (this month vs last, this half-year vs the one before, this year vs last year: calls booked, showed, qualified, contracts sent, signed, paid, new monthly money) with up/down changes and one conclusion line. **Capacity** (Closers.io): calendars, open slots in the next 30 days (from Alex's calendar through the calendar service; else the "Slots a month" setting), % booked, show / qualified / close rate (90 days), days to close, touches per close (Close), what a full calendar gives at today's rates, and which one is the limit. Settings: Numbers → Capacity settings.
     - **Draft contract** (deal page or a hot deal): pick **Retainer** or **Pay per call** (no "both": pay per call has the monthly tech fee; an old "both" draft opens as pay per call with its fee as the tech fee), the amounts and the start date. **Pull from Close** (small button by Client) reads the deal's Close lead (the contract's lead id, else the one lead with the deal's email) and fills company, legal name (a Close custom field named "Legal…"), the contact with the deal's email, phone, address and a monthly deal value; it lists what Close did not have and never saves or writes to Close. **Service, term and scope are choices** from the two Dulcy Sign templates (service: cold email or omnichannel with the channels ticked; term: the template's 14-day-notice wording; scope: the template's list as checkboxes), so a normal contract needs no typing; an optional note goes with the special terms. **Client responds to leads** (checkbox) adds this line to the agreement's special terms: "Client responds to leads: Dulcy generates interested leads and passes them into the Client's CRM. The Client is responsible for responding to and following up with those leads. Dulcy does not guarantee any number of leads, meetings or sales." **Save draft** keeps it in HQ only. **Create draft in Dulcy Sign** writes one row in Airtable Contracts; Airtable's "Contracts — Run requested signing action" automation then asks Dulcy Sign to prepare the draft. **Nothing is sent:** you review it in Dulcy Sign, set "Approved to send" and press Issue invitation yourself. Blank terms are listed in "Missing / Unconfirmed Terms". A draft that made its row never makes a second one. Leaving the page goes up to the deal, and the deal's "Sales" goes up to the Sales list (never back through the browser history, so no loop).

   - **What changed 2026-11-27 evening (Round 3)** (this wins over the lines above where they differ):
     - **Cole keeps Close current:** after each call review Cole sets the prospect's open Close opportunity **likelihood (%)** from how the call went (inside the band of his hot / warm / cold call, rounded to 5) and its **value** from the price pitched or agreed on the call (Nick was pitched $2K/month, not the $3K default). The value only changes when the price is quoted word for word from the transcript; otherwise it stays. He finds the lead by the prospect's email (one exact match only) and never creates an opportunity. **It only writes the opportunity's likelihood, value and value period in Dulcy's own Close; never an email, SMS, task or status.** Switch: add **`cole.close_update`** to `LIVE_STAGES` (and `COLE=on` with `cole.review` live). Until then Cole records what he **would** change. Every change (or planned change) is in the Airtable activity log (old → new) and on the deal page under **Close updates by Cole**.
     - **Numbers** tab: a **period picker** (month vs last month, quarter vs last quarter, year vs last year, custom range vs the same number of days before) and a **chart per number** (calls booked, showed, qualified, contracts sent, signed, paid, new monthly money): this period as a solid line, the one before dashed, as running totals per day / week / month. The month / half-year / year blocks and the "Closers.io math" text are gone.
     - **Capacity: the calendar bug.** It said "Dulcy's calendar cannot be read" although Calendly is connected. Cause: Capacity asked the calendar service for 30 days in one go, and the service (like Calendly itself) refuses any window over 7 days ("Invalid availability window"). Echo's normal read asks for 6 days, so it always worked. Now the 30 days are read as five 6-day windows. If the calendar still cannot be read, Capacity says why and shows **Connect calendar** (pick Calendly / Google / Outlook, type the calendar email, **Get calendar link**): the same one-time link as client → AI replier → Get calendar link (needs `CALENDAR_ADMIN_TOKEN`; nothing is emailed).
     - **Pipeline** tab: **straight from Close** (opportunities created in the period): each Close stage in Close's own order with its **share in percent** (not "3 of 5") next to the period before, plus open / won / lost. Default **last 30 days**; month / quarter / year / custom. The old HQ deals-by-stage list (contracts, payment, onboarding) is folded underneath.
     - **Funnel** tab, like Close's "Opportunity Funnels" report: total opportunities, **close rate** (won of all created in the period; the share of decided ones in the note), **average time to close** (created → won), **average value per win**, and per step (call booked → follow-up → call done → contract sent → won, in Close's pipeline order) how many reached it, the step-to-step rate and the **average days to get there**. A deal that skipped a step still counts as reaching it. Same period picker. Close is read only, kept 5 minutes, at most 10 pages of 100.
     - **Pricing** tab (owner only): the **Dulcy Media P/L** sheet's pricing calculator. HQ reads the sheet's calculator tab (the first tab named like "Pricing" or "Calculator"; formulas and values, read only, kept 10 minutes) and works out its formulas with the inputs you type. The sheet is never changed. A formula HQ cannot read (another tab, an unusual function) keeps the sheet's own value, marked "from the sheet". If the sheet cannot be read (no Google key, no access, no such tab), a **built-in** calculator shows instead, with its assumptions written out and every money input empty. Needs the same Google service account as the lead lists (`GOOGLE_KEY_FILE`, `GOOGLE_IMPERSONATE_USER` with access to the sheet).
     - **Team → Agent conversations** (`#/agents/talk`): agents talking to each other, newest first, filter by agent; tap one to read it (read only). Ada asking another agent from a chat (e.g. Ada → Atlas), Ada handing a stalled task back, and (Round 6) every hand-off between agents as it happens (a failed job → Riley, Atlas → Scribe copy, Atlas → Scout list steps, Riley re-runs). You see all; Josh sees only those from his own chats and never Ledger or Sienna.
     - **For Riley:** `engine/src/hq/closeUpdates.ts` (Cole → Close; the only write is `updateOpportunity` in `providers/close.ts`), `salesPeriods.ts`, `salesClose.ts`, `pricing.ts`, `agentTalk.ts`; routes `/hq/api/sales/numbers|close|pricing|calendar-invite` and `/hq/api/team/conversations[/<id>]`. Tests: `test/hqColeClose.test.ts`, `test/hqRound3.test.ts` (fake Close, calendar and sheet).

   - **What changed 2026-11-28 (Round 4, Sales)** (this wins over the lines above where they differ):
     - **First view:** one row of the month's key numbers (vs last month): **meetings booked**, **show rate %** (past calls that showed, canceled left out), **close rate %** (of the calls that showed, how many signed) and **revenue signed** (new monthly money). Then **Needs action**, with one line of what is waiting ("1 Call today · 1 Not paid"). The "Hottest 3 / this month vs last" strip is gone (Hottest is its own tab). "Data to fix" is folded on this view. No "owner only" labels.
     - **Pipeline and Funnel: percentages first.** The first thing in both tabs is the **close rate** and each **stage-to-stage conversion** ("Call booked → Call done 62%", counts underneath). From Close when it is connected; if Close is not connected (or does not answer) the tab says so in one line and shows the same percentages from HQ's own sales data (Airtable: booked → showed → qualified → contract sent → signed → paid → onboarded, 30 or 90 days).
     - **Pricing now uses only Alex's sheet.** The "team hours a month", "cost per team hour" and "target margin" inputs were never in the sheet: they came from HQ's built-in fallback, shown because no tab of the P/L sheet is named "Pricing" or "Calculator". HQ now reads the sheet's **OPEX Guide** tab: each **"Client Fulfillment - <plan>"** block is a plan (pick it at the top). The inputs are that block's lines only: retainer, rev share, Cheap Inboxes (inboxes × price per inbox), domains, domain masking, the credit lines (leads a month × cost per lead: scraping, verification, LinkedIn / company verify), tool seats, and one-off builds (first month only). Results are the sheet's own sums: cost a month, profit a month, opex (cost ÷ revenue), profit margin, and the first month when the plan has one-off lines. One number is not the sheet's: **price per inbox = $2.50** (Dulcy's Cheap Inboxes price, RULES 2026-11-28), labelled so next to it. HQ checks that, with the sheet's own numbers, it gets the sheet's own monthly profit; if not, it says so (tell Riley). If the sheet cannot be read, the same line names show empty (only $2.50 per inbox filled in).
     - **For Riley:** `sales.ts` (`rate()` has `pct`; `pipelineOf` adds `conversions` and `overall`; `topNumbers` adds `showRate` / `closeRate`), `pricing.ts` (`parsePlans`, `priceResults`, `pricingModel`; POST `/hq/api/sales/pricing` takes `{ plan, inputs }`). Tests: `test/hqSales.test.ts`, `test/hqRound3.test.ts` (fake OPEX Guide, made-up numbers).
   - **What changed 2026-11-28 (Round 5, Sales)** (this wins over the lines above where they differ):
     - **Cole's take** replaces the "November so far vs October" line: one or two sentences from this month's numbers and goals (ahead → "raise next month's goal"; behind → "below goal, let's find out why", with the likely reason from the show rate, close rate or calls booked). **Talk to Cole** opens a new chat with Cole with the numbers, the goals and his take typed in (not sent). With `ANTHROPIC_API_KEY` Cole words it himself: asked again only when the numbers change, at most 4 times a day, and any answer that is too long or has a number not in the data is replaced by the rule line. Without a key: the rule line.
     - **Goals** under the key numbers (first view and Numbers): calls booked, deals signed, revenue signed (monthly value) and cash collected, each against this month's goal, with a tick where the month should be by today (On pace / Behind / Goal hit). The goals are **read** from Airtable's **Sales Goals** row for the month, which the n8n workflow **"Airtable Monthly Goals Auto"** writes on the 1st from last month's goals and results; HQ never writes it. "How the goals were set" shows who set it and why (the row's growth, confidence and reasoning). If n8n has not written the month yet, HQ works the goals out from last month's row with the **same rules** (the workflow's JavaScript, ported to `salesGoals.ts` and checked against the workflow's own code in the tests), without the workflow's AI review (±10%). It also shows next month's goals at this month's pace, and warns when Airtable's count of closed deals differs from HQ's (the workflow reads Airtable's, which misses deals not marked Won).
     - **Data to fix:** every item has a **Have <agent> fix it** button for the agent its fix names (Cole for deal data in Close / Call Feedback, Atlas for client links and old agreement records, Ledger for payments, Riley for the n8n flows; two buttons when two agents share it). Pressing it only puts the task on that agent's list (Team); the agent prepares the change and waits for your ✅ before touching Close, Airtable or Dulcy Sign. Nothing is sent.
     - **Calls on a deal** are named by type (Outbound consultation, Outbound audit, Follow-up …) from the Fathom meeting title or Cole's call type, else the Sales Data stage, with the status (Held, Booked, No-show …), one line on what the meeting was about (Fathom's "Meeting Purpose", stored by Cole from now on; for older reviews Cole's verdict) and the **Fathom recording** link. Nothing is made up: a call with no review shows no summary.
     - **For Riley:** `salesGoals.ts` (`n8nGoals`, `goalsView`, `coleTakeRule`, `coleTake`; route `/hq/api/sales/goals`; Cole's cached words in `hq_sales_settings` key `cole_take`), `salesCalls.ts` (`callName`, `fathomAbout`, `dealCalls`), `sales.ts` (`noteActions`; `coleReports` joins `cole_reviews` for the meeting title), `agents/cole.ts` (stores `meetingTitle`, `callType`, `about`, `meetingAt` on each new review). Tests: `test/hqSalesRound5.test.ts`.
   - **Won in Close → Won in Airtable (sales.won_sync, 2026-11-28).** Alex: "It should be marked Won in Close and then it feeds back to Airtable." Close is the source of truth; Airtable Sales Data follows.
     - **Why:** Airtable's Sales Goals counts closed deals (Total Deals Closed, Revenue Closed, Avg Days to Close) from Sales Data rows linked by **Closed Month**. The Airtable automation "Autoupdate for Booked/Closed Month" sets that link when **Deal Closed?** is ticked, from the month of **Deal Closed Date**. No row was ever marked, so Sales Goals (and the n8n goals workflow on the 1st) saw 0 closed.
     - **What it does, every 30 minutes** (once Close and Airtable are connected): reads the **won** opportunities in Close updated in the last 180 days (at most 300, at most 40 leads looked up a run), finds each one's Sales Data row and marks it Won.
     - **Matching:** the Close lead's contact emails against **Contact Email** first (Dulcy's own addresses ignored); if no row has them, the lead name against **Account/Company Name** (same company key HQ Sales uses). One row = match. Two or more rows (unless exactly one is already Won), or none = **skipped, with the reason**. Never guessed.
     - **What it writes** (Sales Data only, only what is missing): **Sales Pipeline Stage = Won**, **Deal Closed? = ticked**, **Deal Closed Date = Close's won date**, and **Offer Amount (Revenue Closed) = Close's value** only when it is empty and the value is monthly or one-time. An existing date or amount is never changed; no other field or row is touched; a row already Won is left alone (no write). This part never writes Close and never sends anything.
     - **Signed contract = Won in Close and Sales Data (2026-11-29, same job, runs first).** Alex: "when a contract gets signed, it updates Close won, and that should have updated Airtable." Every contract signed in the last 120 days (HQ's contract status: Dulcy Sign Completed, or an old SignWell / PandaDoc agreement; test contracts never) gets, in one step: its **Close opportunity set to Won** (the contract's Close Opportunity ID, else the one open opportunity of its Close lead, found by the contract's Close Lead ID or the signer's email; the status is the Won status of that opportunity's own pipeline; only the status changes) and its **Sales Data row's Won fields** (as above, Deal Closed Date = the signing day). Never guessed: no lead, two leads, two open opportunities, a Lost one, or no single Won status = that side is skipped with why (looked at again after a day). A side already Won is never written again (`hq_signed_won`). Same dry run / LIVE_STAGES switch (`sales.won_sync`). The Airtable bridge starts the job within 30 s when a Dulcy Sign contract turns Completed (Dulcy Sign sends the engine no webhook); otherwise its normal sweep.
     - **Dry run first:** until it is switched on, it only records "would mark Won" with the match (job result and HQ). **To switch it on:** add `sales.won_sync` to `LIVE_STAGES` in `/opt/dulcy-os/engine/deploy/.env` and restart the engine. Each real change then gets an Activity Log row (agent **Cole**).
     - **In HQ:** Sales → the goals card shows "N deals marked Won from Close" (or "Not switched on yet: N deals would be marked Won"), and each won deal it skipped with why and **Have Cole fix it** (Cole fixes the Sales Data row with Alex's ✅; the next run marks it).
     - **Settings:** `WON_SYNC_EVERY_MIN` (default 30; 0 = off). **For Riley:** `hq/wonSync.ts` (`matchSalesRow`, `wonPatch`, `wonSync`, `wonSyncView`, `wonSyncStage`; results in `hq_won_sync`), `providers/close.ts` (`wonOpportunities`), `scheduler.ts` (`wonSyncOn`, in `agentsTick`). Tests: `test/wonSync.test.ts`.

**Agent to-do lists:** kept in HQ (the Airtable Tasks table has no Agent field). For now one generator fills them, every 30 minutes:
- A running campaign past 60% sent gives Atlas "Plan next campaign for <client>", due in 3 days.
- It is skipped if a campaign plan already exists, and the task closes itself when the plan starts.

**Agent task lists** (2026-11-25): kept in HQ's own database, never in the Airtable Tasks table (it has no Agent field, and Alex's project management stays his). The agents open, move and close their own tasks; nobody has to ask "what are you doing?":
- **Atlas, plan next:** a running campaign past 60% sent gives "Plan next campaign for <client>", due in 3 days (skipped if a plan exists; closes itself when the plan starts). Checked every 30 minutes.
- **Atlas, new campaigns:** every campaign plan is one task, "New campaign for <client>", due a week after it started (a default: tell us another target if you want one). It follows the plan step by step: writing the plan → sample → **waiting on you (approval 1)** → contacts → verify (Scribe writes the copy) → QA → **waiting on you (approval 2)** → with the client (48 business hours, not counted as stuck) → build and launch → done when live. Stopped by ❌ = done; stuck = waiting on you, with the retry command.
- **Atlas, bounce checks:** a campaign the bounce check pauses (or flags over 4%) opens "Bounce check: <campaign> (5.2%)" the moment it is queued, due the next day. Fixed automatically = done; otherwise **waiting on you** with the fix in Decisions → Campaigns; ✅ moves it to in progress and the fix closes it; ❌ closes it.
- **Atlas, account rests:** a rested inbox is "Rest <email> until its retest", due on the retest day (a planned wait: not stuck before then). Recovered = done; failed the retest = waiting on you (the replacement purchase); approved = done.
- Only real (live) runs make tasks; a dry run or a check by hand does not.
- **Last update** moves only when something changes (status, note, due date, link). A task nobody moves goes stuck after 2 days.
- **Ada watches every list** (see "Ada, the morning brief"): what is late or stuck gets one line in her brief, and a stuck task with an engine job behind it is **re-queued** (once a day per task, at most 3 times; the normal queue, so a stage not in `LIVE_STAGES` re-runs as a dry run, and a job still running is left alone).
- **In code:** `upsertAgentTask(db, { agent, key, title, due, status, note, link })` in `engine/src/hq/agentTasks.ts` (one task per key; `closeAgentTask(db, key, note)`). **Server:** `agent-task upsert --agent=Riley --key=<key> --title="..." [--status=in_progress] [--note="..."] [--due=YYYY-MM-DD] [--link=decisions/Fixes]`, `agent-task done --key=<key> --note="..."`, `agent-task list [--agent=Riley]` (for Claude sessions such as Riley's runbook).
- **Chat:** ask "where is the GMG campaign?" or "what is Riley doing?": the answer comes from these tasks (status, note, last update, due) and cites "HQ task #12".

### Task progress and estimates (Alex, 2026-11-29)
Alex: "Can we start a small like estimated completion time and a progress bar that fills as it progresses for all agents." Every agent task, wherever HQ shows it (Team → Working on, the agent's page, a client's page; phone and desktop), now has:
- **A slim bar** under the title. It fills **only from real data** (the rule "no invented percentages" stands):
  - **Real steps** when the agent knows them: "Step 3 of 5 · Testing the fix". The campaign pipeline has 17 fixed steps (plan → filters → TAM → sample → approval 1 → expand → contact sample → contacts → verify → enrichment → QA → approval 2 → client review → spintax → inboxes → build → launch); a skipped step (no enrichment, Dulcy's own campaign skips client review) is simply passed, and a bigger list (next rung) goes back to "Expanding companies", as it really does. Stuck keeps the last step.
  - **Otherwise the stage**: Not started (empty) → In progress → Waiting on you → Done (full), with the stage name written next to it.
  - No number or percentage is ever shown (screen readers hear the same words).
  - Colors: purple while it runs, amber when it is taking longer than usual, green when done.
- **One line with the estimate**, from the agent's **own history only**: the median time of its done tasks **of the same kind** (the task key before the first ":", e.g. "fixit", "plan", "bounce") in the last 90 days; if fewer than 3, all of that agent's done tasks; if still fewer than 3: **"No estimate yet"** (never a guess).
  - "Usually ~2 h · expected by 4:30 PM ET" (New York time; start = when the task was opened, or reopened).
  - Past that time: "Taking longer than usual (usually ~2 h)" in amber. Waiting on you: "Waiting on you (usually ~2 h)" (not the agent's delay, no warning). A planned wait (an inbox resting until its retest): "Waiting until 12/2, 9:00 AM ET".
  - Done: "Done in 1 h 20 m".
- **Live:** any task change (a step, a status, a new task, also from the `agent-task` command) moves the open pages at once (a database trigger tells HQ; no refresh).
- **Agents set steps** with `upsertAgentTask(db, { …, progress: { step, total, label } })` (0 ≤ step ≤ total ≤ 50; `progress: null` clears), on the server with `agent-task upsert … --step=2 --total=5 --step-label="Testing the fix"` (`--no-steps` clears), or from a routine with the signed link below. Chat's "where is X?" also answers with the step and the estimate.

**Agent routines move their own tasks (signed link, 2026-11-29):** Riley's and Sienna's routines run in their own cloud session (no database, no HQ sign-in), so before this their HQ tasks stayed "Not started" (Riley was started 5 times). Now every start that carries an HQ task (e.g. "Have Riley fix it") also carries, for that task, a link valid 72 hours, `<ENGINE_PUBLIC_URL>/agent-task/<id>?a=<agent>&e=<expiry>&s=<signature>`, and one line telling the routine how to use it (POST `{"status":"in_progress"}` at the start, `{"step":2,"total":5,"label":"…"}` as it goes, `{"status":"done","note":"…"}` or `{"status":"waiting_alex","note":"…"}` at the end).
- **Safe by design:** the signature is made from the engine's existing secret (nothing new is stored, and the link is made at send time, never saved or logged); it names one task and its agent (Sienna's link cannot move Riley's task) and expires after 72 hours. Only status, steps and a one-line note (300 characters) can change, never the title, agent, client or link. At most 30 updates per task per hour. It answers `{ok, status}`.
- **Re-sent once:** a task still "Not started" 30 minutes after its start went out is sent again **once** with the next start (with a fresh link), inside the normal 2-minute window. Never a third time.
- **Code:** `engine/src/hq/taskLink.ts` (the link and `POST /agent-task/<id>` on the engine host), `engine/src/hq/taskProgress.ts` (bar, estimate), `resendStaleTasks` in `engine/src/agents/fire.ts`.
- **If the routine cannot reach the engine** (its cloud environment blocks the host): the routine says so once in its report. **Alex, only if that happens:** allow the engine's host in the routine's cloud environment network settings: the host of `ENGINE_PUBLIC_URL` in the server `.env` (if that is not set, `ENGINE_HOST`; the code's default is `engine.dulcy.io`).

**Less Slack:**
- Every report (Ada's brief, Atlas health, Cole reviews, Ledger, Sienna, Riley, account health, bounce pauses, refused launches) is saved in HQ.
- `SLACK_REPORTS`: **off by default since 2026-11-30** (reports go to HQ only; urgent alerts too, by push and urgent call). `on` posts reports to Slack again. See "Where Alex hears about things" (`SLACK_OFF`).
- `SLACK_DECISIONS`: **off by default since 2026-11-30** (decide in HQ or Airtable). `on` posts decisions to Slack for ✅/❌ again. Keep `SLACK_BOT_TOKEN` set: the decisions loop still needs it to run.

**Sign-up and Users (owner only, 2026-11-25):**
- **Sign up:** the sign-in page has "No login yet? Sign up" (name, email, password twice, 12+ characters; or "Sign up with Google" when Google is set up). It only sends a **request**: "Request sent. Alex will approve it." It never signs anyone in, and the answer is the same whether the email already has a login. Sign-ups are limited like logins (5 per email or 20 per address in 15 minutes).
- **You see it:** a "1 sign-up waiting" card on Today and a number on **Users** in the sidebar (the shield icon at the top on the phone). Nothing goes to Slack.
- **Users page:** everyone with a login: name, email, role, status (pending / active / disabled), last seen, added.
  - **Approve** (choose Member or Owner; Member by default) or **Deny** (the request is deleted).
  - **Make owner / Make member**, **Disable / Re-enable** (disabling signs them out everywhere), **Reset** a password (you set a temporary one; they are signed out everywhere).
  - **Add user:** name, email, role, and a temporary password or Google sign-in only.
  - You cannot disable or demote yourself or the last owner.
  - Every action is in the **Log** at the bottom (who, what, when; table `hq_user_events`).
- A pending or disabled login can never get in: password, Google and an old session are all refused.
- The server command `hq-user` still works the same, and also approves a pending request.

**Client portal (portal.dulcy.io, replaces Softr; Step 4, v2 2026-11-26, three tabs since v3 the same day):**
- **What it is:** the same portal clients use in Softr today, now inside HQ, at **https://portal.dulcy.io** once you switch it (steps below). Until then it runs at **https://hq.dulcy.io/portal** for a preview with a client login. The spec (every Softr page, block, table and form) is `hq/portal-softr-inventory.md`.
- **What a client sees (v3, 2026-11-26: three tabs).** Alex: "simpler to read, so not like 4 different sections". The same screens and buttons as v2, regrouped so a client gets it at a glance. On the phone: a bottom bar with **Home · Leads · Account**; on the computer: the same three as tabs at the top. Light and dark. The only number badge is on Home: how many things need the client.
  - **Round 1 changes (Alex's walkthrough as the Dulcy client, 2026-11-30):**
    - **Header:** "<Client name> × Dulcy" (e.g. "Twenty West Media × Dulcy"); Dulcy's own portal shows just "Dulcy" (it said "Dulcy with Dulcy"). The browser tab says the same.
    - **Greeting:** HQ Today's own ("Good morning / Good afternoon / Good evening, <first name>.", the viewer's local time, the same function `greeting()` in `hq/web/src/dates.ts`), with the day and date above it. Replaces "Hi Alec".
    - **Where the client approves a campaign:** a **Needs your review** card at the very top of Home whenever a campaign waits for their approval; one tap opens that campaign's review page, which has **Approve** and **Request changes** on top (they pick the answer in the review form and bring it into view). On **All campaigns**, "Waiting for your approval" is the first group. The old Softr "Review & Approve Campaign" links (`portal.dulcy.io/campaign-calendar?modal=…recordId=rec…`) land on that same review page (checked in the browser check).
    - **Campaign groups** (All campaigns): **Waiting for your approval · Live · Being prepared · Paused / Completed** (the last one closed until tapped). From the two fields the portal reads: Campaign Status **Active** = Live; **Completed** = Completed; **Paused** = Paused; **Inactive = never shown to a client** (not in any list, count or review link); otherwise Workflow Stage **Client Review** = Waiting for your approval, **Changes Requested** = "Updating with your feedback" (in Being prepared); everything else (Draft, Emails Generated, Spintax Generated, Uploaded, Waiting for Approval = our internal approval, or only a Workflow Stage) = Being prepared. Code: `campaignState()` in `engine/src/hq/portal.ts`.
    - **Contact line** at the bottom: "Questions? Message us in your Slack channel with us, or email scale@dulcy.io" (`PORTAL_CONTACT_EMAIL`, default `scale@dulcy.io`). Was "Reply to any email from your Dulcy team".
    - **Period picker** (Home's numbers, and a **Compare periods** card on the Email, LinkedIn and AI caller pages): **Last 30 days vs the 30 days before stays the default** (the same numbers as before). Other choices: last 7 / 90 days vs the days before · this month vs last month · this quarter vs last quarter · a quarter of a year vs another quarter · first half vs second half of a year · this year vs last year (same days) · custom dates vs the same number of days before, or vs other dates. Where the numbers come from: Email sent, replies and interested = EmailBison's totals for the client's own EmailBison workspaces for each range (the same call HQ Clients' custom range uses; cached 10 minutes per client and range); meetings booked = the client's own Emails rows (two years kept; earlier says UNKNOWN). A number we could not read shows **UNKNOWN**, never 0. LinkedIn (fixed 10/30/60/120-day totals in Airtable) and the AI caller (all-time totals) have no numbers by date: the page says so and keeps its Last 30 days / all-time numbers. EmailBison calls that switch the shared key between workspaces now run one at a time for the whole engine (HQ Today, Clients custom range, the portal), so two at once can never read each other's workspace. Code: `engine/src/hq/portalPeriods.ts`, `hq/web/src/portal/Periods.tsx`.
    - **Loading:** a slim bar at the very top while anything loads, and page-shaped placeholders on every page and sheet (no blank screen, no spinner).
    - **Speed** (Onboarding answers took 10+ s): every page used to wait for one read of 13 Airtable tables for every client, in 5 rounds one after another (about 40 Airtable requests, the Emails pages one after another), and again every 60 seconds. Now: Workspace IDs is read once for everyone; every other table is read **per client** (a formula naming the client's EmailBison IDs or its record names; the rows are still cut to the client exactly as before, so a formula can only make a read smaller), each table on its own and all at once, cached per client and table; a page waits only for the tables it shows (Onboarding = Workspace IDs + the one Onboarding record, cached too; Access & logins = the client's records, read at once, still never cached). While a client uses the portal (any page in the last 30 minutes), its tables are read again in the background every `PORTAL_WARM_MIN` minutes (default 3; clients one after another, at most 8; at most 40 clients' copies kept) and pages get the warm copy at once. Measured with a fake Airtable that behaves like the real one (one request start every 220 ms, ~300 ms per answer, 100 rows a page; `engine/test/portalSpeed.bench.ts`): Home cold 10.5 s → 3.2 s (2.6 s once the server has been up), Onboarding 10.8 s → 0.3–0.9 s, Documents and Access 10.5–10.8 s → 0.9 s cold; warm: 0 s (Access 0.3–0.7 s, never cached).
  - **Home, "How it's going"** (one scroll):
    - **Is it working?** in one line, then the **last 30 days against the 30 days before** for each channel that is on for them (Email: sent, replies, interested, meetings booked; LinkedIn: requests, accepted, replies, meetings; AI caller: calls, answered, interested, all time). More than one channel on = a small Email / LinkedIn / AI caller switch. A channel that is off is not shown at all. Under the numbers: inbox delivery in words and a link to the channel's full numbers (10 / 30 / 60 / 120 days / all time and every campaign).
    - **Next meeting with Dulcy** (round 1, 2026-11-30; was "Your next call with us"): the date and time of the next Client Meetings row; none booked = a **Book a call** button (`PORTAL_MEETING_URL`; unset = Dulcy's own booking link, `https://calendly.com/dulcymedia/outreach-consultation`, the Calendly event Echo books Dulcy's calls on). **Past calls** (summaries and recordings).
    - **Needs you:** open tasks (**Mark done** right there), a campaign waiting for their review (opens the campaign and its review form), a call that happened with no feedback yet (opens the lead with the feedback form), and the onboarding form when it is linked but not submitted yet. "All tasks" shows the finished ones too.
    - **Your campaigns:** the ones that are not finished. Tap one: numbers, the plan, who we reach, the emails, **Approve / Request changes**. "All campaigns and the launch calendar" lists every campaign, finished ones included, with a List / Calendar switch.
  - **Leads, "Your leads":** one list of everyone who said yes, newest first (12 months), each with the start of what they wrote. Chips: **All · New · Meeting booked · Closed · Lost** (Lost only when there is one) · **Meetings** (booked meetings by month, with "Give feedback" or the feedback they gave). Tap a lead: what they wrote, the meeting, a **Stage** picker (New Interested … Closed Deal, Closed -- Not Moving Forward, Lost: the Emails "Pipeline Stage" field the Softr pipeline board moved; logged like every client write), **Give call feedback** (Qualified / Unqualified / No Show / New Date, stars, notes, recording link) and **I closed a deal** (value, date, type, why). A call booked for a day still to come stays in the list.
  - **Account, "Your account":** rows that each open a sheet: **Onboarding answers** (read and **Edit answers**; never the LinkedIn password, 2FA or other credential fields) · **Documents** (from Dulcy / from them; never "Internal?" ones; plus **Share a file with us**: the client uploads PDF, Word, Excel, CSV, text or images, up to 20 MB each, 30 an hour, content checked against the name. Kept on the HQ server per client (`HQ_CHAT_FILES_DIR/client-docs`, table `hq_client_docs`), never deleted by HQ; shown in HQ on the client's page as **Documents from the client** (owner and members); Atlas's campaign plan and Scribe's copy read the Word/Excel/CSV/text ones as client facts (PDFs and images are listed by name only). Code: `engine/src/hq/clientDocs.ts`) · **Access & logins** (hidden until they tap Show) · **Billing** (Paid / Due / Unpaid; drafts and hidden ones left out) · **Notifications** (Dismiss all; the bell at the top opens it) · **Getting started** · **Profile & password**. Then the Dulcy ESP portal and Partnership info links, light / dark, and **Sign out**.
  - **Where each Softr page went:** Home, Performance Analytics (Email, LinkedIn, AI Employee, Mail), Campaign Overview / Details / Review, Campaign Calendar, Tasks Requested, Our Previous Meetings and Schedule Meeting → **Home** (and the pages it links to). Pipeline, Lead Details Full, Call Feedback, Call Feedback Form and Close a Deal → **Leads**. Mail Analytics (direct mail) shows **Coming soon**, as in Softr. Onboarding Form, Implementation Pathway, Documents / Info, Logins, Billing, Notifications, Account settings, Partnership Information and Dulcy ESP Portal → **Account**. Old portal links (for example `#/pipeline`, `#/billing`, `#/feedback`) still open the right place.
  - **Never:** other clients, fees, revenue, receivables, Decisions, Echo's drafts or reasoning, internal notes, agent names, Airtable links or record IDs.
- **What a client can change** (exactly what the Softr forms and buttons write, to the same Airtable tables): Campaign Review → a Campaign Feedback record; call feedback → a Call Feedback record; I closed a deal → a Client Closed Deals record; Mark done → Client Tasks Stage = Done; onboarding answers → the Onboarding record; Dismiss all → Client Notifications Dismissed. Your Airtable automations then run as before (Call Feedback Sync, Close a Deal Sync, the campaign plan reading the client's review). Every client write is logged (who, when, table, record, fields; never the values): Users → `/hq/api/users/portal-writes`.
- **Accounts:**
  - **Clients create their own account on portal.dulcy.io, and it links itself (Alex, 2026-11-30: "I don't want to have to manually link them… I don't want to review or approve anything").**
    - **First the email is proven.** A password sign-up gets an email "Your Dulcy portal code: 123456" (sent by plain SMTP from Dulcy's Google Workspace mailbox, `SMTP_USER` + `SMTP_PASS`, From `PORTAL_CODE_SENDER`; see "Code emails by SMTP" below. Without SMTP, Close is the fallback: `CLOSE_PORTAL_LEAD_ID`, filed on that one Close lead). The account stays pending until the code is entered: 10 minutes, 5 tries, "Send a new code" at most 3 times an hour, wrong codes rate-limited per email and per network address. "Continue with Google" counts as proven. **No code service (neither SMTP nor Close set up) or a send that fails: never auto-linked**; the sign-up is held for you (To-do). A failed send is logged with the reason (never the password); it does not fall back to Close.

**On our Hetzner server use `SMTP_PORT=587`** (2026-11-30): port 465 times out because Hetzner blocks outgoing 25/465.
    - **Code emails by SMTP (Alex, 2026-11-30: "it doesn't need to send through Close"; the first code email via Close failed, Close status "error").** SMTP is used whenever `SMTP_USER` and `SMTP_PASS` are both set; Close only when they are not. Settings: `SMTP_HOST` (default `smtp.gmail.com`), `SMTP_PORT` (default `465`, TLS; another port must offer STARTTLS), `SMTP_USER` (the sending mailbox, e.g. `scale@dulcy.io`), `SMTP_PASS` (its App Password; a secret, never logged, shown or returned), `PORTAL_CODE_SENDER` (default `Dulcy <SMTP_USER>`; Gmail only keeps another From if it is a "Send mail as" alias of that mailbox). The email is plain text, the same short body as before. Set it up once:
      1. **App Password (Google):** sign in to Google as the sending mailbox → Google Account → **Security** → turn **2-Step Verification** on (if it is not) → **App passwords** → name it "Dulcy portal" → Create. Copy the 16 letters (spaces don't matter). If "App passwords" is missing, the Workspace admin must allow 2-Step Verification for that user (Admin console → Security → 2-Step Verification).
      2. **On the server** (the password is typed, never pasted in chat and never shown):
         ```
         cd /opt/dulcy-os/engine/deploy
         sed -i '/^SMTP_USER=/d;/^SMTP_PASS=/d' .env
         echo 'SMTP_USER=scale@dulcy.io' >> .env
         read -s -p 'App password: ' P && echo && printf 'SMTP_PASS=%s\n' "${P// /}" >> .env && unset P
         ```
         (Optional: `SMTP_HOST=…`, `SMTP_PORT=…`, `PORTAL_CODE_SENDER=Dulcy <scale@dulcy.io>`. An old `PORTAL_CODE_SENDER` line stays in force.)
      3. **Deploy:** `cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh`.
      4. **Test:** `cd /opt/dulcy-os/engine/deploy && docker compose exec engine node dist/src/cli.js portal-code-test you@example.com`. It sends one email "Dulcy portal: test email" the same way codes go out and prints `OK: …` or `FAILED via SMTP …: <the exact error>` (e.g. `EAUTH: Invalid login: 535-5.7.8 Username and Password not accepted` = wrong App Password or wrong `SMTP_USER`). Code: `engine/src/hq/portalVerify.ts` (`codeTransport`, `sendTestEmail`); tests `engine/test/portalSmtp.test.ts`, `engine/test/hqPortalSwitch.test.ts`.
    - Then HQ looks the email up in Airtable and links the account to the client at once, and signs them in:
    1. **The person:** the email is a known contact of the client: **Portal Users** (Email → Client), the **Onboarding** form's "Email address", or **Workspace IDs → Billing Email**.
    2. **Else the company:** the email's domain is the client's website domain (**Onboarding → Website Link**, `www.` and the path dropped). Never free mail (gmail.com, outlook.com, yahoo.com, icloud.com, …), never dulcy.io, never sending domains (they are not read).
    - Only an **active** client, and only when exactly **one** client matches. Two clients, an inactive client, no match: the account is **held**. The person sees "Your account is waiting for your Dulcy team to finish setting it up. You'll be told when it's ready." and you get one **To-do** item: "<name> from <domain> asked for a portal account — link to <company>" (no phone push). Link it on **Users → Client portal requests** (or Deny). A held person who signs in again after Airtable learns them (e.g. their onboarding form arrives) is linked then.
    - **Every link (by itself or by you, and "Add client login") adds the person to Airtable Portal Users** (Name, Email, Client = the client's main Workspace IDs record; never the Password column). That table is the mailing list of the Airtable automation **"Send Campaign for Client Approval"**, so campaign-review emails keep reaching new-portal users. Note: that automation finds at most **5** Portal Users per client, and only those linked to the record the campaign's Client field points at.
    - **Access & logins** (credentials) shows only to a login whose email is proven (the code, Google, a setup link you sent, or a client login you added yourself). Every view, and every refusal, is logged (`hq_portal_views`). A login you linked by hand without a proven email sees the rest of the portal; it proves its email with "Forgot your password?" (a code).
    - Client sign-up is on **portal.dulcy.io only**: the hq.dulcy.io/portal preview refuses it (it points to portal.dulcy.io); sign-up on hq.dulcy.io is for the Dulcy team only.
  - **Old Softr links keep working:** `portal.dulcy.io/campaign-calendar?modal=…recordId=rec…` (the "Review & Approve Campaign" link in the approval email and Slack post) opens that campaign's review (after sign-in if needed); other old Softr pages (`/pipeline`, `/billing`, …) open their new place; anything else opens Home. Code: `hq/web/src/portal/softrLinks.ts` (same as `engine/src/hq/softrLinks.ts`).
  - **Existing Softr users:** Softr passwords cannot be moved, so they create a new account on portal.dulcy.io (they are in Portal Users, so it links itself). You can still make a one-time set-password link from their row in Users (valid 7 days, works once; HQ sends no email).
  - **Forgot password:** the client taps "Forgot your password?", gets a 6-digit code by email (same limits), types it with a new password and is signed in. Nothing for you to do. Only when codes are off or the send fails do you get a **To-do** item "<name> (<client>) asked for a new portal password — send a link" (Users → **Send link**, then send it yourself).
  - **Turn a login off:** Users → the client login → **Disable** (signs them out at once).
- **Safe by design:**
  - The client always comes from the login, never from the address. Every row is cut to that client on the server; a row linked to two clients is shown to neither. The browser only ever gets a short key for each row, and a key is looked up among that client's own rows only, so a borrowed or made-up key finds nothing.
  - On portal.dulcy.io the server answers only the portal page and the portal + sign-in routes. HQ's own app, every other HQ route and the engine API answer "not found" there; a Dulcy team login signing in there is sent to hq.dulcy.io.
  - On hq.dulcy.io a client login is refused everywhere except its portal (tests walk every HQ route).
  - Credentials are read only when the client opens Access & logins, for that client only, never cached and never logged. **Note: the logins themselves live in Airtable (Workspace IDs → Logins), as in Softr.** Anyone with Airtable access can read them there.
  - The Airtable Portal Users table has a plain-text **Password** column from Softr. HQ never reads it. Consider clearing it after the switch.
- **Not the same as send.dulcy.io:** that is EmailBison's white-label inbox, with its own login. The portal links to it.

**Batch 1 (2026-11-27): safety and the shell**
- **Placeholder guard.** A reply that still has a fill-in bit, like "[video link for Artisan Luxe Beauty]", "[link]", "[Your name]", "{{first_name}}" or "<insert …>", can never be sent as it is. On the Decisions card (and the Inbox) the Send button stays off, the bit is marked, and a yellow box says **Replace this before sending** (tap the bit to jump to it in the text). The server refuses it too, and so does the engine's reply sender, so nothing slips through from Slack or Airtable either. Echo is told never to write one: when a link or fact is missing it asks you the question instead ("Need your input").
- **Editing a reply.** The draft on a reply card is a normal text box with an **Edit** button. Change it, then **Send edited**.
- **Fix it.** Where an agent suggests something (Today → Agent suggestions, a decision whose approval does nothing by itself), two buttons: **Have <Agent> fix it** puts it on that agent's own task list (Team), and the agent picks it up; **I'll look** hides the buttons on this device (Undo brings them back). Pressing it sends or changes nothing by itself. Other screens get the same buttons as they are rebuilt.
- **View as.** Users → a person (e.g. Josh) → **View as member** shows HQ exactly as that person sees it: no money, no Content, no Sales, no Users. A yellow bar says "Viewing as Josh (member). Read only." with **Exit**. It is read only: any change is refused while you view. Only your login can do this; it can never give anyone more than they have. (Round 2: the switch in the sidebar is gone; it lives on Users only.)
- **Menu order:** Today, Decisions, Inbox, Needs you, Clients, Sales, Campaigns, Deliverability, Team, Chat, Content, then Users.
- **Today** is now in clear blocks, each with its own heading and icon: Decisions, Ada's morning brief (Top 3 and Overnight first, then "Read the whole brief"), Agent suggestions, Reports, Do now, Team check.

**Who can see what:**
- `owner` (you) sees everything.
- `member` (Josh later) never sees money or content (Alex, 2026-11-25): no Money pile, nothing from Ledger or Sienna (cards, decisions, chats, reports), no client money (fee, LTV, receivables) and no Users page. A member sees only their own chats.
- `client` (a client's portal login) sees only their own portal (above). Nothing else in HQ.

**Safety:**
- Passwords are stored as scrypt hashes and never printed.
- Logins are a signed, httpOnly, Secure, SameSite=Strict cookie (30 days; signing out ends it).
- 5 wrong passwords for one email (or 20 from one address) lock logins for 15 minutes.
- Every change needs a request from the HQ page itself (cross-site requests are refused). No key ever goes to the browser.
- The engine's signed job API is not reachable on hq.dulcy.io.

### HQ Needs you, Team and Chat (Batch 4b, 2026-11-27)
- **Needs you = your to-do for today**, most important first (Ada's order). Each card: the problem, **Do** (what to do), **Why**, one button. What lands there: all decisions as ONE line ("10 decisions waiting → Open Decisions"), campaigns past 60% with no next campaign ("Check with Atlas"), money decisions and urgent money reports with Ledger, Riley's hands-on fixes, asks, agents with failed runs (with "Have Riley fix it") or late / stuck tasks ("Ask for an update"), sign-ups. Josh sees only his own: his decisions, his asks, Echo's check-ins. Never money, Ledger or Sienna.
- **Team → What everyone is working on**: each agent's current task, next deadline and last run; the tasks by status (In progress, Waiting on you, Not started, Done 7 days); upcoming deadlines (2 weeks); the last 3 days of activity. Filters: agent, client, status (late, stuck…), due. Link: `#/agents/work?agent=Atlas&status=late`.
- **Chat works like Slack**: each agent has several chats. Chat opens the one you had open last; keep typing in it. "New chat" starts fresh; Archive hides a chat (Archived → Restore brings it back; asking in it brings it back too). Archived chats older than 30 days stay hidden until **Show older** (Round 6). Chats from before this change are all still there. "Ideas for today" = suggested questions that change every day (some from live data, e.g. the client with the most replies waiting).
- **Open a chat with a question typed in** (other screens use this): `#/chat/Atlas?ask=How%20is%20GMG's%20health%3F` opens a new chat with Atlas and the question ready to send.
- Fixed: the "… is looking it up" line showed the agent on screen (Riley) instead of the one asked (Ada). It now shows only in the chat the question was asked in, with that agent's name; a chat can never be answered by another agent.

### HQ round 2: Today, Decisions, Users, Sales (Alex's evening walkthrough, 2026-11-27)
- **Today, top to bottom (computer):** **Do now** (left) and **Team check** (right, above Content). Then Campaigns, This week, Ada's brief, Agent suggestions, Reports.
- **Do now = your to-do for today**: the top 5 of **Needs you**, same list, same order. Decisions are ONE line in it (with the piles and **Start deciding**); the decisions count is not repeated anywhere else on Today. New on the list: **sales calls today** (from Sales Data, with whether Cole's prep is ready) and **clients that need a lot of attention or are at risk** (from Clients health). Both owner only. Calendar events outside Sales Data are not read (UNKNOWN: there is no calendar-events reader yet).
- **Campaigns, grouped by how they are doing** (live campaigns of active clients): **Performing well** (1.25× the agency's interested replies per email or better, and meetings keeping up: booked at least 20% of interested), **On pace**, **Needs more time** (under 500 sent), **Needs a look** (under 0.6× the average, 1,000+ sent and nobody interested, a failed or stuck step, or bounce over 4%). Bounce 2.5–4% is a small "watch" tag, not a group. Tap a group: Campaigns opens at `#/campaigns/live?how=look|well|pace|time`. Code: `engine/src/hq/today.ts` (`campaignHow`).
- **This week**: interested replies, meetings booked (Emails table) and emails sent (EmailBison, see "HQ round 6"), Monday to today vs **the same days last week**, with the dates (11/23–11/27 vs 11/16–11/20).
- **Team check**: what each agent did in the last 24 hours, in plain words from the Activity Log ("3× Account rested 7 days · 2× Launch: done"); engine steps count for Atlas. A failed run shows in red. Ada's brief now says "What the agents did (last 24 h): Atlas: 9 things done" and its scorecard spells out "last week".
- **Account health report fixed:** it wrote text into Email Accounts "Last Spam Protocol Action", a date field, so Airtable refused every rest, recovery and replacement ("0 rested, 0 recovered, 0 to replace" plus errors). It now writes the time only. When a test still cannot be processed, the report says why in plain words, grouped (no Email Accounts row, Airtable refused, EmailBison refused), names **Riley**, and is marked urgent (so Today shows "Have Riley fix it"). Accounts from the failed runs may already be at 0/day in EmailBison with no rest recorded in Airtable: Riley checks them.
- **Decisions:** **←** and **→** (buttons by "2 of 12 left", or the arrow keys) move between cards without deciding. **Later** sends the card to the back of the queue.
- **Sales:** the first view shows **This month vs last** and the **Hottest 3** (links to Numbers and Hottest), and **Draft contract** on every deal row with no contract out yet.
- Dates on these screens use slashes (11/27).

### HQ round 6 (Alex's voice memo, 2026-11-28 afternoon)
- **Today → This week, emails sent:** it said 0 because it added up Airtable "Email Analytics" rows (one per campaign per day, written by the n8n "Analytics Trend - EmailBison" flow), and that table's newest row is 2026-08-14: the flow stopped writing. Emails sent now come from **EmailBison itself**: each active client's workspace totals (`GET /api/workspaces/v1.1/stats`, the same call as Clients → Custom range) for Monday→today (New York) and the same days last week, today so far included, summed. A workspace that cannot be read is left out and named under the tiles; none read = "?" (never 0). Read one workspace after another (the shared key is switched), cached 5 minutes; if EmailBison is slow, Today shows "still being read" and the next refresh has the number. Code: `engine/src/hq/today.ts` (`weekSent`). The line "This week = Monday to today; last week = …" is gone.
- **Ada's brief has its detail back** (see "Ada, the morning brief"), and the Today card shows the whole brief in Ada's order (Round 2 had hidden Waiting on you, Campaigns, What the agents did and the scorecard, and folded the rest behind "Read the whole brief"). Only the per-agent team check is left out of the card: the Team check block beside it shows it. The bottom part stays as the later rounds made it: Agent work (late or stuck), then Top 3 (in Decisions wording), then the Friday scorecard.
- **Finances shows every expense line and you can edit them.** Company: **Company costs** = the P/L sheet's company list (payroll, tools, leads… down to TOTAL MONTHLY), every line; since round 9 (2026-11-29) without the M / C / P marks, each line tagged Client operations or Business operations, and the split is HQ's own (**Every month**, see the change log). Personal: **Personal expenses** (the Home list). On each line **✎** edits the name and the monthly amount; **Add a company cost / Add a personal expense** adds a line. HQ writes the same P/L sheet the page reads (the Google Sheets service account, the "goal" tab), only the two cells of that line: label and monthly amount. A new line is a new row inserted just above the list's last row, so it is inside the sheet's own SUM and the total counts it; HQ reads the sheet back and warns if the total did not move by the change ("check the total formula in the sheet"). An edit first checks the line still has the name the page showed (the sheet moved = "Refresh and try again"). Owner only (members get 403), refused while viewing as a member. Each write adds one Activity Log row ("P/L sheet line added in HQ (company expenses)") **without names or amounts**, because Josh can open Airtable and money is owner-only. **Xero costs** (Income and costs, Biggest costs) come from the books and are never written from HQ: "edit them in Xero" links to Xero. Cards and Plaid accounts are read only. Code: `engine/src/hq/finance.ts` (`parseCompanyExpenses`, `writeExpense`), route `POST /hq/api/finances/expenses`, web `hq/web/src/pages/FinancesExpenses.tsx`. If the server's Google key cannot write the sheet, the change is refused with a link to edit it in the sheet.
- **Ledger chat on Finances:** it was taller than the screen under the title (its input cut off at the bottom); it now fits under the title and tabs on a computer and on the phone, with more room between messages.
- **Plaid, linked or not:** Personal → Linked cards and banks says in one line how many accounts are linked live and that the rest come from the P/L sheet; each connection says "Linked live through Plaid · synced <time>" (or "not syncing"), each account "Balance as of <time>", and each P/L sheet card row "Not linked: P/L sheet, kept by hand". **Link an account** is always shown (greyed out, with the reason, when the Plaid keys are not on the server). Billing: see "Finances → Personal (Plaid)" → Costs.
- **Team → Agent conversations was empty:** it listed only Ada's chat asks and Ada re-queuing a stalled task, and nothing wrote the real passes between agents. Now every hand-off is written as it happens (`hq_agent_handoffs`, `engine/src/hq/handoffs.ts`): a failed or needs-review job → **Riley** (any agent's job, or "Engine" for the bridge and other unowned jobs); Atlas's campaign plan → **Scribe** writes the copy; Atlas pressing the next Lead List step (Run Company Sample, Expand Companies, Find Contacts, Verify and Finalize, enrichment, QA) → **Scout**; Riley re-running a job after your ✅ → that job's agent. Dry-run hand-offs say "(dry run)". Same visibility as before: you see all, Josh never Ledger or Sienna. What appears: from the next failed job or campaign plan step after this is deployed (nothing older is filled in).
- **What everyone is working on:** the task counts beside an agent's name wrap under it when there is no room (they ran over "Atlas").
- **Chat → Archived:** archived chats older than 30 days (last activity) are hidden; **Show older (N)** shows them.
- **Users → Softr:** removed (round 9, 2026-11-29). Old Softr users create a new account on portal.dulcy.io; they are in Airtable Portal Users, so it links itself.

### Phone notifications (2026-11-27)
HQ can ping your iPhone (and any computer with Chrome, Edge or Safari). Tap a ping and HQ opens that exact item. Slack pings stay exactly as they are.

**Turn it on on your iPhone (once):**
1. If HQ is already on your Home Screen from before 27 Nov 2026: press and hold that icon → **Remove App** → **Delete from Home Screen**. (The old icon was a plain bookmark; only the new one can get pings.)
2. In **Safari**, open https://hq.dulcy.io and sign in.
3. Tap **Share** (the square with the arrow) → **Add to Home Screen** → **Add**.
4. Open HQ **from the new icon**. Tap the **bell** at the top (on a computer: **Notifications** at the bottom of the left menu; owner: also on **Users**).
5. Tap **Turn on notifications on this device** → **Allow**.
6. Tap **Send a test**. A "Dulcy HQ test" ping arrives within seconds. Tap it: HQ opens on Notifications.
- On a computer: open Notifications, tap Turn on, Allow. Each phone or computer is turned on by itself; all of them show under **Your devices**.
- Blocked by mistake? iPhone: **Settings → Notifications → HQ → Allow Notifications**. Chrome: the lock icon left of the address → Notifications → Allow, then reload.

**Changed 2026-11-30:** more kinds (client messages, system errors, deploy needed, new replies), defaults by person (Alex everything except new replies; Josh new replies only), and agents' own chat messages. See "Where Alex hears about things" (before "Riley, systems repair"); the table below is the original four kinds.

**What pings you (each can be switched off on that screen; all on by default, always on, no quiet hours):**
| Switch | When | Tap opens |
|---|---|---|
| New decisions | each new Decisions card; several within 3 minutes come as one ("4 new decisions") | that card (or Decisions) |
| Agent messages to you | an agent's chat answer, unless you have that chat open or are on a call with that agent (see below); an ask or a task waiting on you | the chat / the ask's screen / the agent |
| Urgent problems | an active campaign over 4% bounce, a campaign paused for bounces, an inbox in spam, warm-up off, a run that failed or needs review (once per kind per day) | the campaign / Deliverability / the report / the agent |
| Good news | a meeting booked (Echo, or WON in Emails), a client signed or paid | the reply thread / the deal |
| Step-by-step updates (owner only, added 2026-11-28) | each Lead List or Campaign Center step that finishes (live runs; a failed step keeps its "failed" ping under Urgent problems) | that lead list / campaign |

**Step-by-step updates** (Alex 2026-11-28): the ping's title is the list or campaign name; the text uses HQ's own step numbers.
- **Lead lists** are "Step N of 11" by their Lead List Stage (Draft, Source & ICP, Targeting, Searching, Source Imported, Contacts Ready, Verification, Enrichment, QA, Ready, Uploaded), so a step says the stage it leaves the list in, the same number the list page shows when you tap: Generate filters 3/11, Company sample 4/11, Expand companies (and deep review / refit) 5/11, Find contacts 6/11, Verify 7/11, Enrichment or Skip enrichment 9/11, QA passed 10/11 (failed: 9/11, "Automated QA (failed)"), Restart companies 2/11. Example: "Step 5/11 done: Expand companies · next: Find contacts".
- **Campaigns** use the Campaign Center stages (Strategy draft, Internal review, Client review, Approved: spintax and build, Launch ready, Live = 6): Copy written 2/6, Build campaign 5/6, Launch 6/6 ("it is live"). Pause, Update senders and Top up are not stages: "Done: Update senders". A campaign built in two parts (Generic + Direct) is one ping on the main campaign.
- When the next step waits on you, it says so: "Step 4/11 done: Company sample · next: Approve the company sample — ready for your approval" (also the contact sample, the enrichment prompt, and approving copy + list).
- Several steps of the same list within 60 seconds come as one ping ("Steps 3–4/11 done: Generate filters, Company sample · next: …"). So a ping comes 1 to 2 minutes after the step (a list that keeps finishing steps is pinged after 5 minutes anyway).
- Switch: **Step-by-step updates** on Notifications (on by default for the owner; kept per person with the other switches, so it applies to all your devices). Josh never gets these.

**No chat pings while you have the chat open or are on a call** (Alex 2026-11-28: "It should only come if I don't have it open"). An agent's chat answer is not pinged when, at that moment:
- that same chat is on screen in a tab you are looking at (Chat → that agent → that chat, or the chat box beside a page, like Ledger on Finances; a new chat counts for its first answer), or
- you are on a voice call with that agent (Talk, or Call Ada on Today), even if that tab is in the background.
It is still pinged when you are on another agent, on another chat with the same agent, on another page, the tab is hidden (phone locked) or HQ is closed. Each open HQ tab tells the server which chat it shows (`POST /hq/api/presence`) when that changes, when it is shown or hidden, when you leave, and every 20 seconds; the server keeps it in memory only and forgets a tab after 45 seconds without news (so a phone that went to sleep gets the ping). Only chat answers are held back: decisions, asks, tasks, urgent problems, good news and step updates ping as before. Works the same for Josh, each person for themselves.

**Josh (members)** gets only his own items: new **reply** decisions, asks for the team, his own chat answers, meetings booked. Never money (signed/paid, Ledger), Sienna, urgent problems or the owner's own work. The server decides, the same way HQ hides those screens.

**Limits:** at most 1 ping a minute per person (what waits is grouped into the next one), at most 60 a day. A ping that waited more than 30 minutes is dropped. The same thing is never pinged twice. When notifications are first turned on, nothing that already existed is pinged: only what is new from then on.

**How it works (for Riley):** `engine/src/hq/push.ts` (keys, devices, `notify()`, sending, limits) and `engine/src/hq/pushWatch.ts` (the watch loop, every minute while at least one device is on: asks, waiting tasks, urgent reports, failed runs, `calendar.book` bookings every minute; finished Lead List / Campaign Center steps every minute (`stepsWatch`: succeeded live jobs of the last 2 hours, at most 200 rows; one Airtable read for a name only when a ping goes out, at most 10 a run; switch `on_step` in `hq_push_settings`); Decisions every 2 minutes; campaigns over 4% and booked Emails every 10; Deliverability and Sales every 15). Chat presence: `engine/src/hq/presence.ts` (in memory, per person and tab, 45 s; `notifyChatReply()` asks it) and `hq/web/src/presence.ts` (`useChatPresence` in Chat, AgentChatBox and VoiceMode). The web side is `hq/web/src/notifications.tsx` and `hq/web/public/sw.js`. The VAPID key pair is made on the first start and kept in Postgres (`hq_push_keys`); nothing to set. Optional settings: `VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` (your own pair), `VAPID_SUBJECT` (a `mailto:` address or `https://` URL; default `HQ_PUBLIC_URL`), `HQ_PUSH=off` (stops the watch loop). A device the push service says is gone (404/410) is removed; 10 failures in a row also remove it.

### Finances → Personal (Plaid) (2026-11-28)
Your own cards and bank accounts (Robinhood, Discover…) on **Finances → Personal**, linked once through Plaid. For each account: current balance, credit limit, and for credit cards the **statement balance, minimum payment and due date** when Plaid has them. **Read only:** HQ can't move money or start a payment. A linked Robinhood or Discover account replaces that card's row from the P/L sheet. Until the keys are on the server, Personal shows "Personal cards are not connected yet" and keeps the sheet figures.

**Set it up (Alex, once):**
1. Create a Plaid account at **https://dashboard.plaid.com** (sign up, verify your email).
2. In the Dashboard, request **Production** access. Use case: a personal dashboard for your own accounts only. Products: **Balance**, **Liabilities** and **Transactions** (all three enabled 2026-11-28). If Plaid shows an "OAuth institutions" checklist (company or app profile), fill it in too, because some banks only show up after that.
3. When Production is approved: Dashboard → **Developers → Keys**. Copy the **client_id** and the **Production secret** (not the Sandbox one).
4. On the server (the values never show on screen and are never typed into a file by hand):
   ```
   ssh -o ServerAliveInterval=30 root@178.156.132.86
   cd /opt/dulcy-os/engine/deploy
   cp .env .env.bak-$(date +%F-%H%M) && chmod 600 .env.bak-*
   read -r -s -p "Plaid client_id: " PCID; echo
   read -r -s -p "Plaid Production secret: " PSEC; echo
   sed -i '/^PLAID_CLIENT_ID=/d;/^PLAID_SECRET=/d;/^PLAID_ENV=/d' .env
   printf 'PLAID_CLIENT_ID=%s\nPLAID_SECRET=%s\nPLAID_ENV=production\n' "$PCID" "$PSEC" >> .env
   unset PCID PSEC
   grep -c '^PLAID_' .env        # expect 3 (counts the lines, shows no values)
   ```
5. **Deploy** (after this branch is merged to main): `bash /opt/dulcy-os/engine/deploy/deploy.sh`. The last lines say "Engine is up." and "HQ is up."
6. In HQ: **Finances → Personal → Connect a card or bank**. Plaid opens; pick Discover (or Robinhood, or your bank), log in, pick the accounts, Continue. The accounts show at once. Do it again for each login.

**Day to day:** opening Personal (and the page's own Refresh) reads **Plaid's saved balances** (`/accounts/get`, no per-call charge; Plaid updates them about once a day) and keeps them 1 hour. **Refresh live balance ($0.10 per login)** asks each bank now (`/accounts/balance/get`), at most once every 30 seconds (a second press inside 30 s gets the last answer, not billed again). Each account says "Balance as of <time>". **Remove** on a connection ends that login at Plaid and deletes it from HQ. If a bank asks you to log in again, the connection says so: Remove it and connect it again.
- **Costs (Alex's Plaid prices, 2026-11-28):** Balance **$0.10 per call** (only Refresh live balance makes one, per login); Liabilities **$0.20** and Transactions **$0.30** per linked login per month. Opening Finances costs nothing extra.
- **Products:** Link starts with Liabilities and Transactions (`PLAID_PRODUCTS` default `liabilities,transactions`; Alex enabled Balance, Liabilities and Transactions), so banks and Robinhood that offer no card data are listed too. Liabilities are read where the card supports them.
- **Testing without real accounts:** `PLAID_ENV=sandbox` with the Sandbox secret; Plaid's test login is `user_good` / `pass_good`. Personal then says "Plaid test mode".

**How it works (for Riley):** `engine/src/providers/plaid.ts` (fetch on Plaid's REST API: `/link/token/create`, `/item/public_token/exchange`, `/accounts/get` (saved balances, the default read) and `/accounts/balance/get` (live, billed: only Refresh live balance, `?refresh=1`, with `/accounts/get` as fallback), `/liabilities/get`, `/item/remove`; nothing else) and `engine/src/hq/plaid.ts` (routes, cache, parsing). Routes: `GET /hq/api/finances/personal[?refresh=1]`, `POST …/personal/link-token`, `POST …/personal/connect`, `POST …/personal/<id>/remove`. Owner only: members and "view as" get 403; POSTs need the same-site Origin like every HQ write. Access tokens are sealed with **AES-256-GCM** in Postgres (`hq_plaid_items.access_token_enc`; key derived from `ENGINE_SECRET` with HKDF, bound to the item id). They are never logged, returned or shown. **If `ENGINE_SECRET` ever changes**, saved connections can't be read: Remove them and connect again. The HQ page's Content-Security-Policy allows only Plaid's Link script and frame (`cdn.plaid.com`); the portal and the API keep the strict policy. Web: `hq/web/src/pages/FinancesPersonal.tsx`.

### HQ round 6: New campaign brief, Decisions "Request changes", readable cards (Alex, 2026-11-28)
- **New campaign brief.** Campaigns → **New campaign** (Atlas plans it) first asks **"What should this campaign be about?"**: audience, offer, angle, anything, in your words (optional, up to 2,000 characters). Atlas's planner gets it at the top of its input and follows it (it wins over the computed move where they differ; proof is still never invented). The brief shows on the plan card ("Your brief") and on the approval 1 card. Empty = Atlas plans from the client's numbers as before. **By hand** is unchanged. Stored on the plan (`campaign_plans.brief`).
- **Request changes on every Decision card** (besides Approve / Later / Reject; key C). Write what should change and press **Send to <agent>**. Where it goes:
  - **Atlas's plan card (approval 1):** the plan goes back to Atlas with your notes; he re-plans at once (his previous plan, your notes and your brief are in his input), on the same Campaign record with a new lead list for the new targeting (the old list is unlinked), and the new first-100 sample comes back as a new card. The old card closes (Rejected, Result "Changes requested by Alex: …").
  - **Scribe's copy card (approval 2):** the same as "Rewrite copy with notes": Scribe rewrites and approval 2 comes back as a new card.
  - **Every other card** (Riley, Sienna, Cole, Ledger, Ada, Atlas's other cards, Scout): a task on that agent's HQ list ("Changes requested: …", with your notes and the card), which starts the agent's routine at once where it has one (Riley, Sienna). The card **stays open** with your notes on it until you approve or reject the revised version.
  - **Echo's reply cards:** no Request changes; edit the text under **Your reply** and send (as before).
  - Your notes show on the card ("Changes requested", who, when, where they went). The Airtable Decisions table has **no notes/feedback field** and no "Changes requested" status (checked 2026-11-28), so the notes are kept in the engine's database (`hq_decision_feedback`); nothing was added to Airtable. Plans and copy are owner only; money and content cards stay owner only.
- **Readable cards.** Issue / Checked / Proposed (and Atlas's plan, "Atlas's take") show as short lines: split on line breaks, numbered parts, semicolons and sentences; several lines become bullets; a short "Label:" start is bold; numbers, money, percents and dates are bold. The text itself is not changed. Going forward the engine and the agents write these fields as short lines (approval 1, the bounce card, the domain-replacement card; Riley's and Sienna's runbooks).
- **How it works (for Riley):** `engine/src/hq/decisionFeedback.ts` (`requestChanges`, `withFeedback`), route `POST /hq/api/decisions/:id/changes` (`{text}`), `GET /hq/api/decisions` adds `feedback` to each card; the brief: `createPlan` (`brief`), `alexInput` + `approvalText` in `engine/src/agents/campaignPlan.ts`; the web: `hq/web/src/readable.tsx`, `pages/Decisions.tsx`, `pages/campaign/Plans.tsx`. Tests: `engine/test/campaignPlan.test.ts` (brief reaches the planner; Request changes on a plan, copy and Riley card).

### Chat files (Alex, 2026-11-29)
Share a photo, a screenshot, a PDF, a Word document or a spreadsheet with an agent in **Chat**, and get files back from them (e.g. "Atlas, make me GMG's November report as a PDF").
- **Attach:** press **📎** next to the message box (iPhone: Take Photo, Photo Library or Choose File), or paste a screenshot / drop files on the chat (computer). Each file shows as a chip (name, size, **×** to remove) while it uploads; press Send. A message can be only files.
- **What can be attached:** images PNG, JPG, WebP, GIF; PDF; Word `.docx`; Excel `.xlsx`; CSV, TXT, Markdown. At most **5 files per message, 20 MB each** (`HQ_CHAT_FILES_PER_MESSAGE`, `HQ_CHAT_FILE_MAX_MB`). The server checks the content: a file whose content is not what its name says (e.g. a photo renamed `.pdf`) is refused and nothing is saved. **HEIC:** the iPhone's 📎 sends JPEG; a HEIC dropped on a computer is turned into JPEG if the browser can (Safari), else refused with a message. Photos over 4.5 MB are made smaller (2400 px JPEG) before upload. Old `.doc` / `.xls`, other types: not accepted.
- **What the agent sees:** photos and PDFs as they are (Claude reads them directly); Word, Excel (every sheet as CSV, 2,000 rows a sheet), CSV, TXT and Markdown as text read on the server. The files of your last 3 questions in that chat stay with the agent. **Cost limit per message:** 10 MB of photos + PDFs (`HQ_CHAT_FILES_MODEL_MAX_MB`), 40 PDF pages (`HQ_CHAT_PDF_MAX_PAGES`), 60,000 characters per text file (`HQ_CHAT_FILE_TEXT_MAX`); a photo over 5 MB (Claude's limit) is not read. A file over a limit is not read and the answer ends with "File not fully read: …" saying why. When Ada asks another agent, that agent does not see the file (Ada passes on what matters).
- **Files from an agent:** an agent can attach up to 3 files to an answer with its `attach_file` tool: CSV, Markdown, text, or a simple PDF report (title, headings, bullets; made by the engine, no extra service). They show under the answer as a card with **Open** and **Download**. Its size is bounded by the answer's length limit (`HQ_CHAT_MAX_TOKENS`, about 10-12k characters).
- **Who:** the **owner only** (Alex). Members (Josh) have no 📎 and never see chat files; the client portal never reaches them; there is no public link. "View as member" hides them too.
- **Files stay in HQ.** Every chat agent is told: never send, email, upload, post or share a file (or its content) anywhere else (not to a client, not to the portal, not to Slack), and never offer to.
- **Where they are kept:** on the server disk in the `chat-files` Docker volume (`/app/data/chat-files`, `HQ_CHAT_FILES_DIR`), each under a random name, plus one row in `hq_chat_files` (chat, message, who, name, type, size, sha256, time). Downloads go through `GET /hq/api/chat/files/<id>` (signed-in owner, `Content-Disposition`, `nosniff`). An upload never sent is removed after a day. Files are not deleted otherwise.
- **Deploy step (once):** the deploy builds the new image (it makes `/app/data/chat-files`) and `docker compose up -d` creates the new `chat-files` volume by itself; nothing to set. Optional env: the limits above. Back up the volume with the database if you want files kept through a server move.
- **For Riley:** `engine/src/hq/chatFiles.ts` (type check, zip reader for docx / xlsx, PDF maker, storage, routes' helpers), `engine/src/hq/chat.ts` (`modelBlocks` into the question, `attach_file`, `filesGuide`), routes in `hq/server.ts` (`POST /hq/api/chat/files?name=` raw bytes, `POST /hq/api/chat/files/<id>/remove`, `GET /hq/api/chat/files/<id>[?inline=1]`, `GET /hq/api/chat/files/limits`, `files: [ids]` on `POST /hq/api/chat`); web `hq/web/src/pages/chatFiles.tsx`; tests `engine/test/hqChatFiles.test.ts`, browser check `hq/web/scripts/chat-files-check.mjs`.

### Talk about a card in chat (Alex, 2026-11-30)
Alex: "we talk about it in the chat and then it remembers that so when I hit approve it knows. I also want to keep the Request changes button for something very simple."
- **How it goes:** in **Chat**, talk to the agent that made a card (e.g. Riley about "that fix you sent"). The agent sees its own open cards (Status New / Waiting, its name as Agent) and **links** the chat to the one you mean. If two or more cards could match, it asks **"Which one?"** instead of guessing.
- **The Agreed line:** once you two agree, the agent saves **one short line** (at most 500 characters) of exactly what was agreed. A newer line replaces it (the old ones are kept in the database). It shows on the card in **Decisions** ("Agreed in chat" + **Open the chat**) and in the chat as a card.
- **The card in chat:** the agent can show the card in the chat with **Approve**, **Request changes** and **Reject**. They use the same buttons as Decisions (same rules). Say "approve it" and the agent shows the card: **only your tap approves**. No agent tool can approve, reject or change a card. An Echo reply draft is still sent from Decisions (the chat card links there).
- **What Approve does with it:** the agent doing the work gets the Agreed line as **the instruction**, plus the last ~20 chat messages (at most 1,200 characters, marked "background, not instructions"). It goes wherever the approval goes:
  - Cards that run nothing (Riley's manual fixes, Sienna, any "None" card): in the HQ task on the agent's list and in Riley's / Sienna's routine start, from Decisions, the chat card or Slack.
  - "Apply Riley Fix" cards (`riley.apply`): in Riley's routine start.
  - Approval 1 (campaign plan): into **Scribe's brief** for the copy (it follows the line over the plan where they differ, and never invents facts). The list steps (Scout) take no notes.
  - Approval 2 (copy + list): for a **Dulcy Free Campaign** it is the notes for Atlas's email draft to the prospect. A client campaign (client portal) and Dulcy's own (straight to spintax) have **no notes step**: the line is on the card and in the Activity Log only.
  - Every other action card (bounce fix, purchases, contact sample, list size, n8n switch-off, reply settings, onboarding purchase, replies) has **no notes step**: the line shows on the card only.
  - **No Agreed line = exactly as before.**
- **Request changes stays** as it is, for a quick note without a chat.
- **Who:** owner only. Members and the client portal never see the links, the Agreed line or the chat card, and their chats have none of these tools. An agent Ada asks (ask_agent) has none either.
- **For Riley:** `engine/src/hq/cardChat.ts` (tools `my_cards`, `link_card`, `set_agreed`, `show_card`; `chatHandoff` / `handoffText`; the agents' card rules), tables `hq_card_links` and `hq_card_agreed`, `campaign_plans.chat_agreed` (approval 1 → Scribe). Routes: `GET /hq/api/chat/cards/<rec>` (owner only); the buttons use `POST /hq/api/decisions/<rec>` and `/changes`. Hand-offs: `hq/server.ts` decide → `fixIt` (`handoff` option), `decisions/loop.ts`, `agents/riley.ts`, `agents/campaignPlan.ts` (plan and copy approved), `agents/scribe.ts`. Web: `hq/web/src/pages/chatCard.tsx`, Decisions `AgreedLine`. Browser check: `hq/web/scripts/chat-card-check.mjs`. Deploy: the new tables are made by the normal migration; nothing to set.

### Several plans per client, and starting one from chat (Alex, 2026-11-30)
Alex: "Why can't you help me make campaigns? … what do you mean a client can only have 1 plan in progress at a time? Why? I can't make 3 campaigns at once for the same client? That doesn't make any sense."
- **Several at once:** a client can have up to **5 campaign plans in progress** at the same time (`PLANS_PER_CLIENT_MAX`, server .env). Over that, New campaign (and chat) says which plans are open: approve, finish or stop one first. Stopped, rejected, stuck and live plans do not count. Pressing New campaign twice with the same brief within a minute starts one plan; a different brief is another plan.
- **From chat:** ask **Ada** or **Atlas** in Chat ("make 3 campaigns for Acme: roofers, dentists, HVAC"). They start the plans with `start_plan` (one per campaign), exactly like New campaign (same gate `ATLAS_CAMPAIGNS=on`, same brief limit, same audit; the audit says "Alex via chat (Atlas)"), and confirm the client, the one-line brief and the plan number. Only when you ask them in that chat, never by themselves. If the client name fits two clients, they ask which. Each plan then sends you its normal cards (plan + first 100, list, copy). Owner only; members and other agents have no such tool.
- **What keeps two plans of one client apart:**
  - **Records:** each plan has its own Campaign and Lead List record (a plan never takes another plan's Campaign record, even with the same name). Atlas is told the client's other plans in progress and gives each its own name and audience or angle.
  - **No company twice:** the usable companies (Tier 1 / Tier 2) already in the client's other plan lists (in progress or live) are kept out of this list's first 100 and its expansion (marked "on the client exclusion list" and added to DiscoLike's exclusion). Limit: two expansions that run at the very same moment can each miss the other's newest batch.
  - **No inbox twice:** an inbox already picked for another campaign the engine is taking to live (a plan or a hand-built campaign in spintax, warm-up wait, pick inboxes, building or launching) is not free for the next one.
- **For Riley:** `engine/src/campaign/siblings.ts` (cap, sibling domains, campaigns on their way), `hq/centerActions.ts` createPlan (cap + trigger key per brief), `agents/campaignPlan.ts` (Atlas's trigger per-client cap, Campaign record reuse, sibling line in the planner input, `freeInboxes` busy campaigns), `airtable/bridge.ts` (excludedDomains for sample / expand), `hq/chatPlan.ts` (`start_plan`). Tests: `engine/test/multiPlan.test.ts`.

### Claude Code starts a campaign plan through Airtable (Alex, 2026-11-30)
Alex: "I don't know why you're asking me to click a button. I'm giving you permission to go ahead and do it." Claude Code sessions (Ada outside HQ) can write Airtable but cannot reach HQ's API, so they start a plan with an Airtable row.
- **The table (Alex creates it once; the engine never creates it).** No fitting table existed (searched for "Campaign Requests", "Plan Request", "New Campaign Request"). Print the exact fields on the server with the engine CLI command `airtable-plan-requests-setup --print`. Table **Campaign Plan Requests**:

  | Field | Type | Written by |
  |---|---|---|
  | Brief (primary field) | Long text, max 2,000 characters | Claude Code |
  | Client | Link to **Workspace IDs**, one record | Claude Code |
  | Requested By | Single line text (e.g. "Ada (Claude Code) for Alex") | Claude Code |
  | Status | Single select: **New**, **Started**, **Refused** | Claude Code writes New; the engine Started / Refused |
  | Plan # | Number (integer) | engine |
  | Engine Message | Long text | engine |
- **What happens.** The Airtable bridge loop reads rows with Status **New** (at most 5 a tick) and calls the **same createPlan** as HQ's New campaign and chat's `start_plan`: the same `ATLAS_CAMPAIGNS=on` gate, the per-client cap (`PLANS_PER_CLIENT_MAX`), the brief limit, the double-start guard, and the audit, with the actor **"<Requested By> via Airtable request"**. It writes back Status **Started** + Plan # + the same message HQ shows, or **Refused** + why (no client linked, two linked, client not Active, brief missing or too long, the cap…). Fix the row and set Status back to New to try again. A row that was started but whose write-back failed is found again by its audit and only written back (never a second plan). Then the plan sends its normal cards (plan + first 100, list, copy): starting a plan launches, sends and spends nothing beyond Atlas's planning.
- **When.** On every bridge tick while ATLAS_CAMPAIGNS is on: every `AIRTABLE_POLL_MS` (30 s) while the bridge is on its timer. Once the Airtable hook is connected (`HOOK_SECRET_AIRTABLE`, instant mode) the bridge ticks on events and the hourly backup sweep, so add one Airtable automation on this table (When a record matches conditions: Status is New → the same "engine_action" webhook the Engine buttons send) for a start within seconds. Until the table exists the engine checks for it once an hour and logs one warning.
- **For Riley:** `engine/src/airtable/planRequests.ts` (pollPlanRequests, the field names), `scheduler.ts` bridgeLoopTick, `cli.ts` airtable-plan-requests-setup. Tests: `engine/test/planRequests.test.ts`.

### Talk to the agents (voice mode) (2026-11-28)
Talk to Ada (or any agent you can chat with) out loud, like ChatGPT voice. In **Chat**, press **Talk** (next to Send; also on the agent chat box beside Finances). A full screen opens: the orb shows **Listening**, **Thinking…** or **Speaking**, your words and the answers show underneath, **End** closes it.
- **Hands-free:** just talk. About 0.8 seconds of quiet ends your turn; the agent starts talking as soon as it has written its first sentence (1 to 3 sentences in all) and the words show on screen as they are written; then it listens again. **Talk while it speaks to interrupt it** (the rest of that answer is not spoken). A clip is at most 60 seconds.
- **Faster, more natural answers (2026-11-28 evening).** Alex after his iPhone test ("it works very good"): *"Can the responses be quicker? As soon as it gets the answer back it should continue to talk through the sentence as it's being written instead of me sitting here waiting"* and *"It sounds very AI, like 'hi, I am a robot'. I want it fluid, like how you can talk to ChatGPT."* Still OpenAI voices (no ElevenLabs).
  - **Before:** your clip → text → the agent wrote the WHOLE answer → the whole answer was turned into one mp3 → downloaded → played. You waited for all of it (about 4-7 s, more with look-ups).
  - **Now:** the agent's answer is streamed while it is written. Each sentence goes to text to speech the moment it is finished (the first one as soon as it ends, at least 40 characters; a piece is at most 250), the next sentence is made while one plays, and the sound comes down the same answer, piece by piece, and plays back to back with no gaps. When the agent has to look something up first, it may say a short "Let me check the campaigns." while it looks (that line is saved in the chat too). The end of your turn is noticed after 0.8 s of quiet instead of 1 s.
  - **Expected time to first sound:** about **2-3 s** after you stop talking for an answer without look-ups (was about 4-7 s): 0.8 s of quiet + ~0.5 s your words to text + ~1 s for the agent's first sentence + ~0.4 s for its first sound. Under 2 s every time is not reachable this way (the quiet wait, the speech-to-text and the agent's first words alone take ~2 s); the next steps would be OpenAI's realtime speech-to-text and a shorter quiet wait; with look-ups, the "Let me check…" line comes in about the same time and the answer follows. Measured on every turn: the browser console shows `[voice] time to first audio: … ms`, and the server log line `voice turn timing` has `sttMs`, `firstTextMs`, `firstAudioMs`, `totalMs` and the browser's figure for the turn before (`browserTtfaMsLastTurn`); numbers only, never words.
  - **More natural voice:** every agent's voice is told how to talk (OpenAI's speaking instructions): like a colleague on a phone call, natural pace and rhythm, small pauses, not an announcer or a narrator, numbers said the way people say them. The agents are told to answer in short spoken sentences with contractions, no lists, markdown, symbols or IDs. Formatting, emojis, arrows and web addresses are never read out: a link is said as "I've put the link in the chat" (once per answer). The voices from the first text-to-speech generation that sounded most read-out (fable, echo, onyx) were replaced by newer ones, and Ada got OpenAI's most natural voice (table below).
  - **Cost:** the same calls as before (one speech-to-text, the same one agent answer, the same text to speech, now in pieces): the same price per character. Nothing new is paid for; a barge-in stops the speech that would not be heard.
  - **What Alex should test (iPhone, after this deploy):** 1) Call Ada and ask "How are the campaigns doing?": she should start talking about **2-3 seconds** after you stop (it was 4-7), while the words are still appearing. 2) It should sound like a person talking, not a robot reading (no "asterisk", no web address read out). 3) Ask something she has to look up ("What's waiting on me in Decisions?"): a short "Let me check…" comes quickly, then the answer. 4) Talk over her mid-answer: she stops at once and listens; the rest is not spoken. 5) Phone mode: still quiet at the ear (0.35), still the earpiece; Mute still works. 6) Each agent still has its own voice (Cole deep, Sienna lively). If an answer starts slower than ~3 s, send Riley the `[voice] time to first audio` number (Safari → Develop → console, or just say how long it felt) and whether it was a look-up question.
- **It is the same chat:** what you say is a normal message in that HQ Chat thread, and the answers stay there (with their sources). After End, the chat shows the whole conversation.
- **Read only, like every chat:** voice never approves a decision, sends, launches, pauses or changes anything. "Approve them" gets "it's waiting as a card in Decisions for you". Josh (members) can talk only in his own chats, never to Ledger or Sienna; money stays owner-only.
- **Limits:** 60 voice turns per person per hour (`VOICE_TURNS_PER_HOUR`), 60 s per clip (`VOICE_MAX_SECONDS`, never more). Recordings are **not stored**: each clip is sent once to OpenAI to be turned into text and dropped; HQ keeps only a count (time, length) for the limit and the cost.
- **iPhone (Home Screen app):** the first Talk asks for the microphone: Allow. iPhone may ask again after HQ was closed. With the mic on, iPhone plays a little quieter; AirPods or headphones work best (and stop the agent hearing itself). Said no by mistake: **Settings → Apps → Safari → Microphone → Ask**, then open HQ again.
- **Off:** without `VOICE=on` the Talk button opens a screen that says voice is off and how to switch it on.
- **Dictate (the 🎤 in Chat)** (2026-11-30, Alex: "a microphone that is for dictating, so I can just speak what I want, like Claude / ChatGPT have it"): between **Talk** and **Send**. Tap 🎤, speak, tap **✓**: the words are typed into the message box for you (at the cursor if you were in the box, else after what is there). Nothing is sent until you press Send. **✕** (or Escape) drops the recording. At most **2 minutes** a clip (`DICTATE_MAX_SECONDS`, 10-300; it stops by itself and writes it down), **60 clips per person per hour** (`DICTATE_PER_HOUR`). Same speech to text as Talk (model, formats, size checks); recordings are not stored (only a count: kind `dictate` in `hq_voice_uses`). On whenever the server has `OPENAI_API_KEY` (no `VOICE=on` needed); `DICTATE=off` hides it. Owner and members (Josh) only; client logins are refused. Mic blocked → "The microphone is blocked…" with where to allow it; no words heard → "I didn't catch any words". Only in Chat for now: Decisions "Request changes" and the Inbox reply editor are separate text boxes (no shared composer). Route `POST /hq/api/voice/dictate` (`{audio: base64, mime, seconds}` → `{text}` or `{text: '', empty: true}`); `GET /hq/api/voice/status` has `dictate: {on, reason, maxSeconds, perHour}`. Code: `engine/src/hq/voice.ts` (`dictateState`, `dictate`), web `hq/web/src/pages/dictate.tsx` (`DictateButton`, `insertDictation`).
- **Mute** (round 6): a big **Mute** button next to **End** (or the M key). Muted, your microphone is switched off: nothing around you is heard or sent, the screen says **Muted**, and the agent can still finish speaking. **Unmute** to talk again. Works the same on a phone.
- **Speaker / Phone** (round 7): on a phone, a **Speaker | Phone** switch sits above Mute and End. **Speaker** plays the agent out loud (as before); **Phone** plays it through the earpiece, so you hold the phone to your ear like a normal call. Tap it any time during the talk: the call and the mic keep going. The phone remembers your last pick. AirPods or headphones always win (the screen says "Headphones in use" when it can tell). On a computer the switch is not shown; on a phone browser without the needed feature (Chrome on Android, iOS older than 17) it shows greyed out with "Your browser decides where sound plays". How it works: Safari's Audio Session setting, Phone = `play-and-record`, Speaker = `auto` (`hq/web/src/pages/voiceSession.ts`, "Where the sound plays").
  - **Fix after Alex's first iPhone test (2026-11-28 evening):** he heard a beep and saw the "recording" sign again and again, Phone mode jumped back to the loudspeaker at his ear, and after hanging up Chat's message box and bottom bar sat in the middle of the screen. **Causes:** every clip was a new recorder (after each answer, every 5 s of quiet, on mute/unmute), Mute switched the mic off and on, and the Speaker/Phone setting was set again before every answer: each time iOS re-sets the page's audio (the beep and sign) and can fall back to the loudspeaker. The layout: tapping Talk with the keyboard up left the message box focused, so the keyboard closed under the call screen and iPhone kept the page sized for it. **Now:** one microphone and one audio setting for the whole call (set in the Talk/Call tap; changed only when you tap Speaker/Phone or End); the words are taken from the open mic as a WAV clip (with half a second before you started talking, so the first word is kept); Mute ignores the mic instead of switching it off; **Phone plays Ada at about a third of the volume** (a safety net: if iOS ever does use the loudspeaker it is not loud; use the side buttons to turn the earpiece up); Speaker stays full volume. If iPhone has not let sound start, the screen says **"Tap the screen to hear Ada"** and one tap plays the answer. Talk closes the keyboard first, and on close the page goes back to where it was. Server: `/hq/api/voice/turn` also takes `audio/wav`.
  - **Testing note (Alex, iPhone, no headphones; please test again after this deploy):** 1) Chat → tap the message box (keyboard up) → **Talk**: the keyboard closes. 2) Tap **Phone** before you ask, hold the phone to your ear for 3-4 answers: Ada stays in the earpiece every time (quieter than before is expected), no beep and the recording sign does not flash between answers. 3) Tap **Speaker** mid-answer: loud again; **Mute** for a few seconds then **Unmute**: no beep, she hears you again. 4) The first answer plays without extra taps (if it says "Tap the screen to hear Ada", tap once and tell me). 5) **End**: Chat's message box sits just above the bottom bar, the bar at the very bottom, no empty band. 6) Start again: your last pick (Speaker/Phone) is still selected. If Phone still jumps to the loudspeaker, tell me at which moment (first answer, after you talk, after Mute).
  - **If it does not switch, tell Riley:** your iOS version (Settings → General → About), Safari or the Home Screen app, which step failed (Phone stays loud / Speaker stays in the earpiece / she stops hearing you after a tap), and whether it switched only on the next answer. The likely next fix for "Phone stays loud" is opening the mic without echo cancellation in Phone mode (WebKit bug reports say iOS then uses the earpiece).
- **Call Ada** (round 6): on **Today**, the light-green **Call Ada** button (phone icon, next to Ask Ada; also on the phone) starts a voice talk with Ada straight away, in her latest chat. With voice off on the server it says so and how to switch it on, instead of opening the call.
  - **Fix (Alex, iPhone 2026-11-29: "the first time it just closes out instantly, and then I have to click Call again"):** **Cause:** the call screen lived inside the Call button, and on a first visit Today's data was still loading; when it arrived, Today swapped its loading layout for the full one, React re-made the page header (and the Call button in it), and the call went with it. The second tap worked because Today was loaded by then. It was not the microphone prompt. **Now:** a call belongs to one call host in the app (`VoiceHost` in `hq/web/src/App.tsx`, outside the pages): nothing a page does (loading, re-rendering, going to another page) ends a call; only **End**, **✕** or Escape do. Today keeps its header in place while loading. While iPhone asks for the microphone the call simply waits (the prompt blurs / hides the page; that never ends it); a first mic error that is not a refusal is tried once more; if you tap **Don't Allow**, the call screen stays and says how to allow the mic (Settings → Apps → Safari → Microphone), with **Close**. Browser check: `hq/web/scripts/voice-call-check.mjs` (iPhone 13, Today slow to load, the mic prompt up for 3 s with blur / hidden events, then allowed or denied; it fails on the old build and passes now).
- **The agent greets you first** (Alex, 2026-11-29: *"have them greet me: good morning / good afternoon / good evening, Alexander, what can I do to help, or variations of that, not exactly the same every time, like a natural human conversation"*). The moment a call opens (Talk or Call Ada), the agent says one short line before you say anything, for example:
  - Ada, morning: "Good morning, Alexander. Want a quick rundown of the day?" / "Hey, good morning, Alexander! How can I help?"
  - Atlas, afternoon: "Good afternoon, Alexander. Want a quick read on the campaigns?" / "Afternoon, Alexander. What's on your mind?"
  - Riley, evening: "Good evening, Alexander. Anything broken I should look at?" / "Hey, good evening, Alexander. Still at it? What can I help with?"
  - Josh calling Echo: "Good morning, Josh. Want a quick look at the replies?"
  - **How it picks:** New York time (morning before 12:00, afternoon before 17:00, evening after); "Alexander" for Alex, every member's own first name; 13 phrasings per agent and time of day (10 shared, 1 for the time of day, 2 in the agent's own words); never one of the last 3 that agent said to you (kept per person and agent in `hq_voice_greetings`). No model call. Spoken in the agent's own voice with its speaking instructions (plus "picking up a call: friendly, short").
  - **Saved in the chat** as the agent's message (in its latest chat for Call Ada, or the chat you had open for Talk; a new chat if there is none). The agent's real answers do not see it (a chat sent to the model always starts with your words).
  - **Once per call:** the browser makes an id per call and the server greets an id once, so a reconnect in the same call is not greeted again. Talking over the greeting stops it like any answer; if you start talking before it plays, it is not played.
  - **Fast:** when a Talk / Call button shows, HQ asks the server to pick the next greeting and make its sound ahead (kept in memory, the last 48); so a call normally plays the greeting about **0.2 s** after the tap (browser check: 170 ms with a fake server), and on the very first call right after you allow the mic. A greeting not made ahead is spoken as text to speech makes it (about 0.5-1 s). Cost: one short read-aloud (~60 characters, well under a cent) per greeting, counted like a read-aloud; past the read-aloud limit the greeting shows and is saved but is not spoken. The server logs `voice greeting timing` (numbers only).
  - **What Alex should test (iPhone):** 1) First visit of the day: open HQ, tap **Call Ada** right away (before Today has loaded): the call stays open, iPhone may ask for the mic (Allow), and Ada greets you by name for the time of day. 2) End and call again: a different greeting, starting at once. 3) Call Atlas, Riley, Cole from their chats (Talk): each greets in its own voice, sometimes with its own line. 4) Tap **Don't Allow** once (then re-allow in Settings): the call screen says how to allow the mic instead of closing.
  - Code: `engine/src/hq/voiceGreeting.ts` (`timeOfDay`, `greetingName`, `greetingPool`, `pickGreeting`, `prepareGreeting`, `greetCall`), route `POST /hq/api/voice/greet` (`{agent, callId, threadId?, latest?}` → NDJSON `{greet, threadId, messageId}`, then `{part: 0, audio}` PCM lines, `{part: 0, end}`, `{audioEnd}`; a call greeted already → `{greet: null, again: true}`; `{agent, prepare: true}` → `{prepared}`), web `voiceSession.ts` (asked with the mic, played once the mic is open, the first turn waits for its chat) and `VoiceMode.tsx` (`openCall` / `VoiceHost`, `prepareGreeting`). Tests: `engine/test/hqVoiceGreeting.test.ts`.
- **Each agent has its own voice** (round 6), picked to fit its persona and avatar; the same agent always speaks with the same voice. One map in `engine/src/hq/voice.ts` (`AGENT_VOICES`):

| Agent | Voice | Why |
|---|---|---|
| Ada | marin | woman, COO: warm, clear, composed; OpenAI's most natural voice, for the agent you hear most (was coral; old `tts-1` model: coral) |
| Atlas | ash | man (curly hair, hoodie): steady, grounded |
| Scribe | ballad | man, the writer: warm, expressive (was fable, which sounded read-out; `tts-1`: fable) |
| Scout | nova | woman (sunglasses, bow): bright, quick |
| Echo | verse | man, the inbox: friendly, easy, lively (was echo; `tts-1`: echo) |
| Riley | sage | woman (glasses), systems: calm, precise |
| Cole | cedar | man (shirt and tie), sales closer: deep, confident, natural (was onyx; `tts-1`: onyx) |
| Ledger | shimmer | woman (bob, blazer), money: clear, measured |
| Sienna | coral | woman (ponytail), content: lively, warm (was marin, now Ada's) |

  Why these (2026-11-28 evening, "it sounds very AI"): OpenAI has four newer men's voices (ash, ballad, verse, cedar), one per man; for five women it has three newer ones (marin, coral, sage), so Scout and Ledger keep nova and shimmer, which sound natural enough with the speaking instructions.
  To change one: edit that line in `AGENT_VOICES` and deploy, or, without a deploy, set `OPENAI_TTS_VOICES=Cole:verse` on the server (it wins for that agent). Voices OpenAI offers: alloy, ash, ballad, coral, echo, fable, nova, onyx, sage, shimmer, verse, marin, cedar (the last four need a `gpt-4o` TTS model, the default).

**Switch it on (Alex, once).** `OPENAI_API_KEY` is already on the server (lead-list profiles); voice uses it.
```
ssh -o ServerAliveInterval=30 root@178.156.132.86
cd /opt/dulcy-os/engine/deploy
cp .env .env.bak-$(date +%F-%H%M) && chmod 600 .env.bak-*
grep -c '^OPENAI_API_KEY=.' .env     # expect 1 (counts, shows no value)
sed -i '/^VOICE=/d' .env && echo 'VOICE=on' >> .env
bash /opt/dulcy-os/engine/deploy/deploy.sh
```
Optional settings: `OPENAI_STT_MODEL` (default `gpt-4o-mini-transcribe`; `whisper-1` also works), `OPENAI_TTS_MODEL` (default `gpt-4o-mini-tts`), `OPENAI_TTS_VOICE` (default `coral`: only for a speaker that is not one of the 9 agents), `OPENAI_TTS_VOICES=Cole:verse` (overrides the built-in voice for that agent).

**Cost (estimate, from OpenAI's and Anthropic's public prices; check the bills):**
| Part | Price used | Per minute of talking |
|---|---|---|
| Your words → text (`gpt-4o-mini-transcribe`) | ~$0.003 per audio minute (`whisper-1` ~$0.006) | ~$0.002 (a clip also holds up to ~5 s of quiet before you start) |
| Answer read aloud (`gpt-4o-mini-tts`) | ~$0.015 per minute of speech | ~$0.008 |
| The agent's answer (Claude Opus 5.5, the same call as a typed chat answer) | $4 / $20 per 1M tokens in / out, $0.20 cached | ~$0.06-0.30 (about 3 answers a minute at ~$0.02-0.10 each: skill + RULES mostly cached, up to 4 look-ups, short answers) |
- So the voice part adds about **$0.01 a minute**; almost all the cost is the agent's answers, as in typed chat. A 10-minute talk ≈ **$1-3**. The hourly limit (60 turns) caps it.

**How it works (for Riley):** `engine/src/hq/voice.ts` (checks, limits, `runTurn`, `speakMessage`; streaming: `SentenceChunker` cuts the streamed answer into sentences, `speakable()` cleans a piece for speech, `SpeechQueue` speaks the pieces in order with one piece made ahead and stops on cancel; `voiceStyle()` is the speaking instructions, `AGENT_VOICES` the voices), `engine/src/providers/openai.ts` (`transcribe`, `speech` = one mp3, `speechStream` = raw PCM 24 kHz 16-bit mono as it arrives), `engine/src/providers/claude.ts` (`chatTurn` with `onText` = the same request, streamed), the voice flag in `engine/src/hq/chat.ts` (`VOICE_GUIDE`, added to the agent's instructions only for voice turns; `chatTurn(…, live)` hands over the text as it is written and the end of each model call). Routes: `GET /hq/api/voice/status`; `POST /hq/api/voice/turn` (`{agent, threadId?, audio: base64, mime, seconds, speak?: 'stream', ttfa?}`; answers as NDJSON lines: `{heard}`, then with `speak: 'stream'` the answer as `{text}` pieces and its sound as `{part, audio: base64 PCM}` … `{part, end}` (or `{part, failed}` + one `{speakError}`), `{done, threadId, reply, speak}` when the answer is saved and `{audioEnd, parts, rate}` after the last sound; without it `{heard}` then `{done}` as before; or `{error}`). If the browser hangs up (barge-in, End) the server stops the speech requests and starts no more; the agent's answer still finishes and is saved in the chat. `POST /hq/api/voice/speak` (`{messageId}` of an agent answer in a chat you may read → one mp3; also the fallback for an older server). `POST /hq/api/voice/greet` (the call greeting: see "The agent greets you first" above). Owner and members only (clients get 403), same-site JSON writes, "view as" read only. Table `hq_voice_uses` (counts only; a streamed turn counts one read-aloud with the characters spoken). Web: `hq/web/src/pages/VoiceMode.tsx` (screen, Talk button, the answer appearing as it is written) and `voiceSession.ts` (one mic per call, voice-activity check (0.8 s of quiet ends a turn), WAV clips taken from the open mic, the streamed answer read line by line, `PcmPlayer` plays the pieces back to back on the audio clock through the level meter and the Phone/Speaker volume; barge-in stops it and cancels the request). Tests: `engine/test/hqVoice.test.ts` (fake OpenAI fetch), `engine/test/hqVoiceStream.test.ts` (chunker, queue order and cancel, the streamed route with a fake streaming model and fake streamed speech, hang-up stops the speech), browser check `hq/web/scripts/voice-stream-check.mjs` (fake mic and fake streamed answer: pieces play in order with no gaps, barge-in stops the sound and cancels the rest).

**Next: phone calls (not built).** Calling a real number to reach the agents would need: a phone number (Twilio, or ElevenLabs Agents on a Twilio number); a public WebSocket on the engine for the call's audio (Twilio Media Streams) behind Traefik; real-time speech both ways (OpenAI Realtime or ElevenLabs, with the agent's answer still coming from HQ's chat path through a webhook, so the rules and read-only tools stay the same); who may call (an allow-list of Alex's and Josh's numbers plus a PIN) and how to pick the agent ("Ada" by default, "Atlas please"); a per-call and per-day minute cap; recording off. Prices: UNKNOWN until checked on Twilio's and ElevenLabs' pricing pages (number per month + per minute, on top of the speech and Claude costs above).

### Urgent phone calls (2026-11-29)
Alex: *"Is it possible for the agent to call me when there is something urgent, like 'hey, this client said they're ready to sign and want to be onboarded'? I already have a Twilio number."* Yes: for something urgent the agent **phones your mobile** from the Dulcy Twilio number and says it in its own voice, then **texts you the HQ link**. The HQ in-app call (Talk / Call Ada) is unchanged; this is an addition.

**What a call sounds like** (about 10 seconds; since 2026-11-30 the agent then asks "Anything you want to know?" and you can talk back, see "Talk back on urgent calls"):
> "Hey Alexander, it's Echo. Jane Doe at Acme, from the Acme Dental campaign, says they're ready to sign and want to get started. My reply is waiting for your approval, and they need the contract and onboarding next. I've put the details in HQ."

The text right after: `Echo: Jane Doe at Acme, from the Acme Dental campaign, says they're ready to sign and want to get started — https://hq.dulcy.io/#/thread/rec…` (tap = that conversation in HQ).

**What calls you** (each can be switched off; all on by default):
| Type | Agent | When |
|---|---|---|
| Ready to sign | Echo | A prospect or client reply that says they're ready to sign, start or be onboarded, or asks for the contract / agreement / invoice. **Conservative:** Echo must flag it, the prospect's own words (not our quoted email) must use buying words, and any "not yet", "not ready", stop or unsubscribe means no call. Interest, a call request or a price question never call. |
| Meeting booked for today | Echo | A meeting booked for later today (Echo booked it, or an Emails row got Meeting Booked At with today's call date). |
| Campaign paused or launch refused | Atlas | The bounce check auto-paused a campaign (over 4%), or the launch checks refused a launch. |
| System down | Riley | The engine queue is stuck (jobs waiting 15+ minutes, nothing running or finishing), or a core job (sending replies, Echo's drafts, the reply check, the bounce check, booking) failed 3+ times in an hour with no success. Also a Riley report of kind `system_down`. |

**Safety:**
- **Only your number.** The engine calls and texts exactly one number: `URGENT_CALL_TO` on the server. The Twilio code refuses any other number before anything is sent; it never calls or texts a prospect or a client. (The AI caller rule stays: no automatic calls to prospects.)
- **Once per thing, no spam:** each item calls once, ever. At most **3 calls an hour and 10 a day**; past that you get the text only. No retries: if you miss the call, the text still comes and the item stays in HQ (Notifications → Last urgent calls, and the phone notification).
- **Quiet hours 22:00–07:00 New York** (change them on the screen): no call and no text, only the phone notification (push). At 07:00 it calls if it is still not handled (a reply was sent on that thread, the meeting time passed, or you pressed **Handled**). **System down** calls in quiet hours too.
- **Secrets:** the Twilio values and both phone numbers live only in the server `.env`. They are never logged, never stored in the database, never shown in HQ or an API answer, never committed. Twilio's error messages are scrubbed of numbers before they are kept.
- **The audio:** the message is made with OpenAI text to speech in the agent's own voice (the same voices as HQ voice, with "calling Alexander" speaking instructions), kept for 15 minutes behind a signed link that only works until it expires (`https://engine.dulcy.io/twilio/audio/<random>.mp3?e=…&s=…`), and played by Twilio. If the audio cannot be made, Twilio reads the same words in its own voice.
- **Answered / no answer:** Twilio reports each call back to `https://engine.dulcy.io/twilio/status`, checked with Twilio's signature (made with your auth token); a request without a valid signature is refused. If no report comes within 3 minutes the engine reads the call from Twilio once. "Answered" includes voicemail picking up.
- **Off** unless `URGENT_CALLS=on` and every value below is set and valid (the screen says which name is missing, never a value).

**In HQ (owner only):** Notifications → **Urgent phone calls**: on/off, which types call, quiet hours, **Test call**, and the last 10 urgent calls (time, type, Answered / No answer / Failed / Waiting (quiet hours) / Text only (limit), with a **Handled** button on a waiting one). Josh never sees it.

**Set it up (Alex, once, about 5 minutes).** You need: your Twilio Account SID (starts with AC) and Auth Token (Twilio Console → Account → API keys & tokens), your Twilio number and your mobile, both like `+15551234567`. Each `read -s` asks for one value and does not show what you type.
```
ssh -o ServerAliveInterval=30 root@178.156.132.86
cd /opt/dulcy-os/engine/deploy
cp .env .env.bak-$(date +%F-%H%M) && chmod 600 .env.bak-*
sed -i '/^URGENT_CALLS=/d;/^TWILIO_ACCOUNT_SID=/d;/^TWILIO_AUTH_TOKEN=/d;/^TWILIO_FROM=/d;/^URGENT_CALL_TO=/d' .env
read -s -p 'Twilio Account SID (AC...): ' V && echo && printf 'TWILIO_ACCOUNT_SID=%s\n' "$V" >> .env; unset V
read -s -p 'Twilio Auth Token: ' V && echo && printf 'TWILIO_AUTH_TOKEN=%s\n' "$V" >> .env; unset V
read -s -p 'Twilio number (+1...): ' V && echo && printf 'TWILIO_FROM=%s\n' "$V" >> .env; unset V
read -s -p 'Your mobile (+1...): ' V && echo && printf 'URGENT_CALL_TO=%s\n' "$V" >> .env; unset V
echo 'URGENT_CALLS=on' >> .env
grep -c '^TWILIO_ACCOUNT_SID=AC' .env                                        # expect 1 (a count, no value shown)
grep -cE '^(TWILIO_FROM|URGENT_CALL_TO)=\+[1-9][0-9]{7,14}$' .env              # expect 2
grep -c '^OPENAI_API_KEY=.' .env                                              # expect 1 (the agent's voice)
cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh
```
Then in HQ: **Notifications → Urgent phone calls → Test call**. Your phone rings within seconds and Ada says "This is a test call from Ada." (no text for a test). The list below shows it, then **Answered** once you hang up.
- **If the call does not come:** the list says **Failed** with Twilio's reason (no number in it). A Twilio **trial** account can only call numbers verified in the Twilio console and adds its own trial message first.
- **If the text does not come:** texting a US mobile from a US number needs Twilio's **A2P 10DLC** registration (or a verified toll-free number). Twilio Console → Monitor → Logs → Messaging shows why. The calls work without it.
- Optional: an API key instead of the auth token (`TWILIO_API_KEY_SID` starting with SK + `TWILIO_API_KEY_SECRET`). Twilio signs its status reports with the auth token, so with an API key only the engine reads each call's result from Twilio instead.
- **Cost:** Twilio's per-minute call and per-text prices: UNKNOWN until checked on your Twilio pricing page (a call is about 10-15 seconds; at most 10 calls and 20 texts a day). The voice is one short OpenAI text to speech per call (about 200 characters, well under a cent).

**How it works (for Riley):** `engine/src/hq/urgentQueue.ts` (types, `urgentState`, `queueUrgent`, Echo's conservative `readyToSign`), `engine/src/hq/urgentCalls.ts` (Twilio REST through fetch with the only-Alex guard `isAlexNumber`, quiet hours, limits, the detectors, `urgentTick` every minute from `startUrgentLoop` in `main.ts`, the signed audio link, the Twilio signature check, the HQ routes). Echo flags `ready_to_sign` in its draft (`engine/src/agents/sean.ts`, `DraftSchema`); `calendar.book` now also returns the meeting's `start` and `who`. Routes: `GET /hq/api/urgent`, `PUT /hq/api/urgent/settings` (`{on?, quietStart?, quietEnd?, types?}`), `POST /hq/api/urgent/test`, `POST /hq/api/urgent/calls/<id>/handled` (owner only); on the engine host only: `GET /twilio/audio/<id>.mp3?e=&s=`, `POST /twilio/status`, `POST /twilio/talk/<id>[/wait]` (talk back, 2026-11-30). Tables: `hq_urgent_calls` (one row per item; no phone number), `hq_urgent_settings`, `hq_urgent_audio` (deleted after 15 minutes). The phone notification uses the push's own keys (`report:<id>`, `booked:<rec>`), so a thing is pushed once. Web: `UrgentCalls` in `hq/web/src/notifications.tsx`. Tests: `engine/test/hqUrgentCalls.test.ts` (fake Twilio fetch and fake text to speech: only `URGENT_CALL_TO`, dedupe, limits, quiet hours, owner-only test call, link expiry, webhook signature) and the Echo case in `engine/test/booking.test.ts`.

### Talk back on urgent calls (Alex, 2026-11-30)
Alex: *"When the agent calls and texts me… that was really cool. Is there a way I can talk to it? It just sounds like a pre-recorded message — I can't talk to Atlas, can I?"* Now you can. After the message (the 3-second pause and the message said twice stay as they were) the agent asks **"Anything you want to know? Just ask, or say bye."** and listens. Ask out loud; it answers in its own voice in 2–3 short sentences and listens again ("Anything else?"). You can cut in while it is still talking.

**Who answers:** the agent that called: Atlas for a paused campaign or a refused launch, Riley for system down, Echo for ready to sign or a meeting today, Ada for the test call. It knows what it called about and looks things up with the same **read-only** tools as HQ Chat (campaigns, replies, tasks, reports, jobs, decisions).

**Example:**
> Atlas: "…A campaign was auto-paused for bounces over 4 percent: Twenty West Media, campaign 607, at 5.1 percent. It needs a look before it goes back on. I've put the details in HQ. Anything you want to know?"
> You: "How many emails had it sent?" — Atlas: "It had sent <the number from Airtable>, and <the number> bounced. Anything else?"
> You: "Resume it." — Atlas: "I can't do that from a call. It's in HQ as a To-do for your tap. Anything else?"
> You: "No, bye." — Atlas: "Okay, it's all in HQ. Bye for now."

**Rules:**
- **The phone only answers.** Nothing is sent, paused, resumed, launched, approved, changed or deleted by voice. If you ask for an action ("resume it", "pause 643", "go ahead and send it"), a **To-do** "From your call: …" appears in HQ (Needs you, high, with an Open button to the alert's page) for your own tap, and the agent says so. The agent has no tool that acts on the phone.
- **It ends** when you say bye (or "no", "that's all", "thanks"), hang up, after **6 questions** or **5 minutes** from the first question (Twilio also cuts any call at 10 minutes). Silence for about 6 seconds after "Anything else?" = "bye for now" and it hangs up.
- **Speed:** each answer has a 12-second budget. Slower, the agent says "Give me a second." and comes back with the answer (twice at most); still not ready, it says the answer will be in your HQ chat and listens for the next question.
- **Saved:** the whole call is one HQ chat with that agent, **"Phone call Mon, Nov 30, 2:14 PM"**: the alert first, then each question and answer (and your bye). You can carry on typing in it later. The text message after the call is unchanged.
- **Safety:** only calls to `URGENT_CALL_TO` can talk back; every request from Twilio must carry Twilio's signature (made with your auth token), the right account, the call's own id and your number; the conversation link is signed and stops working when the call ends (10 minutes at most). Quiet hours, limits (3 calls an hour, 10 a day) and the one-number rule are unchanged.

**Switch:** on by default once urgent calls work and chat is on. Needs `TWILIO_AUTH_TOKEN` (an API key alone cannot check Twilio's signature: then the call stays one-way) and `ANTHROPIC_API_KEY`. `URGENT_TALK=off` in the server .env makes calls one-way again. **Nothing to change in the Twilio console:** the call's instructions are sent with each call and point at `https://engine.dulcy.io/twilio/talk/…` (the same engine host that already gets the status reports). Twilio's speech recognition in `<Gather>` needs no setting; if a call says "an application error has occurred" after your question, Twilio Console → Monitor → Logs → Errors shows why.

**Cost per call (estimate; check your Twilio and OpenAI pricing pages):** a typical talk-back call (3 questions, about 3 minutes): Twilio voice about $0.014 a minute (~$0.04) + Twilio speech recognition about $0.02 per question (~$0.06) + the agent's voice (OpenAI text to speech, ~$0.02) + the agent's answers (Claude, `CLAUDE_MODEL`, default Opus 5.5: about $0.01–0.03 per question while its instructions are cached, up to ~$0.25 for the first question when they are not) = **about $0.15–0.45 a call**. The most one call can cost (6 questions, 10-minute cap): under $1. A call you just listen to costs what it did before plus three short phrases of text to speech (well under a cent).

**How it works (for Riley):** `engine/src/hq/urgentTalk.ts`. `placeCall` (urgentCalls.ts) asks `talkSetup` for the fixed phrases (ask / bye / "Give me a second", in the agent's voice, signed 15-minute audio links) and the first `<Gather input="speech">` action `POST /twilio/talk/<id>?e=&s=&n=1`; `handleTwilio` hands `/twilio/talk/…` to `handleTalk`. Each turn: Twilio signature + AccountSid, `talkLinkOk` (HMAC of id and expiry, 10 minutes), `To` = `URGENT_CALL_TO`, `CallSid` = the row's, call not finished; bye → end; else claim turn n (`talk_turns`), make the chat "Phone call <date>" on the first question (`talk_thread`, the alert as the agent's first message, already read, no push), `phoneAction` → `addAsk` To-do, then `chatTurn(…, {phone})` (chat.ts: the phone guide in the instructions, only the read-only tools, 2 rounds), the agent's own "TODO:" line → To-do too, `spokenText` → text to speech → `<Gather><Play answer/></Gather>` for turn n+1. Slow: `<Redirect>` to `/twilio/talk/<id>/wait?…&w=1` (in-memory pending turn). New columns on `hq_urgent_calls`: `talk_clips`, `talk_thread`, `talk_turns`, `talk_started_at`, `talk_ended_at`; `GET /hq/api/urgent` shows `talkTurns` and `talkThread` per call. Tests: `engine/test/hqUrgentTalk.test.ts`.

### Deploy needed (2026-11-29)
Alex didn't know when code was merged and waiting to deploy (Riley told him only by Slack DM). Now HQ says it.

**What you see (owner only; Josh never sees it):**
- **To-do:** one item **"Deploy needed: 5 changes waiting"**. It shows who made what (from the merged branch names: `claude/riley-*` = Riley, `claude/sienna-*` = Sienna, any other `claude/*` = Claude, anything else = Other), for example "Riley: 3 fixes merged · Claude: 2 changes", then up to 8 PR titles (newest first, each links to its PR on GitHub), the command, **Copy command** and **See on GitHub**.
- **Today:** a small banner at the top: "Deploy needed: 5 changes waiting", with **Details** and **Copy command**. Phone and desktop.
- **Phone:** one push per waiting batch ("Deploy needed: 5 changes waiting"). More merges on the same waiting batch update the item but do not push again; the same main commit is never pushed twice. After a deploy, the next batch pushes once.
- **It goes away by itself** after a deploy: the new engine runs the new commit, so the item disappears at once and the next look finds main caught up. Open pages update without a refresh.

**What to do when it shows:** copy the command and run it on the server:
```
ssh -o ServerAliveInterval=30 root@178.156.132.86
cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh
```

**Set it up (Alex, once, about 3 minutes).**
1. On GitHub: Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token. Name "Dulcy engine deploy check", Resource owner **scale-collab**, Repository access **Only select repositories → scale-collab/dulcy-os**, Permissions → Repository → **Contents: Read-only** (GitHub adds Metadata: Read-only by itself). Nothing else. Copy the token.
2. On the server (the token is typed with hidden input, never shown):
```
cd /opt/dulcy-os/engine/deploy && cp .env .env.bak-$(date +%F-%H%M) && chmod 600 .env.bak-*
sed -i '/^GITHUB_TOKEN=/d' .env && read -s -p 'GitHub token: ' V && echo && printf 'GITHUB_TOKEN=%s\n' "$V" >> .env; unset V
grep -c '^GITHUB_TOKEN=.' .env   # expect 1
cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh
```
3. Check: `curl -s http://127.0.0.1:8090/health` shows `"commit":"<7 letters>"`. When something is merged and not deployed, To-do shows the item within 3 minutes.

**Safety and limits:**
- The token is read only and only for this repo. It is only ever sent to GitHub in the request header: never logged, never stored in the database, never shown in HQ or an API answer.
- **Never a false alarm:** no running commit known (the engine was started without `deploy.sh`) = nothing shown. No token = the feature is off (said once in the log). GitHub refuses the token (401/403) = one Riley-style line in the engine log ("Deploy needed: GitHub refused the token" with the fix), nothing shown, and GitHub is left alone for an hour. A rate limit = wait until GitHub's reset (the item stays as it was).
- GitHub is asked every 3 minutes, and when you open To-do or Today (at most once a minute). About 20-80 calls an hour; GitHub allows 5,000 an hour for a token. No cost.

**How it works (for Riley):** `engine/deploy/deploy.sh` exports `ENGINE_COMMIT=$(git -C ../.. rev-parse HEAD)` after `git pull`; `docker-compose.yml` passes it in (`ENGINE_COMMIT: ${ENGINE_COMMIT:-}`). `engine/src/hq/deployNeeded.ts`: `checkDeploy` calls `GET https://api.github.com/repos/<GITHUB_REPO>/compare/<ENGINE_COMMIT>...main` (default repo `scale-collab/dulcy-os`), uses `ahead_by` and the commits' first-parent line (merge commits = merged PRs, other commits = direct pushes; a PR's own commits are not counted twice), stores the batch in `hq_deploy_state` (one row), pushes once per batch (dedupe `deploy:<main sha>`, push type "agent" from Riley, through the normal push limits), and publishes `needs` + `today` (owner only) when it changes. `startDeployWatch` (every 3 minutes, `main.ts`). The To-do item is kind `deploy` in `needs.ts`; Today's `deploy` field feeds the banner (`hq/web/src/deploy.tsx`). Route `GET /hq/api/deploy` (owner only; members get 403). `/health` adds `commit` (short). Env: `GITHUB_TOKEN`, `GITHUB_REPO` (optional), `ENGINE_COMMIT` (set by deploy.sh only). Tests: `engine/test/deployNeeded.test.ts` (fake GitHub fetch).

### Agents start instantly (2026-11-28)
Alex: "I don't want any agents to run on schedules; it should be like an instant webhook." Riley and Sienna's editor are Claude Code **routines**. The engine now starts a routine **the moment that agent has work**, through the routine's API trigger, instead of waiting for a timer.

**What starts whom:**
| Agent | Starts when | What the routine is told |
|---|---|---|
| Riley | a Riley Decision is approved (✅ in Slack or HQ on "Apply Riley Fix"; after the engine marks the issue Approved/Applied) | "Alex approved: <title> (System Issue rec…). Do step 1 for this issue now" |
| Riley | a "Manual (Alex)" card (Action None) is approved | "Alex approved: <title> (Decision rec…)" + the fix, step 1 |
| Riley | the engine's check opens a **new** System Issue (repeats don't count) | "New System Issue: <title> (rec…). Do step 3 (diagnose)" |
| Riley | **Have Riley fix it** in HQ makes a new task | "Alex asked in HQ (Fix it): <title> (HQ task #…)" + the details |
| Sienna | **Ask Sienna now** / a Sienna Fix it task in HQ | "Alex asked in HQ (Fix it): <title>" + the details |
| Sienna | **Request changes** on a final clip or the full video | "Alex requested changes: Clip changes: <name>" + Alex's note + the HQ link |

The text arrives inside a `<routine-fire-payload>` block; both runbooks (`agents/riley-session.md`, `agents/sienna-editor.md`) say "handle those items first, then the rest of the runbook". Approval rules are unchanged: a start only means the agent looks now.

**Safety built in:**
- **One start per 2 minutes per agent.** Things that happen inside that window wait and go out together as **one** start when it ends (the queue is in the database, so a restart loses nothing). At most **20 starts an hour** per agent (the API allows 30).
- **Never twice:** each start opens a new session and the API has no "same request" key. If the API doesn't answer (timeout, dropped connection) the start is marked "not confirmed" and is **not** sent again. Only clear server errors (5xx, no session made) are retried, 3 times. A "slow down" answer (429) is respected (Retry-After), then one start goes out.
- The token is only in `.env`; it is never logged, stored, shown or returned.
- **Without the settings nothing changes:** the log says once "RILEY_FIRE_URL not set: Riley runs only when started by hand".
- **HQ:** Team → Riley (or Sienna) → **Instant starts**: each start ("Started now", time, the reasons, **Open the session**), and what is waiting for the next one.

**Set it up (Alex, once per agent):**
1. In Claude Code, open the routine (Riley's systems check; Sienna's editor) and add an **API trigger** in its trigger settings. Copy the **fire URL** (`https://api.anthropic.com/v1/claude_code/routines/…/fire`) and the **token** (shown once).
2. In the same routine, **remove its schedule** (the timer). Keep its saved prompt as it is; it already points to the runbook.
3. On the server (the values never show on screen):
   ```
   ssh -o ServerAliveInterval=30 root@178.156.132.86
   cd /opt/dulcy-os/engine/deploy
   cp .env .env.bak-$(date +%F-%H%M) && chmod 600 .env.bak-*
   read -r -s -p "Riley fire URL: " FURL; echo
   read -r -s -p "Riley fire token: " FTOK; echo
   sed -i '/^RILEY_FIRE_URL=/d;/^RILEY_FIRE_TOKEN=/d' .env
   printf 'RILEY_FIRE_URL=%s\nRILEY_FIRE_TOKEN=%s\n' "$FURL" "$FTOK" >> .env
   unset FURL FTOK
   read -r -s -p "Sienna fire URL: " FURL; echo
   read -r -s -p "Sienna fire token: " FTOK; echo
   sed -i '/^SIENNA_FIRE_URL=/d;/^SIENNA_FIRE_TOKEN=/d' .env
   printf 'SIENNA_FIRE_URL=%s\nSIENNA_FIRE_TOKEN=%s\n' "$FURL" "$FTOK" >> .env
   unset FURL FTOK
   grep -c '_FIRE_' .env        # expect 4 (counts the lines, shows no values)
   ```
4. **Deploy** (after this branch is merged to main): `cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh`.
5. **Check:** press **Have Riley fix it** on any suggestion in HQ (or approve a Riley card). Team → Riley → Instant starts shows "Started now" with **Open the session** within seconds. If it says "token was refused", do step 3 again with a fresh token.

**Another agent later:** give its routine an API trigger and add `<AGENT>_FIRE_URL` + `<AGENT>_FIRE_TOKEN` (e.g. `ECHO_FIRE_URL`), then add its hooks in the code (`fireAgent(db, cfg, 'Echo', reason, details)`).

**How it works (for Riley):** `engine/src/agents/fire.ts` (`fireAgent`, `flushAgent`, the 15-second sweep `startAgentFires`, `recentFires` for HQ). Tables `agent_fire_pending` (reasons waiting; `dedupe_key` makes one event one reason, e.g. a card approved in HQ and then seen by the Slack loop), `agent_fires` (each start: status started / not confirmed / waiting / failed, reasons, session link), `agent_fire_state` (last start, 429 wait, in-flight lease). Hooks: `rileyApplyStage` and `rileyCollectStage` (`engine/src/agents/riley.ts`), `fixIt` (`engine/src/hq/fixIt.ts`; HQ passes `how` = fixit / approved / changes), Action-None approvals in `engine/src/decisions/loop.ts`. Config: `agentFire` from `<AGENT>_FIRE_URL/_TOKEN` (https only). Web: `hq/web/src/pages/AgentPage.tsx` (Instant starts). Tests: `engine/test/agentFire.test.ts` (fake fetch). The engine's own checks (riley.collect every 15 minutes, etc.) still run on the engine's clock; only the agents' routines lost their timers.

### Switch HQ on (Alex, once)
1. **DNS:** where dulcy.io's DNS is managed, add an **A record**: name `hq`, value = the server's IP (the same IP as the `engine` record), proxy off / DNS only.
2. **Settings:** in `engine/deploy/.env` on the server, add:
   - `HQ_HOST=hq.dulcy.io`
   - `HQ_SESSION_SECRET=` followed by a long random string. Make one with `openssl rand -base64 48`.
   - Keep `ANTHROPIC_API_KEY` (chat) and `AIRTABLE_API_KEY` (data), as now.
3. **Deploy:** `bash engine/deploy/deploy.sh`. The image build also builds the HQ app (no Node needed on the server). The last lines say "Engine is up." and "HQ is up."
4. **Your login:** `cd engine/deploy && docker compose exec engine node dist/src/cli.js hq-user alex@dulcy.io --role=owner --name=Alex`. It asks for the password twice (12+ characters) and shows nothing as you type. Run it again any time to change the password; that signs you out everywhere.
5. Open **https://hq.dulcy.io** and sign in. Traefik gets the HTTPS certificate by itself; the first load can take a minute after the DNS record exists.

### Switch portal.dulcy.io from Softr to HQ (Alex, once)
1. **Server settings** (`/opt/dulcy-os/engine/deploy/.env`):
   - `PORTAL_HOST=portal.dulcy.io` (the default; add it so it is visible).
   - `PORTAL_MEETING_URL=` only if "Book a call" should not be Dulcy's own booking link (default `https://calendly.com/dulcymedia/outreach-consultation`).
   - Remove `PORTAL_PUBLIC_URL` if you set it for the preview (the default is `https://portal.dulcy.io`).
   - **Email codes (needed for clients to sign up by themselves):** by SMTP from Dulcy's Google Workspace mailbox: `SMTP_USER` + `SMTP_PASS` (an App Password), added with `read -s` as in "Code emails by SMTP" under the client portal, then deploy and run `docker compose exec engine node dist/src/cli.js portal-code-test you@example.com` (prints OK or the exact error). Close (`CLOSE_PORTAL_LEAD_ID=lead_…`, a mailbox connected in Close) is only the fallback when SMTP is not set. Without either, every sign-up is held for you.
2. **Deploy:** `cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh`. The last lines say "Engine is up.", "HQ is up." and "Portal is up." (the engine answers portal.dulcy.io locally even before DNS points at it).
3. **DNS (the switch):** where dulcy.io's DNS is managed, change the `portal` record from Softr's target to the server: an **A record** `portal` → the server's IP (the same as `hq`), proxy off / DNS only. Delete the old `portal` CNAME to Softr in the same step. Traefik gets the HTTPS certificate by itself within a minute or two of the record working.
4. **Google sign-in for clients (optional):** in Google Cloud → Credentials → the "Dulcy HQ" OAuth client, add the redirect URI `https://portal.dulcy.io/hq/api/auth/google/callback`. Clients use their own Google accounts, so the OAuth consent screen must be **External** (scopes: `openid` and `email` only; no Google review is needed for those). With "Internal" only @dulcy.io accounts can use it.
5. **Check:** open https://portal.dulcy.io in a private window, create an account with a client contact's email (or ask one client to), and see it sign in to that client. Then tell clients (text below).
6. **After a week with no problems:** in Softr, cancel the plan (or remove the custom domain), and clear the Password column in Airtable Portal Users. Nothing in HQ needs Softr.

**What to tell clients** (paste as is):
> Our client portal has moved. Go to **portal.dulcy.io** and tap **Create an account** with your work email. Softr passwords don't carry over, so this is a new account. If your email is one we know, you're in straight away; otherwise you'll get a message from us as soon as it's ready.

- **Roll back:** point the `portal` DNS record back at Softr. HQ keeps working at hq.dulcy.io/portal.

### Optional: "Sign in with Google"
1. Go to console.cloud.google.com, pick (or create) a project, then **APIs & Services**.
2. **OAuth consent screen:**
   - choose **Internal** (only @dulcy.io accounts);
   - app name "Dulcy HQ", your email as support contact;
   - scopes: just `openid` and `email`.
3. **Credentials** → **Create credentials** → **OAuth client ID**:
   - type: **Web application**;
   - **Authorized redirect URI:** `https://hq.dulcy.io/hq/api/auth/google/callback`.
4. Put the two values in `.env` as `HQ_GOOGLE_CLIENT_ID` and `HQ_GOOGLE_CLIENT_SECRET`, then deploy again.
5. The Google button appears on the sign-in page. It only lets in emails that already have an HQ login (step 4 above). To make one for Google sign-in only, use `--google-only`.
6. For the client portal on portal.dulcy.io, also add `https://portal.dulcy.io/hq/api/auth/google/callback` and make the consent screen External (see "Switch portal.dulcy.io" above). There, a sign-up links itself to its client the same way as a password sign-up (see "Accounts" under the client portal).

### Money needs Google sign-in (`MONEY_REQUIRES_GOOGLE`, 2026-11-28)
For Plaid's security review: money pages can require a sign-in protected by **Google 2-step verification**. **Off by default**, so nobody is locked out before Google sign-in works.
- **What it locks (owner only):** Finances (Company, Personal / Plaid, expense edits, invoices), the agency numbers, client finance and profit on Clients, Sales (deals, insights, goals, pricing, contracts), and Deliverability's inbox cost and Buy. On Clients the money is left out of the list and each client page.
- **When on:** a session made with email + password gets `403 {"error":"sign in with Google to see money"}` on those routes. HQ shows "Finances need Google sign-in (2-step). Sign out and use Sign in with Google." with a button that signs you out and opens Google. A session made through **Sign in with Google** sees money as before. Members keep their own "only the owner sees money"; everything else in HQ works with a password session.
- **Switch it on, in this order:**
  1. Set up "Sign in with Google" (section above) and check it works: sign out, press **Sign in with Google**, land in HQ.
  2. Make sure 2-step verification is on for that Google account (myaccount.google.com → Security → 2-Step Verification).
  3. In the server `.env`: `MONEY_REQUIRES_GOOGLE=on`, then deploy again.
  4. Sign out and sign in with Google. Sessions made before this change count as password sessions, so one fresh Google sign-in is needed.
- **Switch it off:** remove the line (or `MONEY_REQUIRES_GOOGLE=off`) and deploy again.
- **If Google sign-in is not set up while it is on:** the server logs a warning at startup and keeps money locked for everyone (fail closed); the card says Google sign-in isn't set up.
- **How it works (for Riley):** each session row records how it was made (`hq_sessions.login_method`: `password` or `google`; only the Google callback writes `google`). `engine/src/hq/auth.ts` `moneyLock()`, the route list `isMoneyRoute()` in `engine/src/hq/server.ts`, `/hq/api/me` says `moneyLock: "google" | "google-off"`. Web: `hq/web/src/pages/MoneyGoogle.tsx`. Tests: `engine/test/hqMoneyGoogle.test.ts`.

### Server commands
- `hq-user <email> --role=owner|member [--name=Josh] [--password-stdin] [--google-only]`: create or update a login.
- `portal-code-test <email>`: send one "Dulcy portal: test email" the way portal codes go out (SMTP, else Close); prints OK or the exact error (never the password).
- Settings for the client portal: `PORTAL_HOST` (default `portal.dulcy.io`), `PORTAL_PUBLIC_URL` (where setup links point; default `https://PORTAL_HOST`), `PORTAL_MEETING_URL` (the "Book a call" page), `PORTAL_CONTACT_EMAIL` (the contact line, default `scale@dulcy.io`), `PORTAL_WARM_MIN` (minutes between background reads for an active client, default 3, 0 = off), code emails `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `PORTAL_CODE_SENDER` (Close fallback: `CLOSE_PORTAL_LEAD_ID`).
- Local development: `npm run dev` in `hq/web` serves HQ at `/hq/` and the portal at `/hq/portal.html`.
- `ask add --agent=<name> --title="..." [...]`, `ask list [--all]`, `ask done <id>`: the "Needs you" asks (see tab 3 above).
- `agent-task upsert|done|list`: an agent's own task list (see "Agent task lists" above).
- Local development: `npm run build:hq` in `engine/` builds the app to `hq/web/dist`. Start the engine with `HQ_WEB_DIR=../hq/web/dist`, then open http://localhost:8080/hq/. Or run `npm run dev` in `hq/web`; it sends API calls to the engine on :8080.
