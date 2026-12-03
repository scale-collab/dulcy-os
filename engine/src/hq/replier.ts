// HQ client hub → AI replier (2026-11-25): one client's Reply Agent settings row (Airtable "Dulcy
// Reply Agent Settings"), the same fields settings.ts parseSettings reads for Echo. The owner and members (Josh, 2026-11-30) edit.
// Every save writes only the changed fields (typecast) and is logged (who, when, what).
// Each reply type's choice, example replies and approved links are edited too (written onto the old JSON fields, other keys kept).
// "Get calendar link" asks the calendar service for a one-time connect link (never sends email).
import { randomBytes } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { SETTINGS, val } from '../agents/emailsFields.js';
import { autoSendDecision, extraTypeOn, parseSettings, typeAllowed } from '../agents/settings.js';
import { allSteps } from '../agents/followupPlan.js';
import { isLater, laterChoice } from '../agents/laterFollowup.js';
import { loadOnboardingKnowledge } from '../agents/onboardingKnowledge.js';
import { groupWorkspaces } from './clients.js';
import { WORKSPACES, type Note } from './inbox.js';
import { NEVER_REPLY, REPLY_CLASSES, classOf } from '../agents/replyClasses.js';
import { CAL_OPTIONS, COPY_TYPES, GOALS, LANGUAGES, NI_MODES, MORE_KEYS, LABEL as MORE_LABEL, TARGET, checkMore, jsonKeysOf, mergeJson, moreOf, type MoreFixed, type MoreKey, type MoreRaw, type ReplierMore } from './replierMore.js';
import type { HqAirtable } from './decisions.js';

/** Field IDs of the settings row (checked 2026-11-25 with the Airtable schema). */
export const SF = {
  wsKey: 'fld54W6mFFiyDS2GL', wsName: 'fldO6QhPz8ReIGBxw', wsRec: 'fldBh0ugOqXpBy1I1', lastUpdated: 'fld9G7zuALIFo1vQa',
  enabled: 'fldqI3VcgPUeWI60H', handoff: 'fldssDmUzMyi4RahX', replyTypes: 'flddSM1kupkCo49or', defaultMode: 'fldIIkTotAvrqi7WF', oooMode: 'fldcba1likLIMjkea',
  minConfidence: 'fld7Bjd2KnCjOtGIK', maxAuto: 'fldnsRZgKXVv5NhRO', alwaysReview: 'fldmU2ih3L1NRprfm', nudge: 'fldYkwrmUogVgsI2N',
  tone: 'fldSz9CysyrPqN2rA', length: 'fldmCrXWamoNOs17W', firstName: 'fldwMzNcUDioaFW5C', lastName: 'fldVnDq9NJxl82dXZ',
  companyName: 'fldT97k4Feagaun6X', companyUrl: 'fldeGz32IZ7B3nVk8', context: 'fldKu9AF0RuVTXJ5H', followupInstructions: 'fldO50bAy4bBYiacE',
  calendarLink: 'fldK1cx8ZEqC5Xsff', timezone: 'fldcBBsXcarCHKoI8', officeStart: 'fldQ4e50wL9lea4Cx', officeEnd: 'fldzgbnlcTlN4tQje',
  noWeekends: 'fldnXSFQCpdMnba7D', noHolidays: 'fldIzZ9lIwNHTyiig',
  calProvider: 'fldUajoXDZicmMJRt', calStatus: 'fldwRUzLewRqsUAti', calJson: 'fldpfjITDZ7QlfKDw', calRequest: 'fldVSFHdZqjipZdpW', calResult: 'fldKKuVzaRvoAFv7e',
  routing: 'flduImNf3CFEgqddR', ccBcc: 'fld6IMBSfPS5VSTBy', plan: 'fldr6fdz5OSC1AaK2', response: 'fld7ACUDscpAqBAmQ', objective: 'fldiQFAdqLnTTUClT', knowledge: 'fldZorQ63FO9Y6zTC',
} as const;

/** Airtable field names (what parseSettings reads), for the save log and the name-keyed parse. */
const NAMES: Record<keyof typeof SF, string> = {
  wsKey: 'Workspace Key', wsName: 'Workspace Name', wsRec: 'Workspace Record ID', lastUpdated: 'Last Updated',
  enabled: 'Enabled', handoff: 'Reply Handoff Mode', replyTypes: 'Enabled Reply Types', defaultMode: 'Default Mode', oooMode: 'OOO Mode',
  minConfidence: 'Minimum Auto Confidence', maxAuto: 'Max Automatic Replies', alwaysReview: 'Always Require Human Review', nudge: 'Not Interested Nudge',
  tone: 'Response Tone', length: 'Response Length', firstName: 'Agent First Name', lastName: 'Agent Last Name',
  companyName: 'Company Name', companyUrl: 'Company URL', context: 'Company Context Override', followupInstructions: 'Follow-up Instructions',
  calendarLink: 'Calendar Link', timezone: 'Timezone', officeStart: 'Office Start', officeEnd: 'Office End', noWeekends: 'Exclude Weekends', noHolidays: 'Exclude US Holidays',
  calProvider: 'Calendar Provider', calStatus: 'Calendar Connection Status', calJson: 'Calendar Settings JSON', calRequest: 'Calendar Connection Request JSON', calResult: 'Calendar Connection Result JSON',
  routing: 'Routing Settings JSON', ccBcc: 'CC BCC Settings JSON', plan: 'Follow-up Plan JSON', response: 'Response Settings JSON', objective: 'Objective Settings JSON', knowledge: 'Knowledge Base JSON',
};

export const REPLY_TYPES = ['Interested', 'Info Request', 'Meeting Request', 'Cost Objection', 'Process Objection', 'Not Interested', 'Out of Office', 'Check Back Later', 'Referred', 'Wrong Person'];
export const OPTIONS = {
  handoff: ['Disabled', 'After First Agent Reply', 'All Replies'],
  defaultMode: ['Approval Required', 'Auto High Confidence', 'Autopilot'],
  oooMode: ['Approval Required', 'Auto Send'],
  tone: ['Laid Back', 'Professional', 'Direct', 'Warm'],
  length: ['Very Brief', 'Brief', 'Standard'],
  replyTypes: REPLY_TYPES,
};

/** The editable values, in the form's own shape (percent 0-100). */
export interface ReplierValues {
  enabled: boolean; handoff: string; replyTypes: string[]; defaultMode: string; oooMode: string; minConfidence: number; maxAuto: number;
  alwaysReview: string[]; nudge: boolean; tone: string; length: string; firstName: string; lastName: string; companyName: string; companyUrl: string;
  context: string; followupInstructions: string; calendarLink: string; timezone: string; officeStart: string; officeEnd: string; noWeekends: boolean; noHolidays: boolean;
}
type Key = keyof ReplierValues;
const BOOL: Key[] = ['enabled', 'nudge', 'noWeekends', 'noHolidays'];
const LISTS: Key[] = ['replyTypes', 'alwaysReview'];
const TEXT: Partial<Record<Key, number>> = { firstName: 60, lastName: 60, companyName: 120, companyUrl: 300, context: 10_000, followupInstructions: 4000, calendarLink: 500, timezone: 60, officeStart: 5, officeEnd: 5 };
const KEYS = Object.keys({ enabled: 0, handoff: 0, replyTypes: 0, defaultMode: 0, oooMode: 0, minConfidence: 0, maxAuto: 0, alwaysReview: 0, nudge: 0, tone: 0, length: 0, firstName: 0, lastName: 0, companyName: 0, companyUrl: 0, context: 0, followupInstructions: 0, calendarLink: 0, timezone: 0, officeStart: 0, officeEnd: 0, noWeekends: 0, noHolidays: 0 } satisfies Record<Key, 0>) as Key[];

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => val(x)).filter(Boolean) : val(v) ? [val(v)] : []);

/** The old Inbox Manager also keeps the not-interested switch in Response Settings JSON (notInterestedEnabled); Echo reads either. */
const nudgeInJson = (f: Record<string, unknown>) => { try { return JSON.parse(val(f[SF.response]) || '{}')?.notInterestedEnabled === true; } catch { return false; } };

/** Settings row (field IDs) → form values (what Echo really does: the nudge is on when either switch is). Pure. */
export function valuesOf(f: Record<string, unknown>): ReplierValues {
  const n = (k: string) => { const x = Number(f[k]); return f[k] === undefined || f[k] === null || f[k] === '' || !Number.isFinite(x) ? null : x; };
  const conf = n(SF.minConfidence);
  return {
    enabled: f[SF.enabled] === true, handoff: val(f[SF.handoff]) || 'Disabled', replyTypes: list(f[SF.replyTypes]), defaultMode: val(f[SF.defaultMode]) || 'Approval Required',
    oooMode: val(f[SF.oooMode]) || 'Approval Required', minConfidence: conf === null ? 90 : Math.round(conf * 1000) / 10, maxAuto: n(SF.maxAuto) ?? 3,
    alwaysReview: list(f[SF.alwaysReview]), nudge: f[SF.nudge] === true || nudgeInJson(f), tone: val(f[SF.tone]), length: val(f[SF.length]),
    firstName: val(f[SF.firstName]), lastName: val(f[SF.lastName]), companyName: val(f[SF.companyName]), companyUrl: val(f[SF.companyUrl]),
    context: val(f[SF.context]), followupInstructions: val(f[SF.followupInstructions]), calendarLink: val(f[SF.calendarLink]),
    timezone: val(f[SF.timezone]) || 'America/New_York', officeStart: val(f[SF.officeStart]) || '09:00', officeEnd: val(f[SF.officeEnd]) || '17:00',
    noWeekends: f[SF.noWeekends] === true, noHolidays: f[SF.noHolidays] === true,
  };
}

export const isTime = (t: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
export function isTimezone(tz: string): boolean {
  if (!/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(tz) && tz !== 'UTC') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
const isUrl = (u: string) => { if (!u) return true; try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:'; } catch { return false; } };

export interface Change { field: string; from: unknown; to: unknown }
/**
 * Check a (partial) save against the current values. Returns the Airtable fields to write (by field
 * ID; only what changed) and the log lines, or the first problem in plain words. Pure.
 */
export function validateSave(input: unknown, current: ReplierValues): { fields: Record<string, unknown>; changes: Change[] } | { error: string } {
  const m = mergeValues(input, current);
  if ('error' in m) return m;
  const next = m.values;
  const fields: Record<string, unknown> = {}; const changes: Change[] = [];
  for (const k of KEYS) {
    const a = current[k], z = next[k];
    if (JSON.stringify(a) === JSON.stringify(z)) continue;
    fields[SF[k]] = fieldValue(k, z);
    changes.push({ field: NAMES[k], from: a, to: z });
  }
  return { fields, changes };
}

/** The Airtable value of one form value (percent → fraction; an empty tone/length clears the select). Pure. */
const fieldValue = (k: Key, z: unknown) => (k === 'minConfidence' ? Math.round((z as number) * 10) / 1000 : (k === 'tone' || k === 'length') && z === '' ? null : z);
/** Every setting as Airtable fields (by field ID): a new settings row written in full (Atlas's new-client setup). Pure. */
export function fieldsOfValues(v: ReplierValues): Record<string, unknown> {
  return Object.fromEntries(KEYS.map((k) => [SF[k], fieldValue(k, v[k])]));
}
export const REPLIER_KEYS: readonly Key[] = KEYS;
export const settingName = (k: keyof ReplierValues) => NAMES[k];

/** A (partial) set of form values checked and merged onto the current ones, or the first problem in plain words. Pure. */
export function mergeValues(input: unknown, current: ReplierValues): { values: ReplierValues } | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'send the settings as an object' };
  const b = input as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => !KEYS.includes(k as Key));
  if (unknown.length) return { error: `unknown setting: ${unknown[0].slice(0, 40)}` };
  const next: ReplierValues = { ...current };
  for (const k of Object.keys(b) as Key[]) {
    const v = b[k];
    if (BOOL.includes(k)) { if (typeof v !== 'boolean') return { error: `${NAMES[k]} must be on or off` }; (next as any)[k] = v; continue; }
    if (LISTS.includes(k)) {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !REPLY_TYPES.includes(x))) return { error: `${NAMES[k]}: only these types: ${REPLY_TYPES.join(', ')}` };
      (next as any)[k] = REPLY_TYPES.filter((t) => (v as string[]).includes(t)); continue;
    }
    if (k === 'minConfidence') { const x = Number(v); if (typeof v !== 'number' || !Number.isFinite(x) || x < 0 || x > 100) return { error: 'Minimum confidence is a percent from 0 to 100' }; next.minConfidence = Math.round(x * 10) / 10; continue; }
    if (k === 'maxAuto') { if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 20) return { error: 'Max automatic replies is a whole number from 0 to 20' }; next.maxAuto = v; continue; }
    if (k in OPTIONS) {
      const opts = (OPTIONS as Record<string, string[]>)[k];
      const blankOk = k === 'tone' || k === 'length';
      if (typeof v !== 'string' || !(opts.includes(v) || (blankOk && v === ''))) return { error: `${NAMES[k]} must be one of: ${opts.join(', ')}` };
      (next as any)[k] = v; continue;
    }
    if (typeof v !== 'string') return { error: `${NAMES[k]} must be text` };
    const t = v.replace(/\r\n/g, '\n').trim();
    if (t.length > (TEXT[k] ?? 500)) return { error: `${NAMES[k]} is too long (max ${(TEXT[k] ?? 500).toLocaleString('en-US')} characters)` };
    if ((k === 'officeStart' || k === 'officeEnd') && !isTime(t)) return { error: `${NAMES[k]} must be a time like 09:00 (24-hour HH:MM)` };
    if (k === 'timezone' && !isTimezone(t)) return { error: 'Timezone must be an IANA name like America/New_York' };
    if ((k === 'companyUrl' || k === 'calendarLink') && !isUrl(t)) return { error: `${NAMES[k]} must start with https://` };
    (next as any)[k] = t;
  }
  if (next.officeStart >= next.officeEnd) return { error: 'Office end must be after office start' };
  return { values: next };
}

const json = (s: string): any => { try { const j = JSON.parse(s || 'null'); return j && typeof j === 'object' ? j : {}; } catch { return null; } };
const byName = (f: Record<string, unknown>) => Object.fromEntries((Object.keys(SF) as (keyof typeof SF)[]).map((k) => [NAMES[k], f[SF[k]]]));
/** What Echo reads from a settings row HQ wrote (field IDs → Airtable names → agents/settings.ts parseSettings). Pure. */
export const echoSettingsOf = (f: Record<string, unknown>) => parseSettings(byName(f));

// ---------- One choice per reply type, RevReply style (Alex 2026-11-30: "replicate RevReply as close as possible
// and/or what I had before [in Airtable]") ----------
// Auto-send / Draft for approval / Skip per reply type. There is no new field: a choice is written onto the old
// Airtable fields Echo already reads (Enabled Reply Types, Always Require Human Review, Not Interested Nudge, OOO
// Mode, and the "groups" of Routing Settings JSON, every other key of that JSON kept), and the page shows each
// type's choice by asking Echo's own functions what they would do, so the page never says one thing while Echo
// does another.
export type Category = 'auto' | 'draft' | 'skip';
export interface ReplierExtras extends ReplierMore {
  /** Each reply type: auto-send / draft for approval / skip. */
  categories: Record<string, Category>;
  /** Example replies Echo starts from, by reply type (Response Settings JSON "templates"). */
  templates: Record<string, string>;
  /** Approved links Echo may share (Knowledge Base JSON "assets"). */
  assets: { description: string; url: string }[];
}
/** The mode the "Auto-send" groups get: Echo sends by itself only at or above the client's minimum confidence. */
export const AUTO_GROUP_MODE = 'Auto High Confidence';
/** The choices of the extra blocks (the page's dropdowns). */
export const MORE_OPTIONS = { ...CAL_OPTIONS, goal: GOALS, language: LANGUAGES, notInterestedMode: NI_MODES, copyTypes: COPY_TYPES };

/** Each reply type's choice, from what Echo's own functions do with this row. Pure. */
export function categoriesOf(f: Record<string, unknown>): Record<string, Category> {
  const s = echoSettingsOf(f);
  const out: Record<string, Category> = {};
  for (const t of REPLY_TYPES) {
    // Out of office / check back later are never answered; the choice is for the ONE later message (Alex 2026-12-02):
    // read with the engine's own laterChoice (Skip = "Do Not Reply" group, else Auto-send / Draft, Draft by default).
    if (isLater(t)) { out[t] = laterChoice(s, t); continue; }
    // Delegated replies have their own ON/OFF: the saved choice is still shown as it is, so a save of other types never changes it.
    const on = t === 'Not Interested' ? extraTypeOn(s, t) : typeAllowed({ ...s, delegated: { ...s.delegated, enabled: true } }, t);
    if (!on) { out[t] = 'skip'; continue; }
    // Would a sure, clean draft of this type go out by itself (engine switch on, no earlier auto replies)?
    out[t] = autoSendDecision(s, { action: 'reply', intent: t, confidence: 100, draft: 'ok' }, 0, true).auto ? 'auto' : 'draft';
  }
  return out;
}
/** The extras as the page edits them. Pure. */
export function extrasOf(f: Record<string, unknown>): ReplierExtras {
  const s = echoSettingsOf(f);
  // The approved links as saved (Echo drops them all when sharing is off; the page still shows them).
  const kb = json(val(f[SF.knowledge])) ?? {};
  const assets = (Array.isArray(kb.assets) ? kb.assets : []).map((a: any) => ({ description: String(a?.description ?? '').trim(), url: String(a?.url ?? '').trim() })).filter((a: any) => a.url);
  return { categories: categoriesOf(f), templates: s.templates, assets, ...moreOf(rawOf(f)).more };
}
/** The JSON texts the extra blocks live in (replierMore.ts). Pure. */
export const rawOf = (f: Record<string, unknown>): MoreRaw => ({
  calendar: val(f[SF.calJson]), routing: val(f[SF.routing]), ccBcc: val(f[SF.ccBcc]), plan: val(f[SF.plan]), response: val(f[SF.response]),
  objective: val(f[SF.objective]), knowledge: val(f[SF.knowledge]), noHolidays: f[SF.noHolidays] === true,
});
const RAW_FIELD: Record<keyof MoreRaw, string> = { calendar: SF.calJson, routing: SF.routing, ccBcc: SF.ccBcc, plan: SF.plan, response: SF.response, objective: SF.objective, knowledge: SF.knowledge, noHolidays: SF.noHolidays };

/**
 * Per-type choices → the old fields (values) plus the Routing Settings JSON. Pure.
 *   skip  = not in Enabled Reply Types + its group's mode "Do Not Reply" (so "none ticked = all" can never undo it)
 *   draft = in Enabled Reply Types + Always Require Human Review + group mode "Approval Required"
 *   auto  = in Enabled Reply Types + group mode "Auto High Confidence" (Out of Office: OOO Mode = Auto Send)
 * The groups keep Alex's five named classifications (Airtable reply controls, agents/replyClasses.ts; 2026-12-01):
 * a group whose types all share a choice is written as one group under its own name; a group split by per-type
 * choices keeps its name on the biggest part and the other part is named "<group> (<choice>)". "Never reply" and
 * every other key of the JSON are kept as they were.
 */
export function categoryWrite(cats: Record<string, Category>, routingRaw: string): { values: Partial<ReplierValues>; routing: string } {
  const t = (c: Category) => REPLY_TYPES.filter((x) => cats[x] === c);
  const on = REPLY_TYPES.filter((x) => cats[x] !== 'skip');
  const old = json(routingRaw) ?? {};
  const oldGroups: any[] = (Array.isArray(old.groups) ? old.groups : []).filter((g: any) => g && Array.isArray(g.intents));
  const named = oldGroups.filter((g) => typeof g.name === 'string' && g.name.trim() && !/ \((Auto-send|Draft for approval|Skip)\)$/.test(g.name));
  // The structure: the row's own named groups (Alex may have renamed or moved types in Airtable), else Airtable's five + Never reply.
  const base: { name: string; intents: string[]; mode?: string; extra: Record<string, unknown> }[] = named.length
    ? named.map((g) => { const { name, intents, mode, ...extra } = g; return { name: String(name), intents: intents.map(String), mode: String(mode ?? ''), extra }; })
    : [...REPLY_CLASSES, NEVER_REPLY].map((g) => ({ name: g.name, intents: [...g.intents], mode: g === NEVER_REPLY ? 'Do Not Reply' : undefined, extra: {} }));
  // A reply type no named group holds goes back to its Airtable classification.
  for (const type of REPLY_TYPES) {
    if (base.some((g) => g.intents.includes(type))) continue;
    const home = classOf(type);
    const g = base.find((x) => x.name === home);
    if (g) g.intents.push(type); else base.push({ name: home || type, intents: [type], extra: {} });
  }
  const MODE_OF: Record<Category, string> = { auto: AUTO_GROUP_MODE, draft: 'Approval Required', skip: 'Do Not Reply' };
  const groups: Record<string, unknown>[] = [];
  for (const g of base) {
    const types = g.intents.filter((i) => REPLY_TYPES.includes(i));
    const others = g.intents.filter((i) => !REPLY_TYPES.includes(i));
    if (!types.length) { groups.push({ ...g.extra, name: g.name, intents: g.intents, mode: g.mode || 'Do Not Reply' }); continue; }
    const parts = (['draft', 'auto', 'skip'] as Category[]).map((c) => ({ c, types: types.filter((x) => cats[x] === c) })).filter((p) => p.types.length)
      .sort((a, b) => b.types.length - a.types.length);
    parts.forEach((p, i) => groups.push({ ...(i === 0 ? g.extra : {}), name: i === 0 ? g.name : `${g.name} (${CATEGORY_NAME[p.c]})`, intents: i === 0 ? [...p.types, ...others] : p.types, mode: MODE_OF[p.c] }));
  }
  return {
    values: { replyTypes: on, alwaysReview: t('draft'), nudge: cats['Not Interested'] !== 'skip', oooMode: cats['Out of Office'] === 'auto' ? 'Auto Send' : 'Approval Required' },
    routing: JSON.stringify({ ...old, groups }, null, 2),
  };
}

/** Checks the extras a save sends (partial). The first problem in plain words, or the parsed extras. Pure. */
export function checkExtras(input: unknown, current?: ReplierMore): { extras: Partial<ReplierExtras> } | { error: string } {
  if (input === undefined || input === null) return { extras: {} };
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'send the extras as an object' };
  const b = input as Record<string, unknown>;
  const out: Partial<ReplierExtras> = {};
  for (const k of Object.keys(b)) if (!['categories', 'templates', 'assets', ...MORE_KEYS].includes(k)) return { error: `unknown setting: ${k.slice(0, 40)}` };
  for (const k of MORE_KEYS) {
    if (b[k] === undefined) continue;
    if (!current) return { error: 'no settings row to change' };
    const r = checkMore(k, b[k], current[k]);
    if ('error' in r) return r;
    (out as any)[k] = r.value;
  }
  if (b.categories !== undefined) {
    const c = b.categories as Record<string, unknown>;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return { error: 'reply types: send each type\'s choice' };
    for (const [k, v] of Object.entries(c)) {
      if (!REPLY_TYPES.includes(k)) return { error: `unknown reply type: ${k.slice(0, 40)}` };
      if (v !== 'auto' && v !== 'draft' && v !== 'skip') return { error: `${k}: choose Auto-send, Draft for approval or Skip` };
    }
    out.categories = c as Record<string, Category>;
  }
  if (b.templates !== undefined) {
    const t = b.templates as Record<string, unknown>;
    if (!t || typeof t !== 'object' || Array.isArray(t)) return { error: 'example replies: send them by reply type' };
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(t)) {
      if (!REPLY_TYPES.includes(k)) return { error: `unknown reply type: ${k.slice(0, 40)}` };
      if (typeof v !== 'string') return { error: `${k}: the example reply must be text` };
      const x = v.replace(/\r\n/g, '\n').trim();
      if (x.length > 3000) return { error: `${k}: the example reply is too long (max 3,000 characters)` };
      if (x) clean[k] = x;
    }
    out.templates = clean;
  }
  if (b.assets !== undefined) {
    if (!Array.isArray(b.assets) || b.assets.length > 30) return { error: 'approved links: a list of up to 30' };
    const list: { description: string; url: string }[] = [];
    for (const a of b.assets as any[]) {
      const url = String(a?.url ?? '').trim(); const description = String(a?.description ?? '').trim().slice(0, 200);
      if (!url && !description) continue;
      if (!/^https?:\/\/\S+$/.test(url) || url.length > 500) return { error: `Approved link "${description || url}" must start with https://` };
      list.push({ description, url });
    }
    out.assets = list;
  }
  return { extras: out };
}

/** The read-only summaries of the JSON settings. Pure. */
export function summaries(f: Record<string, unknown>) {
  const s = parseSettings(byName(f));
  const routing = json(val(f[SF.routing]));
  const groups: string[] = Array.isArray(routing?.groups) ? routing.groups.filter((g: any) => g?.mode && Array.isArray(g?.intents) && g.intents.length).map((g: any) => `${g.mode}: ${g.intents.map(String).join(', ')}`) : [];
  const cc = json(val(f[SF.ccBcc]));
  const copies = !cc ? 'CC/BCC settings are not valid JSON: the sender refuses to send' : [cc.ccEnabled === true ? `CC ${[cc.cc].flat().filter(Boolean).join(', ') || '(no address: the sender refuses)'}` : '', cc.bccEnabled === true ? `BCC ${[cc.bcc].flat().filter(Boolean).join(', ') || '(no address: the sender refuses)'}` : ''].filter(Boolean).join(' · ') || 'No CC or BCC';
  const steps = allSteps(s.plan);
  const plan = !s.plan.enabled ? 'Follow-ups are off for this client' : `${steps.length - 1} follow-up${steps.length === 2 ? '' : 's'} at ${s.plan.steps.map((x) => x.delayDays).join(', ')} ${s.plan.skipWeekends ? 'business ' : ''}days, then a close-the-loop note${val(f[SF.plan]) ? '' : ' (default plan: none saved)'}`;
  const cal = json(val(f[SF.calJson])) ?? {};
  const req = json(val(f[SF.calRequest])) ?? {};
  const res = json(val(f[SF.calResult])) ?? {};
  return {
    routing: groups.length ? groups : ['No routing groups (Default Mode applies to every type)'],
    copies, plan,
    templates: Object.keys(s.templates), assets: s.assets.length, goal: s.goal, language: s.language,
    calendar: {
      provider: val(f[SF.calProvider]) || 'Not set', status: val(f[SF.calStatus]) || 'Not set', jsonStatus: String(cal.connectionStatus ?? ''),
      timesOff: cal.disableTimes === true, linksOff: cal.disableLinks === true,
      lastRequest: req.email ? { provider: String(req.provider ?? ''), email: String(req.email), at: String(req.requestedAt ?? '') } : null,
      lastResult: res.status ? { status: String(res.status), expiresAt: String(res.expiresAt ?? '') } : null,
    },
  };
}

/** What is off with this client's AI replier, Problem → Data → Fix (most important first). Pure. */
export function replierNotes(found: boolean, rows: number, v: ReplierValues | null, sum: ReturnType<typeof summaries> | null): Note[] {
  if (!found || !v || !sum) return [{ problem: 'No AI replier settings for this client', data: 'No Dulcy Reply Agent Settings row has this workspace\'s record ID', fix: 'Add Reply Agent settings for this client; until then Echo drafts with the default rules.' }];
  const out: Note[] = [];
  if (rows > 1) out.push({ problem: 'Two settings rows for one workspace', data: `${rows} rows match`, fix: 'Keep one: the sender refuses to send while there are two.' });
  if (!v.enabled) out.push({ problem: 'The AI replier is off', data: 'Enabled is unticked', fix: 'Switch it on below if Echo should draft for this client.' });
  if (v.handoff === 'All Replies') out.push({ problem: 'The client answers its own replies', data: 'Client reply handoff = All replies', fix: 'Set it to Disabled if Dulcy should reply.' });
  const c = sum.calendar;
  const connected = c.status === 'Connected' || c.jsonStatus === 'connected';
  if (c.timesOff) out.push({ problem: 'Echo can\'t offer two times', data: `Times are switched off in the calendar settings${connected ? '' : ', and the calendar is not connected'}${v.calendarLink ? '; drafts use the booking link' : ''}`, fix: connected ? 'Turn "offer times" on in Inbox Manager → Calendar.' : 'Get the calendar link below and send it to the client; then turn times on.' });
  else if (!connected) out.push({ problem: 'Calendar not connected', data: `Status: ${c.status}${c.jsonStatus ? ` (${c.jsonStatus})` : ''}`, fix: 'Get the calendar link below and send it to the client.' });
  if (c.timesOff && (c.linksOff || !v.calendarLink)) out.push({ problem: 'No times and no link', data: 'Times are off and there is no usable booking link', fix: 'Echo will ask what their week looks like; connect the calendar.' });
  return out;
}

// ---------- Which replier mode applies (the Inbox thread panel) ----------
export type ReplierModeKey = 'off' | 'draft-only' | 'approval' | 'auto';
export interface ReplierMode { mode: ReplierModeKey; label: string; why: string; lines: string[]; clientId: string; clientName: string; found: boolean }
const AUTO = ['Auto High Confidence', 'Autopilot'];

/**
 * The mode one client's replies run in, in plain words. Pure.
 *   off        Enabled is off, or the client answers all its own replies: Echo does not draft.
 *   draft-only Echo drafts, but the engine's reply sender is not live: Send does not send yet.
 *   approval   Every draft waits for Josh or Alex; Send sends it.
 *   auto       Some replies send by themselves (the client's own settings, inside office hours).
 * engine.senderLive: REPLY_SENDER=on and reply.send live. engine.autoOn: SEAN_AUTO_SEND.
 */
export function replierModeOf(found: boolean, v: ReplierValues | null, sum: ReturnType<typeof summaries> | null, engine: { senderLive: boolean; autoOn: boolean }): Omit<ReplierMode, 'clientId' | 'clientName'> {
  const lines: string[] = [];
  if (!found || !v || !sum) {
    return { mode: engine.senderLive ? 'approval' : 'draft-only', label: engine.senderLive ? 'Approval' : 'Draft only', found: false,
      why: 'No AI replier settings for this client: Echo drafts with the default rules and every draft waits for a team member.', lines: [] };
  }
  if (!v.enabled) return { mode: 'off', label: 'Off', found, why: 'The AI replier is switched off for this client (Enabled is off): Echo does not draft here.', lines };
  if (v.handoff === 'All Replies') return { mode: 'off', label: 'Off', found, why: 'The client answers its own replies (Client reply handoff: All replies): Echo does not draft here.', lines };
  if (v.handoff === 'After First Agent Reply') lines.push('The client takes over after our first reply.');
  const autoParts: string[] = [];
  if (AUTO.includes(v.defaultMode)) autoParts.push(v.defaultMode === 'Autopilot' ? 'every reply type (Autopilot)' : `confident replies (${v.minConfidence}% or more)`);
  for (const g of sum.routing) { const m = /^(Auto High Confidence|Autopilot):\s*(.*)$/.exec(g); if (m) autoParts.push(`${m[2]} (${m[1]})`); }
  if (v.oooMode === 'Auto Send') autoParts.push('out-of-office replies');
  if (v.alwaysReview.length) lines.push(`Always need a person: ${v.alwaysReview.join(', ')}.`);
  const c = sum.calendar;
  const connected = c.status === 'Connected' || c.jsonStatus === 'connected';
  lines.push(c.timesOff ? 'Calendar times are off: drafts fall back to the booking link.' : connected ? 'Calendar connected: Echo offers two real times.' : 'Calendar not connected: drafts fall back to the booking link.');
  if (!engine.senderLive) return { mode: 'draft-only', label: 'Draft only', found, why: 'Echo drafts, but the engine\'s reply sender is not live (REPLY_SENDER / reply.send): pressing Send does not send yet.', lines };
  if (autoParts.length && engine.autoOn) return { mode: 'auto', label: 'Approval + some auto', found, why: `Sends by itself inside office hours (max ${v.maxAuto} a thread): ${autoParts.join('; ')}. Everything else waits for a team member.`, lines };
  if (autoParts.length) lines.push('The client is set to send some replies by itself, but automatic sending is off on the engine.');
  return { mode: 'approval', label: 'Approval', found, why: 'Every draft waits for a team member. Send sends it; nothing goes out by itself.', lines };
}

/** The mode for the client of one workspace record (null = no such client). */
export async function replierModeFor(c: { at: HqAirtable; cfg: Pick<Config, 'replySenderOn' | 'dryRun' | 'liveStages' | 'seanAutoSendOn'> }, wsRec: string): Promise<ReplierMode | null> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(wsRec)) return null;
  const l = await load(c.at, wsRec);
  if (!l) return null;
  const f = l.row?.fields ?? null;
  const engine = { senderLive: c.cfg.replySenderOn && (!c.cfg.dryRun || c.cfg.liveStages.includes('reply.send')), autoOn: c.cfg.seanAutoSendOn };
  return { ...replierModeOf(!!f, f ? valuesOf(f) : null, f ? summaries(f) : null, engine), clientId: l.group[0].id, clientName: l.name };
}

export interface ReplierCtx { db: Db; cfg: Config; at: HqAirtable; fetchImpl?: typeof fetch }

/** The client (workspace group) and its settings row. */
export async function load(at: HqAirtable, id: string) {
  const ws = await at.list(WORKSPACES, `{Name}!=''`, ['ID', 'Name', 'Status', 'Client', 'Client Type'], 300, { byName: true });
  const group = groupWorkspaces(ws).find((g) => g.some((w) => w.id === id));
  if (!group) return null;
  const ids = group.map((w) => w.id);
  const rows = (await at.list(SETTINGS, `OR(${ids.map((x) => `{Workspace Record ID}='${x}'`).join(',')})`, Object.values(SF), 10))
    .filter((r) => ids.includes(val(r.fields[SF.wsRec])))
    .sort((a, b) => ids.indexOf(val(a.fields[SF.wsRec])) - ids.indexOf(val(b.fields[SF.wsRec])));
  const sameWs = rows.filter((r) => val(r.fields[SF.wsRec]) === val(rows[0]?.fields[SF.wsRec])).length;
  const names = group.map((w) => val(w.fields.Name).replace(/\s*\(internal\)\s*$/i, '').trim());
  return { group, name: names.reduce((a, b) => (b.length < a.length ? b : a), names[0]), row: rows[0] as AirtableRecord | undefined, sameWs };
}

async function log(db: Db, actor: string, action: string, wsRec: string, rowId: string, changes: unknown) {
  await db.query(`INSERT INTO hq_settings_log (actor, action, ws_rec, row_id, changes) VALUES ($1,$2,$3,$4,$5)`, [actor, action, wsRec, rowId, JSON.stringify(changes)]);
}
const cut = (x: unknown) => (typeof x === 'string' && x.length > 200 ? `${x.slice(0, 199)}…` : x);

/** The service's status → the Airtable select values. Pure. */
export function calendarRecordOf(live: { status: string; provider: string | null }): { status: 'Connected' | 'Needs Attention' | 'Not Connected'; json: 'connected' | 'needs_attention' | 'not_connected'; provider: string | null } {
  const s = String(live.status ?? '');
  const status = s === 'Connected' ? 'Connected' : /selection required|reconnect required/i.test(s) ? 'Needs Attention' : 'Not Connected';
  const p = String(live.provider ?? '');
  const provider = !p ? null : p === 'calendly' ? 'Calendly' : p === 'calcom' ? 'Cal.com' : p === 'google' ? 'Google Calendar' : 'Other';
  return { status, json: status === 'Connected' ? 'connected' : status === 'Needs Attention' ? 'needs_attention' : 'not_connected', provider };
}

/** Ask the calendar service for this client's connection; when the Airtable copy differs, update it (row fields in place). */
async function syncCalendarStatus(c: ReplierCtx, row: AirtableRecord): Promise<{ status: string; label: string; provider: string | null } | null> {
  const ws = val(row.fields[SF.wsRec]);
  if (!/^rec[A-Za-z0-9]{14}$/.test(ws)) return null;
  const { calendarStatus } = await import('../agents/calendar.js');
  const live = await calendarStatus(c.cfg, ws, c.fetchImpl ?? fetch);
  if (!live) return null;
  const rec = calendarRecordOf(live);
  const cal = json(val(row.fields[SF.calJson])) ?? {};
  const upd: Record<string, unknown> = {};
  if (val(row.fields[SF.calStatus]) !== rec.status) upd[SF.calStatus] = rec.status;
  if (cal.connectionStatus !== rec.json) upd[SF.calJson] = JSON.stringify({ ...cal, connectionStatus: rec.json }, null, 2);
  if (rec.provider && rec.status !== 'Not Connected' && val(row.fields[SF.calProvider]) !== rec.provider) upd[SF.calProvider] = rec.provider;
  if (Object.keys(upd).length) {
    await c.at.update(SETTINGS, row.id, upd);
    Object.assign(row.fields, upd);
    await log(c.db, 'calendar service', 'calendar_status', ws, row.id, Object.keys(upd).map((k) => ({ field: k, to: cut(upd[k]) })));
  }
  return { status: live.status, label: live.label, provider: live.provider };
}

/** GET /clients/:id/replier */
export async function replierDetail(c: ReplierCtx, id: string, owner: boolean) {
  // `owner` only gates the calendar link below; the settings themselves are edited by the owner and members.
  const l = await load(c.at, id);
  if (!l) return null;
  // The live calendar connection (Alex 2026-12-03: "i just connected this calendar … but it didnt update"): the calendar
  // service keeps the connection, Airtable only a copy. Ask the service and bring the Airtable copy up to date.
  const calendarLive = l.row ? await syncCalendarStatus(c, l.row).catch(() => null) : null;
  const f = l.row?.fields ?? null;
  const values = f ? valuesOf(f) : null;
  const sum = f ? summaries(f) : null;
  const wsRec = f ? val(f[SF.wsRec]) : l.group[0].id;
  const history = (await c.db.query(`SELECT actor, action, changes, created_at FROM hq_settings_log WHERE ws_rec = ANY($1) ORDER BY id DESC LIMIT 15`, [l.group.map((w) => w.id)])).rows
    .map((r) => ({ by: r.actor, action: r.action, at: new Date(r.created_at).toISOString(), changes: Array.isArray(r.changes) ? r.changes.map((x: Change) => ({ ...x, from: cut(x.from), to: cut(x.to) })) : r.changes }));
  const providerKey = providerKeyOf(sum?.calendar.provider ?? '') || 'google';
  const lastProvider = sum?.calendar.lastRequest?.provider;
  // "Right now" (the same plain line as the Inbox thread panel) and the settings check, per setting (replierCheck.ts).
  const engine = { senderLive: c.cfg.replySenderOn && (!c.cfg.dryRun || c.cfg.liveStages.includes('reply.send')), autoOn: c.cfg.seanAutoSendOn };
  const { checkSettings } = await import('./replierCheck.js');
  const calConnected = !!sum && (sum.calendar.status === 'Connected' || sum.calendar.jsonStatus === 'connected');
  return {
    calendarLive, client: { id: l.group[0].id, name: l.name }, found: !!f, rowId: l.row?.id ?? '', workspaceRecordId: wsRec, workspaceName: f ? val(f[SF.wsName]) : '',
    lastUpdated: f ? val(f[SF.lastUpdated]) : '', values, extras: f ? extrasOf(f) : null, summaries: sum, options: OPTIONS,
    // Shown read only (Airtable marks them not connected), the five classifications, and the onboarding answers Echo reads.
    fixed: f ? moreOf(rawOf(f)).fixed : null, moreOptions: MORE_OPTIONS, classes: REPLY_CLASSES,
    onboarding: await loadOnboardingKnowledge(c.at, wsRec),
    // "Fill from client record" (2026-12-01): suggestions for empty agent / company fields (the page fills, a person saves).
    fill: f && (!values?.firstName || !values?.companyName || !values?.companyUrl) ? await (await import('../agents/replierSetup.js')).recordFill(c.at, wsRec, l.name).catch(() => null) : null,
    // Josh (member) edits these too (Alex 2026-11-30); only the calendar link stays the owner's.
    canEdit: !!f,
    mode: replierModeOf(!!f, values, sum, engine),
    check: checkSettings(f, { rows: l.sameWs, calendarConnected: calConnected }),
    notes: replierNotes(!!f, l.sameWs, values, sum), history,
    invite: {
      ready: owner && !!c.cfg.calendarAdminToken && !!f, why: !c.cfg.calendarAdminToken ? 'Needs CALENDAR_ADMIN_TOKEN on the server' : !owner ? 'Only the owner can ask for a calendar link' : !f ? 'No settings row for this client' : '',
      provider: isProvider(lastProvider) ? lastProvider : providerKey, email: sum?.calendar.lastRequest?.email ?? '',
    },
  };
}

/**
 * Switching the not-interested reply OFF in HQ also clears the old Inbox Manager's copy of that switch (Response
 * Settings JSON notInterestedEnabled), or Echo would still send it. Every other key of that JSON is kept. Pure.
 */
export function withNudgeSync(fields: Record<string, unknown>, row: Record<string, unknown>): Record<string, unknown> {
  // The JSON this save already writes (new example replies) wins over the row's.
  const cur = fields[SF.response] !== undefined ? { ...row, [SF.response]: fields[SF.response] } : row;
  // Switching it ON writes the JSON copy too when a Response Settings JSON exists (the Airtable page reads that copy).
  if (fields[SF.nudge] === true && !nudgeInJson(cur) && val(cur[SF.response]).trim()) {
    const m = mergeJson(val(cur[SF.response]), { notInterestedEnabled: true });
    return m === null ? fields : { ...fields, [SF.response]: m };
  }
  if (fields[SF.nudge] !== false || !nudgeInJson(cur)) return fields;
  const j = JSON.parse(val(cur[SF.response]));
  return { ...fields, [SF.response]: JSON.stringify({ ...j, notInterestedEnabled: false }) };
}

/**
 * A save from the page: the plain values, plus the extras (each reply type's choice, example replies, approved
 * links) turned into the old Airtable fields. Returns the fields to write (by field ID) and the log lines. Pure.
 */
export function planSave(input: unknown, extrasIn: unknown, row: Record<string, unknown>): { fields: Record<string, unknown>; changes: Change[] } | { error: string } {
  const before = extrasOf(row);
  const ex = checkExtras(extrasIn, before);
  if ('error' in ex) return ex;
  let values = (input && typeof input === 'object' && !Array.isArray(input) ? { ...(input as Record<string, unknown>) } : input ?? {}) as Record<string, unknown>;
  const extraFields: Record<string, unknown> = {}; const extraChanges: Change[] = [];
  // Several blocks write into one JSON field (Response Settings: example replies, not-interested, delegated): each
  // merges onto the copy the earlier ones left, every other key kept.
  const work: Record<string, string> = {};
  const cur = (fid: string) => (fid in work ? work[fid] : val(row[fid]));
  const patch = (fid: string, keys: Record<string, unknown>): string | null => { const m = mergeJson(cur(fid), keys); if (m === null) return null; work[fid] = m; extraFields[fid] = m; return m; };
  if (ex.extras.categories) {
    const cats = { ...before.categories, ...ex.extras.categories };
    const diff = REPLY_TYPES.filter((t) => cats[t] !== before.categories[t]);
    if (diff.length) {
      const w = categoryWrite(cats, cur(SF.routing));
      values = { ...values, ...w.values };
      work[SF.routing] = w.routing; extraFields[SF.routing] = w.routing;
      for (const t of diff) extraChanges.push({ field: `Reply type: ${t}`, from: CATEGORY_NAME[before.categories[t]], to: CATEGORY_NAME[cats[t]] });
    }
  }
  if (ex.extras.templates && JSON.stringify(ex.extras.templates) !== JSON.stringify(before.templates)) {
    if (patch(SF.response, { templates: ex.extras.templates }) === null) return { error: 'Response Settings JSON is not valid JSON on the record: repair it first' };
    for (const t of REPLY_TYPES) if ((ex.extras.templates[t] ?? '') !== (before.templates[t] ?? '')) extraChanges.push({ field: `Example reply: ${t}`, from: before.templates[t] ?? '', to: ex.extras.templates[t] ?? '' });
  }
  if (ex.extras.assets && JSON.stringify(ex.extras.assets) !== JSON.stringify(before.assets)) {
    // Adding links switches sharing on unless this save also sets the switch.
    if (patch(SF.knowledge, { enabled: ex.extras.shareAssets ?? true, assets: ex.extras.assets }) === null) return { error: 'Knowledge Base JSON is not valid JSON on the record: repair it first' };
    extraChanges.push({ field: 'Approved links', from: before.assets.map((a) => a.url), to: ex.extras.assets.map((a) => a.url) });
  }
  for (const k of MORE_KEYS) {
    const v = ex.extras[k];
    if (v === undefined || JSON.stringify(v) === JSON.stringify(before[k])) continue;
    for (const [target, keys] of Object.entries(jsonKeysOf(k, v as ReplierMore[MoreKey])) as [keyof MoreRaw, Record<string, unknown>][]) {
      if (patch(RAW_FIELD[target], keys) === null) return { error: `${NAMES[(Object.keys(SF) as (keyof typeof SF)[]).find((x) => SF[x] === RAW_FIELD[target])!]} is not valid JSON on the record: repair it first` };
    }
    // As in Airtable: the follow-up weekday / holiday switches also set Exclude Weekends / Exclude US Holidays.
    if (k === 'followups') {
      const f = v as ReplierMore['followups'];
      if (f.skipWeekends !== before.followups.skipWeekends) values = { ...values, noWeekends: f.skipWeekends };
      if (f.skipHolidays !== before.followups.skipHolidays) values = { ...values, noHolidays: f.skipHolidays };
    }
    extraChanges.push({ field: MORE_LABEL[k], from: moreLine(k, before[k]), to: moreLine(k, v as ReplierMore[MoreKey]) });
  }
  const r = validateSave(values, valuesOf(row));
  if ('error' in r) return r;
  // The per-type choices already say which types changed: the derived list fields are not logged twice.
  const derived = ex.extras.categories ? new Set(['Enabled Reply Types', 'Always Require Human Review', 'Not Interested Nudge', 'OOO Mode']) : new Set<string>();
  return { fields: withNudgeSync({ ...extraFields, ...r.fields }, { ...row, ...work }), changes: [...r.changes.filter((c) => !derived.has(c.field)), ...extraChanges] };
}
/** One block in a short log line. Pure. */
function moreLine(k: MoreKey, v: ReplierMore[MoreKey]): string {
  const x = v as any;
  if (k === 'shareAssets') return x ? 'on' : 'off';
  if (k === 'followups') return x.enabled ? `${x.steps.length} step${x.steps.length === 1 ? '' : 's'} (${x.steps.map((s: any) => `${s.delay} ${s.unit}`).join(', ')})` : 'off';
  return Object.entries(x).map(([key, val]) => `${key}: ${Array.isArray(val) ? val.join(', ') || 'none' : typeof val === 'string' && val.length > 40 ? `${val.slice(0, 39)}…` : String(val)}`).join('; ');
}
export const CATEGORY_NAME: Record<Category, string> = { auto: 'Auto-send', draft: 'Draft for approval', skip: 'Skip' };

/** POST /clients/:id/replier (owner only, checked by the route). */
export async function saveReplier(c: ReplierCtx, id: string, by: string, input: unknown, extras?: unknown): Promise<{ status: number; error?: string; changes?: Change[] }> {
  const l = await load(c.at, id);
  if (!l) return { status: 404, error: 'no such client' };
  if (!l.row) return { status: 409, error: 'this client has no Reply Agent settings yet' };
  if (l.sameWs > 1) return { status: 409, error: 'this client has two Reply Agent settings rows; keep one first' };
  const fresh = await c.at.get(SETTINGS, l.row.id, Object.values(SF));
  if (!fresh) return { status: 404, error: 'the settings row is gone' };
  const r = planSave(input, extras, fresh.fields);
  if ('error' in r) return { status: 400, error: r.error };
  if (!r.changes.length) return { status: 200, changes: [] };
  await c.at.update(SETTINGS, l.row.id, { ...r.fields, [SF.lastUpdated]: new Date().toISOString() });
  await log(c.db, by, 'save', val(fresh.fields[SF.wsRec]), l.row.id, r.changes);
  return { status: 200, changes: r.changes };
}

/** Calendars a client can connect (the calendar service, services/dulcy-calendar). Order = the HQ dropdown. */
export const CALENDAR_PROVIDERS = ['google', 'microsoft', 'calendly', 'calcom', 'ghl', 'hubspot'] as const;
export type CalendarProviderKey = typeof CALENDAR_PROVIDERS[number];
const isProvider = (x: unknown): x is CalendarProviderKey => (CALENDAR_PROVIDERS as readonly string[]).includes(String(x));
/** The Airtable "Calendar Provider" text → the service's provider key ('' = not set or unknown). Pure. */
export function providerKeyOf(label: string): CalendarProviderKey | '' {
  const t = String(label ?? '').trim().toLowerCase();
  if (isProvider(t)) return t;
  if (/calendly/.test(t)) return 'calendly';
  if (/cal\.com|calcom/.test(t)) return 'calcom';
  if (/outlook|microsoft|office ?365|m365/.test(t)) return 'microsoft';
  if (/gohighlevel|highlevel|\bghl\b|leadconnector/.test(t)) return 'ghl';
  if (/hubspot/.test(t)) return 'hubspot';
  if (/google/.test(t)) return 'google';
  return '';
}

/** POST /clients/:id/calendar-invite: a one-time "connect your calendar" link from the calendar service. Never emails anyone. */
export async function calendarInvite(c: ReplierCtx, id: string, by: string, input: any): Promise<{ status: number; error?: string; url?: string; expiresAt?: string; email?: string }> {
  if (!c.cfg.calendarAdminToken) return { status: 503, error: 'Needs CALENDAR_ADMIN_TOKEN on the server' };
  const provider = String(input?.provider ?? '');
  const email = String(input?.email ?? '').trim().toLowerCase();
  if (!isProvider(provider)) return { status: 400, error: `provider must be one of ${CALENDAR_PROVIDERS.join(', ')}` };
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) || email.length > 200) return { status: 400, error: 'the client\'s calendar email, please' };
  const l = await load(c.at, id);
  if (!l) return { status: 404, error: 'no such client' };
  if (!l.row) return { status: 409, error: 'this client has no Reply Agent settings yet' };
  const wsRec = val(l.row.fields[SF.wsRec]);
  if (!/^rec[A-Za-z0-9]{14}$/.test(wsRec)) return { status: 409, error: 'the settings row has no Workspace Record ID' };
  const requestId = randomBytes(18).toString('base64url');
  let b: any;
  try {
    const res = await (c.fetchImpl ?? fetch)(`${c.cfg.calendarUrl.replace(/\/+$/, '')}/calendar/admin/request-invite`, {
      method: 'POST', headers: { authorization: `Bearer ${c.cfg.calendarAdminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workspace: wsRec, requestId, provider, expectedEmail: email, label: l.name }), signal: AbortSignal.timeout(20_000),
    });
    b = await res.json().catch(() => ({}));
    if (!res.ok) return { status: 502, error: `The calendar service said no: ${String(b?.error ?? res.status).slice(0, 200)}` };
  } catch { return { status: 502, error: 'Could not reach the calendar service. Try again.' }; }
  const url = String(b?.url ?? '');
  if (!/^https:\/\/[^\s]+$/.test(url)) return { status: 502, error: 'The calendar service sent no link.' };
  const expiresAt = String(b?.expiresAt ?? '');
  const now = new Date().toISOString();
  // Same shape the old Inbox Manager button wrote, so the Airtable page shows the request too.
  await c.at.update(SETTINGS, l.row.id, {
    [SF.calRequest]: JSON.stringify({ requestId, provider, email, requestedAt: now, by: `HQ (${by})` }),
    [SF.calResult]: JSON.stringify({ requestId, status: 'Ready', url, expiresAt, message: `Open this one-time link and sign in as ${email}.`, updatedAt: now }),
  });
  await log(c.db, by, 'calendar_invite', wsRec, l.row.id, { provider, email, expiresAt });
  return { status: 200, url, expiresAt, email };
}
