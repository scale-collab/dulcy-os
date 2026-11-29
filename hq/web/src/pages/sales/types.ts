// Round 5 Sales types (engine/src/hq/salesGoals.ts, salesCalls.ts, sales.ts noteActions). Kept here,
// not in api.ts, so the contract page's builder and this one do not edit the same file.
export type GoalKey = 'calls' | 'deals' | 'revenue' | 'cash';
export type GoalStatus = 'hit' | 'on_pace' | 'behind' | 'no_goal';
export interface GoalLine { key: GoalKey; label: string; money: boolean; goal: number | null; actual: number; pct: number | null; expected: number | null; status: GoalStatus; text: string }
export interface SalesGoals {
  month: string; title: string; today: string; dayOfMonth: number; daysInMonth: number;
  goals: { calls: number | null; deals: number | null; revenue: number | null; cash: number | null } | null;
  lines: GoalLine[];
  source: { kind: 'airtable' | 'engine' | 'none'; text: string; reasoning: string; confidence: string; growth: number | null };
  next: { month: string; title: string; calls: number; deals: number; revenue: number; cash: number; growth: number; reason: string } | null;
  warning: string;
  take: { text: string; by: 'cole' | 'rule'; day: string };
  /** The question typed into a new chat with Cole (not sent). */
  ask: string;
  readOk: boolean;
  /** Close → Airtable Won sync (sales.won_sync): null when Close is not connected. */
  wonSync?: WonSync | null;
}
export interface WonSync {
  live: boolean; lastRun: string;
  marked: number; markedThisMonth: number; planned: number; already: number;
  text: string;
  skipped: { oppId: string; leadName: string; wonDate: string; status: 'ambiguous' | 'no_match' | 'failed' | string; note: string; closeUrl: string; fix: { agent: string; title: string; detail: string; queued?: boolean } }[];
}
export type CallStatus = 'Held' | 'Booked' | 'No-show' | 'Canceled' | 'Rescheduled' | 'No outcome' | 'Recorded' | '';
export interface DealCall {
  what: string; name: string; status: CallStatus; day: string;
  about: string; aboutBy: 'fathom' | 'cole' | 'feedback' | '';
  link: string; linkKind: 'fathom' | 'link' | ''; score: number | null; reviewId: number | null;
}
export interface NoteAction { agent: string; title: string; detail: string; queued?: boolean }

// ---------- Round 9 (engine/src/hq/pricingCalc.ts, salesHistory.ts, salesInsights.ts) ----------
/** unknown (2026-11-29): why this average is UNKNOWN (Echo's reply cost before 20 drafts or without the Claude prices); not counted. */
export interface CalcAverage { key: string; label: string; value: number; kind: 'pct' | 'money' | 'number'; source: 'live' | 'default' | 'changed'; note: string; unknown?: string }
export interface CalcLine { key: string; label: string; value: number | null; kind: 'money' | 'number' | 'pct'; note?: string }
export interface CalcResult {
  inputs: { mode: 'meetings' | 'clients'; amount: number; costPerService: number; ltvMonths: number; businessNetRate: number; ownerTakeRate: number };
  averages: CalcAverage[]; funnel: CalcLine[]; volume: CalcLine[]; dulcy: CalcLine[]; client: CalcLine[]; problem: string; readAt: string; emailError: string;
}
export interface HistRate { n: number; of: number; pct: number | null }
export interface HistSide {
  label: string; from: string; to: string; booked: number; showed: number; noShow: number; canceled: number; noOutcome: number; won: number;
  showRate: HistRate; closeRate: HistRate; wonInPeriod: number; daysToClose: { median: number | null; avg: number | null; n: number };
}
export interface BackfillState { status: 'never' | 'running' | 'partial' | 'done' | 'failed'; from: string; phase: string; opps: number; changes: number; runs: number; startedAt: string; finishedAt: string; error: string; autoTries?: number }
export interface SalesHistoryView {
  state: BackfillState; source: { close: 'read' | 'not_read' | 'not_connected'; calendly: 'UNKNOWN'; airtable: 'live' };
  period: import('../../api').SalesPeriodPick | null; now: HistSide | null; prev: HistSide | null; years: HistSide[];
  airtableBooked: { now: number; prev: number } | null; text: string;
}
/** 2026-11-29: the catch-up lists mismatches either way; side = where Won is set on confirm (Close included). */
export interface WonCandidate { key: string; recordId: string; label: string; company: string; source: 'close' | 'signed' | 'airtable'; side: 'airtable' | 'close' | 'both'; wonDay: string; why: string; changes: { field: string; from: string; to: string }[]; oppId: string; closeOpp: string; blocked: string }
export interface SlotLength { minutes: number; source: 'setting' | 'calendar' | 'default'; calendarMinutes: number | null; text: string }
