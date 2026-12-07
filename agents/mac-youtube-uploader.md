# Mac: YouTube uploader (YouTube Studio in Chrome)

Why (Alex 2026-12-07): "when you get to post in YouTube, this is where you kind of get to look it all over before it goes... having Claude take care of the browser and opening up YouTube Studio, making sure it's selected to my account, and then uploading it." Same pattern as the X/LinkedIn poster (`agents/mac-social-poster.md`).

How it fits:
1. In HQ, on a video's **Post on YouTube** step, Alex presses **Upload to YouTube**. HQ shows the title, description, thumbnail link and final video link to check, and asks: Publish now, Schedule (New York time, at least 3 hours ahead), Private (test) or Unlisted.
2. HQ only checks it (finished video, title ≤100, description ≤5000, thumbnail approved, no YouTube link yet) and writes **YouTube Upload (Mac)** (`fld3na3tR1UeHUrsl`) = `queued:public` / `queued:private` / `queued:unlisted` / `queued:schedule:<ISO>`. Cancel clears it while it is still queued.
3. On Alex's Mac, launchd job `io.dulcy.sienna.youtube-uploader` runs `~/dulcy-agents/youtube-uploader/run.sh` at :23 past each hour, 9 AM to 9 PM (Mac time). Three phases:
   - `claude -p prepare.md` (Airtable + Frame.io only, 5 min): takes one queued video, sets `uploading`, gets a temporary Frame.io download link, prints the job. Nothing queued → `Nothing due`, no log kept.
   - `node upload.mjs <job>` (Playwright, Chrome, up to 2 hours): opens `studio.youtube.com/channel/<channel id>/videos/upload`, checks it is Alex's account and the right channel (Alex Woung `UCy81ZFFJdQrAZydCV9XJ4kw`, Alex Woung Raw `UCfXiWoFAPrs2Ll-Ecj-cSJQ`), uploads the video, types the title and description, sets the thumbnail, "not made for kids", the visibility or schedule, waits for the upload, presses Done.
   - `claude -p finish.md` (Airtable only, 5 min): saves the YouTube link and `done: <visibility>`. Public → Publishing Status Published + Published At now; schedule → Scheduled + Published At = the schedule time. A failure writes `failed: <reason>` (starting `MAY HAVE UPLOADED, check YouTube Studio:` when the file may already be on YouTube).
4. HQ shows the link; the video moves on to short clips.

Uses a separate Chrome profile `~/dulcy-agents/youtube-uploader/chrome-profile` (Alex signed in once, 2026-12-07; `node upload.mjs --login` opens it to sign in again). It never types a password. Safe check without uploading: `node check.mjs` (both channels passed 2026-12-07).

Needs: the Mac on and awake, Chrome installed. Logs: `~/dulcy-agents/youtube-uploader/logs/` (`latest.log`, screenshots on failure). A Mac notification "Sienna: YouTube" shows the result.

Not tested yet with a real upload (2026-12-07): YouTube Studio's page can change, so the first run may need its selectors fixed. Test with **Private (test)** first.

Turn it off: `launchctl unload ~/Library/LaunchAgents/io.dulcy.sienna.youtube-uploader.plist`

Files (copies of what is on the Mac; keep both in step): `agents/mac-youtube-uploader/` — `run.sh`, `prepare.md`, `upload.mjs`, `finish.md`, `check.mjs`, `io.dulcy.sienna.youtube-uploader.plist`.
