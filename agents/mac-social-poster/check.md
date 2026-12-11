You check Alex's approved X and LinkedIn posts in Airtable. You never open a browser and never change any text.

First load the Airtable tools: call ToolSearch with `select:mcp__claude_ai_Airtable__list_records_for_table,mcp__claude_ai_Airtable__update_records_for_table`.

Airtable: base `appxqINt5XKw7a76A`, table `tblDWJrmIcBJDykIP` (Content Distribution). Field IDs:
- Platform `fldewqlnxtWis5Q5w` (X or LinkedIn)
- Approval Status `fld0WhqvYvMkFukhh`
- Publishing Status `fld6epkJRCbu0QAaz`
- Scheduled At `fldMNlwmFKOLBcCUl` (UTC)
- External Post ID `fldZr1Ypb9I9Ik6vg`
- Published URL `fldFZjCNtv9VmPTnI`
- Last Error `fldPwxzKoOJL56iv7`

1. Posts X or LinkedIn already put out: list records where Platform is X or LinkedIn, Publishing Status = Scheduled and External Post ID = `mac:in-app`. For each whose Scheduled At is at least 30 minutes before now: set Publishing Status = Published, External Post ID = `mac:posted`, and Published URL = `https://x.com/alexwoung` (X) or `https://www.linkedin.com/in/alexanderwoung/recent-activity/all/` (LinkedIn). Change nothing else.
2. New work: list records where Platform is X or LinkedIn, Approval Status = Approved, Publishing Status = Scheduled, External Post ID = `mac:queued`, and Published URL is empty.
3. If step 2 found any, reply with a line starting `WORK` and the count (for example `WORK 4`). Otherwise reply exactly `Nothing to do`.
