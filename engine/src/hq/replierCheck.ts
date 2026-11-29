// AI replier settings check (Alex 2026-11-28: "make sure the AI reply settings work for every specific client the
// way that we want"). One client's Reply Agent settings row is read and every setting Echo and the sender use is
// checked: send mode, confidence threshold, max automatic replies, always-review types, out-of-office handling,
// the not-interested nudge, office hours, tone and rules, the signature (who replies are signed by), the booking
// link when there is one, and the JSON settings the sender reads (CC/BCC, routing, follow-up plan).
// Read only: it never changes a value. Items:
//   missing  a setting that is empty (Echo falls back to a default nobody chose for this client)
//   invalid  a value Echo or the sender cannot use (or that contradicts another setting)
//   warning  allowed, but worth a look (it does not make the client incomplete)
// GET /hq/api/clients/:id/replier/check (one client) and GET /hq/api/clients/replier/check (every active client).
import type { AirtableRecord } from '../providers/airtable.js';
import { SETTINGS, val } from '../agents/emailsFields.js';
import { groupWorkspaces } from './clients.js';
import { WORKSPACES } from './inbox.js';
import { OPTIONS, REPLY_TYPES, SF, isTime, isTimezone } from './replier.js';
import type { HqAirtable } from './decisions.js';

export type CheckLevel = 'missing' | 'invalid' | 'warning';
export interface CheckItem { setting: string; level: CheckLevel; text: string }
export interface ReplierCheck { clientId: string; client: string; found: boolean; complete: boolean; missing: number; invalid: number; warnings: number; items: CheckItem[] }

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => val(x)).filter(Boolean) : val(v) ? [val(v)] : []);
const blank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
const jsonOk = (s: string) => { if (!s.trim()) return true; try { const j = JSON.parse(s); return !!j && typeof j === 'object'; } catch { return false; } };
const isUrl = (u: string) => { try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:'; } catch { return false; } };

/** Workspace IDs fields the check reads (Email Signature: the signature the senders use). */
export const WS_CHECK_FIELDS = ['Name', 'Status', 'Client', 'Client Type', 'ID', 'Email Signature'];

/**
 * Check one settings row (fields by ID, as hq/replier.ts reads them). rows = how many rows match the workspace
 * (2+ = the sender refuses to send). signature = the workspace's Email Signature ('' = none). Pure.
 */
export function checkSettings(f: Record<string, unknown> | null, o: { rows?: number; signature?: string; calendarConnected?: boolean } = {}): CheckItem[] {
  const out: CheckItem[] = [];
  const add = (setting: string, level: CheckLevel, text: string) => out.push({ setting, level, text });
  if (!f) {
    add('Settings row', 'missing', 'This client has no AI replier settings yet. Echo drafts with the general rules and every reply waits for a person. Have Atlas draft them (Clients → AI replier) and approve the card.');
    return out;
  }
  if ((o.rows ?? 1) > 1) add('Settings row', 'invalid', `${o.rows} settings rows match this client. The sender refuses to send until one is left.`);
  if (f[SF.enabled] !== true) add('Enabled', 'warning', 'The AI replier is off for this client: Echo drafts nothing here.');

  // Send mode and the automatic-sending limits.
  const mode = val(f[SF.defaultMode]);
  if (!mode) add('Send mode', 'missing', 'Send mode is empty (Echo treats it as Approval Required). Pick one.');
  else if (!OPTIONS.defaultMode.includes(mode)) add('Send mode', 'invalid', `Send mode "${mode}" is not one Echo knows (${OPTIONS.defaultMode.join(', ')}).`);
  const auto = mode === 'Autopilot' || mode === 'Auto High Confidence';
  const conf = f[SF.minConfidence];
  if (blank(conf)) add('Minimum confidence', auto && mode === 'Auto High Confidence' ? 'invalid' : 'missing', 'Minimum confidence is empty (Echo uses 90%). Set the score a reply needs before it may send by itself.');
  else if (!Number.isFinite(Number(conf)) || Number(conf) < 0 || Number(conf) > 1) add('Minimum confidence', 'invalid', `Minimum confidence ${String(conf)} is not a percent from 0 to 100.`);
  else if (mode === 'Auto High Confidence' && Number(conf) < 0.8) add('Minimum confidence', 'warning', `Replies send by themselves at ${Math.round(Number(conf) * 100)}% confidence; under 80% is low.`);
  const max = f[SF.maxAuto];
  if (blank(max)) add('Max automatic replies', 'missing', 'Max automatic replies (per thread) is empty (Echo uses 3). Set it, 0 = never by itself.');
  else if (!Number.isInteger(Number(max)) || Number(max) < 0 || Number(max) > 20) add('Max automatic replies', 'invalid', `Max automatic replies ${String(max)} is not a whole number from 0 to 20.`);
  const review = list(f[SF.alwaysReview]);
  const badReview = review.filter((t) => !REPLY_TYPES.includes(t));
  if (badReview.length) add('Always review', 'invalid', `Unknown reply types in Always review: ${badReview.join(', ')}.`);
  if (!review.length) add('Always review', 'missing', 'No reply type always waits for a person. Pick them (at least Cost Objection: price questions go to Alex).');
  else if (!review.includes('Cost Objection') && auto) add('Always review', 'warning', 'Price questions (Cost Objection) can send by themselves; Alex answers price questions.');

  // Out of office and the not-interested nudge.
  const ooo = val(f[SF.oooMode]);
  if (!ooo) add('Out-of-office handling', 'missing', 'Out-of-office handling is empty (Echo treats it as Approval Required). Pick one.');
  else if (!OPTIONS.oooMode.includes(ooo)) add('Out-of-office handling', 'invalid', `Out-of-office handling "${ooo}" is not one Echo knows (${OPTIONS.oooMode.join(', ')}).`);
  const types = list(f[SF.replyTypes]);
  const badTypes = types.filter((t) => !REPLY_TYPES.includes(t));
  if (badTypes.length) add('Reply types', 'invalid', `Unknown reply types: ${badTypes.join(', ')}.`);
  if ((f[SF.nudge] === true || (() => { try { return JSON.parse(val(f[SF.response]) || '{}')?.notInterestedEnabled === true; } catch { return false; } })()) && types.length && !types.includes('Not Interested')) add('Not-interested nudge', 'invalid', 'The nudge is on, but Not Interested is not a ticked reply type, so no nudge is ever drafted. Tick it or turn the nudge off.');
  if (ooo === 'Auto Send' && types.length && !types.includes('Out of Office')) add('Out-of-office handling', 'warning', 'Out-of-office replies send by themselves, but Out of Office is not a ticked reply type.');

  // Office hours.
  const tz = val(f[SF.timezone]), start = val(f[SF.officeStart]), end = val(f[SF.officeEnd]);
  if (!tz) add('Timezone', 'missing', 'Timezone is empty (Echo uses America/New_York).');
  else if (!isTimezone(tz)) add('Timezone', 'invalid', `Timezone "${tz}" is not a time zone name like America/New_York.`);
  if (!start) add('Office start', 'missing', 'Office start is empty (Echo uses 09:00).');
  else if (!isTime(start)) add('Office start', 'invalid', `Office start "${start}" is not a time like 09:00.`);
  if (!end) add('Office end', 'missing', 'Office end is empty (Echo uses 17:00).');
  else if (!isTime(end)) add('Office end', 'invalid', `Office end "${end}" is not a time like 17:00.`);
  if (isTime(start) && isTime(end) && start >= end) add('Office hours', 'invalid', `Office end ${end} is not after office start ${start}: automatic sends never go out.`);

  // How replies read: tone, length, the client's rules, the signature.
  const tone = val(f[SF.tone]), length = val(f[SF.length]);
  if (!tone) add('Tone', 'missing', 'Tone is empty. Pick one (Laid Back, Professional, Direct, Warm).');
  else if (!OPTIONS.tone.includes(tone)) add('Tone', 'invalid', `Tone "${tone}" is not one Echo knows.`);
  if (!length) add('Length', 'missing', 'Length is empty. Pick one (Very Brief, Brief, Standard).');
  else if (!OPTIONS.length.includes(length)) add('Length', 'invalid', `Length "${length}" is not one Echo knows.`);
  if (!val(f[SF.context])) add('Rules for this client', 'missing', 'The inbox manager instructions are empty: Echo has no client-specific rules (what they sell, what not to say, pricing words).');
  const first = val(f[SF.firstName]), company = val(f[SF.companyName]);
  if (!first) add('Signature', 'missing', `Nobody is named to sign the replies (Agent first name is empty)${o.signature ? '; the workspace has an email signature, but Echo signs with the agent name' : ''}.`);
  if (!company) add('Company name', 'missing', 'Company name is empty: Echo does not know whose company it writes for.');
  const url = val(f[SF.companyUrl]);
  if (url && !isUrl(url)) add('Company website', 'invalid', `Company website "${url}" is not a web address.`);

  // Booking link (only when there is one) and what Echo can offer for a call.
  const link = val(f[SF.calendarLink]);
  if (link && !isUrl(link)) add('Booking link', 'invalid', `Booking link "${link}" is not a web address; Echo cannot share it.`);
  if (!link && !o.calendarConnected) add('Booking link', 'warning', 'No calendar connected and no booking link: Echo asks the prospect what their week looks like.');

  // The JSON settings the sender and Echo read.
  if (!jsonOk(val(f[SF.ccBcc]))) add('CC / BCC', 'invalid', 'The CC/BCC settings are not valid JSON: the sender refuses every reply for this client.');
  else {
    try {
      const c = val(f[SF.ccBcc]) ? JSON.parse(val(f[SF.ccBcc])) : {};
      if (c.ccEnabled === true && blank([c.cc].flat().filter(Boolean))) add('CC / BCC', 'invalid', 'Auto CC is on with no address: the sender refuses to send.');
      if (c.bccEnabled === true && blank([c.bcc].flat().filter(Boolean))) add('CC / BCC', 'invalid', 'Auto BCC is on with no address: the sender refuses to send.');
    } catch { /* checked above */ }
  }
  if (!jsonOk(val(f[SF.routing]))) add('Routing groups', 'invalid', 'The routing settings are not valid JSON: Echo ignores them (Send mode applies to every type).');
  if (!jsonOk(val(f[SF.plan]))) add('Follow-up plan', 'invalid', 'The follow-up plan is not valid JSON: Echo uses the default plan (2, 3 and 5 business days).');
  return out;
}

export function summarizeCheck(clientId: string, client: string, found: boolean, items: CheckItem[]): ReplierCheck {
  const missing = items.filter((i) => i.level === 'missing').length, invalid = items.filter((i) => i.level === 'invalid').length;
  return { clientId, client, found, complete: missing === 0 && invalid === 0, missing, invalid, warnings: items.length - missing - invalid, items };
}

const connectedOf = (f: Record<string, unknown> | null) => {
  if (!f) return false;
  let j: any = {}; try { j = JSON.parse(val(f[SF.calJson]) || '{}'); } catch { j = {}; }
  return val(f[SF.calStatus]) === 'Connected' || j?.connectionStatus === 'connected';
};
const nameOf = (g: AirtableRecord[]) => { const names = g.map((w) => val(w.fields.Name).replace(/\s*\(internal\)\s*$/i, '').trim()); return names.reduce((a, b) => (b.length < a.length ? b : a), names[0]); };

/** Every client group with its settings rows, in one read of each table. */
async function readAll(at: Pick<HqAirtable, 'list'>) {
  const ws = await at.list(WORKSPACES, `{Name}!=''`, WS_CHECK_FIELDS, 300, { byName: true });
  const groups = groupWorkspaces(ws);
  const rows = await at.list(SETTINGS, `{Workspace Record ID}!=''`, Object.values(SF), 300);
  return { groups, rows };
}
function checkGroup(g: AirtableRecord[], rows: AirtableRecord[]): ReplierCheck {
  const ids = g.map((w) => w.id);
  const mine = rows.filter((r) => ids.includes(val(r.fields[SF.wsRec]))).sort((a, b) => ids.indexOf(val(a.fields[SF.wsRec])) - ids.indexOf(val(b.fields[SF.wsRec])));
  const row = mine[0] ?? null;
  const same = row ? mine.filter((r) => val(r.fields[SF.wsRec]) === val(row.fields[SF.wsRec])).length : 0;
  const signature = val(g.find((w) => w.id === (row ? val(row.fields[SF.wsRec]) : g[0].id))?.fields['Email Signature'] ?? g[0].fields['Email Signature']);
  return summarizeCheck(g[0].id, nameOf(g), !!row, checkSettings(row?.fields ?? null, { rows: same, signature, calendarConnected: connectedOf(row?.fields ?? null) }));
}

/** GET /clients/:id/replier/check (null = no such client). */
export async function replierCheck(at: Pick<HqAirtable, 'list'>, id: string): Promise<ReplierCheck | null> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return null;
  const { groups, rows } = await readAll(at);
  const g = groups.find((x) => x.some((w) => w.id === id));
  return g ? checkGroup(g, rows) : null;
}

/** GET /clients/replier/check: every active client (Dulcy and Dulcy Free Campaigns are two), incomplete first. */
export async function replierCheckAll(at: Pick<HqAirtable, 'list'>) {
  const { groups, rows } = await readAll(at);
  const active = groups.filter((g) => val(g[0].fields.Status) === 'Active');
  const clients = active.map((g) => checkGroup(g, rows)).sort((a, b) => Number(a.complete) - Number(b.complete) || (b.missing + b.invalid) - (a.missing + a.invalid) || a.client.localeCompare(b.client));
  const incomplete = clients.filter((c) => !c.complete);
  return {
    clients, total: clients.length, complete: clients.length - incomplete.length, incomplete: incomplete.length,
    line: incomplete.length ? `${incomplete.length} of ${clients.length} active clients have incomplete AI reply settings: ${incomplete.map((c) => c.client).join(', ')}` : `All ${clients.length} active clients have complete AI reply settings`,
  };
}
