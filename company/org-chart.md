# Dulcy org chart

Generated from `engine/src/hq/agents.ts` (do not edit by hand: change agents.ts, then run `UPDATE_ORG_CHART=1 npx tsx --test test/orgChart.test.ts` in `engine/`). Source rule: `rules/RULES.md` → "Org chart: who reports to whom" (Alex, 2026-11-30).

## Who reports to whom
- Alex (owner)
  - Ada (COO)
    - Atlas (Client success + campaigns)
      - Scribe (Copy and offers)
      - Scout (Lead lists)
      - Echo (Inbox)
    - Riley (Automation and fixes)
    - Cole (Sales)
    - Ledger (Accountant)
    - Sienna (Content)

## Each agent

| Agent | Role | Reports to | Reports | Works with | Escalates to |
|---|---|---|---|---|---|
| Ada | COO | Alex | Atlas, Riley, Cole, Ledger, Sienna | none | Alex |
| Atlas | Client success + campaigns | Ada | Scribe, Scout, Echo | Riley, Cole, Ledger | Ada → Alex |
| Scribe | Copy and offers | Atlas | none | Scout, Echo | Atlas → Ada → Alex |
| Scout | Lead lists | Atlas | none | Scribe | Atlas → Ada → Alex |
| Echo | Inbox | Atlas | none | Scribe, Cole | Atlas → Ada → Alex |
| Riley | Automation and fixes | Ada | none | Atlas, Echo, Sienna | Ada → Alex |
| Cole | Sales | Ada | none | Echo, Atlas, Ledger | Ada → Alex |
| Ledger | Accountant | Ada | none | Cole, Atlas | Ada → Alex |
| Sienna | Content | Ada | none | Riley | Ada → Alex |
