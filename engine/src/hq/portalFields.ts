// The Airtable tables and fields the client portal reads and writes (2026-11-26). Taken from the
// Softr portal's own data sources (hq/portal-softr-inventory.md) and airtable/SCHEMA.md. Every read
// names its fields; nothing outside these lists is ever read for a client.
import { ONBOARDING_QUESTIONS, ONBOARDING_SECTIONS, type QuestionKind } from './onboardingQuestions.js';

export const T = {
  tasks: 'tblB97qvoidTSi9Vr',          // Client Tasks
  documents: 'tblwo2vuDBBdOHFsz',      // Documents
  meetings: 'tbldiv2czPkJ1zeQE',       // Client Meetings (meetings with Dulcy)
  invoices: 'tblxGQqMzeEu23iHi',       // Client Invoices
  notifications: 'tblwJK1VB7affamrz',  // Client Notifications
  callFeedback: 'tbljJ0uWryVMuilXn',   // Call Feedback
  closedDeals: 'tblObFlCC7BrdaruO',    // Client Closed Deals
  campaignFeedback: 'tblX4NisPYHJkpZYW', // Campaign Feedback
  emailOverview: 'tblZkEi6qylqfOj9Z',  // Email Analytics Overview
  linkedinOverview: 'tblTEPeaVSGcct8FY', // LinkedIn Analytics Overview
  linkedinCampaigns: 'tbl7s4Q7ccNy5aSSW', // LinkedIn Campaigns
  onboarding: 'tbljhM1JmUwr99tu4',     // Onboarding
  portalUsers: 'tbl8VWzIsWJYJfLUA',    // Portal Users (Softr's users collection)
} as const;

export const TASK = { name: 'fld9ZbsQc4mrQO0GX', description: 'fldaM5Lx0TRzS8yLS', stage: 'fldKNlgMuXrS2TJ9U', client: 'fldmgwSf9NbMgFDCi', attachments: 'fld3c9Dula6AYVZSm', modified: 'fldfAherhhCr9m93D' } as const;
export const DOC = { title: 'fldXo0RIDVSuTMYqF', description: 'fldFQCpqYD5SZRSnV', attachments: 'fldRGhqS4EmziHpu2', client: 'fldFB8kIbhCMHDarP', uploadedBy: 'fldX0AJZstxqFt7bg', internal: 'fld9b4IlPxB9X5oVa', modified: 'fldcrO2luYQ5kok5Q' } as const;
export const MEET = { title: 'fldEitoqz9B06ExOK', summary: 'fldmK5W8UROocJrL0', date: 'fldyAKXA0S55vzYS7', recording: 'fldFMnIpm6b2S5zhL', client: 'fldmvBRq7vliUvJPU', hide: 'fld4MD7KJr1RpbGdc' } as const;
/**
 * Invoices: no Xero link, batch, evidence or coverage field (internal). xeroId (round 2) is read on the server only, to
 * ask Xero for the invoice's public online page ("View invoice"); it never reaches the browser. The table has no PDF
 * attachment field and no public online-invoice URL field (Xero Invoice Link is the staff-only go.xero.com page).
 */
export const INV = { xeroId: 'fldYJ9Ye5xs0otDeE', id: 'fldSTgGRokNJwZp7a', amount: 'fld9hZw9TzROZKmQc', date: 'fldl4ud7hTdlXsSSZ', type: 'fld4EjkIMQbPrW5I3', client: 'fldsMWMdN7B4YkMo8', hide: 'fldpryfkY1uVbeTaL', periodStart: 'fldnQ3R7szCzSEIcJ', periodEnd: 'fldWpHlYz7BNZK0JN', status: 'fldNJY30aY5EZweAX', currency: 'fldIgatj1KUro6wXk' } as const;
export const NOTE = { title: 'fldiwUMk8RoJFV4wJ', message: 'fldqpuxQEANRIdb4C', client: 'fld42VOgZrdKqcVM8', type: 'fldByGNugWy5XO0Br', dismissed: 'flduntfLy4DDoIlDL', created: 'fldeBXp6V15F1NXwj' } as const;
export const CF = { lead: 'fldPDcQp7z50dopLN', status: 'fldXNEJcG9LUnR73H', rating: 'fld1KGADNp3pX2mLi', notes: 'fldZXCeH23P9azJqb', link: 'fldIMEgJzXPjaSCp2', emails: 'fldfSyqD5IEoRy2w7', newDate: 'fldsgmVQKkbAoTvsE', created: 'fld2Vc0nViSuJ0jwb' } as const;
export const DEAL = { lead: 'fldOiKKVLzBQ5UPMj', value: 'fldlDCUqZHM4lci6A', date: 'fldpzEEcRXaLPbatb', type: 'fldC4MEYuOALLMasQ', why: 'fld8azgjeA3IqTuwa', emails: 'flde9Y79JLlFxKdEv', created: 'fldDfY4vXJygKmDeT' } as const;
export const CFB = {
  lead: 'fldq2taQdDUJf2PSs', feedback: 'fldkZ4G8OUsdRRqn9', changes: 'fld3uMxKUpmvChNEb', reviewCopy: 'fldO4YIYkW2d1rTp5',
  size: 'fldNqIRLvlidjQ737', geo: 'fldfLnMSfZeTySOoB', industry: 'fldD1DWI7pyiNDky4', title: 'fldRYGQEJpd7RGe70', context: 'fld95MgtdrrREWWSc', campaigns: 'fld0o42OgSWvwWirn',
} as const;
export const EAO = { period: 'fld2lNnwaEWOXJDbm', client: 'fldzd0LKSIVCPvxOs', contacted: 'fldp5wg8A6XA10bAl', sent: 'fldVs2haZDtFqeYJK', replies: 'fldZPsJKQz1Sn0UJQ', interested: 'fld5OvaOUVdOQZ4wX', booked: 'fldtysdSyWu4GSJkF', updated: 'fldrFsU3zkW0nZJDr' } as const;
export const LAO = { period: 'flduCc6xsfbeCyha3', client: 'fldaLJfTunR6rmU5C', sent: 'fldjpHcc5qimYF06k', accepted: 'fldNzkmv0ITOTJ6eK', messages: 'fldy8A5YEHwAhI3fP', replies: 'fldT9DFOlTmEkFJfP', booked: 'fldnSD9W3gPQDxyQE', updated: 'fld8hQwdDzmOrk5L6' } as const;
export const LIC = { name: 'fldIqrIuJziAvf1n1', clientRecs: 'fldfclKZb0SNQsYxJ', status: 'fldFGS5XOc2pCbf9Y', leads: 'fldUtwAWw3PSUx5Ki', sent: 'fldxdWO9mKpIRmKji', accepted: 'fld1nzYsh20aMqQrI', replies: 'fld7XShLCdt0dmtsN', booked: 'fldBGSLTkAWcwei3C' } as const;
/**
 * Emails fields the portal reads beyond emailsFields.ts EF (2026-11-30, Alex's review): LinkedIn URL and our sending
 * inbox (Inbox Email: its domain is the client's own; never shown), the Campaign link (cleanup), the conversation
 * (read on demand for one lead), and Duplicate Cleanup Archive (the only duplicate-style field on Emails; there is no
 * hide checkbox: `portal-leads-cleanup --apply` writes a PORTAL-HIDDEN line there). There is no address field on Emails.
 */
export const EX = { linkedin: 'fldlC9uaoYyYwFvDz', inbox: 'fldxUxP1jBXt3u7dl', campaignLink: 'fldo7dscqE4vDjOpJ', history: 'fldYocEhrAzRUw9sA', archive: 'fldv2Fme7RGnuDqZ8', replyUuid: 'fldT2Nvl3qPmSMsgb' } as const;
/** Portal Users: never the Password column. */
export const PU = { name: 'fldeUgIKgDSvskRub', email: 'fldE01Huu5atFdpmX', client: 'fldoeEJikSmNTW3Zl', lastSeen: 'fldQK7YYlT52NFgjy' } as const;
/** Campaigns fields the portal reads beyond campaigns.ts KF (thesis and targeting; the review copy is CC.review in scribe.ts). */
export const CX2 = {
  thesis: 'fldlixHfhzrd7nuSc', launch: 'fldhyq0anpSO1r0bV', approach: 'fldclFGDzjg4nvfxL', prep: 'fldMyRtIz3Zm26oiH',
  industries: 'fldBvCyKSzeK2Cz9A', geo: 'fldN9uic8Pf5ELaBo', size: 'fldeuraNTe1vFfre5', titles: 'fldRmUiHXsg4pxzvi',
  // The linked Lead Lists, their lead count and Google Sheet link (lookups the review email reads too).
  lists: 'fld5weZ6ED31dBlaz', leads: 'fldJpLsGPwKlap4qV', listLink: 'fld1a09cUfErXPqIh',
} as const;
/** Workspace IDs: the Logins field (Access & Credentials). Read on demand for one client, never cached, never logged. */
export const WS_LOGINS = 'fld081oco8NBbfI3H';
export const ONB_CLIENT = 'fldNZEHEBArPZSvMZ';

/** The Softr form choices, word for word. "(Internal) Don't Track This Call" is not offered to clients. */
export const CALL_STATUS = ['Qualified', 'Unqualified', 'No Show', 'New Date'] as const;
export const DEAL_TYPES = ['Monthly Retainer', 'One-time Project', 'Pilot / trial', 'Annual contract', 'Pay-per-result', 'Other'] as const;
/** The Emails "Pipeline Stage" choices a client may set by hand (the Softr pipeline board's columns). */
export const LEAD_STAGES = ['New Interested', 'In Conversation', 'Booked Meeting', 'Completed Meeting', 'Closed Deal', 'Closed -- Not Moving Forward', 'Lost'] as const;
export const REVIEW_FEEDBACK = ['Approve Campaign', 'Request Changes'] as const;
export const REVIEW_CHANGES = ['Copy', 'Lead List', 'Entire Campaign'] as const;
export const TARGETING_CHOICES = ['✅ Looks good — keep as is', '🔧 Minor tweaks needed', '⚠️ Too broad — narrow it down', '🎯 Too narrow — expand it', '❌ Not aligned — needs replacement', '💬 Needs discussion on next call'] as const;
export const PERIODS = ['Last 10 days', 'Last 30 days', 'Last 60 days', 'Last 120 days', 'All time'] as const;

/** kind multi = an Airtable multiple-select (several choices; round 2: was written as one string). files = attachments, shown read only. */
export interface OnbField { key: string; id: string; label: string; kind: QuestionKind; choices?: readonly string[]; group: string }
/**
 * Onboarding answers the client may read and edit (SOP 107: "They can edit fields, update answers"): exactly the questions
 * the live onboarding form asks today (Alex 2026-12-01), from the one shared list in onboardingQuestions.ts. Never: the
 * LinkedIn email/password, the 2FA secret, ci_* fields, questions the form no longer asks, internal fields.
 */
export const ONBOARDING_EDITABLE: readonly OnbField[] = ONBOARDING_QUESTIONS.map((q) => ({ key: q.key, id: q.id, label: q.label, kind: q.kind, ...(q.choices ? { choices: q.choices } : {}), group: q.section }));
/** The order the answer groups are shown in (the form's sections). */
export const ONBOARDING_GROUPS = ONBOARDING_SECTIONS;
