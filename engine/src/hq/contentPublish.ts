// The Content Center in the engine, step 4 (Alex 2026-12-07: "get it done"): the newsletter preview and the Framer blog
// draft, done by HQ itself instead of n8n when CONTENT_ENGINE=on.
//   newsletterPreview ← [Content OS] Prepare Newsletter Preview (oBtBDGl7uZ6FR2yUM9qWL)
//   framerDraft       ← [Content OS] Publish Framer Blog Draft (mjM9mwPtY8vumhGioR8cQ)
// Same checks, fields and messages as the n8n flows, plus: the newsletter audience reads every page of Close (n8n
// stopped at 100 leads). Nothing is sent and nothing is published: the newsletter is counted and prepared (the HTML
// is built, as n8n did, and returned), the Framer post is an unpublished draft.
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { CLOSE_API } from '../providers/close.js';
import { DF, DISTRIBUTION } from './contentActions.js';

/** Close custom field "Subscribed to Newsletter?" (from the n8n flow). */
export const CLOSE_NEWSLETTER_FIELD = 'cf_UjdFxwiVsUkh33P8UbQqfXNATOJQgDb49CP0dLObvMG';
export type PublishCfg = Partial<Pick<Config, 'closeApiKey' | 'framerRelayUrl' | 'framerRelayAuth'>>;
export interface PublishDeps { at: { get: (t: string, id: string, f: string[]) => Promise<AirtableRecord | null>; update: (t: string, id: string, f: Record<string, unknown>) => Promise<void> }; cfg: PublishCfg; fetchImpl?: typeof fetch }
export type PublishResult = { ok: true; message: string; subscriberCount?: number; html?: string; itemId?: string; slug?: string } | { ok: false; status: number; error: string };

const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).value ?? '') : String(v)).trim();
const READ = [DF.platform, DF.outputType, DF.approval, DF.title, DF.body];
const fail = (status: number, error: string): PublishResult => ({ ok: false, status, error });

/** A draft's fields the two flows check. Pure. */
export function draftFields(r: AirtableRecord) {
  const f = r.fields;
  return { platform: s(f[DF.platform]), outputType: s(f[DF.outputType]), approval: s(f[DF.approval]), title: s(f[DF.title]), body: s(f[DF.body]) };
}

// ---------- newsletter ----------
const esc = (x: string) => x.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c] ?? c));
/** The branded HTML the n8n flow built (returned for review; nothing is sent). Pure. */
export function newsletterHtml(title: string, body: string): string {
  const paragraphs = body.split(/\n{2,}/).map((x) => x.trim()).filter(Boolean)
    .map((p, i) => `<p style="margin:0 0 ${i ? 20 : 22}px;font-size:${i ? 16 : 19}px;line-height:${i ? 1.75 : 1.65};color:${i ? '#334155' : '#1e293b'};font-weight:${i ? 400 : 600}">${esc(p).replace(/\n/g, '<br/>')}</p>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#f4f1ff;font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif"><div style="display:none;max-height:0;overflow:hidden">A practical breakdown from Alexander Woung.</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f1ff;padding:34px 14px"><tr><td align="center"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#fff;border-radius:24px;overflow:hidden"><tr><td style="padding:30px 38px;background:#7c3aed;color:#fff"><div style="font-size:13px;letter-spacing:2px;text-transform:uppercase;font-weight:800;opacity:.85">Alexander Woung</div><h1 style="margin:14px 0 0;font-size:34px;line-height:1.18">${esc(title)}</h1></td></tr><tr><td style="padding:38px">${paragraphs}<table role="presentation" cellspacing="0" cellpadding="0" style="margin:30px 0"><tr><td style="border-radius:12px;background:#7c3aed"><a href="https://dulcy.io" style="display:inline-block;padding:15px 22px;color:#fff;text-decoration:none;font-weight:800">Build a predictable outbound system →</a></td></tr></table><p style="font-size:15px;line-height:1.7;color:#475569">Talk soon,<br><strong>Alex</strong></p></td></tr><tr><td style="padding:24px 38px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.6;color:#64748b">You received this because you subscribed to the Dulcy newsletter.<br><a href="{{unsubscribe_url}}" style="color:#6d28d9">Unsubscribe</a> · Dulcy Media LLC</td></tr></table></td></tr></table></body></html>`;
}
/** Unique lowercased emails of the leads' contacts. Pure. */
export function subscriberEmails(leads: any[]): string[] {
  const out = new Set<string>();
  for (const lead of leads) for (const c of Array.isArray(lead?.contacts) ? lead.contacts : []) for (const e of Array.isArray(c?.emails) ? c.emails : []) {
    const email = String(e?.email ?? '').trim().toLowerCase();
    if (email) out.add(email);
  }
  return [...out];
}
/** Every lead with "Subscribed to Newsletter?" = Yes (all pages, at most 50 × 100). */
async function subscribedLeads(apiKey: string, fetchImpl: typeof fetch): Promise<any[]> {
  const auth = `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
  const leads: any[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const body = {
      query: { type: 'and', queries: [{ type: 'object_type', object_type: 'lead' }, { type: 'field_condition', field: { type: 'custom_field', custom_field_id: CLOSE_NEWSLETTER_FIELD }, condition: { type: 'term', values: ['Yes'] }, negate: false }] },
      _fields: { lead: ['id', 'display_name', 'contacts'] }, _limit: 100, ...(cursor ? { cursor } : {}),
    };
    let res: Response;
    try { res = await fetchImpl(`${CLOSE_API}/data/search/`, { method: 'POST', headers: { authorization: auth, accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) }); }
    catch { throw new Error('Close did not answer.'); }
    if (!res.ok) throw new Error(`Close answered HTTP ${res.status}.`);
    const j: any = await res.json().catch(() => ({}));
    leads.push(...(Array.isArray(j?.data) ? j.data : []));
    cursor = typeof j?.cursor === 'string' && j.cursor ? j.cursor : null;
    if (!cursor) break;
  }
  return leads;
}
/** The newsletter's audience and HTML for review. Nothing is sent. */
export async function newsletterPreview(d: PublishDeps, draftId: string): Promise<PublishResult> {
  if (!d.cfg.closeApiKey) return fail(503, 'Close is not connected on this server (CLOSE_API_KEY): the newsletter audience comes from Close. Nothing was sent.');
  const r = await d.at.get(DISTRIBUTION, draftId, READ);
  if (!r) return fail(404, 'draft not found');
  const x = draftFields(r);
  if (!/newsletter/i.test(x.platform) && !/newsletter/i.test(x.outputType)) return fail(409, 'This distribution item is not a newsletter draft.');
  if (!/approved/i.test(x.approval)) return fail(409, 'Approve the newsletter draft before preparing its audience.');
  if (!x.title || !x.body) return fail(409, 'Draft Title and Draft Body are required.');
  const html = newsletterHtml(x.title, x.body);
  let emails: string[];
  try { emails = subscriberEmails(await subscribedLeads(d.cfg.closeApiKey, d.fetchImpl ?? fetch)); }
  catch (e) { return fail(502, `Approved, but the newsletter audience could not be read: ${(e as Error).message}`); }
  const n = emails.length;
  return { ok: true, subscriberCount: n, html, message: `Newsletter prepared for review. ${n} unique subscribed email${n === 1 ? '' : 's'} found in Close. Nothing was sent.` };
}

// ---------- Framer ----------
/** The relay's body: title, a 240-character description, a slug, the content, today, the author. Pure. */
export function framerBody(title: string, content: string, now = new Date()) {
  const plain = content.replace(/[#*_>`~[\]()]/g, ' ').replace(/\s+/g, ' ').trim();
  const description = plain.slice(0, 240).replace(/\s+\S*$/, '').trim() || title;
  const slug = title.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90);
  return { title, description, slug, content, date: now.toISOString(), author: 'Alexander Woung', authorLink: 'https://www.linkedin.com/in/alexanderwoung/' };
}
/** "Header-Name: value" → [name, value], or null. Pure. */
export function relayHeader(auth: string | undefined): [string, string] | null {
  const m = /^\s*([A-Za-z0-9-]{1,64})\s*:\s*(.+?)\s*$/.exec(auth ?? '');
  return m ? [m[1], m[2]] : null;
}
/** The engine can make Framer drafts itself (FRAMER_RELAY_AUTH set). */
export const framerReady = (cfg: PublishCfg) => !!relayHeader(cfg.framerRelayAuth);
/** One unpublished Framer blog draft through the relay; External Post ID = the item id. Nothing is published. */
export async function framerDraft(d: PublishDeps, draftId: string, now = new Date()): Promise<PublishResult> {
  const h = relayHeader(d.cfg.framerRelayAuth);
  if (!h) return fail(503, 'FRAMER_RELAY_AUTH is not set on this server.');
  const r = await d.at.get(DISTRIBUTION, draftId, READ);
  if (!r) return fail(404, 'draft not found');
  const x = draftFields(r);
  if (x.platform.toLowerCase() !== 'framer') return fail(409, 'This action only supports Framer distribution items.');
  if (!/blog/i.test(x.outputType)) return fail(409, 'This distribution item is not a Framer Blog draft.');
  if (x.approval.toLowerCase() !== 'approved') return fail(409, 'Approve the blog draft before sending it to Framer.');
  if (!x.title || !x.body) return fail(409, 'Draft Title and Draft Body are required.');
  const body = framerBody(x.title, x.body, now);
  let res: Response;
  try { res = await (d.fetchImpl ?? fetch)(`${d.cfg.framerRelayUrl || 'http://framer-blog-relay:8787'}/v1/blog-drafts`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', [h[0]]: h[1] }, body: JSON.stringify(body), signal: AbortSignal.timeout(180_000) }); }
  catch { await d.at.update(DISTRIBUTION, draftId, { [DF.lastError]: 'The Framer relay did not answer.' }).catch(() => {}); return fail(502, 'Approved, but its Framer draft could not be created (the Framer relay did not answer).'); }
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) { await d.at.update(DISTRIBUTION, draftId, { [DF.lastError]: `Framer relay HTTP ${res.status}` }).catch(() => {}); return fail(502, `Approved, but its Framer draft could not be created (relay HTTP ${res.status}).`); }
  const itemId = String(j?.itemId ?? '');
  await d.at.update(DISTRIBUTION, draftId, { [DF.externalId]: itemId, [DF.lastError]: '' });
  return { ok: true, itemId, slug: String(j?.slug ?? body.slug), message: 'Framer blog draft created for review.' };
}
