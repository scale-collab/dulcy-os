# Run Change cards (how any agent or routine makes a change)

Alex 2026-12-02: agents work like employees with full access; his approval is the only gate. Any change in a connected
system is ONE Decision card with **Action = `Run Change`**. On Alex's ✅ the engine runs the steps exactly, in order,
and stops at the first failure. Never make a card with Action `None` for work that changes something: a None card has
nothing to run (that is how MJJ 604 stayed paused after Alex approved it).

## The Decisions row
- Title: what it does, one line. Agent: you. Client: the client. Status: `New`.
- Issue: why, with the numbers. Checked: what you checked.
- Fix (Proposed): list every step in plain words (Alex reads this; auto-approve reads it too).
- Action: `Run Change`
- A step that creates or updates a **System Issue** (Riley's to-do): Alex's ✅ on the card approves it and starts Riley at once (Alex 2026-12-04). New or Waiting for Alex → handled like an Apply Riley Fix ✅. Do not make a separate approval card for it.
- Action Input (JSON):
```json
{
  "steps": [
    { "system": "airtable", "op": "update", "table": "Campaigns", "tableId": "tblAVAA6uBPaMj28P", "record_id": "rec…", "fields": { "fldXXXXXXXXXXXXXX": "value" }, "names": { "fldXXXXXXXXXXXXXX": "Field name" } },
    { "system": "emailbison", "teamId": 72, "client": "Twenty West Media", "method": "PATCH", "path": "/api/campaigns/604/resume" },
    { "system": "engine", "job": "leadlist.verify", "input": { } , "record_id": "rec…" }
  ],
  "follows": "rec… (optional: the card Alex already approved with nothing to run)"
}
```
- In HQ chat use the `propose_change` tool instead: it checks the names, resolves the IDs and writes this row for you.

## Rules
- `airtable`: create / update / delete one record; field IDs (not names) in Action Input; never secret fields
  (keys, passwords, tokens), never computed fields.
- `emailbison`: POST / PUT / PATCH / DELETE on an `/api/` path in ONE workspace (`teamId`), with that workspace's own key.
  Never switch-workspace, users or API tokens.
- `engine`: any engine job kind except purchases and money (`account.approve_purchase`, `atlas.onboard_approve`, `ledger.*`).
- `follows`: when Alex already approved a card that had nothing to run, put its id here; the new card runs on that
  approval (same agent, within 7 days). A delete or anything with money still waits for Alex's own tap.
- Live on the server only with `agent.run_change` in LIVE_STAGES (else it runs as a dry run and says so on the card).
