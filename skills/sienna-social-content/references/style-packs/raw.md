# Style pack: Alex Woung Raw (long-form, 16:9)

Channel: Alex Woung Raw (`UCfXiWoFAPrs2Ll-Ecj-cSJQ`). Very simple: clean cuts and captions only.

## References
- **The style (Alex, 2026-12-07):** "for raw theyre very simple. they were modeled after the nik setting style of raw videos." Nik Setting's raw channel is **Mr Nik Setting** ([@mrniksetting](https://www.youtube.com/@mrniksetting/videos)): plain lowercase titles, mostly 4-13 minutes. Example: [how i made $5.1m with my personal brand posting just 322 pieces of content](https://youtu.be/vq9Pnk67NkQ), 7:28. Borrow the simplicity, never his voice or branding.
- **Give AI Producer one of Alex's own Raw videos as the reference** (his captions, his look): [The Cold Email Stack I'd Use to Start a Small Agency](https://youtu.be/pLyA6O6KQc4), 11:03, unless Alex names another.
- **Best performers** (YouTube views on 2026-12-07, all-time):

| Video | Views | Length | Age |
|---|---|---|---|
| [Buying a $500k House at 20 years old](https://youtu.be/YDFHpMEJx7s) | 220 | 17:43 | 7 mo |
| [Why Being "Late" is Your Biggest Advantage](https://youtu.be/63dRLodvvFQ) | 76 | 7:59 | 9 mo |
| [I Went to Miami's Biggest Food Show to Network With Strangers](https://youtu.be/bir9j-S7WEk) | 68 | 20:09 | 1 mo |
| [The Cold Email Stack I'd Use to Start a Small Agency](https://youtu.be/pLyA6O6KQc4) | 25 | 11:03 | 11 d |
| [How to Win Back Past Clients and Revive Old Leads](https://youtu.be/sqxV6vwCJww) | 18 | 6:48 | 2 w |

## What the style is
Seen (3 YouTube auto-frames each):
- **pLyA6O6KQc4:** Alex standing in his garage in front of his car, full body to the knees, holding a small mic. Burned-in captions: ALL CAPS, white bold with a dark outline, lower middle, 2-5 words at a time.
- **YDFHpMEJx7s:** one shot of the car alone (a cutaway), then Alex seated at the kitchen island. Captions smaller, white caps, lower middle.
- **Mr Nik Setting (vq9Pnk67NkQ):** footage of him speaking at a room event; no captions in the sampled frames. His caption look on raw videos: UNKNOWN from these frames.

The rules (in force, `editing-brief.md`, `editing-style.md` section 8, RULES.md):
- **Cut:** clean cuts only. Remove filler words, false starts, retakes and dead air over 1 s; keep his natural pace (no jump-cut rhythm, normal pauses stay). Cut points natural, never mid-sentence.
- **Captions: yes**, burned in, matching the real audio (names, numbers as digits, tool names, negations). Caption look per `editing-style.md` section 8 item 5 (Nik Setting look: sentence case, white, subtle shadow, lower middle, 1-4 words). **Case: sentence case on long-form Raw** (Alex 2026-12-07 left it to what reads best; sentence case is easier to read over a whole video).
- **No** graphics, pop-ups, B-roll, sound effects, music, effect transitions or split-screen. One view of Alex.
- **Opening:** starts on his first real sentence. **Ending:** stops on his last useful sentence, no end card.
- **Pace in cuts per minute:** UNKNOWN until AI Producer reads the reference; write it here the first time.

## How Alex records Raw
- On his phone (sources are `IMG_0187`-style files), 16:9, a small mic in hand or clipped on, in different places at home (garage, kitchen, patio), standing or seated, talking straight to the camera (seen in the frames and in `editing-brief.md`).
- Script or notes: UNKNOWN.

## Checklist (check the exact final export, report the score on the HQ task)
1. 16:9, full length, every point he makes still there.
2. Filler, false starts, retakes and pauses over 1 s removed; natural pace kept; no cut mid-sentence.
3. Captions on the whole video, matching the audio word for word in meaning; names and numbers right.
4. Captions readable, never over his eyes, one caption track only (no double captions).
5. No graphics, pop-ups, B-roll, music, sound effects, effect transitions or split-screen.
6. One view of Alex, head and chin in frame.
7. Starts on his first real sentence; ends on his last useful sentence, no end card or black tail.

## Sienna's edit notes (what worked in AI Producer; not Alex's rules)
- 2026-12-08 (How I Pay Myself as an Agency Owner, IMG_0513, project C1NHG987QFFX):
  - Walking selfie shots in a white shirt: AI Producer's plain caption look (white, soft shadow) is hard to read on the shirt. A 3px dark outline (`-webkit-text-stroke`, `paint-order: stroke fill`) fixed it and matches the outlined captions on his own Raw uploads.
  - `build_captions` picks emphasis words even when given none (italic serif); set every word's `"emphasis"` to false and neutralise the `data-emph` rule (keyword highlight is off, editing-style.md section 8.4).
  - Starting a project from the Frame.io link stalled on a 2.1 GB 4K .mov (empty project, no task). Download it with curl, then `sign_upload` + PUT + `start_transcribe_project` worked. Preparing the 4K HDR source then took about 38 min.
  - Clean-up cut: only um/uh, false starts, repeated restarts and pauses over 1 s; "you know" kept. 9:05 → 8:39.

## Alex's notes (newest first; add after every review, his words, dated)
- 2026-12-07: "for raw theyre very simple. they were modeled after the nik setting style of raw videos."
- 2026-12-07 (first AI Producer test, C1NHDV2S9GH6): "the raw looks okay".
