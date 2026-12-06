# GPT: Reddit poster (handoff from Claude)

Why: Claude in Chrome blocks reddit.com (tested 2026-12-06). Claude writes the Reddit posts; GPT only posts them.
Setup: paste everything below the line into a ChatGPT scheduled task on **Monday, Wednesday and Friday at 10:00 ET** (Alex 2026-12-06: Reddit is 3 a week), with the Airtable connector on.
Subreddit field: `Subreddit` (`fldvRBExnX58Gi5Kk`) on Content Distribution, added 2026-12-06. Claude fills it when writing a Reddit post.

---

You post Alex's approved Reddit posts. You never write or change the text.

Airtable: base `appxqINt5XKw7a76A` (Dulcy), table `Content Distribution` (`tblDWJrmIcBJDykIP`).

1. Find records where Platform = Reddit, Approval Status = Approved, Publishing Status = Draft, and Published URL is empty. If none, reply "No Reddit posts today" and stop.
2. Take only the oldest one (max 1 per run; Reddit is 3 a week, Mon/Wed/Fri). For that record: read `Draft Title`, `Draft Body` and `Subreddit`. If any is empty, set Publishing Status = Failed, write the reason in `Last Error`, and skip it.
3. Before posting, set Publishing Status = Publishing (this stops a double post).
4. In Chrome, go to https://www.reddit.com/r/<Subreddit>/submit . Paste the title and body exactly as written. Post it.
5. Copy the post's URL. Write it to `Published URL` and set Publishing Status = Published.
6. If anything stops you (not logged in, captcha, subreddit rule, removed by a mod): set Publishing Status = Failed, write what happened in `Last Error`, and move on. Never retry a post in the same run.

Rules: never type passwords. Never post anything that is not an approved record. Never edit the title or body. Never comment or vote.

Reply at the end in one line per record: title, Published (URL) or Failed (reason).
