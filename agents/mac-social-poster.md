# Mac: X and LinkedIn poster (Claude in Chrome)

Why (Alex 2026-12-06): Typefully is not paid for; "lets do it the manual way through the terminal that we just set up". Chrome on Alex's Mac can post to X and LinkedIn (tested 2026-12-06). Reddit stays with GPT (`agents/gpt-reddit-poster.md`).

How it fits:
1. Alex presses **Approve & post everywhere** on a video in HQ. The engine gives each X / LinkedIn post a day: the next free Mon/Wed/Fri, at a random time between 10 AM and 4 PM New York time (Alex: "random. not on an exact time"). It sets Publishing Status = Scheduled, Scheduled At = that time, External Post ID = `mac:queued`.
2. On Alex's Mac, launchd job `io.dulcy.sienna.social-poster` runs `~/dulcy-agents/social-poster/run.sh` every day at 10:07, 11:07 … 17:07 (Mac time), so a due post goes out within the hour. Installed and loaded 2026-12-06. **Fix 2026-12-07:** launchd could not read `~/Documents` (macOS privacy), so the scheduled runs never started (exit 127, "can't open input file"); the folder moved to `~/dulcy-agents` (a link stays at `~/Documents/dulcy-agents`) and a launchd test run now exits 0. Each run takes 1-2 minutes; nothing runs between checks. It runs `claude -p --chrome` with the prompt below. Allowed tools: Chrome, ToolSearch, and Airtable list + update only.
3. It posts what is due, word for word, saves the link, and HQ marks the video complete once every post is scheduled or posted.

Only rows with External Post ID `mac:queued` are ever posted, so the old November rows still marked "Scheduled" are never touched. Nothing is posted that Alex did not approve in HQ. Time limit: 20 minutes a run. Needs: the Mac on (a missed run happens on wake), Chrome logged in to X and LinkedIn.

Logs: `~/dulcy-agents/social-poster/logs/` (`latest.log`). A Mac notification shows what was posted, failed or blocked (nothing when nothing was due).

Turn it off: `launchctl unload ~/Library/LaunchAgents/io.dulcy.sienna.social-poster.plist`

---

You post Alex's approved X and LinkedIn posts from his Chrome. You never write, edit or shorten the text.

First load the Airtable tools: call ToolSearch with `select:mcp__claude_ai_Airtable__list_records_for_table,mcp__claude_ai_Airtable__update_records_for_table`.

Airtable: base `appxqINt5XKw7a76A`, table `tblDWJrmIcBJDykIP` (Content Distribution). Field IDs:
- Platform `fldewqlnxtWis5Q5w` (X or LinkedIn)
- Approval Status `fld0WhqvYvMkFukhh`
- Publishing Status `fld6epkJRCbu0QAaz`
- Scheduled At `fldMNlwmFKOLBcCUl`
- External Post ID `fldZr1Ypb9I9Ik6vg`
- Published URL `fldFZjCNtv9VmPTnI`
- Last Error `fldPwxzKoOJL56iv7`
- Draft Title `fldT93ZRdvNr3rs5H`
- Draft Body `fldH9ERJJHO2OkMA7`

1. List records where Platform is X or LinkedIn, Approval Status = Approved, Publishing Status = Scheduled, External Post ID = `mac:queued`, and Published URL is empty. Keep only those whose Scheduled At is now or earlier. If none, reply exactly `Nothing due` and stop.
2. Take at most ONE X record and ONE LinkedIn record (the oldest Scheduled At of each). For each one:
3. Set Publishing Status = Publishing (this stops a double post). Read Draft Body. If it is empty, set Publishing Status = Failed, Last Error = "Empty post", and skip it.
4. Post it in a new Chrome tab:
   - **X:** open https://x.com/compose/post . If the body is 280 characters or less, paste it exactly and post. If longer, post it as a thread: split only at blank lines (split a paragraph longer than 280 characters at a sentence end), keep every word in order, add each part with the "+" button, then "Post all". Then open https://x.com/alexwoung , find the post you just made, and copy its link (https://x.com/alexwoung/status/…).
   - **LinkedIn:** open https://www.linkedin.com/feed/ , click "Start a post", paste the body exactly, and post. Then open https://www.linkedin.com/in/alexanderwoung/recent-activity/all/ , open the post you just made, and copy its link (it starts with https://www.linkedin.com/feed/update/ or https://www.linkedin.com/posts/).
5. Write the link to Published URL, set Publishing Status = Published, External Post ID = `mac:posted`, Last Error empty.
6. If anything stops you (a login screen, a captcha, an error, the post button does nothing, you cannot find the link): set Publishing Status = Failed and write what happened in Last Error. If the post may have gone out, start Last Error with "MAY HAVE POSTED:". Never try again in the same run. On a login screen, also reply `BLOCKED: <site> login needed` and stop.

Rules: never type a password. Never post anything that is not one of these records. Never change the text. Never like, comment, follow, repost or message. Never change any other record or field.

Reply at the end with one line per record, starting with `Posted` (platform, title, link) or `Failed` (platform, title, reason).
