# Inbox engine, 2026-11-28: no lost replies, AI reply settings per client

Alex: "we don't lose any conversations", "make sure the AI reply settings work for every specific client the way that we want", "it's important that Atlas can do this when we start a new client."
Engine side only (the Inbox screens are a separate build). Guide: `engine/GUIDE.md` → "No lost replies" and "AI reply settings per client".

## 1. The reply check (`inbox.reconcile`, Echo)
**Problem:** a reply reaches HQ and Echo only through the n8n intake ("[INBOX MANAGER] Receive Replies from EmailBison" writes the Emails row). A lost webhook or a failed run = a lost conversation, and nobody knows.

**How it works:**
1. Lists each workspace's replies from EmailBison: the Dulcy key + switch-workspace (like the bounce check), `GET /api/replies?folder=inbox`, last 7 days, at most 20 pages of 15, 0.3 s between reads, one retry after a 429.
2. Groups them by conversation (workspace + lead + campaign: the key n8n uses) and keeps the newest reply.
3. Reads those leads' Emails rows (40 leads per Airtable read) and sorts each conversation:
   - captured: the row holds this reply (same reply id, or updated after it arrived);
   - missing: no row → created with the n8n intake's fields; Echo starts at once;
   - behind: the row missed the newest reply → Latest Reply, reply id, Last Email Sent By Prospect written;
   - untracked (Alex 2026-11-28): no campaign but a known client → the existing filter (automatic, bulk, then the n8n untracked intake's classifier: spam dropped) → written like that intake ("Untracked Reply"), shown in HQ under New replies;
   - unmatched: no client (workspace not in Workspace IDs), or campaign not in Airtable → listed, not written;
   - skipped: bounces, automatic replies, newsletters (n8n handles or drops those on purpose); replies under 10 minutes old wait for n8n.
4. Claims every write in Postgres first (`inbox_reconcile_items`), so a webhook run and the hourly sweep never write the same conversation twice. At most 50 creates + 50 updates a run.
5. Reports: a row in `inbox_reconcile_runs`, an Activity Log row when it found something, and HQ `GET /hq/api/inbox/reconcile` (`line` = "N replies recovered today", `recovered`, `unmatched`, `lastRun`).

**When:** 15 minutes after each EmailBison reply webhook (that workspace only), and every hour for all workspaces.

**In tests (fake EmailBison + fake Airtable, 2 workspaces):** 15 replies checked in 14 conversations: 6 captured, 2 missing → created (one Interested, one Not Interested), 1 behind → updated, 3 unmatched (no campaign, campaign not in Airtable, workspace not in Workspace IDs), 2 skipped (out of office, newsletter), 1 too new, the bounce ignored, page 3 never read. A second run wrote nothing. One 429 → waited and retried; two → only that workspace skipped.

## 2. The AI reply settings check (read only)
`GET /hq/api/clients/<id>/replier/check` and `GET /hq/api/clients/replier/check` (every active client, incomplete first). Items are missing / invalid / warning, in plain English: send mode, confidence, max automatic replies, always-review types, out-of-office handling, nudge, office hours, tone, length, rules, signer, company, booking link, CC/BCC, routing and follow-up JSON. It never changes a value.
- Gap: there is no "max automatic replies per day" field in Airtable; the field is per thread. UNKNOWN whether Alex wants a per-day cap.

## 3. Atlas's new-client setup
- Trigger: the campaign pipeline's existing new-client condition (active paying client, no campaign sent), once per client; or "Have Atlas draft them" in HQ (`POST /hq/api/clients/<id>/replier/draft`, owner only).
- Draft: default template (n8n "04 Provision Client" defaults) + onboarding answers + client file; values already on the row are kept. Approval Required, every type reviewed, 0 automatic replies. No pricing in the rules.
- One card: "Approve AI reply settings for <client>". ✅ writes (`atlas.replier_apply`; a field changed after the draft is kept). Request changes: `Setting: value` lines change settings, other text becomes rules; round 2 is posted at once. ❌: nothing written.
- Automatic sending is never switched on by this card.

## What Alex must switch on
In the server `.env`, add to `LIVE_STAGES` (then `cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh`):
```
LIVE_STAGES=<what is there now>,inbox.reconcile,atlas.replier_draft,atlas.replier_apply
```
- `inbox.reconcile`: the reply check writes the missing Emails rows (until then it only lists them: dry run).
- `atlas.replier_draft`: Atlas posts the new-client settings card. Needs `ATLAS_CAMPAIGNS=on` for the automatic trigger.
- `atlas.replier_apply`: ✅ on that card writes the settings.
Nothing else is needed: the reply check uses the EmailBison key the bounce check already uses, and the EmailBison webhook `hooks connect` already set up.

## Notes
- Like the bounce check, the reply check switches the shared EmailBison key between workspaces; every call switches first and retries a "wrong workspace" answer.
- Prospect data in the engine database is limited to name, a masked email and company (for the HQ lists). Tests use fake people only.
