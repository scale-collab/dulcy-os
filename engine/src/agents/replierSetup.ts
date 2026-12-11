// Atlas sets up a new client's AI replier (Alex 2026-11-28: "it's important that Atlas can do this when we start
// a new client"). When a new client starts (the campaign pipeline's existing "new:" trigger: an active paying client
// with no campaign sent yet), or when Alex presses "Have Atlas draft them" in HQ (Clients → AI replier), Atlas drafts
// that client's Reply Agent settings from:
//   • the default template (the n8n "[Dulcy Reply Agent] 04 Provision Client" defaults: Approval Required, OOO for
//     approval, no nudge, 0 automatic replies, Warm / Brief, 09:00-17:00 New York, no weekends or US holidays);
//   • the onboarding answers (who takes the sales calls = who signs, company name and website, the calendar link,
//     what they sell, who they sell to, guarantee, time to results) and the client file (named as a source);
//   • any value already on the client's settings row (kept, never overwritten by the draft);
// with every reply type always reviewed by a person. It posts ONE Decision card "Approve AI reply settings for
// <client>" with the settings in readable lines:
//   ✅  atlas.replier_apply writes them to the settings row (creates it when there is none). A field someone
//       changed after the draft is kept. Dry run unless atlas.replier_apply is in LIVE_STAGES.
//   Request changes (HQ, round 6 path): Alex's lines like "Tone: Professional" or "Booking link: https://…"
//       change that setting; any other text is added to the client's rules. A new card comes back.
//   ❌  nothing is written: the defaults stay.
// Automatic sending is never switched on here: send mode and out-of-office handling stay Approval Required, whatever
// a note asks; Alex turns automatic sending on himself in HQ (Clients → AI replier) after the settings are written.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { Stage } from '../stages/index.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { SETTINGS, val } from './emailsFields.js';
import { clientFileFor } from './knowledge.js';
import { logActivity } from '../activity.js';
import { enqueue } from '../queue.js';
import { STAGES } from '../stages/index.js';
import { OPTIONS, REPLY_TYPES, SF, fieldsOfValues, isTime, isTimezone, load, mergeValues, settingName, valuesOf, type Change, type ReplierValues } from '../hq/replier.js';
import type { HqAirtable } from '../hq/decisions.js';

const WORKSPACES = 'tblcjRBGJEWh5KgOt';
/** Workspace IDs fields (airtable/SCHEMA.md). */
const WSF = { name: 'fld48x6Yg3v6RP30W', id: 'fldO0DrfcpgxtpBw5', onboarding: 'fldbwnPMVNU24k7Dq', signature: 'fldYM5DhtHt6M4ppK' } as const;
/** Onboarding answers Atlas reads (never logins, passwords, 2FA; pricing and revenue are left out on purpose). */
const ONB = {
  table: 'tbljhM1JmUwr99tu4', company: 'fldVkfXhGnNgKwDYN', website: 'fld6EvR6lV0EnmVFK', salesPerson: 'fldgvimk1wMZjiqdW', sell: 'fld1AjmO7gSRAZTnw',
  market: 'fldt14pabzQ15V55U', guarantee: 'fldwswWg39Y34CcnG', results: 'fldTSO9lkDq3wTnMX', hasCalendar: 'fldlJLGSZvNXtwrbD', calendarLink: 'fldGfZGcQbaRpzdKU',
} as const;
export const SETUP_ACTION = 'Apply Reply Settings';
const SAFE_MODE = 'Approval Required';
/** Every reply type an agent answers today, minus the two that are opt-in per client (out of office, not interested). */
const ANSWERED = REPLY_TYPES.filter((t) => t !== 'Not Interested' && t !== 'Out of Office');

/** The default template: the n8n Provision Client defaults, every reply type reviewed, automatic sending off. Pure. */
export function defaultTemplate(): ReplierValues {
  return {
    enabled: true, handoff: 'Disabled', replyTypes: [...ANSWERED], defaultMode: SAFE_MODE, oooMode: SAFE_MODE, minConfidence: 90, maxAuto: 0,
    alwaysReview: [...REPLY_TYPES], nudge: false, tone: 'Warm', length: 'Brief', firstName: '', lastName: '', companyName: '', companyUrl: '',
    context: '', followupInstructions: '', calendarLink: '', timezone: 'America/New_York', officeStart: '09:00', officeEnd: '17:00', noWeekends: true, noHolidays: true,
  };
}

export interface DraftInput {
  client: string;
  onboarding: Record<string, unknown> | null;
  clientFile: { name: string } | null;
  /** The settings row's values today (null = no row). Only fields that are set count as "kept". */
  existing: Record<string, unknown> | null;
  today?: string;
}
export interface Draft { values: ReplierValues; sources: string[]; unknown: string[]; kept: string[] }

const urlOf = (s: string) => { const t = s.trim(); if (!t) return ''; const u = /^https?:\/\//i.test(t) ? t : /^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(t) ? `https://${t}` : ''; try { return u && new URL(u) ? u : ''; } catch { return ''; } };
/** "Jane Doe, CEO" / "Jane Doe (founder) and Bob" → { first: Jane, last: Doe }. Pure. */
export function personName(s: string): { first: string; last: string } {
  const head = s.split(/[,(/&\n]|\band\b|\s-\s/i)[0].replace(/[^A-Za-zÀ-ÿ' -]/g, ' ').trim().split(/\s+/).filter(Boolean);
  return { first: head[0] ?? '', last: head.slice(1, 3).join(' ') };
}

/** The draft: template + onboarding + whatever the row already has (kept). Pure. */
export function draftValues(d: DraftInput): Draft {
  const v = defaultTemplate();
  const sources = ['the default template (n8n Provision Client)'];
  const unknown: string[] = [], kept: string[] = [];
  const o = d.onboarding ?? {};
  if (d.onboarding) sources.push('the onboarding form');
  if (d.clientFile) sources.push(`the client file (${d.clientFile.name})`);
  const person = personName(val(o[ONB.salesPerson]));
  if (person.first) { v.firstName = person.first; v.lastName = person.last; } else unknown.push('Who signs the replies (onboarding: "Who takes the sales calls?" is empty)');
  v.companyName = val(o[ONB.company]) || d.client;
  v.companyUrl = urlOf(val(o[ONB.website]));
  if (!v.companyUrl) unknown.push('The company website');
  const link = urlOf(val(o[ONB.calendarLink]));
  if (link && val(o[ONB.hasCalendar]) !== 'No') v.calendarLink = link;
  const facts: [string, string][] = [['What they sell', val(o[ONB.sell])], ['Who they sell to', val(o[ONB.market])], ['Guarantee', val(o[ONB.guarantee])], ['Time to results', val(o[ONB.results])]];
  const have = facts.filter(([, x]) => x);
  v.context = [
    `Set up by Atlas from ${d.onboarding ? 'the onboarding form' : 'the default template'}${d.today ? ` (${d.today})` : ''}. Use only these facts and the client file; anything else is UNKNOWN: ask Alex.`,
    ...have.map(([k, x]) => `- ${k}: ${x.replace(/\s+/g, ' ').slice(0, 800)}`),
    '- Pricing: UNKNOWN for replies. Explain that it depends on their goals and hand price questions to Alex.',
    '- Price questions, complaints and unusual cases go to Alex.',
    '- To book a call, offer two specific times from the calendar; a booking link only as a last resort.',
  ].join('\n');
  if (!have.length) unknown.push('What they sell and who they sell to (no onboarding answers)');
  // A value already on the row wins (Atlas fills gaps; it never overwrites a setting someone chose).
  if (d.existing) {
    const cur = valuesOf(d.existing);
    const isSet = (k: keyof ReplierValues): boolean => {
      const id = (SF as Record<string, string>)[k];
      const raw = d.existing![id];
      return !(raw === undefined || raw === null || raw === '' || (Array.isArray(raw) && !raw.length)) && !(typeof raw === 'boolean' && raw === false && k !== 'enabled');
    };
    for (const k of Object.keys(v) as (keyof ReplierValues)[]) {
      if (k === 'defaultMode' || k === 'oooMode' || k === 'enabled') continue; // the safe send settings are the draft's to propose
      if (isSet(k) && JSON.stringify(cur[k]) !== JSON.stringify(v[k])) { (v as any)[k] = cur[k]; kept.push(settingName(k)); }
    }
    if (kept.length) sources.push('the client\'s current settings (kept)');
  }
  if (!v.calendarLink) unknown.push('A booking link (none in onboarding: Echo offers times once the calendar is connected)');
  return { values: forceSafe(v).values, sources, unknown, kept };
}

/**
 * "Fill from client record" on the AI replier page (2026-12-01): who signs and which company, from the client record
 * and its onboarding form (who takes the sales calls, company name, website), else the client's own name. Only
 * suggestions: the page puts them in the empty fields and a person saves. Never throws ('' = not found).
 */
export async function recordFill(at: Pick<HqAirtable, 'get'>, wsRec: string, clientName: string): Promise<{ firstName: string; lastName: string; companyName: string; companyUrl: string; from: string[] }> {
  const out = { firstName: '', lastName: '', companyName: '', companyUrl: '', from: [] as string[] };
  try {
    const ws = /^rec[A-Za-z0-9]{14}$/.test(wsRec) ? await at.get(WORKSPACES, wsRec, [WSF.onboarding, WSF.name]) : null;
    const link = ws?.fields[WSF.onboarding];
    const onb = Array.isArray(link) ? link.map((x) => (typeof x === 'string' ? x : (x as any)?.id)).find((x) => /^rec[A-Za-z0-9]{14}$/.test(String(x))) : '';
    const o = onb ? (await at.get(ONB.table, onb, [ONB.company, ONB.website, ONB.salesPerson]))?.fields ?? {} : {};
    const person = personName(val(o[ONB.salesPerson]));
    out.firstName = person.first; out.lastName = person.last;
    out.companyName = val(o[ONB.company]); out.companyUrl = urlOf(val(o[ONB.website]));
    if (out.firstName || out.companyName || out.companyUrl) out.from.push('the onboarding form');
  } catch { /* suggestions only */ }
  if (!out.companyName && clientName) { out.companyName = clientName; out.from.push('the client record'); }
  return out;
}

/** Automatic sending stays off: Approval Required for every reply and out-of-office reply. Pure. */
export function forceSafe(v: ReplierValues): { values: ReplierValues; notes: string[] } {
  const notes: string[] = [];
  const out = { ...v };
  if (out.defaultMode !== SAFE_MODE) { notes.push(`Send mode stays ${SAFE_MODE} (asked: ${out.defaultMode}). Automatic sending is switched on only by you, in Clients → AI replier, after these settings are written.`); out.defaultMode = SAFE_MODE; }
  if (out.oooMode !== SAFE_MODE) { notes.push(`Out-of-office replies stay for approval (asked: ${out.oooMode}). Switch that on yourself in Clients → AI replier.`); out.oooMode = SAFE_MODE; }
  return { values: out, notes };
}

const yes = (s: string) => /^(on|yes|y|true|1|tick(ed)?|enabled?)$/i.test(s.trim());
const no = (s: string) => /^(off|no|n|false|0|none|untick(ed)?|disabled?)$/i.test(s.trim());
const typesOf = (s: string): string[] | null => {
  if (/^all$/i.test(s.trim())) return [...REPLY_TYPES];
  if (no(s)) return [];
  const want = s.split(/[,;]/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const got = REPLY_TYPES.filter((t) => want.includes(t.toLowerCase()));
  return got.length === want.length ? got : null;
};
const hhmm = (h: number, m: number, ap?: string) => { let x = h % 12; if (!ap) x = h; else if (/p/i.test(ap)) x += 12; return x >= 0 && x < 24 && m >= 0 && m < 60 ? `${String(x).padStart(2, '0')}:${String(m).padStart(2, '0')}` : ''; };

/** One "Setting: value" line → a partial change (null = not a setting line). Pure. */
export function lineChange(key: string, value: string): Partial<ReplierValues> | { refused: string } | null {
  const k = key.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  const x = value.trim();
  const pick = (opts: string[]) => opts.find((o) => o.toLowerCase() === x.toLowerCase());
  if (/^(send mode|default mode|mode)$/.test(k)) return /auto|pilot/i.test(x) ? { refused: `Send mode stays ${SAFE_MODE}: automatic sending is switched on only by you, in Clients → AI replier.` } : { defaultMode: SAFE_MODE };
  if (/^(ooo|ooo mode|out of office|out of office handling|ooo handling)$/.test(k)) return /auto|send/i.test(x) ? { refused: 'Out-of-office replies stay for approval: switch automatic out-of-office replies on yourself in Clients → AI replier.' } : { oooMode: SAFE_MODE };
  if (k === 'tone') return pick(OPTIONS.tone) ? { tone: pick(OPTIONS.tone)! } : null;
  if (k === 'length') return pick(OPTIONS.length) ? { length: pick(OPTIONS.length)! } : null;
  if (/^(booking link|calendar link|booking|calendar)$/.test(k)) return no(x) ? { calendarLink: '' } : urlOf(x) ? { calendarLink: urlOf(x) } : null;
  if (/^(website|company url|company website|url)$/.test(k)) return urlOf(x) ? { companyUrl: urlOf(x) } : null;
  if (/^(company|company name)$/.test(k)) return { companyName: x };
  if (/^(signed by|signature|sign as|agent|agent name|sender name)$/.test(k)) { const p = personName(x); return p.first ? { firstName: p.first, lastName: p.last } : null; }
  if (/^(timezone|time zone|tz)$/.test(k)) return isTimezone(x) ? { timezone: x } : null;
  if (/^(office start|start)$/.test(k)) { const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(x); const t = m ? hhmm(Number(m[1]), Number(m[2] ?? 0), m[3]) : ''; return isTime(t) ? { officeStart: t } : null; }
  if (/^(office end|end)$/.test(k)) { const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(x); const t = m ? hhmm(Number(m[1]), Number(m[2] ?? 0), m[3]) : ''; return isTime(t) ? { officeEnd: t } : null; }
  if (/^(office hours|hours)$/.test(k)) {
    const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(x);
    if (!m) return null;
    const a = hhmm(Number(m[1]), Number(m[2] ?? 0), m[3] ?? (m[6] && Number(m[1]) < Number(m[4]) ? m[6] : m[3])), b = hhmm(Number(m[4]), Number(m[5] ?? 0), m[6]);
    return isTime(a) && isTime(b) ? { officeStart: a, officeEnd: b } : null;
  }
  if (/^(exclude weekends|no weekends)$/.test(k)) return yes(x) ? { noWeekends: true } : no(x) ? { noWeekends: false } : null;
  if (/^(exclude holidays|exclude us holidays|no holidays)$/.test(k)) return yes(x) ? { noHolidays: true } : no(x) ? { noHolidays: false } : null;
  if (/^(nudge|not interested nudge|not interested)$/.test(k)) return yes(x) ? { nudge: true } : no(x) ? { nudge: false } : null;
  if (/^(enabled|replier|ai replier)$/.test(k)) return yes(x) ? { enabled: true } : no(x) ? { enabled: false } : null;
  if (/^(max automatic replies|max auto|max automatic)$/.test(k)) { const n = Number(x); return Number.isInteger(n) && n >= 0 && n <= 20 ? { maxAuto: n } : null; }
  if (/^(minimum confidence|confidence|min confidence)$/.test(k)) { const n = Number(x.replace(/%$/, '')); return Number.isFinite(n) && n >= 0 && n <= 100 ? { minConfidence: n } : null; }
  if (/^(always review|always require human review|review)$/.test(k)) { const t = typesOf(x); return t ? { alwaysReview: t } : null; }
  if (/^(reply types|types|answer)$/.test(k)) { const t = typesOf(x); return t ? { replyTypes: t } : null; }
  if (/^(rules|instructions|inbox manager instructions)$/.test(k)) return { context: x };
  if (/^(follow up instructions|follow ups|followups)$/.test(k)) return { followupInstructions: x };
  return null;
}

/**
 * Alex's Request changes on the card → the next draft. Setting lines change that setting; every other line is added
 * to the client's rules as his note. structured = the HQ form's values (when the UI sends them). Pure.
 */
export function applyChanges(values: ReplierValues, text: string, structured?: unknown, today = ''): { values: ReplierValues; notes: string[] } {
  let next = { ...values };
  const notes: string[] = [];
  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
    const m = mergeValues(structured, next);
    if ('error' in m) notes.push(`Not changed: ${m.error}.`); else next = m.values;
  }
  const free: string[] = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/^\s*[-*•]\s*/, '').trim();
    if (!line) continue;
    const m = /^([A-Za-z][A-Za-z \-/]{1,40}?)\s*[:=]\s*(.+)$/.exec(line);
    const c = m ? lineChange(m[1], m[2]) : null;
    if (!c) { free.push(line); continue; }
    if ('refused' in c) { notes.push(c.refused as string); continue; }
    const merged = mergeValues(c, next);
    if ('error' in merged) notes.push(`Not changed (${m![1].trim()}): ${merged.error}.`); else next = merged.values;
  }
  if (free.length) {
    next.context = `${next.context ? `${next.context}\n` : ''}- Alex's notes${today ? ` (${today})` : ''}: ${free.join(' ')}`.slice(0, 10_000);
    notes.push('Your other notes were added to the client\'s rules (inbox manager instructions).');
  }
  const safe = forceSafe(next);
  return { values: safe.values, notes: [...notes, ...safe.notes] };
}

/** The settings in readable lines (the card). Pure. */
export function settingsLines(v: ReplierValues): string[] {
  const all = (t: string[]) => (t.length === REPLY_TYPES.length ? 'all reply types' : t.length ? t.join(', ') : 'none');
  return [
    `Send mode: ${v.defaultMode} (every reply waits for a team member)`,
    `Automatic replies: off (max ${v.maxAuto} a thread; confidence bar ${v.minConfidence}% kept for later)`,
    `Always reviewed by a person: ${all(v.alwaysReview)}`,
    `Reply types answered: ${all(v.replyTypes)}`,
    `Out of office: ${v.oooMode === SAFE_MODE ? 'drafted for approval only' : v.oooMode}${v.replyTypes.includes('Out of Office') ? '' : ' (no reply drafted; follow-ups wait until they are back)'}`,
    `Not-interested nudge: ${v.nudge ? 'on' : 'off'}`,
    `Office hours: ${v.officeStart} to ${v.officeEnd} ${v.timezone}${v.noWeekends ? ', no weekends' : ''}${v.noHolidays ? ', no US holidays' : ''}`,
    `Tone: ${v.tone || 'not set'} · Length: ${v.length || 'not set'}`,
    `Signed by: ${[v.firstName, v.lastName].filter(Boolean).join(' ') || 'UNKNOWN'}${v.companyName ? `, ${v.companyName}` : ''}${v.companyUrl ? ` (${v.companyUrl})` : ''}`,
    `Booking link: ${v.calendarLink || 'none (two times from the calendar once it is connected)'}`,
    `Rules for this client: ${v.context ? `${v.context.split('\n').length} lines${/^Set up by Atlas/.test(v.context) ? ' drafted from the onboarding answers' : ''}` : 'none'}`,
    `Replier: ${v.enabled ? 'on (Echo drafts)' : 'off'} · Client handoff: ${v.handoff}`,
  ];
}

export function cardFields(client: string, wsRec: string, d: { values: ReplierValues; sources: string[]; unknown: string[]; kept: string[]; notes?: string[]; round: number; draftId: number }): Record<string, unknown> {
  return {
    [DF.title]: `Approve AI reply settings for ${client}${d.round > 1 ? ` (round ${d.round})` : ''}`, [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: client,
    [DF.issue]: [`New client: ${client}. Atlas drafted its AI reply settings.`, 'Safe defaults: every reply waits for a person; nothing sends by itself.', ...(d.notes ?? [])].join('\n'),
    [DF.checked]: [...settingsLines(d.values), '', `From: ${d.sources.join('; ')}.`, ...(d.kept.length ? [`Kept as they are: ${d.kept.join(', ')}.`] : []), ...(d.unknown.length ? [`UNKNOWN: ${d.unknown.join('; ')}.`] : [])].join('\n'),
    [DF.fix]: `✅ = write these settings to ${client}'s AI replier (Clients → AI replier).\nRequest changes = write what to change ("Tone: Professional", "Booking link: https://…", "Signed by: Jane Doe", or any rule); Atlas sends a new card.\n❌ = keep the defaults; nothing is written.\nAutomatic sending stays off either way.`,
    [DF.details]: `Workspace record ${wsRec}. Draft ${d.draftId}, round ${d.round}.`,
    [DF.action]: SETUP_ACTION, [DF.actionInput]: JSON.stringify({ draftId: d.draftId }),
  };
}

const etDay = (d = new Date()) => d.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric', year: 'numeric' });

/** Read what the draft needs: the client group, its settings row, its Workspace IDs record and onboarding answers. */
async function readClient(at: HqAirtable, cfg: Pick<Config, 'knowledgeDir'>, wsRec: string) {
  const l = await load(at, wsRec);
  if (!l) return null;
  const main = l.group[0].id;
  const w = await at.get(WORKSPACES, main, Object.values(WSF));
  const onbId = Array.isArray(w?.fields[WSF.onboarding]) ? (w!.fields[WSF.onboarding] as any[]).map((x) => (typeof x === 'string' ? x : x?.id)).find(Boolean) : '';
  const onb = onbId ? await at.get(ONB.table, onbId, Object.values(ONB).filter((x) => x.startsWith('fld'))) : null;
  const bisonId = Number(val(w?.fields[WSF.id])) || 0;
  const file = bisonId ? clientFileFor(cfg.knowledgeDir, bisonId) : null;
  return { l, main, onboarding: onb?.fields ?? null, file, row: l.row as AirtableRecord | undefined, sameWs: l.sameWs, bisonId, wsName: val(w?.fields[WSF.name]) || l.name };
}

/** Insert a draft round and post its card. Returns the draft id and the Decision record. */
async function postDraft(db: Db, at: HqAirtable, c: { wsRec: string; client: string; round: number; values: ReplierValues; base: ReplierValues | null; rowId: string; notes: string; sources: string[]; unknown: string[]; kept: string[]; cardNotes?: string[] }) {
  const id = Number((await db.query(`INSERT INTO replier_drafts (ws_rec, client, round, state, draft, base, row_id, notes, sources) VALUES ($1,$2,$3,'posted',$4,$5,NULLIF($6,''),NULLIF($7,''),$8) RETURNING id`,
    [c.wsRec, c.client, c.round, JSON.stringify(c.values), c.base ? JSON.stringify(c.base) : null, c.rowId, c.notes, JSON.stringify({ sources: c.sources, unknown: c.unknown, kept: c.kept })])).rows[0].id);
  const dec = await at.create(DECISIONS, cardFields(c.client, c.wsRec, { values: c.values, sources: c.sources, unknown: c.unknown, kept: c.kept, notes: c.cardNotes, round: c.round, draftId: id }));
  await db.query(`UPDATE replier_drafts SET decision_rec=$2, updated_at=now() WHERE id=$1`, [id, dec]);
  return { id, decision: dec };
}

/** atlas.replier_draft: input { wsRec } (any workspace record of the client). Posts one card; dry run posts nothing. */
export const replierDraftStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const wsRec = String(ctx.job.input.wsRec ?? '');
  if (!/^rec[A-Za-z0-9]{14}$/.test(wsRec)) throw new PermanentError('input.wsRec must be a Workspace IDs record id');
  const c = await readClient(at, cfg, wsRec);
  if (!c) throw new PermanentError(`no client for workspace record ${wsRec}`);
  const target = c.row ? val(c.row.fields[SF.wsRec]) : c.main;
  const open = (await ctx.db.query(`SELECT id, decision_rec FROM replier_drafts WHERE ws_rec=$1 AND state='posted' ORDER BY id DESC LIMIT 1`, [target])).rows[0];
  if (open) return { message: `A settings card for ${c.l.name} is already waiting (draft ${open.id}); nothing new posted`, draftId: Number(open.id), skipped: true };
  if (c.sameWs > 1) throw new PermanentError(`${c.l.name} has ${c.sameWs} Reply Agent settings rows; keep one first`);
  const d = draftValues({ client: c.l.name, onboarding: c.onboarding, clientFile: c.file, existing: c.row?.fields ?? null, today: etDay() });
  const lines = settingsLines(d.values);
  if (ctx.dryRun) return { dryRun: true, message: `Dry run: would post "Approve AI reply settings for ${c.l.name}" (atlas.replier_draft is not in LIVE_STAGES)`, lines, unknown: d.unknown };
  const round = Number((await ctx.db.query(`SELECT COALESCE(max(round),0)::int AS n FROM replier_drafts WHERE ws_rec=$1`, [target])).rows[0].n) + 1;
  const p = await postDraft(ctx.db, at, { wsRec: target, client: c.l.name, round, values: d.values, base: c.row ? valuesOf(c.row.fields) : null, rowId: c.row?.id ?? '', notes: '', sources: d.sources, unknown: d.unknown, kept: d.kept });
  await logActivity(cfg, { event: `AI reply settings drafted for ${c.l.name}: waiting for your approval`, type: 'Waiting for approval', agent: 'Atlas', details: lines.join('\n'), clientRecordIds: [c.main], jobId: ctx.job.id }, at);
  return { message: `Drafted ${c.l.name}'s AI reply settings; card posted (draft ${p.id})`, draftId: p.id, decision: p.decision, lines, unknown: d.unknown };
};

/** atlas.replier_apply (✅): write the approved draft to the settings row. A field changed since the draft is kept. */
export const replierApplyStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const draftId = Number(ctx.job.input.draftId);
  const d = (await ctx.db.query(`SELECT * FROM replier_drafts WHERE id=$1`, [draftId])).rows[0];
  if (!d) throw new PermanentError(`no AI reply settings draft ${draftId}`);
  if (d.state === 'applied') return { message: `Already written (draft ${draftId})` };
  if (d.state !== 'posted') throw new PermanentError(`draft ${draftId} is ${d.state}; only the waiting card can be applied`);
  const safe = forceSafe(d.draft as ReplierValues);
  const values = safe.values; // never automatic sending, even if the stored draft was edited
  const l = await load(at, String(d.ws_rec));
  if (!l) throw new PermanentError(`no client for workspace record ${d.ws_rec}`);
  if (l.sameWs > 1) throw new PermanentError(`${l.name} has ${l.sameWs} Reply Agent settings rows; keep one first`);
  const now = new Date().toISOString();
  let fields: Record<string, unknown>; let changes: Change[]; const keptNewer: string[] = [];
  let rowId = l.row?.id ?? '';
  if (l.row) {
    const fresh = await at.get(SETTINGS, l.row.id, Object.values(SF));
    if (!fresh) throw new PermanentError('the settings row is gone');
    const cur = valuesOf(fresh.fields);
    const base = d.base as ReplierValues | null;
    const input: Record<string, unknown> = {};
    for (const k of Object.keys(values) as (keyof ReplierValues)[]) {
      // Someone changed this setting after Atlas drafted: their newer value stays (automatic sending is never switched off here either).
      if (base && JSON.stringify(cur[k]) !== JSON.stringify(base[k])) { if (JSON.stringify(cur[k]) !== JSON.stringify(values[k])) keptNewer.push(settingName(k)); continue; }
      input[k] = values[k];
    }
    const m = mergeValues(input, cur);
    if ('error' in m) throw new PermanentError(`the draft is not valid: ${m.error}`);
    fields = {}; changes = [];
    const all = fieldsOfValues(m.values);
    for (const k of Object.keys(input) as (keyof ReplierValues)[]) {
      if (JSON.stringify(cur[k]) === JSON.stringify(m.values[k])) continue;
      fields[(SF as Record<string, string>)[k]] = all[(SF as Record<string, string>)[k]];
      changes.push({ field: settingName(k), from: cur[k], to: m.values[k] });
    }
  } else {
    const m = mergeValues(values, valuesOf({}));
    if ('error' in m) throw new PermanentError(`the draft is not valid: ${m.error}`);
    const w = await at.get(WORKSPACES, String(d.ws_rec), Object.values(WSF));
    fields = { ...fieldsOfValues(m.values), [SF.wsKey]: val(w?.fields[WSF.id]) || String(d.ws_rec), [SF.wsName]: val(w?.fields[WSF.name]) || String(d.client), [SF.wsRec]: String(d.ws_rec) };
    changes = (Object.keys(values) as (keyof ReplierValues)[]).map((k) => ({ field: settingName(k), from: null, to: m.values[k] }));
  }
  if (ctx.dryRun) return { dryRun: true, message: `Dry run: would write ${changes.length} AI reply settings for ${l.name}${l.row ? '' : ' (a new settings row)'} (atlas.replier_apply is not in LIVE_STAGES)`, changes: changes.map((c) => c.field) };
  if (l.row) { if (changes.length) await at.update(SETTINGS, l.row.id, { ...fields, [SF.lastUpdated]: now }); }
  else rowId = await at.create(SETTINGS, { ...fields, [SF.lastUpdated]: now });
  await ctx.db.query(`INSERT INTO hq_settings_log (actor, action, ws_rec, row_id, changes) VALUES ($1,$2,$3,$4,$5)`, ['Atlas (approved by Alex)', l.row ? 'atlas_setup' : 'atlas_setup_new_row', String(d.ws_rec), rowId, JSON.stringify(changes)]);
  const result = `${changes.length} setting${changes.length === 1 ? '' : 's'} written${l.row ? '' : ' (new settings row)'}${keptNewer.length ? `; kept your newer ${keptNewer.join(', ')}` : ''}. Automatic sending is off.`;
  await ctx.db.query(`UPDATE replier_drafts SET state='applied', row_id=$2, result=$3, updated_at=now() WHERE id=$1`, [draftId, rowId, result]);
  await logActivity(cfg, { event: `AI reply settings written for ${l.name}`, type: 'Approved', agent: 'Atlas', details: [result, ...changes.slice(0, 30).map((c) => `${c.field}: ${typeof c.to === 'string' && c.to.length > 120 ? `${c.to.slice(0, 119)}…` : JSON.stringify(c.to)}`)].join('\n'), clientRecordIds: [l.group[0].id], jobId: ctx.job.id }, at);
  return { message: result, written: changes.length, rowId, keptNewer };
};

/**
 * Request changes on the settings card (HQ round 6 path): Alex's notes (and the HQ form's values, when sent) make the
 * next round; the old card is closed by the caller and the new card is posted here. Automatic sending stays off.
 */
export async function replierChanges(d: { db: Db; at: HqAirtable }, draftId: number, text: string, structured: unknown, by: string): Promise<{ status: number; error?: string; note?: string; decision?: string }> {
  const r = (await d.db.query(`SELECT * FROM replier_drafts WHERE id=$1`, [draftId])).rows[0];
  if (!r || r.state !== 'posted') return { status: 409, error: 'This settings card moved on meanwhile: reload.' };
  const next = applyChanges(r.draft as ReplierValues, text, structured, etDay());
  const meta = (r.sources && typeof r.sources === 'object' ? r.sources : {}) as { sources?: string[]; unknown?: string[]; kept?: string[] };
  const u = await d.db.query(`UPDATE replier_drafts SET state='changes', result=$2, updated_at=now() WHERE id=$1 AND state='posted'`, [draftId, `Changes requested by ${by}`]);
  if (!u.rowCount) return { status: 409, error: 'This settings card moved on meanwhile: reload.' };
  const p = await postDraft(d.db, d.at, { wsRec: String(r.ws_rec), client: String(r.client), round: Number(r.round) + 1, values: next.values, base: r.base, rowId: String(r.row_id ?? ''), notes: text,
    sources: [...(meta.sources ?? []), `your changes (${by})`], unknown: meta.unknown ?? [], kept: meta.kept ?? [], cardNotes: [`Your changes: ${text.replace(/\s*\n\s*/g, ' · ').slice(0, 600)}`, ...next.notes] });
  return { status: 200, note: `Atlas updated the settings with your changes (round ${Number(r.round) + 1}); a new card is in Decisions.${next.notes.length ? ` ${next.notes.join(' ')}` : ''}`, decision: p.decision };
}

/**
 * The new-client trigger (the campaign pipeline's "new:" clients: active, paying, no campaign sent yet): each client
 * gets one settings draft, once. ❌ / applied cards are synced here too. Never throws (the pipeline goes on).
 */
export async function replierSetupForNew(db: Db, cfg: Config, at: Pick<HqAirtable, 'get'>, clients: { ws: string; client: string }[], dryRun: boolean): Promise<string[]> {
  const out: string[] = [];
  try {
    for (const p of (await db.query(`SELECT id, decision_rec FROM replier_drafts WHERE state='posted' AND decision_rec IS NOT NULL ORDER BY id LIMIT 20`)).rows) {
      const dec = await at.get(DECISIONS, String(p.decision_rec), [DF.status]);
      if (val(dec?.fields[DF.status]) === 'Rejected') await db.query(`UPDATE replier_drafts SET state='rejected', result='❌: the defaults stay', updated_at=now() WHERE id=$1 AND state='posted'`, [p.id]);
    }
    const kind = 'atlas.replier_draft';
    const def = STAGES[kind];
    const dry = dryRun || (cfg.dryRun && !cfg.liveStages.includes(kind));
    for (const c of clients.slice(0, 10)) {
      if ((await db.query(`SELECT 1 FROM replier_drafts WHERE ws_rec=$1 LIMIT 1`, [c.ws])).rowCount) continue;
      const q = await enqueue(db, { kind, recordId: `replier-draft:${c.ws}`, input: { wsRec: c.ws, reason: 'new client' }, requestId: `replier-draft:new:${c.ws}:${dry ? 'dry' : 'live'}`, dryRun: dry, maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
      if (q.status === 'queued') out.push(`AI reply settings draft queued for ${c.client}`);
    }
  } catch (e) { out.push(`AI reply settings drafts not checked: ${String((e as Error).message).slice(0, 120)}`); }
  return out;
}

/** HQ: Alex asks Atlas to draft (or redraft) a client's settings now. Owner only (checked by the route). */
export async function requestDraft(db: Db, cfg: Config, wsRec: string, groupIds: string[], by: string): Promise<{ status: number; error?: string; jobId?: number; message?: string }> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(wsRec)) return { status: 400, error: 'not a client id' };
  const open = (await db.query(`SELECT id FROM replier_drafts WHERE ws_rec = ANY($1) AND state='posted' LIMIT 1`, [[wsRec, ...groupIds]])).rows[0];
  if (open) return { status: 409, error: 'A settings card for this client is already waiting in Decisions.' };
  const kind = 'atlas.replier_draft'; const def = STAGES[kind];
  const q = await enqueue(db, { kind, recordId: `replier-draft:${wsRec}`, input: { wsRec, reason: `asked in HQ by ${by}` }, requestId: `replier-draft:hq:${wsRec}:${Math.floor(Date.now() / 60_000)}`, dryRun: cfg.dryRun && !cfg.liveStages.includes(kind), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
  return { status: 200, jobId: Number(q.job.id), message: q.status === 'queued' ? 'Atlas is drafting the settings; the card comes to Decisions.' : 'Atlas is already on it.' };
}

/** The latest setup round of a client (HQ: shown on the AI replier page and the check). */
export async function setupState(db: Db, wsRecs: string[]): Promise<{ draftId: number; state: string; round: number; decision: string; result: string; at: string } | null> {
  const r = (await db.query(`SELECT id, state, round, decision_rec, result, updated_at FROM replier_drafts WHERE ws_rec = ANY($1) ORDER BY id DESC LIMIT 1`, [wsRecs])).rows[0];
  return r ? { draftId: Number(r.id), state: String(r.state), round: Number(r.round), decision: String(r.decision_rec ?? ''), result: String(r.result ?? ''), at: new Date(r.updated_at).toISOString() } : null;
}
