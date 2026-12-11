# Mac: X and LinkedIn scheduler (Claude in Chrome)

Why: Typefully is not paid for (Alex 2026-12-06), so X and LinkedIn go through Chrome on Alex's Mac. **Changed 2026-12-11 (Alex):** "open it once and then schedule all the posts for the week ... both LinkedIn and X both have scheduled post features ... have the Mac wake up and do the thing too, just like we did for Ledger. In case it's closed ... I'm on a plane". The Mac no longer opens X / LinkedIn every hour to post live: it schedules each post inside X and LinkedIn with their own Schedule feature, so they go out with the Mac off.

How it fits:
1. Alex approves a video's posts in HQ. The engine gives each X / LinkedIn post a time (Scheduled At) and marks it Publishing Status = Scheduled, External Post ID = `mac:queued`.
2. Once a day on the Mac, launchd job `io.dulcy.sienna.social-poster` runs `~/dulcy-agents/social-poster/run.sh`: Sat-Thu 3:57 PM, Friday 5:10 PM (after Ledger's 4 PM Xero run, so they never share Chrome). The Mac wakes at 3:55 PM every day (`sudo pmset repeat wakeorpoweron MTWRFSU 15:55:00`, which also keeps Ledger's Friday wake). A missed run happens when the Mac next wakes.
3. `check.md` (Airtable only, no Chrome, about 30 s): posts X / LinkedIn already put out (`mac:in-app`, time passed 30 min) → Published, External Post ID `mac:posted`, Published URL = the profile page (the scheduled post's own link is not looked up). Then: anything `mac:queued`? No → stop quietly; Chrome is never opened.
4. `prompt.md` (Chrome, 30 minutes at most, up to 12 posts a run): each post later than 20 minutes from now is scheduled inside X or LinkedIn at its time (converted to the Mac's time zone; LinkedIn rounds to 15 minutes and the record's Scheduled At is set to the time actually used), then External Post ID = `mac:in-app`. A post already due (the Mac was off) is posted live, link saved, Published. An X thread X will not schedule is left queued and goes out live on its day. Failures: Publishing Status Failed + Last Error ("MAY HAVE SCHEDULED:" / "MAY HAVE POSTED:" when unsure).

Only `mac:queued` rows are ever touched, and nothing Alex did not approve. Never twice: a row that is no longer `mac:queued` is done. Needs: Chrome signed in to X and LinkedIn. A Mac notification "Sienna: X / LinkedIn" shows what was scheduled, posted, left or failed (nothing when there was nothing new).

First run 2026-12-11 5:07 PM ET (the old hourly slot, already on the new files): 11 posts scheduled in X / LinkedIn (Dec 15-21, X threads included), 1 X thread failed (the composer closed; checked not scheduled, not posted) and was put back to `mac:queued`. 21 later posts wait for the next runs (12 a run).

Logs: `~/dulcy-agents/social-poster/logs/` (`latest.log`). Old hourly version kept in `~/dulcy-agents/social-poster/backup-2026-12-11/`.

Turn it off: `launchctl unload ~/Library/LaunchAgents/io.dulcy.sienna.social-poster.plist`

Files (copies of what is on the Mac; keep both in step): `agents/mac-social-poster/` — `run.sh`, `check.md`, `prompt.md`, `io.dulcy.sienna.social-poster.plist`.
