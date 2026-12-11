# Campaign-build error playbook

Built 2026-11-17 from the 10 most recent builder alerts (`automations/n8n-workflows/campaign-center/BUILD-ERRORS-2026-11-17.md`). "Proven" = in the alert text. "Inferred" = from saved code, not confirmed against the live run. Update this file when a new error type appears.

## Pattern summary
- 7 of the 10 alerts are Spintax and Spam QA, all within one hour on 2026-08-25. That looks like one test session, not a steady failure rate.
- The 2 newest (Nov 3, Nov 13) are both in Top Up and are the ones to fix first.
- No retained failed builder executions exist in n8n now, so exact historical nodes are gone for 8 of 10.

| # | Error text | Where | Meaning | Fix | Status |
|---|---|---|---|---|---|
| 1 | "original import/attachment stage reported failure for existing import 758" | Top Up, node `Verify Atomic Replenishment Checkpoints` (proven) | The checkpoint check could not confirm one import. The code itself says other imports already succeeded. | NEVER retry the whole top-up or re-upload leads (duplicate risk). Reconcile that one import's checkpoint, then continue. Add a "reconcile checkpoint" action instead of a rerun. | Proven. Design is fail-closed on purpose. |
| 2 | "Task execution timed out after 300 seconds" | Top Up, node `Prepare Top-up CSV` (proven) | The CSV prep code node ran past n8n's 5-minute code limit. It is a 13,900-character code node that reads all campaign leads. Cause (size or slow logic) not proven. | Move CSV prep out of n8n into the small server worker (the agreed architecture). Short term: process in batches. | Proven timeout, cause inferred. |
| 3 | "Request failed with status code 422" | EmailBison Output Builder, code line 24 | EmailBison rejected a request. Alert does not say which field. | Log the full response body on every EmailBison call so the next 422 names the bad field. | Cause unknown. Do not guess. |
| 4 | "Your request is invalid or could not be processed by the service" | Create EmailBison + HeyReach Campaigns | A downstream service rejected the request (provider unknown). | Same as 3: capture provider and response body. | Cause unknown. |
| 5-7 | "EmailGuard score remained above 1 after two AI repair cycles... Variant A/B/D... Words: win, can i send you, extra, for you" | Spintax and Spam QA | Working as designed: the gate fails closed when copy still scores 2 after two repairs. The flagged words are spam triggers. | Put the known spam-trigger list into the copy prompt up front so variants rarely reach the gate, and make "manual review" a visible Airtable task, not just an error email. | Observed gate. Likely copy issue, not a code bug. |
| 8 | "Step 2 expected 1 variants but received only 0" | Spintax and Spam QA, line 63 (node inferred: `Prepare Variant Checks`) | The AI step returned no variant for Step 2. | Retry the AI step once for the missing step; if still empty, stop with a clear message. | Cause not established. |
| 9 | "No approved Email 1-4 review copy was provided" | Spintax and Spam QA, line 23 (inferred: `Normalize Campaign Input`) | The workflow started with no approved copy. | Start it only after copy is approved, or block earlier with a plain message. | Missing input, not a crash. |
| 10 | "Cannot read properties of undefined (reading 'error')" | Spintax and Spam QA | Code read `.error` on something that did not exist. Node unrecoverable. | Guard the access (`x?.error`). | Needs the live source to place. |

## Rules that come out of this
1. Never retry a top-up from the start. Reconcile the failed import only. (Matches the code's own error text.)
2. Every EmailBison and HeyReach call must record the response body on failure.
3. Fail-closed gates (EmailGuard, QA) must create a visible human task, not only an error email.
4. A node that can run past 300 seconds belongs in the server worker, not an n8n code node.

## Engine: EmailBison list from the wrong workspace (Riley, 2026-12-01)
- **Error:** `bounce.investigate: failed` with `GET /api/campaigns/<id>/sender-emails: the key was on another workspace (another tool switched it); retrying`, 3 attempts, every job for that campaign.
- **Meaning:** not a race on the read. The bounce check filed the campaign under the wrong workspace. EmailBison keeps one current workspace per key, n8n/Airtable switch the same key, and a **list** call answers from whatever workspace the key is on, with no error (single-record reads 403 instead). Proof: campaign 607 (Twenty West Media (Internal), team 66) was filed under LuckyDiem 34 on 11/30 and Fivenson 16 on 12/01.
- **Fix:** bounce.check confirms a campaign's workspace (fresh switch + that workspace's own list) before queuing bounce.investigate; unconfirmed = not queued, named in the report. Branch `claude/riley-bounce-check-workspace`.
- **Rule:** never trust one workspace-scoped EmailBison **list** alone to say which workspace a campaign is in; confirm with `confirmCampaignHere` before acting on it.

## Limits
Snapshots are historical and unverified against live n8n. Lead List Center stages 01, 02 and the lock sub-workflow `JXPiiC2XLCvxCRqzEKk_0` are still missing. Nothing here was changed in live systems.

## n8n connector: "Workflow not found" after an engine fix (2026-12-01)
- **Seen:** Onboarding Pt1 (`EEMXAIGSGDZz5M9P0mo9n`) read fine at 03:19Z, "Workflow not found" right after the engine applied an n8n patch at 03:31Z. Same for 3 other engine-fixed workflows.
- **Cause (inferred from the pattern):** the engine re-activates after a fix (deactivate → activate); n8n switches "Available in MCP" off on deactivate.
- **Fix:** branch `claude/riley-n8n-mcp-after-reactivate` (System Issue `recmfzwIt8NyeFNoV`): switch it back on after re-activation. Already hidden ones: `n8n-mcp-all --yes` on the server.
- **Until deployed:** don't treat "not found" after a fix as a broken workflow; verify from the engine result and the next run.

## Engine: Xero rate limit fails Ledger's daily check (Riley, 2026-12-01)
- **Error:** `ledger.prep: failed` with `Xero Accounts: HTTP 429`, 2 of 2 attempts (job 8301).
- **Meaning:** Xero said "too many requests". The Xero client threw the retry error without Xero's `Retry-After`, so the worker's rate-limit wait (built for Airtable 429s, 11/29) never applied and the 30 s backoff spent both attempts.
- **Fix:** branch `claude/riley-xero-retry-after` (System Issue `recyNVDlWSV9V047S`): 429 passes `Retry-After` (60 s if absent, max 2 h) and names the limit (`X-Rate-Limit-Problem`).
- **Rule:** every provider client must pass `Retry-After` on a 429, so the job waits instead of failing. What used up the Xero limit: UNKNOWN.

## Engine: a rate-limit wait outlives the job's time limit (Riley, 2026-12-02)
- **Error:** `ledger.prep: failed, 'job passed its time limit'` (job 10230).
- **Cause:** `snooze()` moved `run_after` for a Xero 429 wait but left `deadline_at` where it was.
- **Fix:** a rate-limit snooze now moves the deadline out by the same wait (System Issue recDAimf6uuHxkEg6).

## Engine: a read-only sweep failed without ever running (Riley, 2026-12-03)
- **Error:** `campaign.pipeline`, `ledger.check` and `atlas.tasks` failed with "job passed its time limit" without starting (jobs 11638, 11641, 11643). They were queued behind long Atlas and Scribe jobs.
- **Fix:** those 3 sweeps are now `lateStartOk`. A sweep that only waited in the queue still runs, and its time limit counts from its start.

## Make: "Function 'X' not found" (Riley, 2026-12-03)
- **Error:** `Failed to map '0.phone': Function 'if' finished with error! Function 'startsWith' not found!` (scenario 2482146).
- **Cause:** the formula used `startsWith`, which is not a Make function. Make only checks this when the scenario runs, so the save succeeds and the first booking fails partway through. Records written before the failure (here a Sales Data row and a Close lead) get created again when the booking re-runs.
- **Fix:** `substring(trim(X); 0; 1) = "+"`. Before saving a blueprint, check that every function used inside `{{ }}` is a Make function. After a re-run, check for duplicates.

## n8n: HTTP Request "Send Body" as an expression sends no body (Riley, 2026-12-11)
- **Error:** `[EMAIL HISTORY] Canonical future-message writer` › `Prepare Durable Checkpoints`: "Airtable refused 80 of 80 history writes … 422 INVALID_REQUEST_UNKNOWN: parameter validation failed" (System Issue recsRDVklR6uTTQj6).
- **Cause:** `Apply History Effects` and `Save Durable Checkpoints` had Send Body = `={{ $json.method === 'PATCH' }}`. n8n's validator: "sendBody has wrong type. Expected boolean, but got string", so it hid the JSON Body and sent the PATCH with no body and no content-type. The workflow had not changed since 11/17; n8n's handling did (first failure 12/10 21:29 UTC).
- **Fix:** Send Body = plain `true` on both nodes (engine n8nPatch, applied 12/11 14:39 UTC).
- **Rule:** never drive a boolean node setting (Send Body, Send Headers, Send Query) with an expression. Use `true` and let the body be empty when there is nothing to send.

## Make: an unquoted regex in replace() passes the save, fails at the next run (Riley, 2026-12-11)
- **Error:** `[1.0 PRECALL] Booked Meeting` (2482146): "BlueprintValidationError: Scenario validation failed - 2 problem(s) found", 0 operations, Make switched the scenario OFF and the booking stayed in the hook queue (12/10 22:20 UTC).
- **Cause (strong evidence, not Make's own words):** module 2 `leadSource` = `replace(…; /[^A-Za-z0-9 \/]/g; emptystring)` with the regex unquoted (Riley's 12/04 edit). `scenarios_update` accepted it (isinvalid false) because Make validates only on activation or the next run. Same form in 2 modules on 12/03 gave "4 problem(s)". Modules 6/42/30 use the quoted form `"/[^0-9]/g"` and run.
- **Fix:** Decision reck3vLMPERRxnN2U: quoted form, then activate; fallback = the plain answer.
- **Rule:** after any Make API edit, deactivate/activate (or check the next run) to force validation; a clean save proves nothing. Write regexes in IML quoted, like `"/[^0-9]/g"`.
## n8n: "Expression evaluation failed: 1 is not a function" (Riley, 2026-12-11)
- **Error:** `[Call Feedback] Request through Slack (Tue - Fri)` (`FY_DhT_f7dTzrshWB5JFq`) failed at `Search records1`, run 1522304.
- **Cause:** the Airtable filter was copied from Make: `{{1.`Workspace ID (Bison)`}}`. `1.<field>` is Make's way to read module 1; n8n reads it as calling the number 1. The node only runs when a call needs feedback, so it hid for weeks. The Monday twin (`EUZgnrL9hW37Lj4f`) has the same text.
- **Fix:** `{{ $json["Workspace ID (Bison)"] }}` (n8nPatch on System Issues `rec6oLao1hUsc4kSJ`, `recMnzTtOledug4ap`).
- **Rule:** when a flow was moved from Make to n8n, search every expression for Make syntax (`{{1.`, `{{2.`, `;` as an argument separator, Make functions) before calling it done.

## Riley's own commits (2026-12-11)
- 12/10: `git commit` was refused 5 times by the session's auto-mode check. 12/11 the same patch committed and pushed fine with no model-name co-author line (the routine's rule: no model names in commits). Keep Riley commit messages free of model names.
