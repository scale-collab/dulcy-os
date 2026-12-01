// The onboarding questions clients are asked TODAY (Alex, 2026-12-01: "show exactly the questions currently asked in the
// live onboarding form"), in the form's order and grouped by its sections. ONE list for every screen: the client portal
// (Account → Onboarding answers) uses it now; HQ's client page can import it (ONBOARDING_SECTIONS / onboardingAnswers).
//
// Source: the live Onboarding form (form page pagGEsFD84Y2Q48Pi, "Onboarding Form🎉", table Onboarding), read
// 2026-12-01. Labels are the form's own words; where the form shows no label, the field's name.
// Left out on purpose:
//   - credentials the form asks for (LinkedIn email, LinkedIn password, 2FA secret key): never shown back (rule 2026-11-26);
//   - questions the form no longer asks (e.g. "Are your ideal clients recently funded?", job postings, the "your clients'
//     story" questions, results, notable case studies) and internal ones (e.g. "Suggested domains for your sending
//     accounts", ci_* fields). Their old answers stay on the record; they are just not shown or edited here.
// When the live form changes, change this list (and only this list).

export type QuestionKind = 'text' | 'long' | 'url' | 'email' | 'select' | 'multi' | 'files';
export interface OnboardingQuestion {
  /** Short stable key (what the browser sends back); the field ID never leaves the server. */
  key: string;
  /** The Onboarding field ID. */
  id: string;
  /** The question as the form asks it. */
  label: string;
  kind: QuestionKind;
  choices?: readonly string[];
  /** The form's section title (no numbering). */
  section: OnboardingSection;
  /** Shown only when another answer has this value (the form's own condition), unless it is already answered. */
  showIf?: { key: string; is: string };
}

export const ONBOARDING_SECTIONS = ['Basic Info', 'Calendar Questions', 'Offer, Fulfillment & Results', 'Proof & Assets', 'Your Ideal Client', 'Goals & Expectations'] as const;
export type OnboardingSection = (typeof ONBOARDING_SECTIONS)[number];

const SIZES = ['1-10', '11-20', '21-50', '51-100', '101-200', '201-500', '501-1000', '1001-2000', '2001-5000', '5001-10000', '10000+'];
const INDUSTRIES = ['ACCOUNTING', 'ADVERTISING AND MARKETING', 'AGRICULTURE AND NATURAL RESOURCES', 'ALCOHOL AND TOBACCO', 'AUTOMOTIVE', 'BIG DATA AND ANALYTICS', 'BIOTECHNOLOGY', 'BLOCKCHAIN AND CRYPTOCURRENCY', 'BUSINESS PRODUCTS AND SERVICES', 'CLOUD COMPUTING', 'COMPUTER HARDWARE AND SEMICONDUCTORS', 'CONGLOMERATES SHELL AND HOLDING COMPANIES', 'CONSTRUCTION', 'CONSUMER PRODUCTS', 'CONSUMER SERVICES', 'CYBERSECURITY', 'DEFENSE AND AEROSPACE', 'E-COMMERCE', 'EDUCATION', 'ENERGY', 'ENGINEERING', 'ENTERTAINMENT', 'ENVIRONMENTAL SERVICES', 'FASHION TEXTILE AND APPAREL', 'FINANCIAL SERVICES', 'FOOD AND BEVERAGE', 'GAMING AND ESPORTS', 'GOVERNMENT SERVICES', 'HEALTHCARE', 'HOSPITALITY', 'HUMAN RESOURCES', 'INSURANCE', 'IT SERVICES', 'LEGAL'];
const CRMS = ['Hubspot', 'Salesforce', 'Pipedrive', 'Zoho', 'Close', 'ActiveCampaign', 'GoHighLevel', 'Monday.com', 'Other (Please specify)'];

const B: OnboardingSection = 'Basic Info', C: OnboardingSection = 'Calendar Questions', O: OnboardingSection = 'Offer, Fulfillment & Results',
  P: OnboardingSection = 'Proof & Assets', I: OnboardingSection = 'Your Ideal Client', G: OnboardingSection = 'Goals & Expectations';

/** Every current question, in the live form's order. */
export const ONBOARDING_QUESTIONS: readonly OnboardingQuestion[] = [
  // I. Basic Info (the form also asks for the LinkedIn email, LinkedIn password and 2FA secret key: never shown back)
  { key: 'company', id: 'fldVkfXhGnNgKwDYN', label: 'Company Name', kind: 'text', section: B },
  { key: 'fullName', id: 'fldaC92hnYYPogUvw', label: 'Full Name', kind: 'text', section: B },
  { key: 'salesPerson', id: 'fldgvimk1wMZjiqdW', label: 'Who takes the sales calls on your team? (This will be who the outreach is sent on behalf of)', kind: 'text', section: B },
  { key: 'senderPhoto', id: 'fldfk5dbCMmOzphAy', label: 'Profile Picture(s) for Email Accounts', kind: 'text', section: B },
  { key: 'website', id: 'fld6EvR6lV0EnmVFK', label: 'Website Link', kind: 'url', section: B },
  { key: 'twoFactor', id: 'fldN7dQJxB9NUKnr3', label: 'Do you have app based 2FA enabled?', kind: 'select', choices: ['Yes', 'No (Please, Enable It)'], section: B },
  // II. Calendar Questions
  { key: 'hasCalendar', id: 'fldlJLGSZvNXtwrbD', label: 'Do you have a link to book meetings?', kind: 'select', choices: ['Yes', 'No'], section: C },
  { key: 'calendar', id: 'fldGfZGcQbaRpzdKU', label: 'Please provide link below', kind: 'url', section: C, showIf: { key: 'hasCalendar', is: 'Yes' } },
  // III. Offer, Fulfillment & Results
  { key: 'sell', id: 'fld1AjmO7gSRAZTnw', label: 'What EXACTLY do you sell?', kind: 'long', section: O },
  { key: 'fulfillment', id: 'fldBdGrbpf3ukfG8F', label: 'Walk us through your fulfillment process from beginning to end.', kind: 'long', section: O },
  { key: 'problems', id: 'fldi996B3unyxPEhw', label: 'What problems typically cause someone to start looking for a solution like yours?', kind: 'long', section: O },
  { key: 'success', id: 'fldh6D7in0eg9LJgI', label: 'What does success look like for your clients?', kind: 'text', section: O },
  { key: 'timeToResults', id: 'fldTSO9lkDq3wTnMX', label: 'How long does it typically take clients to see results?', kind: 'text', section: O },
  { key: 'whyYou', id: 'fldje1pp7U1qllFd1', label: 'Why do clients choose you instead of competitors?', kind: 'text', section: O },
  { key: 'coldOffer', id: 'fldFl5TuTnjWEwVGR', label: 'Do you currently have an ESTABLISHED cold traffic offer?', kind: 'select', choices: ['Yes', 'No (We will help you make one)'], section: O },
  { key: 'giveaway', id: 'fldTD7YpccQjjvtPa', label: 'What could you realistically give away for free?', kind: 'text', section: O },
  { key: 'guarantee', id: 'fldwswWg39Y34CcnG', label: 'What is your risk reversal/guarantee?', kind: 'text', section: O },
  { key: 'pricing', id: 'fldhVMoa5gJ4fBhfB', label: 'How does your pricing work?', kind: 'text', section: O },
  // IV. Proof & Assets
  { key: 'interviews', id: 'fldZ8GmunvMUaaIvU', label: 'Client Interviews/Testimonials/Case Studies', kind: 'long', section: P },
  { key: 'callRecordings', id: 'fldTzgIl8Vk2jyHhR', label: 'Sales Call Recordings', kind: 'long', section: P },
  // V. Your Ideal Client
  { key: 'market', id: 'fldt14pabzQ15V55U', label: 'Who EXACTLY is your Target Market?', kind: 'text', section: I },
  { key: 'dream', id: 'fldF4sn3RBUjgvuy3', label: 'Dream Clients', kind: 'text', section: I },
  { key: 'prospectList', id: 'fldMS7UQ2JXlfxHlH', label: "Do you have a list of prospects/old leads that you'd like for us to start with?", kind: 'files', section: I },
  { key: 'doNotContact', id: 'fldQBMOwu7adM4TQ2', label: 'Do you have a list of contacts who we SHOULD NOT CONTACT? If so, please upload it here (make sure to include company website URLs):', kind: 'text', section: I },
  { key: 'locations', id: 'fldoM5rgmkctQWxmS', label: 'Location(s) of your ideal clients?', kind: 'text', section: I },
  { key: 'titles', id: 'fldW9QJs393tLxwxh', label: 'Job Title(s) of your ideal clients:', kind: 'text', section: I },
  { key: 'size', id: 'fldtq9oNmDpGQJBS6', label: 'Company size of your ideal clients:', kind: 'multi', choices: SIZES, section: I },
  { key: 'industry', id: 'fld75VfkhG2sJLtj2', label: 'Industry of your ideal clients:', kind: 'multi', choices: INDUSTRIES, section: I },
  { key: 'moreIndustries', id: 'fldq8qhOJAZo8jNxj', label: 'Additional Industry(s) of your ideal clients:', kind: 'text', section: I },
  { key: 'excludeIndustries', id: 'fldeFD6sQeMud0rXc', label: 'Are there any industry(s) we should exclude:', kind: 'text', section: I },
  { key: 'revenue', id: 'fld3yHDaw8GR6fE6r', label: 'Estimated Annual Revenue of your ideal clients:', kind: 'text', section: I },
  { key: 'tech', id: 'fldBk15Div5IJon6i', label: 'Are there specific technologies, software, platforms, certifications, or characteristics your ideal clients usually have?', kind: 'text', section: I },
  { key: 'icpOther', id: 'fld3CiMT5oshGMyHj', label: 'Is there anything else we should know about your ideal client?', kind: 'text', section: I },
  // VI. Goals & Expectations
  { key: 'crm', id: 'fldfM1fSpVYD3EGVM', label: 'Which CRM are you using?', kind: 'select', choices: CRMS, section: G },
  { key: 'closedOutbound', id: 'fldgLV2zWRIfBsmVa', label: 'Have you successfully closed clients from outbound before?', kind: 'text', section: G },
  { key: 'coldFunnel', id: 'fldMtIOgjMdf3xtLy', label: 'Do you already have a cold funnel in place?', kind: 'select', choices: ['Yes', 'No (we will help you make one)'], section: G },
  { key: 'salesFramework', id: 'fldHyHU4poFBH5DxD', label: 'Do you have a sales framework for cold leads?', kind: 'select', choices: ['Yes', 'No (we will help you make one)'], section: G },
  { key: 'revenueNow', id: 'fldKCtXxGgpSdXb2D', label: "What's your agency's CURRENT monthly revenue?", kind: 'text', section: G },
  { key: 'revenueGoal', id: 'fldliuriQs0FrR2yT', label: "What's your DESIRED monthly revenue? Target date? Why?", kind: 'text', section: G },
  { key: 'now', id: 'fldAPVf9KrBGa1vTv', label: 'On average, how many sales appointment are you booking per month?', kind: 'text', section: G },
  { key: 'goal', id: 'flds20AzmmjGKmU22', label: 'How many sales appointments would you like to book per month?', kind: 'text', section: G },
  { key: 'team', id: 'fldSDFTGZLea7lQBH', label: 'Are there any additional team members that we should have communication with?', kind: 'text', section: G },
  { key: 'last', id: 'fldquRdtHtWSRLRqL', label: 'Last question - Is there anything else that you would like to mention before we get started?', kind: 'text', section: G },
];

/** The form fields that are credentials: never read for a screen, never shown, never written from one. */
export const ONBOARDING_SECRET_FIELDS = ['fldKXY0EQRQdn6EUV', 'fld30MCMI88q4c3VE', 'fldRvFwsA7NtTwG1e'] as const;

const one = (x: unknown): string => (x === undefined || x === null ? '' : typeof x === 'object' ? String((x as { name?: unknown }).name ?? '') : String(x)).trim();
/** A cell as the text the client typed: a multiple select as "a, b". Pure. */
export const answerText = (x: unknown): string => (Array.isArray(x) ? x.map(one).filter(Boolean).join(', ') : one(x));

/** A conditional question is shown when its condition holds or it already has an answer. Pure. */
export function questionShown(q: OnboardingQuestion, answers: Record<string, string>): boolean {
  if (!q.showIf) return true;
  return (answers[q.key] ?? '') !== '' || (answers[q.showIf.key] ?? '') === q.showIf.is;
}

export interface AnswerFile { name: string; href: string }
export interface OnboardingAnswer { key: string; label: string; kind: QuestionKind; choices: string[]; value: string; files?: AnswerFile[] }
/**
 * The client's answers, section by section in the form's order (for any screen: the portal, HQ's client page).
 * `fields` = the Onboarding record's cells by field ID (or null: no record, every answer ''). Pure.
 */
export function onboardingAnswers(fields: Record<string, unknown> | null): { section: OnboardingSection; questions: OnboardingAnswer[] }[] {
  const files = (x: unknown): AnswerFile[] => (Array.isArray(x) ? x : []).map((a: any) => ({ name: String(a?.filename ?? 'File'), href: String(a?.url ?? '') })).filter((a) => /^https:\/\//.test(a.href));
  const values = Object.fromEntries(ONBOARDING_QUESTIONS.map((q) => [q.key, fields && q.kind !== 'files' ? answerText(fields[q.id]) : '']));
  return ONBOARDING_SECTIONS.map((section) => ({
    section,
    questions: ONBOARDING_QUESTIONS.filter((q) => q.section === section && questionShown(q, values)).map((q) => ({
      key: q.key, label: q.label, kind: q.kind, choices: [...(q.choices ?? [])], value: values[q.key],
      ...(q.kind === 'files' ? { files: fields ? files(fields[q.id]) : [] } : {}),
    })),
  })).filter((s) => s.questions.length > 0);
}
