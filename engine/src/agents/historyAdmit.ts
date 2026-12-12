// Airtable step 4 (Alex 2026-12-12: "yeah go ahead build it"): the engine's copy of n8n's history writer,
// DulcyCanonicalHistoryAdmissionV2 (live version of 2026-11-29). One message of a thread becomes one row in
// "Dulcy Reply Agent Events" (Event Key history:v1:<provider>:<workspace>:<conversation>:<message id>). Same steps as n8n:
//   1. the envelope is checked (record id, every message field, key = its parts, a provable time after the cutoff);
//   2. the thread's earlier history events are read (same Event Key, or any history:v1: event naming this record);
//   3. the same Event Key already saved: nothing is written (a replay), unless its content differs (refused, kept);
//   4. otherwise one new event: the message, a digest of the history the row showed, and the full old history only on
//      the thread's first event (the baseline). Never over 90,000 characters; the saved row is read back and checked.
// Used by the Manual Emails Sent writer (manualSentWrite.ts). No switch of its own: its callers decide live or dry run.
import { createHash } from 'node:crypto';
import { lexer } from 'marked';
import type { AirtableClient } from '../providers/airtable.js';
import { PermanentError } from '../errors.js';

export const EVENTS = 'tblHznksXyc3DZAUu';
export const HISTORY_CUTOFF = '2026-10-09T22:03:13.000Z';

export interface HistoryClock { iso: string | null; display?: string; raw?: string | null; kind: string; source: string | null }
export interface HistoryEvent {
  version: 1; key: string; fingerprint: string; provider: string; workspace: string; conversation: string; messageId: string;
  direction: 'inbound' | 'outbound'; sender: string; clock: HistoryClock; body: string;
}
export interface Admission { recordId: string; historyEvent: HistoryEvent; legacyHistory: string }

/** n8n's "Validate History Admission", word for word. Throws PermanentError (n8n stops the run). Pure. */
export function validateAdmission(source: any): Admission {
  const event = source?.historyEvent, recordId = String(source?.recordId || '');
  if (!/^rec[A-Za-z0-9]{14,}$/.test(recordId) || !event || event.version !== 1) throw new PermanentError('Invalid history admission envelope');
  for (const k of ['key', 'fingerprint', 'provider', 'workspace', 'conversation', 'messageId', 'direction', 'sender', 'body']) {
    if (typeof event[k] !== 'string' || !event[k].trim()) throw new PermanentError('Missing complete history message field: ' + k);
  }
  if (!['inbound', 'outbound'].includes(event.direction) || event.key !== 'history:v1:' + event.provider + ':' + event.workspace + ':' + event.conversation + ':' + event.messageId) throw new PermanentError('History event identity mismatch');
  if (!event.clock?.iso || !Number.isFinite(Date.parse(event.clock.iso)) || Date.parse(event.clock.iso) < Date.parse(HISTORY_CUTOFF)) throw new PermanentError('Unproven canonical message clock');
  if (typeof source.legacyHistory !== 'string') throw new PermanentError('Missing original history snapshot');
  return { historyEvent: event, recordId, legacyHistory: source.legacyHistory };
}

// ---- n8n's plain-text form of a history (for the digest only; the saved message is never changed). Same marked 17.0.5.
function plainPass(value: string): string {
  const source = String(value || '').replace(/\r\n?/g, '\n');
  function inline(tokens: any[]): string {
    return (tokens || []).map((t: any, index: number) => {
      switch (t.type) {
        case 'strong': case 'em': case 'del': return inline(t.tokens);
        case 'link': case 'image': {
          const label = t.tokens ? inline(t.tokens) : String(t.text || '');
          const href = String(t.href || ''); const address = href.replace(/^mailto:/i, '');
          const next = tokens.slice(index + 1).map((x: any) => String(x.raw ?? x.text ?? '')).join('');
          return !href || label === href || label === address || next.startsWith(' (' + href + ')') ? label || address : label + ' (' + href + ')';
        }
        case 'codespan': return t.text;
        case 'br': return '\n';
        case 'escape': return t.text;
        case 'html': return t.raw.replace(/<br\s*\/?>/gi, '\n').replace(/<\/?(?:b|strong|i|em|u|s|del|span|p|div|blockquote)(?:\s[^>]*)?>/gi, '');
        default: return t.tokens ? inline(t.tokens) : String(t.text ?? t.raw ?? '').replace(/(^|[ \t])_([A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+)+)_(?=[A-Z])/g, '$1$2');
      }
    }).join('');
  }
  function blocks(tokens: any[]): string {
    return tokens.map((t: any) => {
      switch (t.type) {
        case 'space': return '\n';
        case 'paragraph': case 'heading': case 'text': return inline(t.tokens || [{ type: 'text', text: t.text }]) + '\n\n';
        case 'list': return t.items.map((item: any, i: number) => (t.ordered ? String((Number(t.start) || 1) + i) + '. ' : '• ') + blocks(item.tokens).trim()).join('\n') + '\n\n';
        case 'blockquote': return blocks(t.tokens).trim().split('\n').map((line) => '│ ' + line).join('\n') + '\n\n';
        case 'code': return t.text.split('\n').map((line: string) => '    ' + line).join('\n') + '\n\n';
        case 'hr': return '──────────\n\n';
        case 'table': return [t.header, ...t.rows].map((row: any[]) => row.map((cell: any) => inline(cell.tokens)).join(' | ')).join('\n') + '\n\n';
        case 'html': return inline([t]) + '\n\n';
        default: return inline([t]);
      }
    }).join('');
  }
  return blocks(lexer(source, { gfm: true, breaks: false }) as any[]).replace(/(\(https?:\/\/[^\s()]+\))(?:[ \t]+\1)+/g, '$1').replace(/\n{3,}/g, '\n\n').trimEnd();
}
function plainText(value: string): string {
  let text = String(value || '');
  for (let i = 0; i < 6; i++) { const next = plainPass(text); if (next === text) return text; text = next; }
  throw new PermanentError('Plain-text rendering did not stabilize; original preserved');
}
function normalizeSignatureEmphasis(line: string): string {
  // Airtable rewrites single-star italics to underscores next to email/phone text (n8n's comments kept).
  if (/^(?: {4}|\t)/.test(line) || line.includes('\x60') || line.includes('\\')) return line;
  return line
    .replace(/^([*_])\/\/\/(?:\*\*)?([A-Za-z]+\.[A-Za-z]+\.[A-Za-z]+)\1$/, (_m, _mark, words) => '*///' + words + '*')
    .replace(/^([*_])(main:[ \t]+[+\d][\d. ()+-]*)\*\*([A-Za-z0-9-]+)\*\*\.(?:\*\*)?([A-Za-z]{2,})\1$/, (_m, _mark, phone, domain, tld) => '*' + phone + '**' + domain + '**.' + tld + '*')
    // Airtable can wrap a nested mailto label as a link; only when every repeated address is identical.
    .replace(/\[([^\s<>\[\]()]+@[^\s<>\[\]()]+) <mailto:\1\]\(mailto:\1 <mailto:\1\)/g, (_m, email) => '<' + email + ' <mailto:' + email + '>')
    // Exact observed newsletter link-label italics rewrite only.
    .replaceAll('[After just 2 weeks_... 2.5x more shine. 3.6x smoother hair. 0 single use plastics wasted. _Based on a 3rd party conducted consumer study. Powder might be the technology. But this is the proof. | See what’s possible with powder](https://smallwonder.world/collections)', '[After just 2 weeks*... 2.5x more shine. 3.6x smoother hair. 0 single use plastics wasted. *Based on a 3rd party conducted consumer study. Powder might be the technology. But this is the proof. | See what’s possible with powder](https://smallwonder.world/collections)')
    .replace(/([A-Za-z0-9])([*_])([,;:][ \t]+)\2(?=[A-Za-z0-9])/g, (_m, p, _marker, body) => p + '*' + body + '*')
    .replace(/(^|[ \t])([*_])([A-Za-z][A-Za-z ]{0,30}:[ \t]+)\2(?=\S)/g, (_m, p, _marker, body) => p + '*' + body + '*')
    .replace(/(^|[\s<(])([*_])([A-Za-z0-9][A-Za-z0-9.!#$%&'+/=?^{}~-]*)\2(?=@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:$|[\s>),;]))/g, (_m, p, _mark, text) => p + '*' + text + '*')
    .replace(/(\+\d[\d ()-]*<\+\d+>)([*_])(\d+)\2(?=$|[\s.,;])/g, (_m, p, _mark, text) => p + '*' + text + '*');
}
function comparePass(value: string): string {
  let fenced = false;
  const normalized = String(value || '').split('\n').map((line) => {
    if (/^[ \t]*(```|~~~)/.test(line)) { fenced = !fenced; return line; }
    if (fenced) return line;
    // Exact observed Airtable rich-text rewrite of this disclaimer divider only.
    if (line === '_______________________*** Disclaimer Notice ***________________' || line === '\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_**_ Disclaimer Notice _**\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\_') return '___________________________ Disclaimer Notice ____________________';
    let adjacent = normalizeSignatureEmphasis(line);
    const sameDestinationAdjacentLinks = /\[([^\[\]\n\\*_`~]+)\]\(([^()\s]+)\)\[([^\[\]\n\\*_`~]+)\]\(\2\)/g;
    while (sameDestinationAdjacentLinks.test(adjacent)) {
      adjacent = adjacent.replace(sameDestinationAdjacentLinks, '[$1$3]($2)');
      sameDestinationAdjacentLinks.lastIndex = 0;
    }
    return adjacent
      .replace(/^ {0,3}[*-][ \t]*$/, '- ')
      .replace(/\[([^\]\n]+)\]\(mailto:([^()\s]+)\)/gi, (whole, label, destination) => (label.replace(/\\_/g, '_') === destination ? destination : whole))
      .replace(/<([^<>\s]+@[^<>\s]+)>/g, '$1')
      .replace(/\\_/g, '_')
      .replace(/\\\*/g, '*')
      .replace(/\*\*_([^\n]*?)_\*\*/g, '***$1***')
      .replace(/(^|[\s(])([*_])([^*_\n]+)\2(?=$|[\s.,!?;:)])/g, (_match, prefix, _marker, content) => prefix + '*' + content + '*')
      .replace(/^(?:>[ \t]*)+/, (prefix) => '>'.repeat((prefix.match(/>/g) || []).length) + ' ')
      .replace(/^> +$/, '>');
  }).join('\n');
  return normalized.replace(/\n$/, '');
}
function legacyCompareForm(value: string): string {
  let prior = String(value || '').replace(/\r\n?/g, '\n');
  for (let i = 0; i < 6; i++) { const next = comparePass(prior); if (next === prior) return next; prior = next; }
  throw new PermanentError('History formatting normalization did not stabilize');
}
/** n8n's compareForm: the history as plain text, Airtable's own rich-text rewrites evened out. Pure. */
export const compareForm = (value: string): string => plainText(legacyCompareForm(value));
/** n8n's snapshotDigest: SHA-256 of the UTF-8 text (a lone surrogate counts as U+FFFD, as Node's encoder does). Pure. */
export const snapshotDigest = (value: string): string => createHash('sha256').update(String(value), 'utf8').digest('hex');

export interface AdmitDeps {
  at: Pick<AirtableClient, 'list' | 'create'>;
  live: boolean;
  now?: () => Date;
}
export interface AdmitResult {
  action: 'admitted' | 'replayed' | 'would_admit';
  eventRecordId?: string;
  /** The row's fields (written, or that a live run would write). */
  fields?: Record<string, string>;
  baseline: boolean;
  message: string;
}

/** The anchor search n8n runs, character for character. */
export function anchorsFormula(key: string, recordId: string): string {
  return 'OR({Event Key}=' + JSON.stringify(key) + ',AND(LEFT({Event Key},11)="history:v1:",FIND(' + JSON.stringify('"recordId":' + JSON.stringify(recordId)) + ',{Payload JSON}&"")>0))';
}

/** n8n's "Prepare Compact History Event" on the anchors read, then the create and its receipt check. */
export async function admitHistory(deps: AdmitDeps, input: unknown): Promise<AdmitResult> {
  const envelope = validateAdmission(input);
  const rows = await deps.at.list(EVENTS, anchorsFormula(envelope.historyEvent.key, envelope.recordId), ['Event Key', 'Payload JSON'], 100_000, { byName: true });
  const prior: any[] = []; let replay: { id: string } | undefined;
  for (const row of rows.filter((x) => x?.id)) {
    const fields: any = row.fields || {}, key = String(fields['Event Key'] || '');
    let event: any;
    try { event = JSON.parse(fields['Payload JSON'] || ''); } catch { if (key === envelope.historyEvent.key) throw new PermanentError('Existing matching history event is incomplete; preserve for reconciliation'); continue; }
    if (event.recordId !== envelope.recordId) continue;
    if (event.version !== 1 || event.key !== key || typeof event.body !== 'string' || !event.body.trim() || !event.clock?.iso) throw new PermanentError('Existing history anchor is malformed; preserve for reconciliation');
    prior.push(event);
    if (key === envelope.historyEvent.key) {
      const source: any = envelope.historyEvent;
      for (const field of ['fingerprint', 'provider', 'workspace', 'conversation', 'messageId', 'direction', 'sender', 'body']) if (event[field] !== source[field]) throw new PermanentError('Conflicting history replay; preserve original');
      if (JSON.stringify(event.clock) !== JSON.stringify(source.clock)) throw new PermanentError('Conflicting history timestamp; preserve original');
      replay = row;
    }
  }
  if (replay) return { action: 'replayed', eventRecordId: replay.id, baseline: false, message: `history event already saved (${replay.id})` };
  prior.sort((a, b) => String(a.admittedAt).localeCompare(String(b.admittedAt)) || String(a.key).localeCompare(String(b.key)));
  const baseline = prior[0];
  const payload: any = {
    ...envelope.historyEvent, version: 1, storageVersion: 2, recordId: envelope.recordId,
    baselineEventKey: baseline?.key || envelope.historyEvent.key,
    priorHistoryDigest: snapshotDigest(compareForm(envelope.legacyHistory)),
    admittedAt: (deps.now ? deps.now() : new Date()).toISOString(), cutoff: HISTORY_CUTOFF,
  };
  // The full old history is saved only on the thread's first event; later events carry a digest of it.
  if (!baseline) payload.legacyHistory = envelope.legacyHistory;
  const encoded = JSON.stringify(payload);
  if (encoded.length > 90000) throw new PermanentError('History event exceeds safe storage size before creation; complete message preserved in provider, no blank event created');
  if (JSON.parse(encoded).recordId !== envelope.recordId) throw new PermanentError('Invalid prepared history payload');
  const fields = { 'Event Key': payload.key, 'Reply ID': payload.messageId, 'Occurred At': payload.clock.iso, 'Payload JSON': encoded };
  if (!deps.live) return { action: 'would_admit', fields, baseline: !baseline, message: `would save history event ${payload.key}${baseline ? '' : ' (first of this thread, with the old history)'}` };
  const id = await deps.at.create(EVENTS, fields);
  // n8n's "Verify Complete History Receipt": the saved row must carry this record, key and fingerprint.
  const saved = (await deps.at.list(EVENTS, `RECORD_ID()='${id}'`, ['Payload JSON'], 1, { byName: true }))[0];
  let e: any;
  try { e = JSON.parse(String((saved?.fields as any)?.['Payload JSON'] || '')); } catch { throw new PermanentError('History event save returned an incomplete payload; downstream routing held'); }
  if (!saved?.id || e.recordId !== envelope.recordId || e.key !== envelope.historyEvent.key || e.fingerprint !== envelope.historyEvent.fingerprint) throw new PermanentError('History event receipt identity mismatch');
  return { action: 'admitted', eventRecordId: id, fields, baseline: !baseline, message: `history event ${id} saved` };
}
