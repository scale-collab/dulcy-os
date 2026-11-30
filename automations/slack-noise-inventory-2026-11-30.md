# Slack noise inventory (2026-11-30)

Alex (2026-11-30): "I'm getting at least 100+ notifications a day from clients and all these different tools. I'm very overwhelmed." Agreed plan: **HQ is the one place for things that need Alex; Slack only for client channels.**

Read only. Built from the engine code (grep of every `slack.post(` and webhook `alert(` call) and the n8n / Make exports in this folder (`n8n-live-2026-11-17/`, `make-2026-11-17/`). The exports are from 2026-11-17: what is live now in n8n / Make is **UNKNOWN** until Riley reads them again. Channel names behind raw Slack IDs are **UNKNOWN** (the exports keep only the ID).

## 1. The engine's own Slack posts

Switches (engine `.env`): `SLACK_OFF` lists the groups that stay off. **Default: `alerts,reports,decisions` (every group HQ covers is off).** `SLACK_OFF=none` turns them all back on; `SLACK_ALERTS`, `SLACK_REPORTS`, `SLACK_DECISIONS` (`on` / `off`) override one group. No engine post goes to a client channel, so nothing here touches client channels.

| # | Where (code) | What it posts | Goes to | HQ covers it with | Group | Default now |
|---|---|---|---|---|---|---|
| 1 | `worker.ts` notify | every engine job that failed / needs review | `SLACK_WEBHOOK_URL` | Riley chat (n8n) + "System errors" push (failed runs) + Team → agent page | alerts | **off** |
| 2 | `stages/bounceCheck.ts` | bounce check: campaigns paused for bounce, watch list (over 2.5%), "could not check" | `SLACK_WEBHOOK_URL` | Urgent push + urgent report + urgent call; Deliverability page | alerts (+ reports for the watch list) | **off** |
| 3 | `stages/campaignControl.ts` | "Launch refused" | `SLACK_WEBHOOK_URL` | Urgent report + urgent push + urgent call | alerts | **off** |
| 4 | `stages/accountHealth.ts` | account health: rested / recovered / to replace | `SLACK_WEBHOOK_URL` | Report in HQ (Atlas), Deliverability | alerts + reports | **off** |
| 5 | `agents/ada.ts` | Ada's morning brief | `ADA_CHANNEL` (default Alex's DM) | Today page + report | reports | **off** |
| 6 | `agents/atlas.ts` | Atlas weekly client health | `ATLAS_CHANNEL` (default Alex's DM) | Report in HQ (Clients, Atlas) | reports | **off** |
| 7 | `agents/cole.ts` | Cole's call review + follow-up draft in the thread | `COLE_CHANNEL` (default Alex's DM) | Report in HQ (Sales) | reports | **off** |
| 8 | `agents/ledger.ts` (report) | Ledger's money report | `LEDGER_CHANNEL` (default Alex's DM) | Finances + report | reports | **off** |
| 9 | `agents/ledgerPrep.ts` (2 posts) | Mercury lines missing in Xero, reconcile prep | `LEDGER_CHANNEL` | Finances + report | reports | **off** |
| 10 | `agents/sienna.ts` (2 posts) | ideas ready, scripts ready | `SIENNA_CHANNEL` (default Alex's DM) | Content page | reports | **off** |
| 11 | `decisions/loop.ts` | every new Decisions card (+ details in thread), "Stopped. Nothing done", step results in the thread | `SLACK_DECISIONS_CHANNEL` (C0B581HNSMR) | Decisions page + "Approvals" / "New replies" push | decisions | **off** (cards are decided in HQ or Airtable; Slack ✅/❌ only works while it is on) |
| 12 | `agents/replies.ts` mirrorToSlack, `agents/booking.ts` | "sent / rejected / not booked" under a decision's Slack message | the decision's own Slack thread | Inbox thread trail | decisions (posts only when the card was posted to Slack) | **off** (follows 11) |
| 13 | `agents/ledger.ts` ledger check | Ledger's yes / no answer to a purchase question someone posted in the check channel | `LEDGER_CHECK_CHANNEL` (thread of that question) | — (it answers a question asked in Slack) | none | on (unchanged) |
| 14 | `cli.ts` (2 commands) | `atlas` / `ledger` reports posted by hand from the server | `ATLAS_CHANNEL` / `LEDGER_CHANNEL` | — (manual command) | none | on (only when someone runs it) |

**Duplicates of HQ (all now off by default):** 1–12. Kept: 13 (a Slack conversation), 14 (manual).

## 2. n8n flows that post to Slack (export 2026-11-17)

None posts to Alex's DM directly. The one that pings Alex like a DM: **[INBOX MANAGER] Receive Replies from EmailBison** (`NwlemmcwCZLCXAmt`) @-mentions Alex (`<@U070Z26377C>`) in **#bison-replies** on every reply to Dulcy's own campaigns.

### For Riley: internal (non-client) Slack posts that HQ now covers (candidates to switch off, one Riley card, Alex's ✅)

| Workflow (ID) | Posts to | HQ covers it with |
|---|---|---|
| [INBOX MANAGER] Receive Replies from EmailBison (`NwlemmcwCZLCXAmt`), 5 nodes "Send a message…" | #bison-replies (+ @Alex for Dulcy replies) | Inbox, "New replies" push (Josh), Echo / Cole chat message when a reply needs Alex |
| [INBOX MANAGER] Bison Untracked Replies (`40Eey0ohIWGjjEwp`), "Send a message" | #bison-replies | Inbox (untracked replies land in New) |
| [INBOX MANAGER] Manually Mark Reply as Interested - EmailBison (`bPc1ANniCluNn0tP`), "Send a message", "Send a message1" | #bison-replies | Inbox |
| [INBOX MANAGER] Receive Replies + Handwrytten Direct Mail (`4xyu4gVL6gKjEHLW`) | #bison-replies | (already marked Dead in the map) |
| Campaign Fail -> Task -> Restart (`vCnhCZxbgXdlpzvhs03gD`) | #campaign-alerts | Riley chat / System errors push, Campaigns |
| [Email Accounts] EmailBison Disconnected Emails - Rate Limited (`0ar6c5N31Z-_V0aIqSKz2`) | #campaign-alerts | Deliverability ("disconnected"), urgent push |
| [Email Accounts] 14 Day Warmup Period Ended - Notification (`bflaVNDWVxIKNJgt`) | #campaign-alerts | Deliverability (warm-up), Atlas |
| 2.0 VAI Post Outbound Call Data (`yjxKpcqy9GclG6xD`), "Send a message" | #tm-sophia-ai | — (AI caller parked) |
| [INBOX MANAGER] Receive Replies from HeyReach / Mark Interested - HeyReach (`N701JraB7XoAiDfshPs8T`, `DXhGRyuMSX0-VOu3eWlir`) | C086R47GSAC (name UNKNOWN) | — (LinkedIn parked) |
| [2.3 POSTCALL] Onboarding Form Complete (`46dGprZ_OzuUx5AOZZbc5`) | C075UR0HRRR (name UNKNOWN; the contract-events channel in Make) | Onboarding (Atlas), "Good news" push |
| [2.2 POSTCALL] Onboarding Pt1 (`EEMXAIGSGDZz5M9P0mo9n`), "Send a message" | #contract-events | Sales ("signed / paid"), "Good news" push |
| Fanbasis Payment Failed / Transaction Successful (`TyEM8ZYUzjr2kmNZ`, `bDwVoNKGlfAwBXuW`) | #contract-events | Sales / Finances (paid); a failed payment has no HQ alert yet: **keep until Ledger has one** |

### Client channels: keep (Alex: "Slack only for client channels")

- "Send to Client Channel…" nodes in the reply intake, untracked replies and Mark Interested flows (`{{ Slack Channel }}` of the client).
- Send Client Notification Update (`E8gGnzUQoNeqLWfE`), 9 AM + 3 PM.
- 2.0 VAI Post Outbound Call Data "Send a message1" (client channel).
- Onboarding Pt1 "Create a channel" / "Invite a user" (makes the client's channel).
- [Inbox Management] Slack Interaction - Client Reply to Lead (`mLdtTxhXSoGHzUYk`): a reaction in the client channel.
- Old replier "Notify Client Review Needed" (already off since 11-24).

## 3. Make scenarios with Slack (export 2026-11-17, active ones)

| Scenario (ID) | Posts to | Note |
|---|---|---|
| 1.0 Precall Booked Meeting (`2482146`), Booked Meeting GHL (`3770063`), 1.1 Existing Lead (`2484840`) | C0755QCE00M (name UNKNOWN) | Dulcy's own sales pipeline: "Good news" push covers bookings |
| 9.0 Client Booked Meetings (`3250323`) | the client's channel + C08DMJWM413, C07MP6Q8ZLL, C0801DAH0AC (names UNKNOWN) | client channel: keep; the internal copies: candidates |
| Call Feedback Form Submission (`3884238`) | C08S9J4MU84 (name UNKNOWN) | Sales (call feedback) |
| Client Closed a Deal form (`4742245`) | C0B4RUTJAV9 (name UNKNOWN) | — |
| zBuyer Leads Melisa (`4478716`) | C077CNS42HF, C07BWJ0FZJ5 (names UNKNOWN) | not Dulcy agency work |

Make changes stay with Riley (his Make sweep) and Alex's ✅; nothing is changed by this inventory.

## 4. n8n error EMAILS

Error alerts by email come from the n8n error workflow **N8N Email Error** (`NtpwlzuP2tuJM6OC5U_m9`), the Error Workflow of about 144 workflows. Riley now tells Alex in HQ chat about every new error group (engine `agents/rileyAlerts.ts`). The exact change to stop the emails, as a Riley card to post **only after Alex confirms Riley's chat alerts worked for a day**: `engine/GUIDE.md` → "Where Alex hears about things" → "Switching off the n8n error emails".
