# Alex's campaign SOP, summarised (source: Drive "X - # 2-Hour Cold Email Campaign SOP", read 2026-11-25)

Rules in `rules/RULES.md` win where they differ. The conflicts are listed at the end.

## Steps (about 2 hours in total)

1. **Define the campaign (10 min).**
   - Write four things:
     - **ICP:** who exactly.
     - **Pain:** one problem only.
     - **Dream outcome:** money, time or status.
     - **Proof:** one client, one source or one specific insight.
   - "Do not move on until this is written."
   - Save it as the Campaign Thesis, named `[CLIENT] ICP - FILTERS - SOURCE (ANGLE)`.
   - The offer comes from the Client Offer Sheet. To build lead magnets, mine sales calls for the top 3 pains, the top 3 reasons people buy and the top 3 reasons they don't.

2. **Pick one structure (5 min).**
   - **Question → Proof → CTA:** when the prospect may not fully see the problem yet.
   - **Offer → Proof → CTA:** when the outcome is already easy to want.
   - "Do not blend them."

3. **Write Step 1 (20 min).**
   - Write 3–5 versions, then choose one winner. "Do not keep rewriting forever."
   - One problem, one proof, one CTA, 30–75 words.

4. **Write Steps 2 and 3 (20 min).**
   - Step 2 clarifies the first email and makes it easier to believe.
   - Step 3 adds trust, proof or ideas.
   - "Do not invent a new offer in the follow-ups."
   - Then add spintax and the signature block.

5. **Checklist (10 min).**
   - Dream outcome, trust and proof.
   - Exactly one CTA, 30–75 words.
   - "Could a scammer have sent this?"
   - "If it passes, stop editing."

6. **Lead filter (15 min).**
   - Write which companies qualify, which titles to keep and cut, and the minimum volume.
   - Run DiscoLike with the ICP prompt and validate the first 100.
   - Scale from the 100 sample by yield math, not fixed rungs (Alex 2026-11-30, RULES.md "Lead lists are sized by yield math"): companies = lead goal ÷ verified leads per company × 1.2, capped by the TAM; then measure the yield and pull only the shortfall. (The old 1,000 → 4,000 → 10,000 rungs are retired.)

7. **Split the list (15 min).**
   - Tier 1 / Tier 2 / Cut.
   - Contacts: leadership, executives, founders and owners. Not entry or mid-level roles.
   - Verify, then upload.

8. **Final send check (10 min).**
   - Why would I care? Why would I believe it? Why reply? Is the ask small?
   - "Rewrite once. Once."

9. **Launch (5 min).**
   - Mon–Fri, 8:XX to 18:XX.
   - Check the copy, leads and variables in EmailBison, add inboxes, launch.
   - LinkedIn (HeyReach) is broken today, so skip it.
   - Text the client.

**Hard rules:**
- No copy while the ICP is fuzzy.
- Don't test five ideas in one campaign.
- Don't reword a script that works.
- Don't chase perfect data.

## Copy rules

- **Length and shape:** 30–75 words, 3–4 sentences, one CTA, one solution. Proof must match the dream outcome.
- **CTA:** answerable in one word. No links. Interest, resource or permissionless. Bare "Interested?" or "Worth a chat?" is too generic.
- **Subjects:** 1–3 words, 3 spintax variants (one each of 1, 2 and 3 words), no punctuation.
- **Style:**
  - Simple words (6th-grade level or lower).
  - Dashes written " - ". No semicolons.
  - Never "this isn't just" or "I am following up".
- **Variables:** `{FIRST_NAME}`, `{COMPANY}` and custom ones. Never spin a variable.
- **Spintax:** `{a|b|c}`, every combination grammatical, at most 4 sets per sentence.
- **Offers:** "Offer is everything". Ideally a lead magnet or front-end offer before the core service.

## Next campaign (SOP method)

- **Email-to-lead ratio near the agency average:** top off with lookalikes.
- **40% or more below it:** same offer, new vertical, as a fresh campaign.
- **Locked into one industry:** a new offer, otherwise copy tests.
- **Also:** mine interested and objection replies plus call notes, and build one angle per buying situation.

## Where the SOP and the skills or engine differ (UNKNOWN until Alex decides)

| Topic | SOP | Skills / engine |
|---|---|---|
| Approvals | none | **Alex twice, then the client** (rule set 2026-11-25) |
| Proof elements | "at least 2" | one strong, a second only if it adds a new reason |
| Variants | 3–5 drafts, ship one | 2–3 labelled variants to test |
| CTA | no "book a call" | a meeting is OK as a clear next step |
| Daily caps | 2,500–10,000 | inboxes × per-inbox limit |
| Scaling | 100 → 1k → 4k → 10k | the size Alex authorised; default 3,000 |
| Next-campaign metric | email-to-lead vs agency average | interested ≥15% of replies, read next to the reply rate: above 6% replies, judge by emails per interested reply and per meeting first (Alex 2026-12-02) |

## How the client approves copy (Alex, 2026-11-25)

In the **client portal** (portal.dulcy.io). The managed path, already live:
1. Campaign Center **Send for approval** sets Workflow Stage = Client Review, Client Review Submitted At = now, Client Review Auto-Approve At = now + 48 weekday hours, and clears Campaign Approval Source.
2. The Airtable automation "Send campaign for client approval" posts the Slack notice and emails the client the portal link.
3. The client clicks Approve or Deny in the portal. With no feedback, n8n "[Campaign Center] Auto-Approve Client Review" sets Workflow Stage = Approved after 48 weekday hours (source "Auto-approved after 48 business hours") and copies the (Review) copy into the live copy fields.
4. Requested changes come back as Client's Feedback / Select Changes → Changes Requested.
