// HQ AI replier page, the rest of Alex's Airtable "Dulcy Reply Agent" controls (Alex 2026-12-01: "make it match my
// Airtable setup exactly"). These settings live inside the JSON fields of the Reply Agent settings row, under the same
// keys the Airtable custom element (Inbox Manager → Dulcy Reply Agent, read 2026-12-01) reads and writes:
//   Calendar Settings JSON   disableTimes, disableLinks, autoBookProspectLink, bookingOnBehalfName, bookingOnBehalfTitle,
//                            customFormat, day, date, joiner, ampm, timezoneStyle, omitZero (Availability and booking
//                            controls; Meeting time format)
//   Routing Settings JSON    sameDayAlerts, alertOwner (Same-day call instructions); groups (reply controls, replier.ts)
//   CC BCC Settings JSON     autoDeactivateGeneration (Automatic reply limits); ccEnabled, cc, ccScope, ccTypes,
//                            bccEnabled, bcc, bccScope, bccTypes (CC, BCC and delegated replies)
//   Response Settings JSON   notInterestedMode, notInterestedInstructions, aggressiveness, finalCourtesyNudge (Not
//                            interested response); delegatedEnabled, disableDelegatedOOO (delegated replies)
//   Follow-up Plan JSON      enabled, skipWeekends, skipHolidays, steps[{delay, unit, calendar, slots, message}]; as in
//                            Airtable, the weekday/holiday switches also write Exclude Weekends / Exclude US Holidays
//   Objective Settings JSON  goal, customGoal, language; dncEnabled, dncSource, dncColumn (Stop-response list: a Google
//                            Sheet link the engine reads, 2026-12-01; was "not connected")
//   Knowledge Base JSON      enabled (Allow the agent to share approved assets)
// Every other key of each JSON is kept. Round robin (nothing acts on it) is never written; "skip calendar check" was
// removed (2026-12-01: the calendar is always checked); the new email to a referred contact is no longer locked: it
// follows the Delegated class's send mode, with "Email the referred person" (delegatedEnabled) as its ON/OFF. Pure.

export const CAL_OPTIONS = {
  day: ['Short', 'Full', 'None'], date: ['MM/DD', 'Month D', 'None'], joiner: ['@', 'at', '-'], ampm: ['Lowercase', 'Uppercase'], timezoneStyle: ['Lowercase', 'Uppercase', 'None'],
} as const;
export const GOALS = ['Schedule a Meeting', 'Other'] as const;
export const LANGUAGES = ['English', 'Spanish', 'French', 'German'] as const;
export const NI_MODES = ['Dynamic AI', 'Template'] as const;
/** The reply types CC/BCC can be limited to (Airtable's INTENTS list). */
export const COPY_TYPES = ['Interested', 'Info Request', 'Meeting Request', 'Cost Objection', 'Process Objection', 'Not Interested', 'Out of Office', 'Check Back Later', 'Referred', 'Wrong Person', 'Unsubscribe', 'Hostile'];

export interface CalendarPrefs {
  disableTimes: boolean; disableLinks: boolean; autoBookProspectLink: boolean; bookingOnBehalfName: string; bookingOnBehalfTitle: string;
  customFormat: boolean; day: string; date: string; joiner: string; ampm: string; timezoneStyle: string; omitZero: boolean;
}
export interface SameDay { sameDayAlerts: boolean; alertOwner: string }
export interface Limits { autoDeactivateGeneration: number }
export interface FollowupStepIn { delay: number; unit: 'hours' | 'days'; calendar: boolean; slots: boolean; message: string }
export interface Followups { enabled: boolean; skipWeekends: boolean; skipHolidays: boolean; steps: FollowupStepIn[] }
export interface NotInterested { mode: string; instructions: string; aggressiveness: number; finalCourtesyNudge: boolean }
export interface Copies {
  ccEnabled: boolean; cc: string[]; ccScope: 'all' | 'selected'; ccTypes: string[];
  bccEnabled: boolean; bcc: string[]; bccScope: 'all' | 'selected'; bccTypes: string[];
  delegatedEnabled: boolean; disableDelegatedOOO: boolean;
}
export interface Objective { goal: string; customGoal: string; language: string }
/** The client's Google Sheet of addresses that must never get a reply (Objective Settings JSON dnc* keys). */
export interface StopList { enabled: boolean; url: string; column: string }
export interface ReplierMore {
  calendar: CalendarPrefs; sameDay: SameDay; limits: Limits; followups: Followups; notInterested: NotInterested; copies: Copies; objective: Objective; shareAssets: boolean; stopList: StopList;
}
export const MORE_KEYS = ['calendar', 'sameDay', 'limits', 'followups', 'notInterested', 'copies', 'objective', 'shareAssets', 'stopList'] as const;
export type MoreKey = typeof MORE_KEYS[number];
/** Shown, never written by HQ (Airtable marks them "not connected" / "not supported"). */
export interface MoreFixed {
  roundRobin: boolean; alertOwnerResolved: string; requiredFields: string[]; planSaved: boolean;
}

/** The raw JSON texts (and the two checkbox fields) of one settings row. */
export interface MoreRaw { calendar: string; routing: string; ccBcc: string; plan: string; response: string; objective: string; knowledge: string; noHolidays: boolean }

const obj = (s: string): Record<string, any> => { try { const j = JSON.parse(s || 'null'); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; } };
const str = (x: unknown, d = '') => (typeof x === 'string' ? x : x === undefined || x === null ? d : String(x));
const bool = (x: unknown, d: boolean) => (typeof x === 'boolean' ? x : d);
const pick = (x: unknown, opts: readonly string[], d: string) => (typeof x === 'string' && opts.includes(x) ? x : d);
const emailList = (x: unknown): string[] => [x].flat().flatMap((e) => String(e ?? '').split(/[;,\s]+/)).map((e) => e.trim().toLowerCase()).filter(Boolean);

/** Echo's default plan when none is saved (agents/followupPlan.ts DEFAULT_PLAN, in days). */
const DEFAULT_STEPS: FollowupStepIn[] = [
  { delay: 2, unit: 'days', calendar: false, slots: false, message: 'Pick up the open question or promised next step from the last messages. One short, useful line, then one clear next step (a call).' },
  { delay: 3, unit: 'days', calendar: false, slots: false, message: 'Add one genuinely new, true point tied to what the prospect said (no invented proof). End with one easy question.' },
  { delay: 5, unit: 'days', calendar: false, slots: false, message: 'Respect their timing: one low-pressure question on whether this is still a priority or when to check back.' },
];

/** The row's JSON → the page's values. Where a key is missing, what Echo / the sender really does. Pure. */
export function moreOf(r: MoreRaw): { more: ReplierMore; fixed: MoreFixed } {
  const cal = obj(r.calendar), rt = obj(r.routing), cc = obj(r.ccBcc), plan = obj(r.plan), resp = obj(r.response), ob = obj(r.objective), kb = obj(r.knowledge);
  const planSaved = !!r.plan.trim() && Object.keys(plan).length > 0;
  const steps: FollowupStepIn[] = Array.isArray(plan.steps) ? plan.steps.map((s: any) => ({
    delay: Number(s?.delay) > 0 ? Number(s.delay) : 1, unit: s?.unit === 'hours' ? 'hours' : 'days', calendar: s?.calendar === true, slots: s?.slots === true, message: str(s?.message),
  })) : [];
  const scope = (x: unknown): 'all' | 'selected' => (x === 'selected' ? 'selected' : 'all');
  return {
    more: {
      calendar: {
        // Echo offers times / links unless these are true (agents/settings.ts), so a missing key reads as off.
        disableTimes: cal.disableTimes === true, disableLinks: cal.disableLinks === true, autoBookProspectLink: cal.autoBookProspectLink === true,
        bookingOnBehalfName: str(cal.bookingOnBehalfName), bookingOnBehalfTitle: str(cal.bookingOnBehalfTitle), customFormat: cal.customFormat === true,
        day: pick(cal.day, CAL_OPTIONS.day, 'Short'), date: pick(cal.date, CAL_OPTIONS.date, 'MM/DD'), joiner: pick(cal.joiner, CAL_OPTIONS.joiner, '@'),
        ampm: pick(cal.ampm, CAL_OPTIONS.ampm, 'Lowercase'), timezoneStyle: pick(cal.timezoneStyle, CAL_OPTIONS.timezoneStyle, 'Lowercase'), omitZero: bool(cal.omitZero, true),
      },
      sameDay: { sameDayAlerts: bool(rt.sameDayAlerts, true), alertOwner: str(rt.alertOwner) },
      limits: { autoDeactivateGeneration: Number.isInteger(Number(cc.autoDeactivateGeneration)) && Number(cc.autoDeactivateGeneration) > 0 ? Number(cc.autoDeactivateGeneration) : 0 },
      followups: planSaved
        ? { enabled: plan.enabled !== false, skipWeekends: plan.skipWeekends !== false, skipHolidays: bool(plan.skipHolidays, r.noHolidays), steps }
        : { enabled: true, skipWeekends: true, skipHolidays: r.noHolidays, steps: DEFAULT_STEPS.map((s) => ({ ...s })) },
      notInterested: {
        mode: pick(resp.notInterestedMode, NI_MODES, 'Dynamic AI'), instructions: str(resp.notInterestedInstructions),
        aggressiveness: Number(resp.aggressiveness) === 2 ? 2 : 1, finalCourtesyNudge: resp.finalCourtesyNudge === true,
      },
      copies: {
        ccEnabled: cc.ccEnabled === true, cc: emailList(cc.cc), ccScope: scope(cc.ccScope), ccTypes: Array.isArray(cc.ccTypes) ? cc.ccTypes.map(String) : [],
        bccEnabled: cc.bccEnabled === true, bcc: emailList(cc.bcc), bccScope: scope(cc.bccScope), bccTypes: Array.isArray(cc.bccTypes) ? cc.bccTypes.map(String) : [],
        delegatedEnabled: bool(resp.delegatedEnabled, true), disableDelegatedOOO: bool(resp.disableDelegatedOOO, true),
      },
      objective: { goal: pick(ob.goal, GOALS, 'Schedule a Meeting'), customGoal: str(ob.customGoal), language: str(ob.language) || 'English' },
      shareAssets: kb.enabled !== false,
      stopList: { enabled: ob.dncEnabled === true, url: str(ob.dncSource), column: str(ob.dncColumn) || 'STOP_RESPONSE' },
    },
    fixed: {
      roundRobin: rt.roundRobin === true,
      alertOwnerResolved: rt.alertOwnerSlackId && rt.alertOwner && rt.alertOwner === rt.alertOwnerResolvedLabel ? str(rt.alertOwnerName || rt.alertOwner) : '',
      requiredFields: Array.isArray(cal.requiredFields) ? cal.requiredFields.map(String) : [], planSaved,
    },
  };
}

const isEmail = (e: string) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e) && e.length <= 200;
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
type Check<T> = { value: T } | { error: string };

/** One sent block, checked and filled onto the current value (the same rules as the Airtable save). Pure. */
export function checkMore<K extends MoreKey>(k: K, input: unknown, cur: ReplierMore[K]): Check<ReplierMore[K]> {
  if (k === 'shareAssets') return typeof input === 'boolean' ? { value: input as ReplierMore[K] } : { error: 'Share approved links must be on or off' };
  if (!isObj(input)) return { error: `${LABEL[k]}: send the settings as an object` };
  const next: Record<string, unknown> = { ...(cur as object) };
  for (const [key, v] of Object.entries(input)) {
    if (!(key in next)) return { error: `${LABEL[k]}: unknown setting ${key.slice(0, 40)}` };
    const was = next[key];
    if (typeof was === 'boolean' && typeof v !== 'boolean') return { error: `${LABEL[k]}: ${key} must be on or off` };
    if (typeof was === 'string' && typeof v !== 'string') return { error: `${LABEL[k]}: ${key} must be text` };
    if (typeof was === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) return { error: `${LABEL[k]}: ${key} must be a number` };
    next[key] = typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim() : v;
  }
  const n = next as any;
  if (k === 'calendar') {
    for (const [key, opts] of Object.entries(CAL_OPTIONS)) if (!(opts as readonly string[]).includes(n[key])) return { error: `Meeting time format: ${key} must be one of ${opts.join(', ')}` };
    if (n.bookingOnBehalfName.length > 120 || n.bookingOnBehalfTitle.length > 120) return { error: 'Book on behalf of / designation: max 120 characters' };
  }
  if (k === 'sameDay' && n.alertOwner.length > 120) return { error: 'Same-day call owner: max 120 characters' };
  if (k === 'limits' && (!Number.isInteger(n.autoDeactivateGeneration) || n.autoDeactivateGeneration < 0 || n.autoDeactivateGeneration > 50)) return { error: 'Stop generating after N agent replies: a whole number from 0 to 50' };
  if (k === 'followups') {
    if (!Array.isArray(n.steps) || n.steps.length > 10) return { error: 'Follow-ups: a list of up to 10 steps' };
    const steps: FollowupStepIn[] = [];
    for (const [i, s] of (n.steps as unknown[]).entries()) {
      if (!isObj(s)) return { error: `Follow-up ${i + 1}: send it as an object` };
      const delay = Number(s.delay), unit = s.unit, message = String(s.message ?? '').replace(/\r\n/g, '\n').trim();
      if (!Number.isFinite(delay) || delay <= 0 || delay > 90 || (unit !== 'hours' && unit !== 'days')) return { error: `Follow-up ${i + 1} needs a delay greater than zero and no more than 90 hours or days.` };
      if (!message) return { error: `Add instructions for follow-up ${i + 1}, or remove it.` };
      if (message.length > 2000) return { error: `Follow-up ${i + 1}: instructions max 2,000 characters` };
      steps.push({ delay, unit, calendar: s.calendar === true, slots: s.slots === true, message });
    }
    if (n.enabled && !steps.length) return { error: 'Add a follow-up step or turn the follow-up plan off.' };
    n.steps = steps;
  }
  if (k === 'notInterested') {
    if (!NI_MODES.includes(n.mode)) return { error: `Not interested: generation must be ${NI_MODES.join(' or ')}` };
    if (n.aggressiveness !== 1 && n.aggressiveness !== 2) return { error: 'Not interested: sales aggressiveness is 1 or 2' };
    if (n.instructions.length > 4000) return { error: 'Not interested instructions: max 4,000 characters' };
  }
  if (k === 'copies') {
    for (const kind of ['cc', 'bcc'] as const) {
      const list = Array.isArray(n[kind]) ? n[kind] : null;
      if (!list || list.some((e: unknown) => typeof e !== 'string')) return { error: `Auto ${kind.toUpperCase()}: send a list of emails` };
      n[kind] = emailList(list);
      const bad = n[kind].find((e: string) => !isEmail(e));
      if (bad) return { error: `Auto ${kind.toUpperCase()}: "${bad.slice(0, 60)}" is not an email` };
      if (n[kind].length > 10) return { error: `Auto ${kind.toUpperCase()}: up to 10 emails` };
      if (n[`${kind}Enabled`] && !n[kind].length) return { error: `Add at least one ${kind.toUpperCase()} email or turn Auto ${kind.toUpperCase()} off.` };
      if (n[`${kind}Scope`] !== 'all' && n[`${kind}Scope`] !== 'selected') return { error: `${kind.toUpperCase()} reply types: all or selected` };
      const types = n[`${kind}Types`];
      if (!Array.isArray(types) || types.some((t: unknown) => !COPY_TYPES.includes(String(t)))) return { error: `${kind.toUpperCase()} reply types: only ${COPY_TYPES.join(', ')}` };
      if (n[`${kind}Enabled`] && n[`${kind}Scope`] === 'selected' && !types.length) return { error: `Select at least one ${kind.toUpperCase()} reply type.` };
    }
  }
  if (k === 'stopList') {
    if (n.url.length > 500 || n.column.length > 80) return { error: 'Stop-response list: the link is max 500 characters, the column name max 80' };
    if (n.url && !/^https:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]{20,}([/?#]\S*)?$/.test(n.url)) return { error: 'Stop-response list: paste a Google Sheets link (https://docs.google.com/spreadsheets/d/…)' };
    if (n.enabled && !n.url) return { error: 'Stop-response list: paste the Google Sheet link, or turn it off.' };
    if (!n.column) n.column = 'STOP_RESPONSE';
  }
  if (k === 'objective') {
    if (!GOALS.includes(n.goal)) return { error: `Primary objective must be ${GOALS.join(' or ')}` };
    if (n.goal === 'Other' && !n.customGoal) return { error: 'Describe your custom objective before saving.' };
    if (n.customGoal.length > 2000) return { error: 'Custom objective: max 2,000 characters' };
    if (!LANGUAGES.includes(n.language) && n.language !== (cur as Objective).language) return { error: `Language must be one of ${LANGUAGES.join(', ')}` };
  }
  return { value: n as ReplierMore[K] };
}

/** Plain names for the save log. */
export const LABEL: Record<MoreKey, string> = {
  calendar: 'Availability and booking controls', sameDay: 'Same-day call instructions', limits: 'Automatic reply limits', followups: 'Follow-up plan',
  notInterested: 'Not interested response', copies: 'CC, BCC and delegated replies', objective: 'Objective', shareAssets: 'Share approved links',
  stopList: 'Stop-response list (Google Sheet)',
};
/** Which JSON field each block's keys go into (copies is split over two). */
export const TARGET: Record<MoreKey, (keyof MoreRaw)[]> = {
  calendar: ['calendar'], sameDay: ['routing'], limits: ['ccBcc'], followups: ['plan'], notInterested: ['response'], copies: ['ccBcc', 'response'], objective: ['objective'], shareAssets: ['knowledge'],
  stopList: ['objective'],
};
/** A block's value → the JSON keys it writes, by target field. Pure. */
export function jsonKeysOf<K extends MoreKey>(k: K, v: ReplierMore[K]): Partial<Record<keyof MoreRaw, Record<string, unknown>>> {
  const x = v as any;
  switch (k) {
    case 'calendar': return { calendar: { ...x } };
    case 'sameDay': return { routing: { sameDayAlerts: x.sameDayAlerts, alertOwner: x.alertOwner } };
    case 'limits': return { ccBcc: { autoDeactivateGeneration: x.autoDeactivateGeneration } };
    case 'followups': return { plan: { enabled: x.enabled, skipWeekends: x.skipWeekends, skipHolidays: x.skipHolidays, steps: x.steps } };
    case 'notInterested': return { response: { notInterestedMode: x.mode, notInterestedInstructions: x.instructions, aggressiveness: x.aggressiveness, finalCourtesyNudge: x.finalCourtesyNudge } };
    case 'copies': return {
      ccBcc: { ccEnabled: x.ccEnabled, cc: x.cc, ccScope: x.ccScope, ccTypes: x.ccTypes, bccEnabled: x.bccEnabled, bcc: x.bcc, bccScope: x.bccScope, bccTypes: x.bccTypes },
      response: { delegatedEnabled: x.delegatedEnabled, disableDelegatedOOO: x.disableDelegatedOOO },
    };
    case 'objective': return { objective: { goal: x.goal, customGoal: x.customGoal, language: x.language } };
    case 'shareAssets': return { knowledge: { enabled: x } };
    case 'stopList': return { objective: { dncEnabled: x.enabled, dncSource: x.url, dncColumn: x.column } };
  }
  return {};
}
/** Merge keys onto a JSON text, keeping every other key (bad JSON is refused: never overwrite what we cannot read). Pure. */
export function mergeJson(raw: string, keys: Record<string, unknown>): string | null {
  let j: unknown = {};
  if (raw.trim()) { try { j = JSON.parse(raw); } catch { return null; } }
  if (!isObj(j)) return null;
  return JSON.stringify({ ...j, ...keys }, null, 2);
}

/**
 * One meeting time written the client's way (the Airtable page's meetingFormatPreview, copied 2026-12-01). With the
 * custom format off: Intl's short form ("Mon, Oct 12, 1:00 PM EDT"). Pure.
 */
export function formatMeetingTime(p: Partial<Pick<CalendarPrefs, 'customFormat' | 'day' | 'date' | 'joiner' | 'ampm' | 'timezoneStyle' | 'omitZero'>>, timezone = 'America/New_York', at = '2026-10-12T17:00:00Z'): string {
  try {
    const date = new Date(at);
    if (p.customFormat !== true) return new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(date);
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: p.day === 'Full' ? 'long' : 'short', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' }).formatToParts(date);
    const value = (t: string) => parts.find((x) => x.type === t)?.value || '';
    const weekday = p.day === 'None' ? '' : value('weekday');
    const numeric = new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'numeric', day: 'numeric' }).format(date);
    const calendarDate = p.date === 'None' ? '' : p.date === 'Month D' ? `${value('month')} ${value('day')}` : numeric;
    const dayLabel = [weekday, calendarDate].filter(Boolean).join(', ');
    const meridiem = p.ampm === 'Uppercase' ? value('dayPeriod').toUpperCase() : value('dayPeriod').toLowerCase();
    const time = value('hour') + (p.omitZero === true && value('minute') === '00' ? '' : `:${value('minute')}`) + meridiem;
    const zone = p.timezoneStyle === 'None' ? '' : p.timezoneStyle === 'Uppercase' ? value('timeZoneName').toUpperCase() : value('timeZoneName').toLowerCase();
    const joiner = p.joiner && ['@', 'at', '-'].includes(p.joiner) ? p.joiner : '@';
    return [dayLabel, dayLabel ? joiner : '', time, zone].filter(Boolean).join(' ');
  } catch { return ''; }
}
