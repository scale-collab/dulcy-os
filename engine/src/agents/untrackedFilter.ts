// The untracked-reply filter (Alex 2026-11-28: "keep the existing filter that drops promotions, other people's
// cold emails, scams, newsletters, auto-replies"). An EmailBison "untracked reply" comes from someone who is not a
// lead in the campaign (a forward to a colleague, a reply to the client's own outreach, or junk). The n8n
// "[INBOX MANAGER] Bison Untracked Replies" intake already filters them: bounces are dropped, then its classifier
// sorts each into Interested / Not Interested / Out Of Office (automatic replies) / Not Sure, and Spam (newsletters,
// promotions, cold outreach, unrelated mail) is dropped. The engine's reply check (inbox.reconcile) only needs this
// when n8n missed a reply, so it reuses that same classifier: the same five categories and the same rules, copied
// from the n8n node "Message a model" (automations/n8n-live-2026-11-17, workflow 40Eey0ohIWGjjEwp). No new filter.
import { z } from 'zod';

export const UNTRACKED_CATEGORIES = ['Not Interested', 'Out Of Office', 'Spam', 'Interested', 'Not Sure'] as const;
export type UntrackedCategory = (typeof UNTRACKED_CATEGORIES)[number];
export const UntrackedSchema = z.object({ category: z.enum(UNTRACKED_CATEGORIES) });

/** The n8n untracked intake's classifier instructions, word for word (only the answer format is JSON here). */
export const UNTRACKED_FILTER_PROMPT = `Classify the newest inbound email reply into exactly one category:
Not Interested
Out Of Office
Spam
Interested
Not Sure

Use only the newest reply. Ignore quoted email history, signatures, prior outbound copy, and forwarded message content unless the newest sender explicitly comments on it.

PRIORITY RULES — apply in this order:

1. AUTOMATION OVERRIDE: If the newest reply is machine-generated or templated, classify it as Out Of Office. This includes out-of-office notices, vacation/leave notices, automatic replies, autoresponders, support-ticket confirmations, contact-form acknowledgements, order/shipping confirmations, welcome messages, and generic customer-service acknowledgements. Phrases such as "automatic reply," "automated response," "we received your message," "thank you for contacting us," "someone will respond," "customer experience team," case/ticket numbers, or similar templated language indicate automation.

An automated message remains Out Of Office even if it provides another person, email address, phone number, department, or alternate contact. Do not classify an automated referral as Interested.

2. NOT INTERESTED: A genuine human rejection, unsubscribe request, removal request, or request to stop contact is Not Interested.

3. SPAM: An unrelated newsletter, promotion, product announcement, sales message, cold outreach, empty-body notice, or new inbound message that is not responding to our outreach is Spam. If it is clearly an automated acknowledgement rather than promotional/unrelated mail, use Out Of Office instead.

4. INTERESTED: Use Interested only when the newest reply appears genuinely human and responds to our outreach with curiosity, a question, a request for information, a request to schedule, a positive acknowledgment, or a human-written referral to the correct person. Examples include "send it over," "tell me more," "let's talk," or "I'm not the right person, but Jane handles this—please contact her."

5. NOT SURE: If the intent or whether the message is human versus automated is ambiguous, classify it as Not Sure. Do not guess.

Important distinctions:
- "Someone will be in touch," "we look forward to assisting you," "thank you for reaching out," and "we received your inquiry" are normally automated and must be Out Of Office.
- An email address or alternate contact alone does not make a reply Interested.
- Only a clearly human referral made in direct response to our outreach is Interested.

Answer with the one exact category name in "category".`;

/** The user message the n8n node sends: subject and body. Pure. */
export function untrackedInput(subject: string, body: string): string {
  return `Now please categorize this reply: \n\nSubject line: ${String(subject ?? '').slice(0, 300)}\n\nEmail Body:\n${String(body ?? '').slice(0, 8000)}`;
}

/** The Emails Lead Status the n8n untracked intake writes for each category ('' = none, its "not sure" path). Pure. */
export function untrackedStatus(c: UntrackedCategory): string {
  return c === 'Interested' ? 'Interested' : c === 'Not Interested' ? 'Not Interested' : c === 'Out Of Office' ? 'Out Of Office' : '';
}
