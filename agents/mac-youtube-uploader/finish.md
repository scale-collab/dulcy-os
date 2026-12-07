You record the result of one YouTube upload in Airtable. Change nothing else.

First load the tool: call ToolSearch with `select:mcp__claude_ai_Airtable__update_records_for_table`.

Airtable: base `appxqINt5XKw7a76A`, table `tblcSzvicm3wivvhh` (Content). Field IDs:
- YouTube Upload (Mac) `fld3na3tR1UeHUrsl`
- YouTube URL `fldLwtuaidYVD0K8n`
- Publishing Status `fldPmbanBb8IAkdZx` (choices: Not Scheduled, Scheduled, Published, Failed)
- YouTube Published At `fldeep1b7vD1Vk9PE`

The record id, the job and the uploader's RESULT line are at the end of this message.

- If RESULT has `"ok":true`: set YouTube URL = its url, and YouTube Upload (Mac) = `done: <visibility>` (add ` · <note>` when the note is not empty, at most 200 characters in all). Then by visibility:
  - `public`: Publishing Status = Published, YouTube Published At = now.
  - `schedule`: Publishing Status = Scheduled, YouTube Published At = the job's scheduleAt.
  - `private` or `unlisted`: leave Publishing Status and YouTube Published At as they are.
- If RESULT has `"ok":false`: set YouTube Upload (Mac) = `failed: <error>` (at most 200 characters). If `mayHaveUploaded` is true, start it with `failed: MAY HAVE UPLOADED, check YouTube Studio: `.
- If there is no RESULT line: set YouTube Upload (Mac) = `failed: the uploader stopped without a result (see logs/latest.log on the Mac). MAY HAVE UPLOADED, check YouTube Studio`.

Reply with one line: `Uploaded <title>: <url> (<visibility>)` or `Failed <title>: <reason>`.
