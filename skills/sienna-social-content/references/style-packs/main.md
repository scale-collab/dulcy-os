# Style pack: Alex Woung Main (long-form, 16:9)

Channel: Alex Woung (`UCy81ZFFJdQrAZydCV9XJ4kw`). Polished founder video, edited like a good human editor would, not like an AI template.

## References
- **The reference (Alex, 2026-12-07: "this was nicely edited by an editor"):** [Why 99% Of Cold Emails Dont Book Meetings And How To Fix It](https://youtu.be/OQEaW7qqcy0), 27:55. Give this one to AI Producer's reference-style skill on every Main edit.
- **Best performers** (YouTube views on 2026-12-07, all-time, so older videos have had longer):

| Video | Views | Length | Age |
|---|---|---|---|
| [The Top 5 Email Verification Tools for 2026](https://youtu.be/PPPDBtXjxII) | 783 | 19:03 | 10 mo |
| [How To Access Your Entire TAM For Outreach (Discolike)](https://youtu.be/v2jGMnQ6aYk) | 473 | 27:23 | 7 mo |
| [The Most Profitable Niches for B2B Cold Email](https://youtu.be/fDuF7dP9Q0Q) | 464 | 13:47 | 1 y |
| [Google Just Killed Cold Email](https://youtu.be/fgeMM_Vfj7k) | 230 | 12:41 | 1 y |
| [Why having a cold traffic friendly offer will do 80% of the work](https://youtu.be/MmryvD9VIDQ) | 228 | 19:52 | 8 mo |

The newest Main long-form (Nov 2026) are at 17-62 views. Per-video stats from HQ (`hq_content_posts`) were not read for this pack.

## What the style is
Seen (3 YouTube auto-frames each, from 25/50/75% of the video):
- **Reference (OQEaW7qqcy0):** Alex at his desk, chest-up, centred, glasses, gray wall with purple/blue light, black chair. No captions in the sampled frames.
- **Top performer (PPPDBtXjxII):** a wider desk shot (mic on an arm, monitors behind), and a full-frame screen share of the tool's website with a small webcam picture-in-picture bottom right. No captions.

The rules (in force, `editing-brief.md` and RULES.md 2026-12-07):
- **Cut:** balanced. Remove false starts, retakes, empty pauses, filler, tangents, repeated points. Keep every real point and the setup an example needs. His voice stays direct and conversational.
- **Pop-ups and graphics: required** (AI Producer's AI edit). Light and useful: a small label, a simple diagram, a number he says, a tool name, a readable crop of a real screen. One on screen at a time. A cuts-only Main edit is not done.
- **Screen shares:** full frame or picture-in-picture, zoomed until the text reads on a phone.
- **Captions: none** burned in (YouTube captions only).
- **Look:** clean, no stock B-roll, no shakes, flashes or glitch transitions, no "massive text" opener, no music, no sound effects.
- **Opening:** says who he is and what you'll get in under 30 s. **Ending:** stop on his last useful sentence; no QR or end card, no music tail.
- **Reference measured (Sienna, 2026-12-12, from the downloaded reference OQEaW7qqcy0, 27:54; ffmpeg scene changes + stills, not AI Producer's paid reading):**
  - **Picture changes:** 48 big scene changes in 27:54, about 1.7 a minute (title cards, screen pages, pop-ups). Hard cuts between beats; between jump cuts the speaker framing changes (wide chest-up vs. a tighter shot).
  - **Pop-up look:** bold white sans-serif headline at the bottom centre over the speaker, a smaller white line under it (e.g. "98 meeting in 30 days", "They can spot templates / and understand that its a cold email"); a soft dark shade behind, no box.
  - **Title cards:** full frame, deep blue-purple gradient (about #1a0080 to near black), bold white title in the centre ("Why Smart Business Owners Still Struggle With Outbound", "The Real Reasons Cold Emails Fail").
  - **Screen pages:** the doc as a white rounded card on the blue-purple gradient, his webcam as a rounded card to the right, slowly pushing in.
  - **Opening:** a handwritten-style name label with an arrow next to his head; small app-logo icons pop in when he names a tool.
  - **No** captions, music, shakes or flashes seen.
  - **First AI Producer edit to this pack (Every Cold Email Mistake, 2026-12-12):** 50 pop-ups/graphics in 30:20 (about 1.6 a minute): bottom headline pop-ups, chip lists at the bottom, full-frame purple cards for numbers and comparisons, Inter ExtraBold/SemiBold. Alex fills most of the frame, so side cards cover his face: put lists at the bottom, not on a flank.

## Thumbnails (Alex 2026-12-09: "they should be closer to what i had before")
Reference: his own past Main thumbnails, Frame.io Style References `MAIN-PAST-THUMBNAILS.jpg` (12 of them: "Cold Email Secret 2026", "How to Sell Anything", "Is Clay.com still worth it?", "Old way / New way", "$12,675/Month", "5 Clients /Day", "My Biggest Scaling Mistakes", "The Perfect Cold Email", "Best Email Verification Tools", "Fix Your Email Deliverability", Spintax inbox/spam).
- Alex chest-up cut-out, glasses, gold chain, plain tee, looking at the camera; poses: finger on lips, hand on chin, calm confident, pointing at the card.
- Near-black background with one strong glow (blue-purple, red, green) or clean white.
- 2-4 huge words, heavy sans-serif, key word on a yellow (or red) highlight box.
- One or two realistic app cards that prove the point: Gmail email, Calendar "85 Meetings booked!", Stripe "$2,350 Received", Inbox/Spam counts, a comparison table, a tool logo. Optional red arrow or dashed outline.
- Engine: `mainPrompt` / `MAIN_LOOKS` in `engine/src/hq/contentThumb.ts` (rotates pose, glow, card, side only).

## How Alex records Main
- At his desk, seated, facing the camera, mic on an arm, glasses; screen shares of the tools he talks about (seen in the frames above).
- Recorded on the computer (unnamed OBS recordings, per `editing-brief.md`), 16:9.
- **Script (Alex 2026-12-07):** he reads Sienna's script (Script field) on a teleprompter. Each section opens with a MUST HIT line; `[SCREEN: …]` cues say what is on screen. The editor follows those cues (checklist 10).
- Camera model, mic: UNKNOWN.

## Checklist (check the exact final export, report the score on the HQ task)
1. 16:9, full length, nothing real cut out (every point he makes is still there).
2. No false starts, retakes, dead air or repeated takes left.
3. Pop-ups and graphics present; report how many. At least one wherever he names a number, a tool or a list.
4. Each graphic is readable on a phone, matches what he says at that moment, and sits away from his face.
5. No burned-in captions.
6. Screen shares readable (zoomed or cropped), no private or client data visible.
7. No shakes, flashes, glitch or whip transitions, no stock B-roll, no music or sound effects.
8. Opening gets to the point within 30 s; ending stops on his last useful sentence, no end card.
9. Names and numbers in graphics are right (Alex Woung, Dulcy, EmailBison, DiscoLike, Clay, LeadMagic, MillionVerifier, Smartlead; numbers as digits, only ones he said).
10. Every `[SCREEN]` cue in the script that he actually covered has its screen, slide or graphic at that moment; report cues used and any skipped.

## Alex's notes (newest first; add after every review, his words, dated)
- 2026-12-07: "this was nicely edited by an editor" (OQEaW7qqcy0, chosen as the Main reference).
- 2026-12-07: Main must have AI pop-ups and graphics ("yes it is supposed to"); no captions on Main ("main videos should not have it").

- **2026-12-10:** Main thumbnails must not repeat. Each one rotates a format (big words, one app card, before/after, big number, face close-up, one object, versus), background and pose. Only Alex's look (glasses, gold chain) and the bold, clean quality stay the same.
