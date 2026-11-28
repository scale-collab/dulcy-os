# HQ Inbox redevelopment, 2026-11-28 (Round 8)

**Alex's brief:** very easy for a VA in the Philippines; enough detail for Alex to read any conversation and know what is going on; the AI reply settings working per client; nothing lost; see Echo's drafts and change them.

**Result:** two ways into the same Inbox. Josh gets **One at a time** (a guided line, biggest first). Alex gets **All conversations** (filters, counts that add up, full detail per thread). Both use the same send path as before. Nothing new sends by itself.

## What the VA (Josh) sees: One at a time

Opens by default for members (`#/inbox`, or `#/inbox/queue`).

1. **Top:** "5 to answer · 1 waiting for Echo's draft", a client dropdown, a progress bar for this session.
2. **One conversation per screen, biggest first:**
   - Wants to talk (interested, meeting request, agreed a time)
   - Has a question
   - Has a concern (price or process)
   - Other (follow-ups, out of office)

   Inside each group, the longest waiting comes first. A draft someone already answered from our inbox goes last.
3. **On each screen, top to bottom:**
   - how many are left, the priority, the client, the follow-up number, "Needs a home", how long it has waited
   - the prospect and company, their email, the inbox it came to and the campaign
   - **the client's rules in one line**, e.g. "Warm · Brief · Every draft waits for a person · Always a person: Cost Objection · Calendar connected", with a link to the settings
   - **What happened / What happens next** in plain English, e.g. "Asked what it costs for 14 buildings; wants a call next week." / "Echo's draft offers Tue, Dec 1, 2:00 PM or Wed, Dec 2, 10:00 AM."
   - their latest message, with "Show the whole conversation"
   - what Echo needs from you, if anything
   - **the reply box** (Echo's draft, editable)
4. **Big buttons:**
   - **Send**
   - **Edit & send**
   - **Skip** (no reply is sent; 6 seconds to Undo)
   - **Later** (moves it to the end of the line)

   On a phone they sit at the bottom, 48 px tall. On a computer the keys are S, E, X, L and W (rewrite), plus Ctrl/⌘+Enter to send while typing.
5. **Ask Echo to rewrite:** tap Shorter, Friendlier, More direct, Offer two times or Answer the question first, or type a change ("offer Tuesday"). The new version lands in the box. Nothing is sent.
6. **Under the line:** "Waiting for Echo's draft": replies with no draft yet, so nothing is hidden.
7. **All caught up** shows only when nothing waits for a person or for Echo, and the read was complete.

## What Alex sees: All conversations

Opens by default for the owner (`#/inbox`, or `#/inbox/<status>[/<client>]`).

- **Filters are dropdowns:**
  - **Status:** Needs reply (Draft ready + No draft yet), Waiting on prospect, Meeting booked, Handed to client, Closed, Unsorted, Everything
  - **Client:** active clients, then "Inactive clients" and "No client"
  - **Date:** today in New York, 7 days, 30 days, any time
  - **Search** by name, company or email
- **Counts that add up:** "Needs reply 6 + Waiting 1 + Booked 1 + Handed 0 + Closed 1 = 9 conversations ✓ all accounted for". Every thread read is in exactly one status, and the per-client counts add up to the total.
- **Unsorted (needs a home):** an amber box when a reply matched no client or has no campaign, with **Show Unsorted**.
- **Each row:** prospect · company, status, priority, client, flags, what happened, what happens next, campaign.
- **The thread page:**
  - the summary on top
  - the conversation (Email 1 / 2 / 3, every reply both ways, New York times, "Sent by AI auto / Josh (VA) / Alex")
  - **Details:** client, our inbox, campaign, prospect, subject, status, lead
  - **AI replier settings that applied:** send mode, Echo's confidence vs the client's minimum, always-review types (and whether this reply's type is one), tone, length, office hours, calendar, why this draft waits, plus **Edit settings**
  - **Draft versions:** each one, who made it, what was asked, "Show what changed"
  - **What happened, step by step:** drafted, put up for approval, rewrite asked, sent, edited, skipped, approvals made in Decisions

## Safety (unchanged or tighter)

- **Sending:** only the existing route: the Emails buttons, or decide() when a Decisions card is linked.
- **Placeholders:** now checked on every Inbox send, with or without a card. They are highlighted in the box, and Send stays off until they are replaced.
- **Rewrite:**
  - it is Echo's own drafting stage with the client's settings, and the new draft always waits for a person
  - dry run until `sean.draft` / `sean.followup` is in `LIVE_STAGES`
  - limits: 5 per thread a day, 30 per person an hour
- **Members:** never see money. "View as member" stays read only.
- **Live updates:** the screen on view never changes under someone typing. A new Echo version waits behind "Use Echo's new version / Keep mine".

## For Alex to decide

1. **Rewrite limits** (5 per thread a day, 30 per person an hour) and whether Josh may use rewrite at all. Each rewrite is one Claude call.
2. **"No draft yet" window:** 14 days, the same as Echo's own drafting window. Older unanswered replies are not listed.
3. **Unsorted includes "no campaign".** If many real replies have no campaign (manual "interested" marks), this bucket may be noisy. Say if it should be "no client" only.
4. **Rewrite stays dry run** until `sean.draft` (and `sean.followup`) are live.

## Alex's answers (2026-11-28) and what changed
1. **Categories like Airtable:** All conversations is filtered by Meeting requested, Interested, New replies, Follow-ups, Won, Lost (+ Unsorted, Everything); each conversation in exactly one; "No draft yet" is a flag and a filter inside them. Details: `engine/GUIDE.md` → HQ Inbox → "Categories like Airtable".
2. **Unsorted = no client only.** No campaign with a known client is a normal category. Untracked replies to a known client are New replies (after the existing filter).
3. **Echo catch-up:** every run and at least hourly, all replies of the last 14 days with no draft; 3 failed runs → "Echo couldn't draft: <reason>" + Activity Log + Riley. `engine/GUIDE.md` → Echo → "Catch-up".
4. **Rewrite limits confirmed:** 5 per conversation per day, 30 per person per hour; Josh may rewrite.

## Screenshots (fake data)

Folder: `/tmp/claude-0/-home-user/db7020bc-dbef-5a56-b01f-97e50047dc04/scratchpad/inbox-shots/`. Each one comes at 1440 px (`desktop-…`) and 390 px (`phone-…`):

- `va-queue` (+ `-screen` = what fits on one screen): Josh's line, first conversation
- `va-queue-edited`: an edited reply with "See changes" and hints
- `va-queue-conversation`: the whole conversation opened
- `va-placeholder` (+ `-screen`): a draft with a placeholder highlighted; Send is off
- `va-caught-up`: All caught up
- `full-needs`, `full-all`, `full-unsorted`: Alex's list, the counts line, the Unsorted box
- `thread`: full detail with settings, draft versions (rewrite diff open) and the step-by-step trail
- `thread-objection`: a cost objection whose type always needs a person, with a placeholder

All 20 screens: no sideways scroll at 390 px.
