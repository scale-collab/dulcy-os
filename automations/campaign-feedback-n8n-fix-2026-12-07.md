# Campaign Feedback (Internal): proposed Code-node fix (2026-12-07)

**Status: PROPOSED, not applied.** Live n8n was not changed. Riley applies it after Alex's OK.

Workflow: "Campaign Feedback (Internal)", id `A8Weg0Nml5uHHJpJ` (active). Read live 2026-12-07.
Nodes: Airtable Trigger (Campaign Feedback `tblX4NisPYHJkpZYW`, polls every minute on `Last Modified Client`)
→ **Code in JavaScript** → Update record (Campaigns: `Workflow Stage`, `Campaign Feedback Record Link`) → Search records (Workspace IDs) → Send a message (Slack `C0938K8LE3Y`).

## Problem → Data → Proposed fix → Why

- **Problem:** MJJ Brilliant's approvals were posted twice, and some feedback records were never processed.
- **Data (Airtable, 2026-12-07 UTC):** two pairs of identical "Approve Campaign" records ~30 s apart:
  `rec8SOQCiZPQDOBuN` 15:58:44 + `rec9lPwRtTzOoEzvn` 15:59:11 (campaign `recaXJC26BYONC4Nt`), and
  `recg8PpqeC7ra9QxB` 15:59:50 + `recVvvigFQ6HHxptw` 16:00:21 (campaign `recmhp44RWIn6v0bP`).
  In each pair one record has lost its `Campaigns` link: "Update record" sets the campaign's
  `Campaign Feedback Record Link` to `[this record]` only, which unlinks the earlier one.
  The Code node reads `$input.first()`, so when one poll returns 2+ records only the first is handled; the rest are dropped.
- **Proposed fix:** replace the Code node's JS with the code below: loop over every item, and skip an item when the
  same campaign + decision was already passed on in the last 10 minutes (kept in the workflow's static data).
  The HQ portal now also refuses to create the second record (same client, campaign, decision and notes within
  10 minutes → the first record is returned): `engine/src/hq/portalWrites.ts` `createReviewOnce`.
- **Why:** one Slack post per real answer, and no record silently skipped.

## Proposed Code node JS (mode: Run Once for All Items)

```js
// Campaign Feedback (Internal) — every new feedback record, once.
// - Loops over ALL items from the Airtable Trigger (it was $input.first(): a 2nd record in the same poll was dropped).
// - Skips a record when the same campaign + decision was already passed on in the last 10 minutes
//   (the client sent the same answer twice). A different decision is always passed on.
// - Feedback added inside Dulcy (lead is not a Campaigns record ID) is skipped, as before (Alex 2026-12-04).
const WINDOW_MS = 10 * 60 * 1000;
const now = Date.now();

// Static data persists between production (active) runs; it is NOT saved on manual test runs.
const memory = $getWorkflowStaticData('global');
memory.recentFeedback = memory.recentFeedback || {};
for (const [k, t] of Object.entries(memory.recentFeedback)) {
  if (now - Number(t) >= WINDOW_MS) delete memory.recentFeedback[k];
}

const out = [];
for (const [i, item] of $input.all().entries()) {
  const fields = item.json.fields ?? {};
  const lead = String(fields.lead ?? '').trim();
  if (!/^rec[A-Za-z0-9]{14}$/.test(lead)) continue;

  const rawDecision = fields["Client's Feedback"];
  const decision = String(rawDecision?.name ?? rawDecision ?? '').trim().toLowerCase();

  let workflowStage;
  if (decision.includes('approv')) workflowStage = 'Approved';
  else if (decision.includes('request') && decision.includes('change')) workflowStage = 'Changes Requested';
  else throw new Error(`Unknown client decision: ${rawDecision || 'blank'} (record ${item.json.id})`);

  const key = `${lead}|${workflowStage}`;
  const last = Number(memory.recentFeedback[key] ?? 0);
  if (last && now - last < WINDOW_MS) continue; // same campaign + decision already posted in the last 10 minutes

  memory.recentFeedback[key] = now;
  out.push({
    json: { ...item.json, workflowStage, selectedChanges: fields['Select Changes'] ?? null },
    pairedItem: { item: i },
  });
}
return out;
```

## Notes for Riley when applying
- Set the Code node to **Run Once for All Items** (the code uses `$input.all()`).
- The downstream nodes already use `$json` / `$('Update record').item`, which follow each item, so they handle several items without changes.
- Test with two records made in the same minute (one Approve, one Request Changes for different campaigns): both must post.
  Static data is only saved on active (production) runs, so the 10-minute skip shows only on the live trigger.
- Separate, not in this fix: "Update record" replaces `Campaign Feedback Record Link` with only the newest record, unlinking older
  feedback from the campaign. If the history should stay linked, append instead of replace (decide with Alex).
