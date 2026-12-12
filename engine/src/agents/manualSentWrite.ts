// Airtable step 4 (Alex 2026-12-12: "yeah go ahead build it"): the engine's copy of n8n's "Manual Emails Sent (Including
// Dulcy Reply Agent)" (ewcunE4ck0jS6IZh, live version of 2026-11-28). An EmailBison MANUAL_EMAIL_SENT (a reply Josh,
// Alex or the Reply Agent sent from the inbox) updates the thread's Emails row and saves the sent message as a history
// event (historyAdmit.ts). Same steps as n8n:
//   1. placement-test mail (seed inboxes, egipt_ markers) and EmailBison's own connection test are ignored;
//   2. the one outside recipient is found; no clear recipient = held (n8n stops the run);
//   3. the thread's Emails row: same message, the parent message, the lead, then the contact, inside the workspace and
//      the sending mailbox; when unclear, the EmailBison conversation is read and walked back to a saved message;
//   4. a row found: Last Email Sent By Dulcy, Last Sent From Outside Airtable, Touchpoints to Meeting +1, First Response At
//      and the phone if empty (OOO - Subsequence Email Sent when the exact OOO follow-up went out); the history event;
//      Pipeline Stage In Conversation when Lead Status is Interested and no meeting yet; the sent text saved as a Reply
//      Learning candidate (review only) unless it is the agent's own draft;
//   5. no row: a new row (Interested / In Conversation), claimed once per lead+campaign+mailbox, then the history event.
// n8n's "Tell engine: sent" is not copied: the engine already hears manual_email_sent from EmailBison (sean.followup).
// Off unless ENGINE_MANUAL_SENT_WRITES=on; a dry run (reads only, says what it would write) unless inbox.manual_sent_write
// is in LIVE_STAGES. n8n stays on until Alex turns it off.
import type { Db } from '../db/pool.js';
import type { Stage } from '../stages/index.js';
import type { AirtableClient } from '../providers/airtable.js';
import { createAirtableClient } from '../providers/airtable.js';
import { bisonForTeam } from '../providers/emailbison.js';
import { PermanentError } from '../errors.js';
import { EMAILS, REPLY_LEARNING } from './emailsFields.js';
import { admitHistory, HISTORY_CUTOFF, type AdmitResult } from './historyAdmit.js';
import { logActivity } from '../activity.js';

const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
type Flat = Record<string, any> & { id?: string };
const held = (why: string) => new PermanentError(why);

/** n8n's Filter1: seed inboxes and inbox-placement test markers are not real sends. Pure. */
export function placementTest(b: any): boolean {
  const d = b?.data ?? {}, r = d.reply ?? {};
  const addresses = [r.primary_to_email_address, d.lead?.email, ...[r.to, r.cc, r.bcc].flatMap((v: any) => (Array.isArray(v) ? v.map((x: any) => (typeof x === 'string' ? x : x?.address ?? x?.email)) : []))].filter(Boolean).map((v: any) => String(v).trim().toLowerCase());
  const seed = addresses.some((v: string) => /@(?:[a-z0-9-]+\.)*(?:emailtestingapps\.co|onlyemailmarketing\.co)$/.test(v));
  const marker = [r.text_body, r.html_body].some((v: any) => /\begipt_[A-Za-z0-9_-]{10,}\b/.test(String(v ?? '')));
  return seed || marker;
}

// ---- n8n's "Resolve Manual Contact Identity", word for word (throws = n8n stops the run).
const normalize = (v: any) => String(typeof v === 'object' && v !== null ? (v.address || v.email || '') : (v || '')).trim().toLowerCase();
const valid = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const literal = (v: unknown) => "'" + String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
function decodeEntities(s: string): string {
  const names: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', ndash: '–', mdash: '—', hellip: '…' };
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, key) => {
    if (key[0] === '#') { const n = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10); return Number.isSafeInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all; }
    return names[key.toLowerCase()] ?? all;
  });
}
function htmlToText(html: string): string {
  return decodeEntities(String(html || '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '').replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, url, label) => {
    const text = decodeEntities(label.replace(/<[^>]*>/g, '')).trim(), decoded = decodeEntities(url).trim();
    return /^(?:https?:\/\/|mailto:)/i.test(decoded) && text && text !== decoded ? text + ' (' + decoded + ')' : text || decoded;
  }).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)\s*>/gi, '\n').replace(/<li\b[^>]*>/gi, '- ').replace(/<[^>]*>/g, '')).replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
}
const bodyOf = (m: any) => (typeof m?.text_body === 'string' && m.text_body.trim()) || htmlToText(m?.html_body || m?.email_body || '');
function headerDate(headers: any): string {
  if (Array.isArray(headers)) { const h = headers.find((x: any) => String(x?.name || x?.key || '').toLowerCase() === 'date'); return h?.value || ''; }
  if (headers && typeof headers === 'object') { const k = Object.keys(headers).find((x) => x.toLowerCase() === 'date'); return k ? headers[k] : ''; }
  if (typeof headers === 'string') { try { return headerDate(JSON.parse(headers)); } catch { const m = headers.replace(/\r\n[ \t]+/g, ' ').match(/(?:^|\n)Date:\s*([^\n\r]+)/i); return m ? m[1] : ''; } }
  return '';
}
function friendlyUtc(ms: number): string {
  const d = new Date(ms), months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], h = d.getUTCHours();
  return months[d.getUTCMonth()] + ' ' + d.getUTCDate() + ', ' + d.getUTCFullYear() + ', ' + (((h + 11) % 12) + 1) + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ' ' + (h < 12 ? 'AM' : 'PM') + ' UTC';
}
function explicit(raw: any) {
  if (typeof raw !== 'string' || !raw.trim() || !/(?:Z|[+-]\d{2}:?\d{2}|\b(?:UT|UTC|GMT))\s*(?:\([^)]*\))?$/i.test(raw.trim())) return null;
  const ms = Date.parse(raw); if (!Number.isFinite(ms)) return null;
  return { iso: new Date(ms).toISOString(), display: friendlyUtc(ms), raw: raw.trim() };
}
function clockOf(m: any, direction: string) {
  for (const source of ['sent_at', 'date_sent']) { const t = explicit(m?.[source]); if (t) return { ...t, kind: 'Sent', source }; }
  const h = explicit(headerDate(m?.headers)); if (h) return { ...h, kind: 'Sent', source: 'Date header' };
  const received = explicit(m?.date_received); if (received) return { ...received, kind: direction === 'outbound' ? 'Provider time' : 'Received', source: 'date_received' };
  return { iso: null, raw: null, kind: 'Time unavailable', source: null };
}
function participant(name: any, email: any) { name = String(name || '').trim(); email = String(email || '').trim().toLowerCase(); return name && email ? name + ' <' + email + '>' : email || name || 'Sender'; }
function hash(value: string) { let h = 2166136261; for (const c of String(value)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, '0'); }
function finish({ provider, workspace, conversation, message, direction }: { provider: string; workspace: string; conversation: string; message: any; direction: string }) {
  const messageId = String(message?.id || message?.uuid || '');
  if (!provider || !workspace || !conversation || !messageId) throw held('Missing durable provider/workspace/conversation/message identity');
  const clock = clockOf(message, direction);
  if (!clock.iso || Date.parse(clock.iso) < Date.parse(HISTORY_CUTOFF)) throw held('Message is not provably post-cutover; future history was not changed');
  const body = bodyOf(message);
  if (!body) throw held('Provider supplied no complete message body; history was not changed');
  const sender = participant(message.from_name, message.from_email_address);
  const key = 'history:v1:' + provider + ':' + workspace + ':' + conversation + ':' + messageId;
  const fingerprint = hash(JSON.stringify({ provider, workspace, conversation, messageId, direction, sender, clock, body }));
  return { historyEvent: { version: 1, key, fingerprint, provider, workspace, conversation, messageId, direction, sender, clock, body } as any };
}

export interface ManualIdentity {
  email: string; needsParentResolution: boolean; workspace: string; campaignId: string; leadId: string; parentId: string;
  senderEmails: string[]; intendedTo: string[]; cc: string[]; bcc: string[]; phone: string;
}
export interface Resolved { body: any; historyEvent: any; manualSentAt: string; manualIdentity: ManualIdentity; contactFormula: string }

/** n8n's "Resolve Manual Contact Identity". null = EmailBison's own connection test (n8n ends there). Throws = held. Pure. */
export function resolveManualIdentity(body: any): Resolved | null {
  const b = body || {}, d = b.data || {}, r = d.reply || {};
  const senderEmails = [...new Set([normalize(d.sender_email), normalize(r.from_email_address)].filter(valid))];
  if (!senderEmails.length) throw held('Missing sending account identity; no contact created');
  const external = (v: string) => valid(v) && !senderEmails.includes(v);
  const leadEmail = normalize(d.lead?.email);
  const intendedTo = [...new Set([r.primary_to_email_address, ...(Array.isArray(r.to) ? r.to : [])].map(normalize).filter(external))];
  const email = intendedTo.length === 1 ? intendedTo[0] : '';
  const campaignId = String(d.campaign?.id || '');
  const workspace = String(b.event?.workspace_id || '');
  const accountEmail = normalize(d.sender_email);
  const emptyList = (v: any) => v == null || (Array.isArray(v) && v.length === 0);
  const positiveId = (v: any) => /^\d+$/.test(String(v ?? '')) && Number(v) > 0;
  const connectionSelfTest =
    b.event?.type === 'MANUAL_EMAIL_SENT' && /^\d+$/.test(workspace)
    && r.type === 'Outgoing Email' && r.folder === 'Sent'
    && positiveId(r.id) && positiveId(d.sender_email?.id)
    && d.lead === null && d.campaign == null && r.parent_id === null
    && valid(accountEmail) && normalize(r.from_email_address) === accountEmail
    && normalize(r.primary_to_email_address) === accountEmail
    && Array.isArray(r.to) && r.to.length === 1 && normalize(r.to[0]) === accountEmail
    && emptyList(r.cc) && emptyList(r.bcc) && emptyList(r.attachments)
    && r.email_subject === 'Dulcy Connection Test'
    && String(r.text_body ?? '').trim() === 'Hi there. If you receive this email, then everything is working correctly!';
  if (connectionSelfTest) return null;
  const needsParentResolution = !external(email) && intendedTo.length > 1 && positiveId(r.parent_id);
  if (!/^\d+$/.test(workspace) || (!external(email) && !needsParentResolution)) throw held('Missing or ambiguous external lead identity; no contact created');
  const leadId = external(leadEmail) ? String(d.lead?.id || '') : '';
  const parentId = String(r.parent_id || '');
  const matches = (needsParentResolution ? intendedTo : [email]).map((address) => 'LOWER(TRIM({Leads Email}))=' + literal(address));
  if (leadId) matches.push("({lead_id}&'')=" + literal(leadId));
  if (parentId) matches.push("({reply_message_id}&'')=" + literal(parentId));
  if (b.event?.type !== 'MANUAL_EMAIL_SENT' || r.type !== 'Outgoing Email' || r.folder !== 'Sent') throw held('Only confirmed EmailBison sent events may change outgoing history');
  const manualConversation = String(r.conversation_id || r.thread_id || parentId || leadId || [senderEmails[0], email].sort().join(':'));
  const out = finish({ provider: 'emailbison', workspace, conversation: manualConversation, message: r, direction: 'outbound' });
  const cc: string[] = [...new Set<string>((Array.isArray(r.cc) ? r.cc : []).map(normalize).filter(external))];
  const bcc: string[] = [...new Set<string>((Array.isArray(r.bcc) ? r.bcc : []).map(normalize).filter(external))];
  return {
    body: b, ...out, manualSentAt: out.historyEvent.clock.iso,
    manualIdentity: { email, needsParentResolution, workspace, campaignId, leadId, parentId, senderEmails, intendedTo, cc, bcc, phone: String((d.lead?.custom_variables || []).find((v: any) => String(v.name).toLowerCase() === 'phone')?.value || '').trim() },
    contactFormula: 'AND({Workspace ID (Bison)}=' + literal(workspace) + ',OR(' + matches.join(',') + '))',
  };
}

// ---- n8n's "Select Existing Conversation" (pure: no reads, no fallback to the newest row).
const fieldsOf = (row: Flat) => row;
function identitySelect(rows: Flat[], identity: any): { kind: 'match'; record: Flat } | { kind: 'thread' | 'unresolved'; reason: string } {
  const f = fieldsOf, e = normalize;
  const workspace = String(identity.workspace || ''), campaign = String(identity.campaign || ''), mailbox = e(identity.mailbox);
  if (!workspace || !mailbox) throw held('Conversation workspace or sending mailbox unavailable; no contact created');
  const scoped = rows.filter((r) => r.id && String(f(r)['Workspace ID (Bison)'] || '') === workspace && (!campaign || String(f(r).campaign_id || '') === campaign));
  // A conflicting known mailbox is never silently rebound.
  const candidates = scoped.filter((r) => !f(r)['Inbox Email'] || e(f(r)['Inbox Email']) === mailbox);
  const sameMessage = candidates.filter((r) => String(f(r).reply_message_id || '') === String(identity.messageId || '') && identity.messageId);
  if (sameMessage.length === 1) return { kind: 'match', record: sameMessage[0] };
  if (sameMessage.length > 1) throw held('Duplicate records for received message; reconciliation required');
  const parent = candidates.filter((r) => identity.parentId && String(f(r).reply_message_id || '') === String(identity.parentId));
  if (parent.length > 1) throw held('Duplicate records for parent message; reconciliation required');
  if (parent.length === 1) {
    if (identity.leadId && f(parent[0]).lead_id && String(f(parent[0]).lead_id) !== String(identity.leadId)) throw held('Parent conversation lead mismatch');
    return { kind: 'match', record: parent[0] };
  }
  const lead = candidates.filter((r) => identity.leadId && String(f(r).lead_id || '') === String(identity.leadId));
  if (lead.length === 1) return { kind: 'match', record: lead[0] };
  if (lead.length > 1) return { kind: 'thread', reason: 'Multiple records share original lead' };
  const contact = candidates.filter((r) => identity.email && e(f(r)['Leads Email']) === e(identity.email));
  if (contact.length === 1 && (!identity.leadId || !f(contact[0]).lead_id || String(f(contact[0]).lead_id) === String(identity.leadId))) return { kind: 'match', record: contact[0] };
  if (contact.length || scoped.length) return { kind: 'thread', reason: 'Conflicting participant or mailbox' };
  return { kind: 'unresolved', reason: 'No verified existing conversation' };
}
export type Selection = { kind: 'match'; record: Flat } | { kind: 'thread'; clientRecordId: string; replyId: string } | { kind: 'new' };
export function selectExisting(allRows: Flat[], source: Resolved): Selection {
  const identity = source.manualIdentity;
  const rows = allRows.filter((row) => row.id && String(row['Workspace ID (Bison)'] || '') === identity.workspace);
  const requestThread = (): Selection => {
    if (!identity.parentId) throw held('Ambiguous standalone conversation; preserve records for reconciliation');
    const clients = [...new Set(rows.flatMap((row) => row['Clients Table'] || []))];
    const reply = source.body?.data?.reply;
    if (clients.length !== 1 || rows.some((row) => (row['Clients Table'] || []).length !== 1) || !/^rec[a-zA-Z0-9]+$/.test(String(clients[0])) || !/^\d+$/.test(String(reply?.id || ''))) throw held('Cannot safely resolve conversation workspace');
    return { kind: 'thread', clientRecordId: String(clients[0]), replyId: String(reply.id) };
  };
  if (identity.needsParentResolution) return requestThread();
  const match = identitySelect(rows, { workspace: identity.workspace, campaign: identity.campaignId, mailbox: identity.senderEmails[0], messageId: source.body.data.reply.id, parentId: identity.parentId, leadId: identity.leadId, email: identity.email });
  if (match.kind === 'match') return match;
  if (match.kind === 'thread') return requestThread();
  if (identity.parentId) throw held('Unresolved parent conversation; no contact created');
  return { kind: 'new' };
}

/** n8n's "Select Verified Thread Record": walk the EmailBison conversation back to one saved message. Pure. */
export function selectVerifiedThread(thread: any, allRows: Flat[], source: Resolved): Flat {
  const identity = source.manualIdentity, sent = source.body.data.reply;
  if (!thread?.current_reply || String(thread.current_reply.id) !== String(sent.id) || String(thread.current_reply.parent_id || '') !== String(identity.parentId)) throw held('Conversation response does not match outgoing message');
  const norm = (v: any) => String(v || '').trim().toLowerCase();
  if (!identity.senderEmails.includes(norm(thread.current_reply.from_email_address))) throw held('Conversation sender mismatch');
  const messages = new Map([thread.current_reply, ...(thread.older_messages || [])].map((m: any) => [String(m.id), m]));
  const rows = allRows.filter((row) => row.id && String(row['Workspace ID (Bison)'] || '') === identity.workspace);
  let parent = String(thread.current_reply.parent_id || ''); const seen = new Set<string>();
  while (parent && !seen.has(parent)) {
    seen.add(parent); const message: any = messages.get(parent); if (!message) break;
    let matches = rows.filter((row) => String(row.reply_message_id || '') === parent);
    if (!matches.length && identity.needsParentResolution && message.lead_id && message.campaign_id) {
      matches = rows.filter((f) => String(f.lead_id || '') === String(message.lead_id) && String(f.campaign_id || '') === String(message.campaign_id) && identity.senderEmails.includes(norm(f['Inbox Email'])) && identity.intendedTo.includes(norm(f['Leads Email'])));
    }
    if (matches.length > 1) throw held('Duplicate records for the same ancestor message; reconciliation required');
    if (matches.length === 1) {
      const f = matches[0];
      if (identity.needsParentResolution && (!identity.senderEmails.includes(norm(f['Inbox Email'])) || !identity.intendedTo.includes(norm(f['Leads Email'])))) throw held('Ancestor participants do not match multi-recipient sent message');
      if (identity.leadId && f.lead_id && String(f.lead_id) !== identity.leadId) throw held('Conversation lead mismatch');
      if (message.lead_id && f.lead_id && String(f.lead_id) !== String(message.lead_id)) throw held('Ancestor lead mismatch');
      if (message.campaign_id && f.campaign_id && String(f.campaign_id) !== String(message.campaign_id)) throw held('Ancestor campaign mismatch');
      return f;
    }
    parent = String(message.parent_id || '');
  }
  throw held('No unique saved ancestor in the original conversation; preserve records for reconciliation');
}

// ---- n8n's "Prepare Manual History Admission": the old history to save, and the exact OOO follow-up check.
function address(value: any): string {
  if (value && typeof value === 'object') return address(value.address || value.email_address || value.email || '');
  const raw = String(value || '').trim().toLowerCase(), match = raw.match(/<([^<>]+)>/);
  return (match ? match[1] : raw).trim();
}
function repair(value: string) { return String(value || '').replace(/â\u0080\u0093/g, '–').replace(/â\u0080\u0094/g, '—').replace(/â\u0080\u0098/g, '‘').replace(/â\u0080\u0099/g, '’').replace(/Â /g, ' '); }
function decode(value: string) {
  const names: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };
  return repair(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, key) => {
    if (key[0] === '#') { const code = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10); return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all; }
    return names[key.toLowerCase()] ?? all;
  });
}
function text(value: any) { return decode(String(value || '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)\s*>/gi, '\n').replace(/<li\b[^>]*>/gi, '- ').replace(/<[^>]*>/g, '')).replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim(); }
export function prepareAdmission(record: Flat, source: Resolved): { legacyHistory: string; oooConfirmed: boolean } {
  const identity: any = source.manualIdentity || {}, event = source.historyEvent || {};
  const data = source.body?.data || {}, reply = data.reply || {};
  const firstName = String(record['OOO - First Name'] || 'there').trim();
  const expected = text('<p>Hey ' + firstName + ',</p><br><p>You mentioned you would be back by this time &ndash; I reached out a couple days ago.</p><br><p>Hopefully we can catch up. Did you get a chance to look at my previous message?</p><br><p>Cheers</p><br>');
  const subject = String(reply.email_subject || identity.subject || '').trim();
  const bodyMatches = text(event.body) === expected, subjectMatches = subject === 'Back to work?';
  let confirmed = false;
  if (bodyMatches || subjectMatches) {
    if (!bodyMatches || !subjectMatches) throw held('OOO-like sent receipt does not exactly match both approved subject and body');
    const recordId = String(record.id || ''), workspace = String(record['Workspace ID (Bison)'] || ''), recipient = address(record['Leads Email']), inbox = address(record['Inbox Email']);
    const senders = [...new Set((identity.senderEmails || []).map(address).filter(Boolean))], intendedTo = [...new Set((identity.intendedTo || []).map(address).filter(Boolean))];
    const senderAddress = address(reply.from_email_address), senderEmailId = String(data.sender_email?.id || reply.sender_email_id || '');
    const cc = [...new Set([...(identity.cc || []), ...(Array.isArray(reply.cc) ? reply.cc : [])].map(address).filter(Boolean))];
    const bcc = [...new Set([...(identity.bcc || []), ...(Array.isArray(reply.bcc) ? reply.bcc : [])].map(address).filter(Boolean))];
    if (!/^rec[a-zA-Z0-9]{14,}$/.test(recordId)) throw held('OOO receipt has no stable Email record identity');
    if (workspace !== String(identity.workspace || '') || workspace !== String(event.workspace || '')) throw held('OOO receipt workspace does not match the Email record');
    if (recipient !== address(identity.email) || intendedTo.length !== 1 || intendedTo[0] !== recipient) throw held('OOO receipt recipient does not exactly match the authoritative lead');
    if (!inbox || senders.length !== 1 || senders[0] !== inbox || senderAddress !== inbox || recipient === inbox) throw held('OOO receipt sender does not exactly match the authoritative inbox');
    if (!/^\d+$/.test(senderEmailId) || String(record.email_stats_id || '') !== senderEmailId) throw held('OOO receipt sender ID does not match the Email record');
    if (cc.length || bcc.length) throw held('OOO receipt unexpectedly contains external copies');
    if (String(identity.parentId || '')) throw held('OOO receipt is not a standalone new-email send');
    if (event.provider !== 'emailbison' || event.direction !== 'outbound' || !event.messageId || !event.key || !event.clock?.iso || !['Sent', 'Provider time'].includes(String(event.clock.kind || ''))) throw held('OOO receipt is not a durable confirmed provider event');
    confirmed = true;
  }
  return { legacyHistory: String(record['Conversation History'] || ''), oooConfirmed: confirmed };
}

/** n8n's "Update record" fields (by name; a value n8n leaves undefined is left out). Pure. */
export function updateFields(record: Flat, source: Resolved, oooConfirmed: boolean): Record<string, unknown> {
  const f: Record<string, unknown> = {
    'Phone Number': record['Phone Number'] || source.manualIdentity.phone || undefined,
    'Last Sent From': 'Outside Airtable',
    'Last Email Sent': 'Last Email Sent By Dulcy',
    'First Response At': record['First Response At'] || source.manualSentAt || undefined,
    'Touchpoints to Meeting': Number(record['Touchpoints to Meeting'] || 0) + 1,
    'Original Campaign Email': record['Original Campaign Email'] || source.body?.data?.lead?.email || undefined,
    'OOO - Subsequence Email Sent': oooConfirmed === true ? true : record['OOO - Subsequence Email Sent'],
  };
  for (const k of Object.keys(f)) if (f[k] === undefined || f[k] === null) delete f[k];
  return f;
}

/** n8n's "Create a record" fields. Pure. */
export function createFields(source: Resolved, campaignRec: string, wsRow: Flat): Record<string, unknown> {
  const b = source.body, d = b.data, r = d.reply || {};
  const tag = () => {
    const vs = d.lead?.custom_variables ?? []; const tags = vs.filter((v: any) => v.name === 'DULCY_VERIFICATION_' + d.campaign?.id);
    let a: any = {}; try { if (tags.length === 1) a = JSON.parse(tags[0].value); } catch { /* n8n: Unknown */ }
    return a;
  };
  const a = tag(), e = source.manualIdentity.email;
  const p = (r.to || []).find((x: any) => String(x?.address || x?.email || '').trim().toLowerCase() === e);
  const f: Record<string, unknown> = {
    'ESP': 'Bison',
    'lead_id': d.lead.id,
    'Campaign': campaignRec ? [campaignRec] : [],
    'Email Type': ['Direct', 'Generic'].includes(a.emailType) ? a.emailType : 'Unknown',
    'Leads Name': p?.name || (String(d.lead?.email || '').trim().toLowerCase() === e ? [d.lead?.first_name, d.lead?.last_name].filter(Boolean).join(' ') : ''),
    'reply_uuid': r.uuid,
    'Inbox Email': d.sender_email.email,
    'Lead Status': 'Interested',
    'Leads Email': e,
    'campaign_id': d.campaign.id + '',
    'Company Name': d.lead.company,
    'Latest Reply': r.text_body,
    'Phone Number': source.manualIdentity.phone || undefined,
    'Subject Line': r.email_subject,
    'Campaign Name': d.campaign.name,
    'Clients Table': [wsRow.id],
    'Pipeline Stage': 'In Conversation',
    'email_stats_id': d.sender_email.id + '',
    'Last Email Sent': 'Last Email Sent By Dulcy',
    'reply_message_id': r.id + '',
    'Verification Path': typeof a.path === 'string' ? a.path : 'Unknown',
    'Workspace ID (Bison)': b.event.workspace_id + '',
    'Verification Provider': ['MillionVerifier', 'LeadMagic'].includes(a.provider) ? a.provider : 'Unknown',
    'Original Campaign Email': wsRow['Original Campaign Email'] || d.lead?.email || undefined,
  };
  for (const k of Object.keys(f)) if (f[k] === undefined || f[k] === null || f[k] === '' || (Array.isArray(f[k]) && !(f[k] as unknown[]).length)) delete f[k];
  return f;
}

/** n8n's "Prepare Manual Learning": the sent text as a review-only example (never the agent's own draft). Pure. */
export function learningCandidate(source: Resolved, record: Flat, now: Date): { source: string; fields: Record<string, unknown> } | null {
  const event = source.body || {}, reply = event.data?.reply || {};
  const sentBody = String(reply.text_body || '').split(/\nOn .*<.*> wrote:/)[0].trim();
  const recipient = source.manualIdentity.email, workspace = String(event.event?.workspace_id || ''), messageId = String(reply.uuid || reply.id || '');
  if (!sentBody || !recipient || !workspace || !messageId) return null;
  if (!record.id) return null;
  const f = record;
  if (String(f['Workspace ID (Bison)'] || '') !== workspace) return null;
  const clients = f['Clients Table'] || [];
  const client = String(f['Dulcy Reply Agent Workspace Record ID'] || clients[0]?.id || clients[0] || '');
  if (!/^rec[A-Za-z0-9]{14}$/.test(client) || !f['Latest Reply']) return null;
  const draft = String(f['Dulcy Reply Agent Draft'] || '').trim();
  if (draft && draft === sentBody) return null;
  const intent = String(f['Dulcy Reply Agent Intent'] || f['Lead Status'] || '');
  const situation = ['Not Interested', 'Do Not Contact'].includes(intent) ? 'Not Interested' : ['Out of Office', 'Referred', 'Check Back Later'].includes(intent) ? 'Out of Office' : 'Interested';
  const src = 'EmailBison manual reply: ' + workspace + ':' + messageId;
  return { source: src, fields: { 'Example': 'Review EmailBison reply: ' + String(f['Leads Name'] || recipient), 'Workspace Record ID': client, 'Email Record ID': record.id, 'Situation': situation, 'Prospect Message': String(f['Latest Reply']), 'AI Draft': draft, 'Approved Reply': sentBody, 'Feedback': String(f['Reply Feedback'] || ''), 'Review Status': 'Candidate', 'Outcome': 'Unknown', 'Source': src, 'Updated At': now.toISOString() } };
}

/** n8n's Filter after the history event: Interested, and no meeting / deal yet. Pure. */
export const moveToInConversation = (stage: unknown, status: unknown) => {
  const s = String(stage || '');
  return !s.includes('Booked Meeting') && !s.includes('Completed Meeting') && !s.includes('Closed Deal') && String(status || '') === 'Interested';
};

/** The Emails fields the search reads (who the thread is with); the chosen row is then read in full. */
const ID_FIELDS = ['Workspace ID (Bison)', 'campaign_id', 'Inbox Email', 'reply_message_id', 'lead_id', 'Leads Email', 'Clients Table'];
const ROW_FIELDS = [...ID_FIELDS, 'Phone Number', 'First Response At', 'Touchpoints to Meeting', 'Original Campaign Email', 'OOO - Subsequence Email Sent', 'OOO - First Name', 'email_stats_id', 'Conversation History', 'Pipeline Stage', 'Lead Status', 'Latest Reply', 'Leads Name', 'Dulcy Reply Agent Workspace Record ID', 'Dulcy Reply Agent Draft', 'Dulcy Reply Agent Intent', 'Reply Feedback'];

export interface ManualDeps {
  at: Pick<AirtableClient, 'list' | 'create' | 'update'>;
  db: Db;
  live: boolean;
  /** EmailBison GET /api/replies/{id}/conversation-thread with the workspace's own key; returns its "data". */
  thread: (workspaceId: number, replyId: string) => Promise<any>;
  now?: () => Date;
  jobId?: number | string;
}
export interface ManualResult {
  action: 'updated' | 'created' | 'would_update' | 'would_create' | 'skipped' | 'held';
  recordId?: string;
  fields?: Record<string, unknown>;
  history?: AdmitResult['action'];
  done: string[];
  message: string;
}

const flat = (r: { id: string; fields: Record<string, unknown> }): Flat => ({ ...r.fields, id: r.id });
const one = async (at: ManualDeps['at'], table: string, formula: string, fields: string[]) => (await at.list(table, formula, fields, 1, { byName: true }))[0];

export async function writeManualSent(deps: ManualDeps, body: any): Promise<ManualResult> {
  const done: string[] = [];
  const now = deps.now ?? (() => new Date());
  try {
    if (placementTest(body)) return { action: 'skipped', done, message: 'Manual send not written: a placement test' };
    const source = resolveManualIdentity(body);
    if (!source) return { action: 'skipped', done, message: 'Manual send not written: EmailBison connection test' };
    const id = source.manualIdentity, reply = source.body.data.reply;
    const who = `${id.email || id.intendedTo.join(', ')} (workspace ${id.workspace}, reply ${reply.id})`;
    const rows = (await deps.at.list(EMAILS, source.contactFormula, ID_FIELDS, 100_000, { byName: true })).map(flat);
    let sel = selectExisting(rows, source);
    let record: Flat = {};
    if (sel.kind === 'thread') {
      const thread = await deps.thread(Number(id.workspace), sel.replyId);
      record = selectVerifiedThread(thread, rows, source);
    } else if (sel.kind === 'match') record = sel.record;
    if (record.id) { const full = await one(deps.at, EMAILS, `RECORD_ID()='${record.id}'`, ROW_FIELDS); if (full) record = flat(full); }
    const prep = prepareAdmission(record, source);
    const admission = (recordId: string, legacyHistory: string) => ({ recordId, historyEvent: source.historyEvent, legacyHistory });

    if (typeof record['Leads Email'] === 'string' && record.id) {
      // ---- the thread's row: update, history event, In Conversation, learning candidate.
      const fields = updateFields(record, source, prep.oooConfirmed);
      if (!deps.live) {
        const h = await admitHistory({ at: deps.at, live: false, now }, admission(record.id, prep.legacyHistory));
        const move = moveToInConversation(record['Pipeline Stage'], record['Lead Status']);
        const learn = learningCandidate(source, record, now());
        return { action: 'would_update', recordId: record.id, fields, history: h.action, done, message: `Dry run: would update ${record.id} for ${who}; ${h.message}${move ? '; would set In Conversation' : ''}${learn ? '; would save a learning candidate' : ''}` };
      }
      await deps.at.update(EMAILS, record.id, fields);
      done.push(`Emails ${record.id} updated`);
      const h = await admitHistory({ at: deps.at, live: true, now }, admission(record.id, prep.legacyHistory));
      done.push(h.message);
      const after = await one(deps.at, EMAILS, `RECORD_ID()='${record.id}'`, ['Pipeline Stage', 'Lead Status']);
      if (moveToInConversation(after?.fields['Pipeline Stage'], after?.fields['Lead Status'])) {
        await deps.at.update(EMAILS, record.id, { 'Pipeline Stage': 'In Conversation' });
        done.push('Pipeline Stage In Conversation');
      }
      const learn = learningCandidate(source, record, now());
      if (learn) {
        const seen = await deps.at.list(REPLY_LEARNING, `{Source}=${literal(learn.source)}`, ['Source'], 1, { byName: true });
        if (!seen.length) { const lr = await deps.at.create(REPLY_LEARNING, learn.fields); done.push(`learning candidate ${lr}`); }
      }
      return { action: 'updated', recordId: record.id, fields, history: h.action, done, message: `Manual send for ${who}: ${done.join(', ')}` };
    }

    // ---- no row: a new one, claimed once, then its history event.
    const d = source.body.data;
    const campaign = await one(deps.at, CAMPAIGNS, `{ID} = '${String(d.campaign?.id ?? '').replace(/'/g, "\\'")}'`, ['ID']);
    const ws = await one(deps.at, WORKSPACES, `AND({ID} != BLANK(), {ID} = '${String(source.body.event?.workspace_id ?? '').replace(/'/g, "\\'")}')`, ['ID', 'Name']);
    const workspace = String(source.body.event?.workspace_id || ''), campaignId = String(d.campaign?.id || ''), lead = String(d.lead?.id || '');
    const mailbox = String(d.sender_email?.email || '').trim().toLowerCase();
    if (!/^\d+$/.test(workspace) || !/^\d+$/.test(campaignId) || !/^\d+$/.test(lead) || !mailbox.includes('@')) throw held('Insufficient stable campaign identity to create a conversation; manual review required');
    // n8n would link an empty client here; the engine holds instead.
    if (!ws) throw held(`No Workspace IDs row for workspace ${workspace}; no contact created`);
    const fields = createFields(source, campaign?.id ?? '', flat(ws));
    const key = ['emailbison', workspace, campaignId, lead, mailbox].join(':');
    if (!deps.live) return { action: 'would_create', fields, done, message: `Dry run: would create the Emails row for ${who} (In Conversation) and save its first history event` };
    const claimed = await deps.db.query(`INSERT INTO manual_create_claims (conversation_key, job_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [key, String(deps.jobId ?? '')]);
    if (!claimed.rowCount) throw held('Conversation create already claimed; verify existing record or uncertain prior create before retrying');
    const recordId = await deps.at.create(EMAILS, fields);
    done.push(`Emails ${recordId} created`);
    const h = await admitHistory({ at: deps.at, live: true, now }, admission(recordId, ''));
    done.push(h.message);
    return { action: 'created', recordId, fields, history: h.action, done, message: `Manual send for ${who}: ${done.join(', ')}` };
  } catch (e) {
    if (!(e instanceof PermanentError)) throw e;
    return { action: 'held', done, message: `Manual send held (n8n stops here too): ${e.message}${done.length ? `; already done: ${done.join(', ')}` : ''}` };
  }
}

export const manualSentWriteStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const live = !ctx.dryRun;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const r = await writeManualSent({
    at, db: ctx.db, live, jobId: ctx.job.id,
    thread: async (teamId, replyId) => (await bisonForTeam(cfg, cfg.bounceCheckKey, teamId).raw('GET', `/api/replies/${encodeURIComponent(replyId)}/conversation-thread`))?.data,
  }, (ctx.job.input as any)?.body);
  if (r.action === 'updated' || r.action === 'created') {
    await logActivity(cfg, { event: r.message, type: 'Info', agent: 'Echo', jobId: ctx.job.id }, at).catch(() => undefined);
  }
  return { message: r.message, action: r.action, recordId: r.recordId, history: r.history, dryRun: !live, done: r.done };
};
