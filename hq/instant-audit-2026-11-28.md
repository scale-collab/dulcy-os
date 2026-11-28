# Instant audit: every "finished → next step" in the engine and HQ (2026-11-28)

Alex (after a lead-list sample finished at 3:51 and the next step only posted at 4:00): "Throughout the entire
Dulcy HQ, as soon as something finishes it should write back automatically. It shouldn't have to wait for
something to check it. 9 minutes is a valuable amount of time."

Rule logged: `rules/RULES.md` (2026-11-28, "as soon as something finishes it writes back and moves on; timers are
only a backup") and `rules/decisions-log.md`.

**Result:** every engine chain now writes back and moves on the moment the job ends (seconds, not minutes). HQ
starts the work the moment a button is pressed, drops its cached copy, and every open page updates itself
(`GET /hq/api/events`). Three things still need a look because nothing tells the engine: a button pressed in
Airtable itself, a Slack ✅ before Slack Events are on, and n8n's spintax / a client answer in Softr. Those are
now looked at every 30 seconds (only what is waiting), not every 5 minutes.

The settings this assumes are today's server: Airtable webhook "left as is" (no `HOOK_SECRET_AIRTABLE`), so
`AIRTABLE_POLL_MS` = 30 s, `DECISIONS_POLL_MS` = 30 s, `CAMPAIGN_PIPELINE_EVERY_MIN` = 5. Worst case = the longest
wait before the next thing happens.

## 1. Engine chains

| # | Chain (when this ends …) | Before: what it waited on | Before: worst case | After |
|---|---|---|---|---|
| 1 | Lead list step (filters, sample, expand, contacts, verify, enrich, QA, deep review) → result on the Lead List record | the bridge's own timer (kicked only once the Airtable webhook was set up) | 30 s | written at once (bridge kicked at job end); "Running" written at job **start** too |
| 2 | Lead list step → the campaign pipeline's next step | the pipeline read the list before the bridge wrote it, then waited for its sweep | 5 min 30 s (observed 9 min: 3:51 → 4:00) | the bridge writes first, then the pipeline runs (fixed earlier today; kept, tested) |
| 3 | The pipeline presses the next button (Run Company Sample after Check TAM, Find Contacts, Verify, Prepare/Run Enrichment, Automated QA, Skip Enrichment, Build, Launch) → that job starts | the bridge's 30-second look for presses (the pipeline is not a bridge job, so nothing kicked it) | 30 s | the bridge is kicked right after every plan step that presses (`PRESSES` in `instant/afterJob.ts`); the job is queued in the same tick |
| 4 | Atlas plans (`atlas.plan`) → Lead List made with Generate Filters pressed → filters job starts | the bridge's 30-second look | 30 s | kicked at once (atlas.plan is a press step) |
| 5 | Generate Filters → Check TAM (`leadlist.tam`) → Run Company Sample | TAM: queued directly (fine); the sample press waited for the bridge (row 3) | 30 s | at once |
| 6 | TAM (HQ "Check TAM" button) → the count on the list | HQ kicked the bridge (already instant) | ~0 | unchanged + the page updates live |
| 7 | Approval 1 ✅ in HQ → `campaign.plan_approved` → Expand Companies + Scribe starts the copy | HQ kicked the Decisions loop (instant); the Expand press waited for the bridge; the card's result line waited for the Decisions loop | 30 s (press) + 30 s (result line) | press picked up at once, result line written at once |
| 8 | Contact sample approved (✅) → Find Contacts | same as 7 | 30 s + 30 s | at once |
| 9 | Copy (Scribe) done → approval 2 card → Slack | pipeline ran at once; the new card waited for the Decisions loop to post it | 30 s (Slack) + manual refresh (HQ) | posted at once (Decisions loop kicked at every job end); HQ Decisions/Today update live |
| 10 | Copy approved (✅) → Client Review in the portal | result line waited for the Decisions loop | 30 s | at once |
| 11 | Client answers in the HQ portal (approve / changes) → pipeline | the pipeline's 5-minute sweep (no Airtable webhook) | 5 min | the pipeline starts the moment the portal saves the answer |
| 12 | Client answers in Softr / 48-hour auto-approve → pipeline | 5-minute sweep | 5 min | the bridge looks at the waiting plans' campaigns every 30 s and starts the pipeline the moment one changes (`externalWaitPrint`) |
| 13 | Spintax done (n8n writes "Spintax Generated") → Build Campaign | 5-minute sweep | 5 min | ≤ 30 s (row 12's look) |
| 14 | Alex picks inboxes on the Campaign (`need_inboxes`) → Build | 5-minute sweep | 5 min | ≤ 30 s (row 12's look) |
| 15 | Build done (`campaign.build`) → Launch pressed → `campaign.launch` | the Launch press waited for the bridge | 30 s | at once |
| 16 | Launch / pause / senders / top-up (Campaign Center) → result on the Campaign | bridge timer | 30 s | at once |
| 17 | A failed or needs-review list step → plan marked stuck | the pipeline only ran after successes; the sweep found it | 5 min | the pipeline runs after a failed step too (plan shows stuck at once); Riley at once (unchanged) |
| 18 | Bounce check → Atlas's to-do list + the pipeline's 60% trigger | already instant | ~0 | unchanged; Campaigns, Deliverability, Clients pages update live |
| 19 | Account health → its Decisions card → Slack | the Decisions loop's timer | 30 s | at once |
| 20 | Echo drafts (`sean.draft`, follow-ups) → reply card → Slack; the Inbox | Decisions loop timer; Inbox cache 60 s + manual refresh | 30 s (Slack), 60 s + refresh (HQ) | card posted at once; Inbox cache dropped and the Inbox / thread page update live |
| 21 | Decision ✅ in HQ → its action (Riley apply, plan approved, reply send, purchase) | HQ kicked the Decisions loop (instant), then the worker's 2-second idle look | 2 s | the worker wakes the moment the job is queued |
| 22 | That action's job ends → "Done/Failed" on the card + Slack thread reply | Decisions loop timer | 30 s | at once |
| 23 | Inbox Send / Send edited / Skip in HQ → `reply.send` | Decisions loop kicked (instant); the Inbox kept its 60 s cache | 60 s stale list | cache dropped at once, page updates live |
| 24 | Riley: a job fails → `riley.collect`; ✅ "Apply Riley Fix" → `riley.apply` → result | collect: instant; apply result: Decisions loop timer | 30 s | at once |
| 25 | Sienna: idea approved in HQ → script (`sienna.prep`) | instant | ~0 | unchanged; Content page updates live when the script lands |
| 26 | Cole: Fathom → review → card | Fathom hook (instant once set up); card waited for the Decisions loop | 30 s | card at once |
| 27 | Ledger: Slack question → purchase yes/no → card / Slack | Slack Events (instant once set up); card waited for the Decisions loop | 30 s | card at once |
| 28 | Decisions loop write-backs (result lines, new cards, reply queue) | its own 30-second timer, kicked only when both Slack and Airtable webhooks were set up | 30 s | kicked after every job end, always (it is an in-process loop: kicking is always safe) |
| 29 | Bridge write-backs (progress, results, Queued, TAM answers) | its own 30-second timer, kicked only with the Airtable webhook | 30 s | kicked at every bridge job start and end, every press step, every HQ button |
| 30 | Activity Log (written at each job end) → HQ (Today, campaign / client pages) | written at once; HQ showed it after its cache (60 s, clients 5 min) and a manual refresh | 5 min + refresh | caches of that topic dropped at the job end; pages reload live |
| 31 | Any job queued in the engine (webhook, HQ, a job's follow-up) → worker picks it up | the worker's 2-second idle look | 2 s | woken at once (`onEnqueued`) |

## 2. HQ actions

| Press in HQ | Before | After |
|---|---|---|
| Decisions approve / edit / reject | job started at once (Decisions loop kicked); Today / To-do / Inbox showed the old state until refreshed | same start; every HQ write that worked drops the caches it touched and tells the open pages (`publishWrite`, `hq/live.ts`) |
| Decisions "Request changes" | Atlas / Scribe started at once | unchanged + live |
| Campaign / Lead List Center buttons, New campaign, plan approve / rewrite | bridge + Decisions loop kicked; campaigns cache dropped | unchanged + live (the list, campaign and lead list pages follow each step as it runs) |
| Inbox Send / Send edited / Skip | reply queued at once; the Inbox list kept its 60 s cache | cache dropped at once + live |
| Content buttons | content cache dropped; Sienna started on idea approve | unchanged + live |
| To-do, tasks, asks, Fix it | written at once | + live (To-do, Today, Team) |
| Client portal campaign review | written; the pipeline waited for its 5-minute sweep | the pipeline starts now (row 11); HQ campaign pages update live |

## 3. HQ live updates (new)

- **`GET /hq/api/events`** (Server-Sent Events): one stream per open HQ tab. Same session as every HQ route: no
  session = 401, a client (portal) login = 403, not served on the portal host. The session is checked again every
  minute (signed out, disabled = the stream ends); every stream ends after 30 minutes and the browser reconnects.
  At most 8 open streams per person and 300 in all (429 past that).
- **What an event holds:** a topic and at most an Airtable record id (`{"topic":"leadlist","id":"rec…"}`). No data,
  no names, no keys. Bursts go out as one event per topic + id every 250 ms.
- **Who gets what:** owners get every topic. Members (and an owner viewing as a member) never get `content`,
  `sales`, `finance`, nor events from owner-only agents (Ledger, Sienna); their `decisions` events carry no id.
- **Topics and who fires them:** `leadlist`, `campaign` (bridge write-backs, list/campaign jobs, HQ center
  buttons), `decisions` (Decisions loop changes, card-making jobs, HQ decisions), `inbox` (Echo jobs, reply sends,
  Inbox actions), `today`, `needs` (to-do counts), `team` (every job start/end), `deliverability`, `clients`,
  `content`, `sales`, `finance`.
- **Caches dropped on a change:** campaigns + lead lists + their Activity rows (60 s) and the portal's copy, the
  Inbox (60 s), Today's replies/activity (60 s; the EmailBison week totals keep 5 min), Content (60 s), Clients
  (5 min), Deliverability (60 s), Sales (60 s), Finances (5 min).
- **The web app** subscribes once per tab (`hq/web/src/live.ts`), reconnects with a backoff (1 s → 60 s), and
  after a reconnect every page reloads once. Pages that reload live: Today, Decisions (overview; a deck being
  decided is left alone), Inbox and a thread (the reply box keeps what is typed), To-do, Campaigns, Lead List
  Center, a campaign, a lead list, Team, an agent, Content, Deliverability, Clients, a client, Sales. The menu
  counts (Decisions, To-do, Inbox) follow every change (`GET /hq/api/badges`). Hidden tabs reload when shown.
- **Fallback:** while the stream is down, pages look every 60 s (the lead list and campaign pages every 15 s while
  a step runs, as before). While it is up, those two pages keep only their 60-second look as a backup.

## 4. What is still on a timer, and why

| What | Still waits | Why it cannot be instant today | What would make it instant |
|---|---|---|---|
| A button pressed **in Airtable** (Lead List Center / Campaign Center screens) | ≤ 30 s (bridge look) | Airtable is "left as is": no automation tells the engine | HQ's buttons are instant; or the Airtable automation + `HOOK_SECRET_AIRTABLE` |
| A ✅/❌ **in Slack** | ≤ 30 s (Decisions loop look) | Slack Events not on until Alex adds the Signing Secret + Event Subscriptions | Alex's Slack step in "Agents start instantly (engine) → Set it up" |
| Spintax done (n8n), client answer in Softr, 48-hour auto-approve, inboxes picked in Airtable | ≤ 30 s (bridge looks at only the waiting plans' campaigns) | written by n8n / Softr / Airtable, none tells the engine | an n8n HTTP node to `/hooks/n8n` (Riley card + Alex ✅), the HQ portal (already instant) |
| Ideas approved in Airtable's Content Center | Sienna's old 30-minute timer until the Airtable webhook | Airtable left as is | approve in HQ (instant) |
| Phone notifications (Web Push) | the 1-minute watch (steps grouped 60 s, decisions every 2 min) | grouping on purpose (Alex 2026-11-27: several steps = one ping) | not changed in this pass |
| Agent routine starts (Riley, Sienna) | 2-minute window per agent | the routine API's rate limit and "never twice" rule | by design |
| Pipeline waits it sets itself: Check TAM (15 min max), spintax (3 h max), Launch retry (every 15 min while EmailBison loads leads) | as set | time limits, not checks | by design |
| Backup sweeps (pipeline 5 min, Decisions loop 30 s, bridge 30 s, every agent's hourly backup) | as before | kept only as a backup, per the rule | — |

## 5. Code

- `engine/src/instant/afterJob.ts`: always kicks the bridge (bridge jobs, press steps) and the Decisions loop
  (every end); a failed feeder step reaches the pipeline; publishes the job's change.
- `engine/src/instant/live.ts` (new): the in-process "something changed" channel, topic per job kind, cache registry.
- `engine/src/worker.ts`, `engine/src/queue.ts`: "Running" written at job start; the worker wakes on enqueue.
- `engine/src/scheduler.ts`: `bridgeLoopTick` (publishes what the bridge wrote; the 30-second look at waiting
  plans); the Decisions loop's kicked ticks read only reacted Slack messages, and it publishes its changes.
- `engine/src/agents/campaignPlan.ts`: `externalWaitPrint`, `waitsChanged`.
- `engine/src/airtable/bridge.ts`: `bridgeTick` / `syncResults` / `pollTam` report the records they wrote.
- `engine/src/instant/hq.ts`: `review` (a portal answer starts the pipeline).
- `engine/src/hq/live.ts` (new): `GET /hq/api/events`, cache registration, `publishWrite`; `engine/src/hq/server.ts`
  wires them plus `GET /hq/api/badges`.
- `hq/web/src/live.ts` (new) + the pages listed in section 3.
- Tests: `engine/test/instantLive.test.ts` (engine chains with no webhook secrets, press steps, bridge-before-pipeline,
  worker wake, waiting plans, portal answer, publish + caches, role filter, the SSE route: sign-in, client refused,
  member filtering, view-as-member, 429, a signed-out session cannot open one, writes) and the updated `engine/test/instantHooks.test.ts`.
