// The shapes /hq/api/portal/* answers (engine/src/hq/portal.ts builds them for the session's client only).
import type { User } from '../api';

export type Health = 'healthy' | 'watching' | 'fixing';
export interface HealthText { status: Health; text: string }
export interface FileRef { name: string; href: string }

export interface Session {
  user: User; client: { name: string };
  channels: { email: boolean; linkedin: boolean; aiCaller: boolean; directMail: boolean };
  /** meeting = Talk with Alexander, training = Sales Training with Alexander (round 2), esp = send.dulcy.io. */
  go: { meeting: string; esp: string; partnership: string; contact?: string; training?: string };
  /** Owner only (round 2): "View as client" (keys, names); readOnly while another client is open. */
  viewer?: { current: string; own: string; readOnly: boolean; clients: { key: string; name: string }[] };
  /** needs = what the Home "Needs you" card lists (the portal's one count badge). */
  badges: { unread: number; tasks: number; review: number; feedback: number; needs: number };
}
export interface Home {
  hello: string; client: string; verdict: string;
  month: { interested: number; booked: number; live: number; sent30: number };
  next: { title: string; day: string; at?: string } | null;
  /** Round 2: the next booked call of each kind; other = booked, kind UNKNOWN (the title does not say). */
  meetings?: { call: NextMeeting; training: NextMeeting; other: NextMeeting };
  /** Round 2: Getting started (onHome while the client is new). */
  pathway?: PathwayT;
  lastBooked: { key: string; name: string; company: string; bookedOn: string } | null;
  tasks: { open: number; top: { key: string; name: string; stage: TaskStage }[] };
  todo: { review: number; feedback: number; unread: number };
  health: HealthText; readAt: string;
  needs: { tasks: Task[]; review: { key: string; name: string }[]; feedback: Meeting[]; onboarding: boolean; count: number };
  results: {
    /** perMeeting (2026-11-30): emails sent ÷ meetings booked in the window; null with 0 meetings ("—"). */
    email: { label: string; now: Win; before: Win | null; perMeeting?: number | null; health: HealthText } | null;
    linkedin: { label: string; now: Win; before: Win | null } | null;
    aiCaller: { label: string; calls: number; answered: number; interested: number } | null;
    directMail: boolean;
  };
  campaigns: Pick<CampaignRow, 'key' | 'name' | 'state' | 'label' | 'group' | 'sent' | 'replies' | 'interested' | 'booked'>[];
  finishedCampaigns: number;
}
export type NextMeeting = { title: string; day: string; at?: string } | null;
export interface PathwayT { steps: { step: string; done: boolean }[]; done: number; next: string; onHome: boolean }
/** One time window of numbers (sent, replies, interested, booked; LinkedIn: sent, accepted, replies, booked). */
export type Win = Record<string, number>;
export type CampaignState = 'review' | 'changes' | 'building' | 'live' | 'paused' | 'finished';
/** The Campaigns page groups (engine portal.ts CAMPAIGN_GROUP): approval · live · preparing · done (Paused / Completed). */
export type CampaignGroup = 'approval' | 'live' | 'preparing' | 'done';
export interface CampaignGroupRow { key: CampaignGroup; label: string; collapsed: boolean; campaigns: CampaignRow[] }
/** The period picker (engine portalPeriods.ts). Values are null when UNKNOWN. */
export type PeriodPreset = 'last7' | 'last30' | 'last90' | 'this-month' | 'this-quarter' | 'quarter' | 'half' | 'this-year' | 'custom';
export interface PRange { from: string; to: string; label: string }
export interface PeriodAnswer { channel: 'email' | 'linkedin' | 'ai'; preset: PeriodPreset; cur: PRange; prev: PRange; available: boolean; now: Record<string, number | null> | null; before: Record<string, number | null> | null; notes: string[] }
export interface CampaignRow {
  key: string; name: string; state: CampaignState; label: string; group: CampaignGroup; contacted: number; sent: number; replies: number; interested: number; booked: number;
  deliverability: Health | null; launch: string; started: string; finished: string;
}
export interface CampaignDetail extends CampaignRow {
  approach: string; thesis: string; targeting: { what: string; value: string }[]; emails: { step: number; subject: string; body: string }[];
  /** The lead list (2026-12-04): name, lead count, Google Sheet link, ICP sentence and the basic filters; null = none linked. */
  list: { name: string; leads: number | null; link: string; icp: string; industries: string; geo: string; size: string; titles: string } | null;
  answer: { feedback: string; changes: string; comments: string; context: string }; canReview: boolean;
  choices: { feedback: readonly string[]; changes: readonly string[]; targeting: readonly string[] };
}
export interface Period { period: string; updated: string; [k: string]: string | number }
export interface EmailResults { active: boolean; periods: Period[]; total: { contacted: number; sent: number; replies: number; interested: number; booked: number }; campaigns: CampaignRow[]; health: HealthText; readAt: string }
export interface LinkedinResults { active: boolean; periods: Period[]; campaigns: { key: string; name: string; status: string; leads: number; sent: number; accepted: number; replies: number; booked: number }[]; readAt: string }
export interface AiCaller { active: boolean; calls: number; answered: number; interested: number; readAt: string }
export interface PipelineLead {
  key: string; name: string; company: string; campaign: string; stage: string; date: string; bookedOn: string; message: string;
  feedback: boolean; feedbackDue: boolean; lastFeedback: { status: string; rating: number } | null; deal: boolean;
}
/** Round 2: the Leads pipeline (columns = the data's stages), the totals strip, server filters and pages. */
export type PipeColumnKey = 'new' | 'talking' | 'booked' | 'held' | 'won' | 'lost';
export interface PipeColumn { key: PipeColumnKey; label: string; count: number; leads: PipelineLead[]; more: boolean }
export interface PipeTotals {
  interested: number; meetings: number; deals: number; dealValue: number;
  /** toMeetingPct = meetings ÷ interested leads (%), null with none; all time (2026-11-30). */
  perMeeting: { value: number; currency: string; paid: number; meetings: number } | null; toMeetingPct: number | null; range: 'All time';
}
export interface Pipeline { columns: PipeColumn[]; total: number; shown: number; totals: PipeTotals; needFeedback: number; deals: { count: number; value: number }; readAt: string }
export interface FeedbackGiven { key: string; status: string; rating: number; comments: string; recording: string; newDate: string; date: string }
export interface LeadDetail {
  key: string; name: string; company: string; email: string; campaign: string; message: string; date: string; stage: string; bookedOn: string;
  /** 2026-11-30 (like the Softr lead page): '' = not known (hidden). The conversation is oldest first.
   *  2026-12-01: job title and company address too (from the lead's sending-tool record when it has them). */
  linkedin: string; phone: string; address: string; title?: string;
  conversation: { who: 'us' | 'them'; at: string; body: string }[];
  feedback: FeedbackGiven[]; deal: { value: number; day: string; type: string; why: string } | null;
  canFeedback: boolean; feedbackDue: boolean; canCloseDeal: boolean; choices: { status: readonly string[]; deal: readonly string[]; stage?: readonly string[] };
}
export interface Lead { key: string; name: string; company: string; email: string; message: string; date: string; status: 'booked' | 'sent'; bookedOn: string }
export interface Meeting { key: string; name: string; company: string; bookedOn: string }
export interface Feedback {
  missing: Meeting[]; given: { key: string; lead: string; name: string; company: string; status: string; rating: number; comments: string; date: string }[]; choices: readonly string[]; readAt: string;
}
export type TaskStage = 'open' | 'blocked' | 'done';
export interface Task { key: string; name: string; details: string; stage: TaskStage; updated: string; files: FileRef[] }
export interface Doc { key: string; title: string; details: string; by: 'you' | 'dulcy'; updated: string; files: FileRef[] }
export interface OurMeeting { key: string; title: string; summary: string; day: string; recording: string }
/** view = 'invoice': the receipt opens (GET /portal/invoice/<key>); '' = not available. */
export interface Bill { key: string; number: string; amount: number; currency: string; day: string; state: string; from: string; to: string; view?: 'invoice' | '' }
/** open (2026-12-01): what "View" opens (a portal path like "lead/<key>"), null = nothing to open. */
export interface Note { key: string; title: string; message: string; kind: string; date: string; open?: { path: string; label: string } | null }
/** Notification settings (2026-12-01): per login, per type, where it goes; the portal always. */
export type NotifyChannel = 'sms' | 'email' | 'slack';
export interface NotifyChannels {
  types: { key: string; label: string; sub: string; channels: Record<NotifyChannel, boolean> }[];
  channels: { key: NotifyChannel; label: string; available: boolean; note: string }[];
  /** This login's own mobile number for texts, "(555) 123-4567", or "" (2026-12-01). */
  email: string; mobile: string; saved: boolean; updatedAt: string | null; canChange: boolean;
}
export interface OnbField { key: string; label: string; kind: 'text' | 'long' | 'url' | 'email' | 'select' | 'multi' | 'files'; group: string; choices: string[]; value: string; files?: FileRef[] }
export interface Calendar { events: { key: string; name: string; what: 'launch' | 'started' | 'finished'; day: string; label: string }[]; readAt: string }
