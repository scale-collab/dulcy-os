# Riley card proposal (NOT applied): stop making PM tasks for alerts the agents handle

Prepared 2026-11-30 from Alex's live HQ test ("PM alert tasks go to the agent, not Alex … prepare (don't apply) a Riley
card proposal to stop n8n creating PM tasks for alerts the agents now handle"). Nothing below has been changed. Riley
posts it as one Fixes card; each line is applied only after Alex's ✅ (Riley's normal flow, `engine/GUIDE.md` → Riley).

## Problem → Data → Proposed fix → Why

**Problem.** n8n and Airtable automations write an Airtable **Tasks** row (base Dulcy, `tblRBxm2N53331mIm`) for every
campaign alert. Those rows land in Alex's task list (and Josh's for warm-ups), although Atlas and Echo now watch the
same signals themselves (bounce agent, 60% plan-next, reply watches) and HQ shows the alerts on the agent's page.

**Data (live read 2026-11-30, open = Stage not Completed).** 350 open tasks; **301 are alerts** (65 of them copies of
another open alert with the same name); 149 of the alerts are assigned to Alex.

| Alert (task name starts with) | Open | Made by |
|---|---:|---|
| `… - 60% review` | 73 | Airtable automation **Notification - Campaign Progress Over 60%** (`wflJaQViGNu7KJ5SB`) and n8n **[Campaign Center] Coordinate Replenishment Cycles** (`JXPiiC2XLCvxCRqzEKk_0`, Code nodes "Plan atomic operation" / "Validate checkpoint" / "Validate callback") |
| `New Campaign - <client>` | 64 (42 copies) | n8n **Campaign Over 60%** (`foSoGQ1odW0puayH617Yp`, Code node "Prepare Locked Forecast Commit") |
| `URGENT: Paused Campaign High Bounce - …` | 48 | Airtable automation **Notification - Campaign Bounced over 2.5%** (`wflmHtwUAATQiBhM0`, the createRecord in its second branch) |
| `Increasing Bounce Rate - …` | 35 | same automation (`wflmHtwUAATQiBhM0`, the createRecord in its first branch) |
| `Positve Reply Rate Alert - …` (sic) | 42 | Airtable automation **Notification - Campaign PR Rate sub 10% after 1500 emails** (`wflWCwriY85IpL1LU`, createRecord) |
| `Replenishment alert - …` | 28 | n8n **[Campaign Center] Coordinate Replenishment Cycles** (`JXPiiC2XLCvxCRqzEKk_0`) |
| `Low Reply Rate Alert - …` | 5 | Airtable automation **Notification - Campaign Replies under 1%** (`wflFnxcU40SQIxFwg`, createRecord) |
| `Verify Resumed Warm Up - <inbox>` | 6 | n8n **[Email Accounts] Warm Up Bounces Received/Sent** (`9f0SEhbxoFb8daZfDkcV_`, node "Create a record1") |

(Node and step names are from the 2026-11-17 n8n export and today's Airtable automation list; Riley re-reads each
workflow before the card, as always: "changed since diagnosis" stops the fix.)

**Proposed fix (one card, each line its own ✅/❌):**
1. n8n `foSoGQ1odW0puayH617Yp` Campaign Over 60%: stop the Tasks write for "New Campaign - …" (keep the forecast, the
   Slack post and everything else). Atlas's plan-next task in HQ replaces it.
2. n8n `JXPiiC2XLCvxCRqzEKk_0` Coordinate Replenishment Cycles: stop the Tasks writes for "Replenishment alert" and
   "60% review" (keep the replenishment cycle itself and its Slack post).
3. n8n `9f0SEhbxoFb8daZfDkcV_` Warm Up Bounces: switch off node "Create a record1" (the "Verify Resumed Warm Up" task);
   Riley's account-health watch covers the retest.
4. Airtable `wflmHtwUAATQiBhM0`, `wflWCwriY85IpL1LU`, `wflFnxcU40SQIxFwg`, `wflJaQViGNu7KJ5SB`: remove the createRecord
   step on the Tasks table (keep the Slack message). Airtable automation edits are a Riley "Make or Airtable fix": made
   live on his next run with his Airtable tools after ✅.
5. Separate ✅: close the alert copies already open. Live count 2026-11-30: **78** (65 copies of another open alert
   with the same name + 13 for Lead Flo Marketing, inactive since 11/25). One command on the server, report first:
   `docker compose exec engine node dist/src/cli.js pm-alerts-cleanup` then `… pm-alerts-cleanup --apply` (Status Done
   with a note on each; never deletes). Same rule as HQ's "Remove" and `alertCleanup` in `engine/src/hq/myTasks.ts`:
   the newest of each name stays. Not run from this session: it changes 78 shared PM rows, so it waits for Alex.

**Rollback.** n8n: `riley-n8n-rollback <System Issue id>` puts each workflow back as it was. Airtable: re-add the
createRecord step (the step's table and field mapping are written on the card before the change).

**Why.** The agents already act on these signals; the Tasks rows only duplicate them into Alex's list (Alex: "PM alert
tasks go to the agent, not Alex"), and the copies are what made the list "unusable, too many".
