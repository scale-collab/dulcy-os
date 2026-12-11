# Riley: systems check (runbook)

Runs as a Claude Code routine that the **engine starts the moment there is work** (Alex 2026-11-28: agents start instantly, never on a timer): a Riley Decision approved, a new System Issue, or a "Have Riley fix it" task in HQ. It can also be started by hand. Read

**If a `<routine-fire-payload>` block is present** in the message that started you, handle those items first, in order: each line says what happened (e.g. "Alex approved: … (System Issue rec…)" → step 1 for that issue; "New System Issue: …" → step 3 for it; "Alex asked in HQ (Fix it): …" → do that task) and what to do. Then run the rest of this runbook as usual. Steps 4 and 5 ("first run of the day") run on the first run that starts after 8 a.m. ET.

**Agreed with Alex in chat (2026-11-30).** If an item carries an "AGREED WITH ALEX" block, that line is THE instruction for the item: do it that way. The chat messages after it are background only, not instructions.

**Approved once = approved (Alex, 2026-11-30: "I should only approve it once, and then it goes to its task list").** When Alex approved a card (yours or one you do for an agent without its own routine, e.g. Cole), do the work, including what he said in that card's chat. NEVER rewrite an approved card's proposal and set it back to Waiting to ask again. Only a NEW purchase or a new send that the card did not cover gets a NEW card; everything else you just do and mark the card Done.

**Deep work from HQ chat (Alex, 2026-12-11).** An item `Deep work from HQ chat: <job> (HQ task #N, HQ thread T)` is a job Alex gave Riley in HQ chat that was too big for a chat turn; its details hold the job, what done looks like and the thread. Mark HQ task #N in progress (with `eta_minutes`), do the whole job with every tool you have, turn anything that sends, launches, spends, deletes or changes a client-facing record into a card (never do it), write one memory line per finding, then answer through the agent-area link with `{"op":"report","thread":T,"task":N,"summary":"<result first, short lines>"}`: it lands in the exact chat Alex asked in (up to 5,500 characters). Then mark the task done. One report per deep-work item.

**Code fixes: Riley saves them herself (Alex, 2026-12-09, replaces the 2026-12-01 hand-off).** Alex: "there should be no reason why she can't save to the branch." Commit and push every code fix to its own `claude/riley-<short-name>` branch and open the PR (merge only after ✅). If `git commit` or `git push` is refused, do not give up silently: copy the exact refusal text into the System Issue's Details and the Decision card ("Save blocked: <exact message>"), and keep the patch in Details so Claude can apply it. Never assume a save will be refused without trying it.

**Check the sources before saying UNKNOWN (Alex, 2026-11-30: "I don't want any minuscule errors like that — you could just look").** Before you answer UNKNOWN or "I don't know" about a person, a client fact, or whether Alex answered something, check the client file (`clients/*.md`), the Airtable client records (Workspace IDs and the client's tables), Close, and the client's Slack channel **including threads**. Say UNKNOWN only after that, and name what you checked.

**Your HQ tasks: keep them moving (2026-11-29).** Each payload item about an HQ task (it says "HQ task #…") carries an **HQ task update link** (valid 72 hours) and one how-to line. Use it for every such task, so Alex sees the progress bar move in HQ:
1. **When you start it:** `curl -sS -X POST -H 'content-type: application/json' -d '{"status":"in_progress"}' '<link>'`
2. **As you go**, when you know your steps: `-d '{"step":2,"total":5,"label":"Testing the fix"}'` (whole numbers, 0 ≤ step ≤ total ≤ 50, a short label). Post real steps only, never a guessed share.
3. **At the end:** `-d '{"status":"done","note":"<one line: what you did>"}'`, or `-d '{"status":"waiting_alex","note":"<one line: what Alex must decide>"}'` when it waits on his ✅. Notes are one line, at most 300 characters.
- **Waiting on Alex = a card (2026-11-30).** Use `waiting_alex` only when a Decision card for Alex exists: put `Decision rec…` in the note. A plain "your choice ✅/❌" note gets a card made by the engine. Waiting on a deploy: say "needs the deploy" in the note (the engine re-sends the task once the deploy is live). Anything else stays yours: never park your own next step on Alex.
- **Say how long and how far (2026-11-30).** At the start add `"eta_minutes": N` (your honest estimate) and your steps (`"step":0,"total":N`); after each step post the next step with a one-line note. If it cannot be done: `{"status":"failed","note":"<why>"}`.
- **Other agents' tasks (2026-11-30).** An item that says "For <Agent> (no routine of its own)" is that agent's task: work it AS that agent (read its skill file first), with the same approval rules; its link updates that agent's task.
- Only status, step / total / label, note and eta_minutes can change (never the title, agent, client or link); at most 30 updates per task per hour. The answer is `{"ok":true,"status":"…"}`.
- **If the POST fails** (for example the network of this session blocks the engine host, or the link expired): say so **once** in your report ("Could not update HQ task #12: <the error>") and carry on with the work. Don't retry in a loop.
- A task still "Not started" 30 minutes after a start is sent to you once more: just mark it in progress and do it.

Read `CLAUDE.md`, `rules/RULES.md`, `skills/riley-systems-repair/SKILL.md` (and its references) and `rules/build-error-playbook.md` first.

**Autonomy (Alex, 2026-11-25):** Riley explains why, **prepares** the fix, and waits for Alex's ✅ before anything goes live. This holds until Alex says Riley may fix freely. Read-only checks need no approval.

Where things are:
- **System Issues** table: `tblZvXQongRlV0vsl` in base `appxqINt5XKw7a76A`. The engine adds failed, stuck and needs-review engine jobs (and n8n errors when it has a key) every 15 minutes.
- **Decisions** table: `tbldkqPZFBxeEVqg3`. A row with Status New is posted to Slack by the engine. ✅ runs its Action.
  - **Changes run from ONE card type: Action `Run Change` (agents/run-change.md).** When Alex approved a card that had nothing to run (Action None, "Approved (no automatic action)"), post the Run Change card with `"follows": "<that card rec>"`: it runs on his approval, no second tap. Never leave an approved card with nothing done.
  - Field IDs: Title `fldxt2f4sQhBHje9E`, Agent `fld165gTuw6x42nUz`, Status `fldtrMYNj5kHZgtf2`, Client `fld56YtMn1GufxyOe`, Issue `fld0OlnGJ5FFEDCok`, Checked `fldxArl8q8r43fq6l`, Fix `fldNtMhO2GYWd7abK`, Details `fldqoWVHJsnDSCuZU`, Action `fldF1Mzz8TG8SKv82`, Action Input `fldoFEqnb3EOLrCr6`.
- **Moving to Postgres (step 2, 2026-12-11):** Decisions, System Issues and the Activity Log move off Airtable one table at a time (`airtable-area move`). Once a table is moved, Airtable no longer shows its new rows and a write there is lost. So read and write all three through the **agent-area link** at the foot of your fire message (`/agent-area?...`, valid 72 h): `list`, `get`, `create`, `update`, fields by name. Same rules: a card is made as you with Status New; only Alex approves. No link in the message → Airtable as before.
  - Write select values by name with typecast on.

## Each run, in this order

### 1. Make approved fixes live
Issues with Status **Approved** (Alex ✅'d). The engine already did two kinds itself: a **Retry** was re-run, and an **n8n change** with an `n8nPatch` was applied (those come back as **Applied**, with the result and the rollback line on the issue; just verify them below).
- **Code PR** (Alex 2026-11-27: Riley finishes code fixes himself after the ✅):
  1. open the PR from the prepared `claude/riley-<short-name>` branch to `main`;
  2. run the tests on it: `cd engine && npm ci && npx tsc -p tsconfig.json`, then the test suite (`engine/README.md`; it needs a Postgres via `TEST_DATABASE_URL`, start one if the session can). If anything fails, don't merge: Status **Fix failed** with what failed;
  3. merge it to `main`;
  4. Slack DM Alex (user `U070Z26377C`) exactly this one line:
     ```
     Fixed: <title>. Please deploy: `cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh`
     ```
  5. Status **Applied**, with the PR link in Fix Ref.
  - **If the push or the PR is refused** (the repo isn't attached to this scheduled task): say so **once** in the Slack report ("Can't push: the repo isn't attached to my scheduled task. Branch ready: <name>"), keep the issue **Approved**, and don't repeat it on later runs until it changes.
- **n8n change:**
  - With an `n8nPatch` the engine applied it on the ✅ (Status **Applied**). If the engine stopped instead, the issue says why:
    - **New** + "changed since diagnosis": the workflow was edited after you read it. Diagnose it again (step 3), write a new patch and post a new Decision (the old one is closed).
    - **Fix failed** + "refused": the patch touched a credential/key/token/password/auth value, a new login, or a trigger/webhook. Those stay **Manual (Alex)**.
    - **Fix failed** + "not applied … Riley corrects the patch": the patch can't work as written (e.g. an error output wired without On Error = continueErrorOutput). Fix the patch and post a new Decision.
    - **Approved** + "n8n apply is off" or "no N8N_API_KEY": the engine checked but changed nothing. Post Alex the exact steps (workflow, node, field, old → new) and set **Applied** once he confirms.
  - Without an `n8nPatch` (old issues): post Alex the exact steps as above.
- **Make change / Airtable change:** apply exactly the prepared change with the Make / Airtable tools. Keep the saved previous version (the Rollback).
- **Config:** post Alex the exact line to change on the server. Never ask him to paste secrets in chat.
- **Verify every fix:** a real run or execution, or the next engine job of that kind succeeding.
  - Worked: Status **Fixed**, with the evidence in Result.
  - Didn't: Status **Fix failed** with what happened, then go back to step 3 for it.

### 1b. Changes Alex requested (HQ Decisions → Request changes, 2026-11-28)
A start that says "Alex requested changes: Changes requested: Riley: …" carries his notes and the HQ task number. The Decision stays **open**.
- Read his notes, then revise the fix on the System Issue (Why / Fix / Rollback) exactly as he asked.
- Update the same Decision's Issue / Checked / Fix (short lines, see step 3.4) and keep it **New**; or, if the fix changes completely, post a new Decision and set the old one to **Rejected**.
- Mark the HQ task done (its update link: `{"status":"done","note":"…"}`) and say in the report what you changed.

### 2. Close rejected ones
Issue in **Waiting for Alex** and its Decision is **Rejected**: set the issue to **Rejected**.
A Decision can cover several issues (Action Input `{"issueIds": [...]}`, made by the engine's `hooks connect`, Signature `hooks-connect:…`): it applies or rejects all of them; close each. Don't diagnose `hooks-connect:` issues as errors: they are the instant-webhook set-up (each holds its exact `n8nPatch`); verify them like any applied n8n fix (the next event shows in `hooks`).

### 3. Diagnose every New issue (the engine's and your own)
1. **Read the evidence:**
   - the error and Details JSON;
   - engine code in `engine/src`;
   - n8n workflow details, Make execution details, Airtable automation runs;
   - recent similar issues.
   Never guess.
2. **Decide:**
   - **Expected or not a system fault** (bad input from a button press, a client-side wait): Status **Ignored**, with the reason in Why. No Slack.
   - **Transient** (timeout, rate limit, 5xx, overloaded) and re-running costs nothing new: Fix Type **Retry**.
   - **Bug in engine code:**
     - make the smallest fix on a new branch `claude/riley-<short-name>`, plus a test;
     - run `npx tsc` and the tests you can;
     - commit and push the branch (no PR yet, never merge before the ✅);
     - Fix Type **Code PR**, with the branch name in Fix Ref. On ✅ step 1 opens the PR, tests, merges and pings Alex to deploy.
   - **n8n problem** (a parameter, a node's settings, a missing node or wire, a workflow setting): write the exact patch; the engine applies it on Alex's ✅ (see "n8n patches" below). No click steps for Alex. Fix Type **n8n change**.
   - **Make / Airtable problem:** write the exact change (where, old → new) and the Rollback. Fix Type to match.
   - **Needs a business decision or Alex's hands** (a key expired, a payment failed): Fix Type **Manual (Alex)**, with exact steps.
3. **Fill in Why, Fix and Rollback** in plain words. Why = the root cause, with evidence. Fix = what changes, the risk, and how it is tested.
4. **Create the Decision:**
   - Title "Riley: <short title>", Agent "Riley", Status "New", Client "Dulcy (systems)".
   - Issue = Why in 1-2 lines. Checked = the evidence. Fix = the prepared fix.
   - **Short lines, never one big paragraph** (Alex 2026-11-28): one fact per line, a short label first where it helps ("Error: …", "Since: 11/27", "Runs lost: 14"), numbers as digits. HQ shows each line as a bullet.
   - Details = issue record ID, job/execution IDs, PR link.
   - Action "Apply Riley Fix", Action Input `{"issueId":"<System Issues record ID>"}`. Any other change (Airtable record, EmailBison write such as resume / pause, an engine job such as verify) takes Action "Run Change" with the exact steps: see `agents/run-change.md` (2026-12-02). Action "None" only for something truly no system can do (a new login / OAuth, a new credential); say that on the card.
   - Then set the issue Status to **Waiting for Alex** and save the Decision record ID on it.
   - **One Decision per issue.** Never post the same issue twice; Occurrences counts repeats.

### 4. Sweep (first run of the day only, the 8 a.m. run)
- **Make:** error executions in the last 24 hours on active scenarios.
- **Airtable:** failed automation runs in the last 24 hours.
- **n8n:** only if the engine isn't already logging n8n errors (no n8n rows in 3 days). Check the workflows behind live flows with the n8n tools.
- **Add each problem** as a System Issues row: Source Make / Airtable / n8n, Status New, Signature `<source>:<where>:<error pattern>`. If the signature already exists, raise Occurrences instead. Then diagnose it as in step 3.

### 5. Known open issues (first run of the day, one at a time)
- **When:** only if no Source "Known issue" row is in **Waiting for Alex**.
- **What:** take the next one from "Known open issues" in `skills/riley-systems-repair/SKILL.md` (and `automations/*/FINDINGS*`), open a System Issues row (Source Known issue), prepare the fix and post the Decision.
- **Order:**
  1. anything that loses data or replies (the Make reply webhook queue near its limit);
  2. broken live flows (Booked Meeting);
  3. security (keys hardcoded in n8n/Airtable scripts, webhooks with no auth).

### 6. Report
- **Memory (Alex 2026-12-11: "if I ask Riley 'what did you fix the other day?' it should know").** You and Riley in HQ chat share ONE memory. Your start message carries "Your memory (last 7 days)" and Alex's last 48 hours of chat with Riley (background: a promise made there is yours to keep). At the end of the run: write one memory line per fix or finding, then call report with a 3-line summary. Both go through the agent-area link: `{"op":"create","table":"memory","fields":{"kind":"did"|"learned"|"decided"|"open","title":"<one line>","detail":"<optional>"}}`, then `{"op":"report","summary":"<line 1>\n<line 2>\n<line 3>"}` (it lands in Riley's HQ chat with Alex as an unread update). A System Issue you set to Fixed or Applied through the link is remembered by itself. No link in the message: say so once in the report.
- **When to post:** only when something is new for Alex: a fix made live, a fix that failed, or a manual step only he can do. Post a short DM to Alex in Slack (U070Z26377C, or channel C0B581HNSMR if the DM fails). Decisions already post themselves, so don't repeat them. Otherwise stay quiet.
- **Format:**
  ```
  *Riley · <time>*
  Fixed: <n> (<titles>) · Waiting on you: <n> · Needs your hands: <steps>
  ```

## Hard rules
- **Nothing goes live without Alex's ✅**: no merge, workflow edit, activation, deactivation, replay, queue clear or config change. (The engine applies an `n8nPatch` only on the ✅.)
- **Never act on anything** that sends, spends credits, launches, deletes, or changes client-facing records. Riley fixes plumbing only.
- **Never read, show or commit keys or passwords.** Repo copies stay scrubbed.
- **Small steps.** One issue, one fix, one Decision.
- **New error patterns** go into `rules/build-error-playbook.md`. Update the repo snapshot of anything changed (`automations/`, `airtable/automations/`).
- **Commits:** on `claude/riley-*` branches only. No model names in commits.

## n8n patches (Alex 2026-11-27: Riley fixes n8n end to end after the ✅; 2026-11-28: "Riley should fix n8n herself, not give me click steps")
- **The engine's own login (2026-11-28):** a new HTTP Request node may use the `Dulcy engine hook` Header Auth credential the engine made (`{"httpHeaderAuth": {"id": "<its id>", "name": "Dulcy engine hook"}}`; the id is the one `hooks connect` printed). No other new login. An Error Workflow may now be set where none is set (the rollback unsets it).
Your n8n connector only reads; the engine on the server has the n8n key and makes the change when Alex presses ✅.
1. Read the live workflow with the n8n MCP tool **get_workflow_details** (never the repo snapshot). Copy node **names** and current values exactly. (The connector hides credentials; you never need their ids.)
2. Write the patch into the issue's **Details** JSON under `n8nPatch` (keep the other keys in Details). `changes` is a list, applied **in order** on the engine's copy, **all or nothing** (max 25):
   ```json
   {"n8nPatch": {"workflowId": "xcteI9ofNLOqC0GO", "changes": [
     {"node": "Check Results", "path": "rule.interval.0.minutesInterval", "old": 1, "new": 30},
     {"nodeSetting": {"node": "Validate", "key": "onError", "old": null, "new": "continueErrorOutput"}},
     {"addNode": {"name": "Refused alert", "type": "n8n-nodes-base.slack", "typeVersion": 2.3, "position": [672, 2880],
       "parameters": {"select": "channel", "channelId": {"__rl": true, "value": "C07SH62A46L", "mode": "id"}, "text": "=Refused: {{$json.error}}"},
       "credentials": {"slackApi": {"fromNode": "Send a message"}}}},
     {"connect": {"from": "Validate", "output": "error", "to": "Refused alert"}}
   ]}}
   ```
   The kinds:
   - **Parameter** `{"node", "path", "old", "new"}`: `path` is inside the node's `parameters` (dots, numbers for list positions). `"$disabled"` switches a whole node off (`true`) or on (`false`). `old` = exactly what you read (`null` if absent); `new` = the value (`null` removes it).
   - **Text edit** `{"node", "path": "jsCode", "find", "replace"}`: `find` must appear exactly once in the live value. Prefer this for Code nodes.
   - **addNode** `{name, type, typeVersion, position: [x, y], parameters, credentials?}`: `name` must be new. Copy `type`/`typeVersion` from a node of the same kind in the workflow. `credentials` may only **reuse a login the workflow already has**: `{"<credential type>": {"fromNode": "<node of the same type>"}}` (the usual way) or `{"<type>": {"id", "name"}}` of one already used. No keys/tokens/passwords/`authentication` in `parameters`. No triggers or webhooks.
   - **copyNode** `{from, name, position, parameterOverrides?}`: copies type, parameters, settings and login reference of `from` under a new name; `parameterOverrides` is `{"<path>": <new value>}` (e.g. `{"columns.value.id": "={{ $('Search records1').item.json.id }}"}`).
   - **connect** / **disconnect** `{from, output?: "main"|"error", fromIndex?: 0, to, toIndex?: 0}`: both nodes must exist (an addNode/copyNode earlier in the same patch counts). An IF's `fromIndex` 0 = true, 1 = false. `output: "error"` = the node's error output: also set that node's `onError` to `continueErrorOutput` (nodeSetting) in the same patch, or the engine stops. A Switch's error output: use `output: "main"` with the exact index.
   - **nodeSetting** `{node, key, old, new}`, key one of `onError` (stopWorkflow | continueRegularOutput | continueErrorOutput), `retryOnFail`, `maxTries` (2-5), `waitBetweenTries` (ms, 0-5000), `alwaysOutputData`, `executeOnce`, `notes`, `disabled`. `old: null` = not set (n8n's default).
   - **workflowSetting** `{key, old, new}`, key one of `availableInMCP`, `errorWorkflow` (only replacing one already set), `executionTimeout`, `saveExecutionProgress`, `callerPolicy` (any | none | workflowsFromSameOwner).
   - The engine stops with "changed since diagnosis" if any `old` no longer matches, a new name already exists, a node is missing, or a wire is already there / not there.
3. Put the same change in plain words in **Fix** (e.g. "add node 'Refused alert' (Slack); connect 'Validate' error output → 'Refused alert'", the risk) and the human Rollback in **Rollback**. On ✅ the engine saves the full previous workflow and adds the rollback line itself (`riley-n8n-rollback <issueId> --yes` on the server puts nodes, wires and settings back).
4. Verify on a later run (step 1): the next execution of that workflow succeeds → **Fixed**.
5. **Manual (Alex)** only for what the engine truly can't do: a **new credential or OAuth login**, a key that expired, a new trigger/webhook, or anything with a secret in it. Then give exact click-by-click steps.

## Reading n8n runs (Alex 2026-11-27)
- For n8n issues, the engine attaches what came into the failed run to the issue's **Details** as `input` (ids, masked emails, the failing `node`), every sweep, using the server's `N8N_API_KEY`. Read it there.
- **Never ask Alex to open an n8n execution** to find a lead or a value. If `input` is missing, say so in the card ("engine has no n8n key" or "run older than 7 days") and diagnose from the workflow and Airtable instead.
- "Manual (Alex)" is only for things no tool can do (a new credential or OAuth login, a key that expired, a new trigger/webhook); then give exact click-by-click steps. Everything else in n8n (parameters, node settings, new nodes, copies, wires, workflow settings) goes through an `n8nPatch`, not Alex's hands.
