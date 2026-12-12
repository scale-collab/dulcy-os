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

// ---- The first pass of the n8n untracked intake (node "Sentiment", 2026-12-12 live version) ----
// n8n asks this four-way question first; only a reply it does not call Interested goes to the five-way filter above.
export const SENTIMENT_CATEGORIES = ['Not Interested', 'Out Of Office', 'Interested', 'Not Sure'] as const;
export type SentimentCategory = (typeof SENTIMENT_CATEGORIES)[number];
export const SentimentSchema = z.object({ category: z.enum(SENTIMENT_CATEGORIES) });
/** The n8n "Sentiment" instructions, word for word (only the answer format is JSON here). */
export const UNTRACKED_SENTIMENT_PROMPT = `I am going to give you an email reply, and I need you to categorize that reply based on its sentiment into one of four categories:

1. Not Interested
2. Out Of Office
3. Interested
4. Not Sure

IMPORTANT: Automated replies, newsletters, order confirmations, support ticket confirmations, marketing emails, welcome emails, promotional emails, product announcements, and generic customer service auto-responses are NOT interested replies.

If a reply appears automated, classify it as "Out Of Office" unless it clearly contains a human-written positive response to our outreach.

If you are unsure, select "Not Sure". Do not guess.

Priority rules:
1. If the email is automated, a newsletter, a promotion, a welcome email, an order/customer service confirmation, a support ticket response, or a generic autoresponder, classify as "Out Of Office".
2. If the email is a clear rejection, unsubscribe request, or removal request, classify as "Not Interested".
3. If the email is a real human response showing curiosity, asking a question, requesting information, asking to schedule, or forwarding/referring us to the right person, classify as "Interested".
4. If none of the above are clear, classify as "Not Sure".

Not Interested typically includes:
- Unsubscribe
- Not interested
- No interest
- Remove me
- Stop contacting
- Stop
- Kick rocks
- Pound sand
- We are all set
- We are good to go
- Not something we are looking for
- Please remove
- Do not contact
- Thanks for the offer, but no thank you
- fuck off
Enjoy the beach


Out Of Office / Automated typically includes:
- Out of office
- OOO
- Vacation
- Annual leave
- Maternity leave
- Limited access to email
- No longer with the company
- No longer work here
- Retired
- Automated reply
- Automatic reply
- Auto-response
- Autoresponder
- Thank you for contacting
- Thank you for reaching out
- Your case number is
- Your ticket number is
- We received your message
- Message has been received
- One of our representatives will be in touch
- Customer experience team
- Customer support team
- Welcome to
- Thanks for subscribing
- Confirm your email
- Verify your email
- Product announcement
- Newsletter
- Sale
- Promotion
- New collection
- Order confirmation
- Shipping confirmation
- We received your inquiry
- We are excited to learn more about your project 



Interested typically includes:
- Let's talk
- I'm interested
- Yes
- Sure
- Send it over
- Send more information
- Can you send more info?
- How does it work?
- What's the catch?
- What are you selling?
- Let's schedule a call
- Send over some times
- Call me
- This sounds interesting
- Tell me more
- John handles this
- Please contact John
- Forwarding this to the right person

A reply can only be marked Interested if it appears to be written by a real person in response to our outreach.

Do not mark an email as Interested just because it says:
- We look forward to working with you
- We look forward to assisting you
- Someone will be in touch
- Thank you for reaching out
- We received your message

Those are usually automated replies and should be Out Of Office.

RULES:
Respond with only one of these exact category names:
Not Interested
Out Of Office
Interested
Not Sure

Do not explain your answer.
Do not acknowledge the request.
Do not include anything except the category.

Answer with the one exact category name in "category".`;
/** The user message the n8n "Sentiment" node sends. Pure. */
export function sentimentInput(subject: string, body: string): string {
  return `Now please categorize the reply below. \n\nKeep in mind that it could start with words that seem negative but the overall reply be positive (ex: "I never like these type of emails. But yours picked my interest." or "I am not interested right now. But I have a person who is.")\n\nRemember: if this is an automated email, newsletter, welcome email, support ticket confirmation, customer service autoresponder, or promotional email, classify it as Out Of Office, not Interested.\n\nReply:\n\nSubject line: ${String(subject ?? '').slice(0, 300)}\n\nEmail Body:\n${String(body ?? '').slice(0, 8000)}`;
}
