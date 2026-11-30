# Test checklist: everything built on 2026-11-30

Tick each one after Alex (or Claude) has seen it work live. "Live" = deployed and tried for real.

## HQ
- [ ] Today, Campaigns, Clients open instantly (warm copies)
- [ ] Chat: talk about a card, "Agreed:" line, Approve from chat
- [ ] Chat: start a campaign from chat ("Atlas, start a campaign for …")
- [ ] Chat: 🎤 dictate (up to 5 min after DICTATE_MAX_SECONDS=300)
- [ ] Chat: files both ways (tested ✅ 11/30)
- [ ] Chat: agents find anything (campaign 607 by id; then the general lookup build)
- [x] Gmail connected in HQ ✅ (Alex 11/30)
- [ ] Chat: ask Cole about an email in your Gmail → he finds it
- [ ] Chat: Cole drafts a reply → card → tap Send → it arrives (Gmail thread / Close)
- [ ] Chat: agents look up any Airtable record / EmailBison campaign by name or id
- [ ] Agents message Alex in chat with one push (Echo/Cole replies, Riley errors)
- [ ] Riley reports n8n errors in chat → then switch off the n8n error emails
- [ ] Josh: Inbox → "Turn on desktop alerts" → a new reply shows a desktop notification
- [ ] Notifications settings per person
- [ ] Request changes example fits the agent
- [ ] Inbox header: switch + Replier settings in the same place in both views
- [x] Talk (voice) greeting plays and the call starts on the earpiece ✅ (Alex 11/30)
- [ ] Urgent call/text names the campaign (client, name, number, bounce %)
- [ ] Two-way urgent call: after the alert, ask a question → short spoken answer; say "bye" to end; transcript in HQ chat "Phone call …"

## Campaigns / lists
- [ ] List size by yield math (Dulcy manufacturers test: real yield reported)
- [ ] SEG exclusion cuts custom mail servers before Verify (MJJ lists)
- [ ] MillionVerifier stall: press Verify and Finalize on the Dulcy manufacturers list → it continues (max one re-upload)
- [ ] Bounce cards: one per campaign part, PAUSED / STILL SENDING, gateway breakdown
- [ ] Spintax pressed automatically after Skip client approval (Dulcy)
- [ ] Campaign Plan Requests table → plans #8–#11 started ✅ (11/30)
- [ ] Several plans per client at once
- [ ] Atlas cards/Client page show emails per interested reply, emails per meeting, interested % of replies (no "% per email")
- [ ] Dulcy manufacturers test: launch → paused at launch → numbers reported

## Deliverability
- [ ] SURBL in the weekly domain blacklist check (Riley card "corrected patch")
- [ ] Dulcy 3,210/day; GMG/MJJ rested inboxes at 0/day ✅ (11/30)

## Client portal
- [ ] Sign-up code email arrives (SMTP 587) ✅ (11/30)
- [ ] Auto-link by contact / website domain (Dulcy via dulcy.io)
- [ ] Header "<Client> × Dulcy", greeting, Next meeting / Book a call
- [ ] Needs your review card → Approve / Request changes
- [ ] Campaign groups; Inactive never shown
- [ ] Period picker (quarters, halves, years, custom)
- [ ] Pages load fast (Home ~2.6 s cold; Onboarding/Documents/Logins < 1 s)
- [ ] Documents upload → visible on the HQ client page
- [ ] Notification settings (client) + Airtable field filled
- [ ] Old Softr review links open the right campaign
- [ ] Tell clients (after the checks above)
