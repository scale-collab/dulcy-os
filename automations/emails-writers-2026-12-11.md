# Who writes Emails and Reply Agent Events outside the engine (checked 2026-12-11)

Step 3 (Airtable → Postgres) serves both tables to the engine from Postgres in **bridged** mode: engine writes still go
to Airtable first, and everything below keeps writing Airtable directly. The bridge pulls their changes into Postgres
every 30 seconds, so **none of them has to change for step 3**. A table can drop the bridge (Postgres only, no Airtable
copy) only when every writer below for it has moved to the engine or been switched off. That is step 4 and needs
Alex's OK for each one: most of them message clients or prospects, or spend money.

## n8n (live list from the n8n MCP, 2026-12-11)

| Workflow | What it does to Emails / Events | Touches outside | To switch it |
|---|---|---|---|
| [INBOX MANAGER] Receive Replies from EmailBison (NwlemmcwCZLCXAmt, 101 nodes) | Creates and updates the Emails row for every reply; writes history events | Client Slack channels, Gmail, EmailBison "mark interested" and tags, Handwrytten cards (money), Clay AI caller, Make hooks, Client Notifications | Biggest piece: port in parts, behind a switch, compare for a week |
| Receive Replies from HeyReach (N701JraB7XoAiDfshPs8T) | Same for LinkedIn replies | Client Slack | After EmailBison |
| Receive Replies + Handwrytten (4xyu4gVL6gKjEHLW) | Direct-mail reply path | Handwrytten (money) | Alex decides if direct mail stays |
| Bison Untracked Replies (40Eey0ohIWGjjEwp) | Creates "Untracked Reply" rows | Slack | The engine's inbox.reconcile already writes the same rows (10 min later); could take over |
| Manually Mark Reply as Interested (bPc1ANniCluNn0tP, + HeyReach copy) | Updates status | EmailBison, Slack | Small |
| Bounce Data Tracker (nioXwxwNYsuBbHIOouCuW) | Bounce rows / status | — | Small |
| Manual Emails Sent (ewcunE4ck0jS6IZh) | Marks replies sent by Josh / clients | — | Small |
| [EMAIL HISTORY] Canonical future-message writer (rnw895EHrSidLfRDlHoXo) | Writes Reply Agent Events (the history ledger) | — | Port with the EmailBison intake (it is called from it) |
| Analytics Email (all time / last 10 days), Clients Daily Health Check, Call Feedback Request (x2), GHL Status two-way, Twenty West Auto Email Send Tuesdays, Human Marketing Tracker Sync | Read Emails; some update status fields | Client email, GHL | Read-only ones need nothing; writers later |
| [Dulcy Reply Agent] 05 Daily KPI Snapshot | Reads Events | — | Nothing needed |
| The 5 old Reply Agent workflows | — | — | Already OFF (the engine replies) |

## Airtable automations on Emails (live list, 2026-12-11)

Deployed (13): Apply Template, Apply Template (LinkedIn), Send Email (SL and EB), Send Message (Heyreach), Send SMS
(Twilio), Push To Client Reply, Client Replied, Inbox Manager - Explain Reply, Automate Client Request to Call from
Slack, Positive Reply -> LinkedIn, Webhook to Make for WON, Attach Booked Meetings to Client, OOO - Alternative name an
email. Off: OOO - Send Subsequence Email.

Most are buttons in the Airtable inbox screens (Josh) that send a message and then update the row. They keep working:
the row changes in Airtable and the bridge brings it into Postgres within 30 s. They stop being needed when Josh works
only in HQ Inbox (which already sends through the engine).

## Order suggested for step 4 (each one Alex's OK)

1. Bison Untracked Replies → engine inbox.reconcile (already writes these rows; no client messages).
2. Bounce Data Tracker (built, off), Bison Untracked Replies (built, off; posts in client Slack), Mark Interested. Manual Emails Sent moved to item 3: it depends on the history writer (DulcyCanonicalHistoryAdmissionV2), 2026-12-12.
3. Manual Emails Sent + the history writer: built 2026-12-12, off (`ENGINE_MANUAL_SENT_WRITES`). Then the EmailBison reply intake on the same history writer, in parts behind a switch (client Slack posts last).
4. HeyReach intake. 5. Airtable inbox buttons, once Josh is fully on HQ Inbox. Then: bridge off, Postgres only.
