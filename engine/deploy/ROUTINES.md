# Agent routines: Atlas, Cole, Ada (deep work)

Alex, 2026-12-11: when an HQ chat agent gets a job too big for one chat answer (more than about 40 lookups, many systems, long edits or code), it hands the job to its own Claude Code routine. The routine does the full job and its answer lands back in the **same HQ chat**, and in that agent's memory.

Riley and Sienna already have routines (engine/GUIDE.md, "Agents start instantly"). This page sets up the same thing for **Atlas, Cole and Ada**. Until an agent's routine is set up, its chat says in one line what is missing and answers what it can in chat. Nothing breaks.

About 10 minutes per agent. Do the three agents one after the other, then deploy once.

## 1. Create the routine (claude.ai, once per agent)

In claude.ai → Claude Code → **Routines** → **New routine**:

| Setting | Atlas | Cole | Ada |
|---|---|---|---|
| Name | Atlas deep work | Cole deep work | Ada deep work |
| Repository | `scale-collab/dulcy-os` | `scale-collab/dulcy-os` | `scale-collab/dulcy-os` |
| Prompt (exactly) | `Follow agents/atlas-session.md` | `Follow agents/cole-session.md` | `Follow agents/ada-session.md` |
| Connectors | Airtable, EmailBison, Slack, Google Drive, Google Sheets, DiscoLike, LeadMagic | Close, Fathom, Calendly, Airtable, Slack, Google Drive | Airtable, Slack, Gmail, Google Calendar, Close, EmailBison, Google Drive |
| Schedule | none | none | none |

The connectors are a suggestion: add any others that agent's work needs. The environment network must reach `engine.dulcy.io` (the same as Riley's routine), so the routine can post its answer back.

## 2. Block the dangerous tools (same routine, Permissions)

In the routine's permissions (or each connector's tool list), turn these **off** / put them on **Deny**. The runbooks already forbid them; this makes it impossible.

Required for all three:

| Connector | Deny |
|---|---|
| EmailBison | `send_reply` |
| Gmail | `send_message`, `reply`, `forward` (drafts are fine) |
| Make | `scenarios_delete`, `scenarios_activate` |
| n8n | `archive_workflow` (delete), `publish_workflow` (activate) |

Recommended as well: Close `send_email`, `send_sms` and every `delete_…` tool; Slack `slack_send_message` and `slack_schedule_message` (the routine reports through HQ, not Slack); Google Calendar `delete_event`; Google Drive `trash_file`. The names can show a little differently in the routine screen: block the tool with that name in that connector.

## 3. Add the API trigger and copy the two values

Same routine → **Triggers** → **Add API trigger**. Copy:
- the **fire URL** (`https://api.anthropic.com/v1/claude_code/routines/…/fire`)
- the **token** (shown **once**; if you lose it, make a new trigger)

Keep both on screen for step 4. Do not paste them anywhere else.

## 4. Save them on the server (the values never show on screen)

```
ssh -o ServerAliveInterval=30 root@178.156.132.86
cd /opt/dulcy-os/engine/deploy
cp .env .env.bak-$(date +%F-%H%M) && chmod 600 .env.bak-*
for A in ATLAS COLE ADA; do
  read -r -s -p "$A fire URL: " FURL; echo
  read -r -s -p "$A fire token: " FTOK; echo
  sed -i "/^${A}_FIRE_URL=/d;/^${A}_FIRE_TOKEN=/d" .env
  printf '%s_FIRE_URL=%s\n%s_FIRE_TOKEN=%s\n' "$A" "$FURL" "$A" "$FTOK" >> .env
  unset FURL FTOK
done
grep -c '_FIRE_' .env        # expect 10 with Riley and Sienna (counts lines, shows no values)
```

To add only some agents, change the list (for example `for A in COLE; do`). Do not press Enter on an empty prompt: an empty value would be saved.

## 5. Deploy

After this branch is merged to main:

```
cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh
```

## 6. Check

- In HQ, open Atlas's chat and ask for something big, for example "Do a full health check of every active client's campaigns and tell me what to fix". Atlas answers: "Running the full check now; the answer will land here (usually 5 to 20 min)."
- Team → Atlas → **Instant starts** shows "Started now" with **Open the session** within seconds.
- 5 to 20 minutes later the answer appears in the same chat, starting "Full check done (HQ task #N, time ET)". The HQ task shows Done.
- If Instant starts says "token was refused", do step 4 again for that agent with a fresh token.

## What changes once an agent is set up

- Its chat gets the **hand_to_session** tool (Alex's typed chat only: not voice, not phone calls, not members' chats, not chats an agent opened).
- Its own open HQ tasks and its approved "Manual (Alex)" cards now go to **its own routine** instead of Riley's stand-in worker.
- Limits are the same as Riley's: at most one start per 2 minutes per agent (things inside the window go out together), at most 20 starts an hour. The same job asked twice in one chat while still open answers "Already on it (HQ task #N)".
- Riley and Sienna already work this way (their routines exist). Echo, Scribe, Scout and Ledger answer "not set up yet" until they get a routine: same steps, with their own runbook and `<AGENT>_FIRE_URL` / `<AGENT>_FIRE_TOKEN`.

Code: `engine/src/hq/chatDeepWork.ts` (the tool), `engine/src/agents/fire.ts` (starts and limits), `engine/src/agentArea/link.ts` (`report` with `thread`), runbooks in `agents/`. Tests: `engine/test/deepWork.test.ts`.
