# HQ code scrub, 2026-11-28

A static review of the HQ code (`engine/src/hq/*` and `hq/web/src`) for real bugs: React effects,
display math, dates, the API guards and security. I read each path through before calling it a bug.
A parallel browser crawl covered the screens.

**Result: 15 findings. 11 fixed, 4 not fixed (left for Alex).** Server fixes have tests in
`engine/test/hqCodeScrub.test.ts`. Each test fails on the old code; the voice one hangs there.

## Fixed

| # | Finding | Where | Why it is a bug | Fix |
|---|---|---|---|---|
| 1 | An error after a streamed answer started could stop the whole engine | `engine/src/hq/server.ts:1016`, `engine/src/http.ts:89` | The voice turn (`/hq/api/voice/turn`) sends its 200 headers and then streams lines. A failure after that point (for example the usage row insert in `voice.ts` logUse) reached the HQ catch, which called `json()` and wrote headers a second time. That threw `ERR_HTTP_HEADERS_SENT`. The engine's own catch then threw again, and the rejection went unhandled, which stops a Node 22 process (the lead engine runs in it too). Without a crash, the response never ended and the phone waited forever. The same path existed for any error thrown after a route had already answered. | If headers were already sent, both catches end the response and return. |
| 2 | A JSON body of `null` (or `5`, `"x"`) caused a 500 | `engine/src/hq/server.ts:128` (readJson), `engine/src/hq/campaignRoutes.ts:39` (readBody) | Routes read fields off the body (`b.verdict`, `b.url`), so `null` threw a TypeError and the response was "Something went wrong" (500). | Both readers now answer 400 "send a JSON object". |
| 3 | `?limit=-1`, `?limit=2.5` gave 500 | `engine/src/hq/server.ts:910` (/reports), `:822` (/team/conversations) | A negative or decimal LIMIT is a Postgres error. | Whole number, at least 1, at most 50 (reports). Conversations are floored (agentTalk.ts already clamps 1 to 200). |
| 4 | Over-long numeric ids gave 500 | `engine/src/hq/server.ts:899, 913, 950, 963` | `\d+` accepted 25 digits, which is out of range for bigint, and Postgres errored. | `\d{1,15}`, like the other id routes. A bad id is now a 404. |
| 5 | Clients "This month", agency numbers and profit periods used the UTC day | `engine/src/hq/clientDeals.ts:99` (periodRanges) | From 7-8 pm ET the UTC date is tomorrow. On the last day of a month, "This month" became the next month (almost nothing in it) and "Last month" became the current one. Sales and Finances already used the New York day. | `today` is the New York day. |
| 6 | Meetings counted per period by the UTC day | `engine/src/hq/clientProfit.ts:37, 47` (meetingsByWorkspace, readMeetingRows) | A meeting booked at 9 pm ET on the 30th was counted in the next month, and the read's `IS_BEFORE(to)` dropped it. | Counted by the New York day (a plain date stays as written). The read has one day of margin on both ends. |
| 7 | Client portal: today's meetings moved to "past", and "feedback due" was a few hours early | `engine/src/hq/portal.ts:211` (callHappened), `:417` (buildOurMeetings) | Both compared against the UTC date, which turns over at 7-8 pm ET. | Both use the New York day. |
| 8 | Portal deal form: the default "date the deal closed" was tomorrow in a US evening | `hq/web/src/portal/Leads.tsx:207` | `new Date().toISOString().slice(0, 10)` is the UTC date. | The viewer's own local date (`toLocaleDateString('en-CA')`). |
| 9 | Losses showed as "$-1,234", and "$-0" was possible | `hq/web/src/ui.tsx:109` (usd), `hq/web/src/pages/sales/SalesPricing.tsx:12` (money) | Seen on Finances "Net this month / last month", Clients profit and the pricing calculator. | "-$1,234". A value that rounds to 0 reads "$0". |
| 10 | Inbox list: an older answer could replace a newer one | `hq/web/src/pages/Inbox.tsx:65` | Changing tab on page 3 sends two requests (page 3, then page 1, from the page-reset effect), and search sends one per pause. Whichever answer arrives last fills the list, so it could show the wrong tab, page or search. | A request counter: only the newest answer sets the list, the error and the busy state. |
| 11 | Pricing calculator: an older result could replace a newer one | `hq/web/src/pages/sales/SalesPricing.tsx:28-38` | It recalculates every 300 ms while you type, with no ordering, so a slow earlier answer could show numbers for inputs no longer on screen. Switching plan while a recalculation was pending also applied the old plan's inputs. | The same request counter. Switching plan clears the pending recalculation, and leaving the page clears the timer. |

## Not fixed (needs Alex, or not worth a change now)

| # | Finding | Where | Why not fixed |
|---|---|---|---|
| 12 | With `MONEY_REQUIRES_GOOGLE=on`, a password-session owner still sees Ledger's money in places outside the locked routes: the Money pile in Decisions, Today's decision counts, Needs (Ledger money items and reports), Ledger's reports and agent page, and Ledger in chat and voice. | `engine/src/hq/server.ts` (`owner` is used, not `seesMoney`, for decisions, needs, reports, agents and chat); `chat.ts:34` | GUIDE.md lists exactly what the lock covers, and this is not on the list. Whether Ledger's money cards should also need Google sign-in is Alex's call. If yes, the fix is to pass `seesMoney` instead of `owner` on those paths. |
| 13 | Inbox Send on a reply whose linked decision is not a reply card: the Emails row's button is pressed before `decide()`. If `decide()` then refuses (409 already decided, 403 money), the row stays pressed. | `engine/src/hq/inbox.ts:379-380` | Rare. It is a send path, so reordering it needs Alex's OK. |
| 14 | Approving a reply in Decisions does not update the cached Inbox row, so the Inbox can show it as waiting until the cache expires (about 60 s). | `engine/src/hq/decisions.ts` decide / `inbox.ts` cache | Cosmetic and short-lived. |
| 15 | The Teleprompter (`hq/web/src/pages/Content.tsx:424`) and the Decisions and Inbox key handlers re-attach on every render, because inline callbacks are in their effect dependencies. | as listed | Harmless: no focus, fetch or input reset happens (unlike the Sheet and Account bug fixed earlier today). |

## Checked and fine
- Every money route checks the owner on the server. "View as member" downgrades the user and refuses every write. Clients money is removed on the server for members. Decision piles and chat tools filter Money and the owner-only agents.
- Every write checks the same-site Origin and a JSON content type, before any route runs.
- No `dangerouslySetInnerHTML` or `innerHTML`. Links go through `ExtLink` (http and https only) or a server-checked `https://` value. React 19 also blocks `javascript:` URLs, and the CSP has no inline scripts.
- Redirects go only to fixed paths or `cfg.hqPublicUrl`. A `staffUrl` / `redirect` from our own API is the only one the web follows.
- No keys in responses or logs: Connections shows names and states only, and errors are cut to 200-300 characters.
- Promise caches drop a failed read (`data.catch(() => cache = null)`). Writes reset the campaign, content, deliverability, portal and finance caches.
- Polling (Campaign and Lead List 15 s, Echo live 60 s, presence 30 s) and listeners clean up. Rates and percents guard against dividing by 0 (`max(1, …)`, `d > 0 ? … : '–'`).
- Weeks run Monday to Sunday in New York (`today.ts` weekSpans). `dueLabel`, Needs and the Content calendar use the New York day.

## Tests
- `cd engine && npm run build` passes. The full suite on a private database passes: **812 tests, 812 pass, 0 fail**, including the 6 new ones in `engine/test/hqCodeScrub.test.ts`.
- `cd hq/web && npx tsc --noEmit -p . && npm run build` passes.
