// "Campaign ready for your review", sent by the engine (Alex approved 2026-12-01: "It's really important… whatever is
// needed to fix that, then do it"). Replaces the Airtable automation "Send Campaign for Client Approval"
// (wflMznciieYULkvic), which ignores each client login's notification choices: it posts to the client's Slack channel
// and emails up to 5 old Softr portal users for every submission.
//
// What the engine does, for each NEW Client Review submission (Campaigns → Client Review Submitted At changed) while the
// campaign is in Workflow Stage "Client Review" with no approval exception (the same conditions as the automation):
//   1. Claim it in the automation's own ledger (Campaigns field fldD8UHFW69VTr1y6, the same JSON:
//      {version:1, attempts:{"<campaignRec>:<ISO submittedAt>": {submittedAt, phase, claimToken, claimedAt, ...}}}),
//      then read it back; any attempt already there for that key (the automation's or an earlier engine run's) = skip.
//      So the engine and the automation never both send the same submission, whichever runs first.
//   2. Campaign Status = "Waiting for Approval" (seljO53job5vfGouv), as the automation does before sending.
//   3. Slack: the automation's exact text in the client's shared channel (with @channel), only when the client's
//      per-login choices route "Campaign needs your review" to Slack (portalNotify.slackWanted, rule 2026-12-01).
//   4. Email: the automation's exact email (campaign preview, lead list details, target audience, Email 1–4) to each
//      client LOGIN that chose Email for that type (not the old Softr users), over the engine's SMTP.
//   5. Text: no client text path exists yet (Text is "coming soon", rule 2026-12-01). The hook point is
//      ReviewNoticeDeps.text (ClientNotifyText); nothing calls a phone until it is wired and a login can choose Text.
//   6. The portal notification (Client Notifications, Type "Campaign", "New campaign ready for your review - <name>"),
//      so the portal list shows it and its View button opens the review page.
// The link is the new portal's review page: <PORTAL_PUBLIC_URL>/#/campaign/<opaque key>/review (not the old Softr URL).
// The 48-hour sentence is kept word for word: the n8n "Auto-Approve Client Review" flow flips the stage after 48
// business hours (automations/audit-2026-11-28.md); the engine itself only sets Auto Approve At.
//
// Safety:
//   - Behind REVIEW_NOTICE_BY_ENGINE (default off). Off = nothing is read or sent.
//   - Never backfills: only submissions at or after the moment the switch was first seen on (engine_switch_on).
//     Turning it off forgets that moment, so turning it on again starts from then.
//   - Each submission once (review_notices, keyed like the ledger), plus the Airtable ledger claim.
//   - A submission younger than GRACE_MS is left for one more look, so while the automation is still on it claims
//     first (it runs within seconds of the change) and the engine skips.
//   - Slack is never retried (an unsure post could double); a failed email per login falls back to the plain
//     notification email of portalNotify.ts (same login, same channel, at most once).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableClient, AirtableRecord } from '../providers/airtable.js';
import { val } from '../agents/emailsFields.js';
import { createSlackClient } from '../providers/slack.js';
import { channelIdOf } from './slackWatch.js';
import { getPrefs, NOTIFY_TYPES, type NotifyKey } from './clientNotifyPrefs.js';
import { defaultUserPrefs, normalizeUserPrefs, slackWanted, type UserNotifyPrefs } from './portalNotify.js';
import { cachedWs, groupOf, opaque } from './portal.js';
import { NOTE, T } from './portalFields.js';
import { nodemailerSend, safeReason, smtpConfigured, type SmtpSend } from './portalVerify.js';

export const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const LEAD_LISTS = 'tblVOg9BkPOMmnitt';
/** Dulcy's own Workspace IDs record: no client portal. */
const DULCY_WS = 'recJx0WwHsdsvcVIN';
/** The notification type campaign reviews fall under (clientNotifyPrefs.NOTIFY_TYPES). */
export const REVIEW_KEY: NotifyKey = 'campaignReview';
export const SWITCH_KEY = 'review_notice_by_engine';
/** A submission is looked at only once it is this old, so a running Airtable automation claims it first. */
export const GRACE_MS = 2 * 60_000;
/** Campaign Status option the automation sets before sending ("Waiting for Approval", seljO53job5vfGouv). */
export const WAITING_STATUS = 'Waiting for Approval';

/** Campaigns fields (IDs; the automation's own). */
export const RF = {
  submitted: 'fldTwdx8HHei9LeQp', ledger: 'fldD8UHFW69VTr1y6', stage: 'fldOVJmlGWxW1dveo', exception: 'fld1vE0Exqlw7MMvq',
  status: 'fldZABZwE9SmnwMv3', client: 'fldl5bZ644djPsBmN', slack: 'fldSmLxrMuzTaSF4Y', name: 'fldSsb4QjS9UyvKhj',
  launch: 'fldhyq0anpSO1r0bV', type: 'fldclFGDzjg4nvfxL', why: 'fldlixHfhzrd7nuSc', lists: 'fld5weZ6ED31dBlaz',
  leads: 'fldJpLsGPwKlap4qV', listLink: 'fld1a09cUfErXPqIh',
  s1: 'fldZTtdvwRV53voZE', b1: 'fldjnYRokcvObXphA', s2: 'fldAikx1V83MsK3Ql', b2: 'fldw7AQWalsiisKrM',
  s3: 'fldu2xpTQFuuyU71Q', b3: 'fld6U4bB1335Ac5vM', s4: 'fldFrZUqdTeydSTUV', b4: 'fldJ8gNIksLd8WZ8t',
} as const;
const POLL_FIELDS = [RF.submitted, RF.ledger, RF.stage, RF.exception, RF.client];
const FULL_FIELDS = Object.values(RF);
/** Lead Lists fields the automation's audience script reads (by name there; by ID here). */
export const LLF = {
  name: 'fldbg5PAnKyFHc3uy', personas: 'fldle7FymM4BN7iJK', companyJson: 'fldC2hZQ3gSqLmi1y', industryFilters: 'fldOY9huqfW7v6bXT',
  includedIndustries: 'fld1YCXcNy4DgpiLf', countryFilters: 'fldja37uHGyGpZZLB', includedCountries: 'fldHeVveCAwW5BpPx',
  employeeRange: 'fldG2MXz5lccu7KKU', contactJson: 'fld8Y8iYpvUV4FDDX',
} as const;

// ---------- the ledger (the automation's format) ----------
export interface Attempt { submittedAt: string; phase: 'claimed' | 'slack_sent' | 'completed'; claimToken: string; claimedAt: string; slackSentAt?: string; emailSentAt?: string; [k: string]: unknown }
export interface Ledger { version: 1; attempts: Record<string, Attempt> }

/** Airtable date-time → ISO (the automation's normalize); '' when empty or not a date. Pure. */
export function normalizeTime(v: unknown): string {
  const s = val(v);
  if (!s) return '';
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}
/** The automation's readLedger: empty = a new ledger; unreadable or another format = null (never overwritten). Pure. */
export function readLedger(raw: unknown): Ledger | null {
  const s = typeof raw === 'string' ? raw : val(raw);
  if (!s.trim()) return { version: 1, attempts: {} };
  let l: any;
  try { l = JSON.parse(s); } catch { return null; }
  if (!l || l.version !== 1 || !l.attempts || typeof l.attempts !== 'object' || Array.isArray(l.attempts)) return null;
  return l as Ledger;
}
export const submissionKey = (campaignRec: string, submittedAt: string) => `${campaignRec}:${submittedAt}`;

/** Whether the campaign is in the state the automation sends for: Client Review, no approval exception. Pure. */
export function inReview(f: Record<string, unknown>): boolean {
  return val(f[RF.stage]) === 'Client Review' && !f[RF.exception];
}

// ---------- the texts (the automation's, word for word; only the link and the plain-text form changed) ----------
/** The new portal's review page for a campaign. Pure. */
export const reviewLink = (portalUrl: string, campaignRec: string) => `${portalUrl.replace(/\/+$/, '')}/#/campaign/${opaque(campaignRec)}/review`;

/** All values of a field (a lookup / multi-select / link list), joined like Airtable's templates (", "). Pure. */
const all = (v: unknown): string => (Array.isArray(v) ? v.map((x) => val(x)).filter(Boolean).join(', ') : val(v));
/** Airtable's "l" date format (M/D/YYYY) for a YYYY-MM-DD date. Pure. */
export function shortDate(v: unknown): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(val(v));
  return m ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : val(v);
}

/** The Slack message (the automation's text; @channel as Slack's real mention). Pure. */
export function slackText(x: { clientName: string; link: string }): string {
  return `:rocket: New Campaign Ready for Review\n\nHi ${x.clientName} Team,\n\nWe’ve just submitted a new campaign for your review in the client portal.\n\nPlease take a few minutes to review the targeting, messaging, and overall strategy, then click Approve or Deny. If you’d like any changes, simply leave your feedback in the portal and we’ll make the revisions before launch.\n\nNote: If no feedback is received, the campaign will automatically be approved after 48 hours so we can keep everything moving.\n\nReview your campaign here:\n${x.link}\n\n\nThanks! Looking forward to getting this one live. 🚀\n\n<!channel>`;
}

/** The automation's "Target Audience Breakdown" from the campaign's first lead list (its script, ported). Pure. */
export function audienceBreakdown(ll: Record<string, unknown> | null): string {
  if (!ll) return '## Target Audience Breakdown\n\nLead-list targeting details are not yet linked.';
  const parseJson = (t: string) => { try { const o = JSON.parse(t || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };
  const arrayText = (v: unknown) => (Array.isArray(v) ? v.filter(Boolean).join(', ') : '');
  const labelize = (v: unknown) => String(v || '').toLowerCase().split('_').map((p) => (p ? p[0].toUpperCase() + p.slice(1) : '')).join(' ');
  const money = (v: unknown) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v || '');
    if (n >= 1e9) return '$' + (n / 1e9) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3) + 'K';
    return '$' + n;
  };
  const formatRange = (raw: unknown, type: 'employees' | 'revenue') => {
    const parts = String(raw || '').split(',').map((v) => Number(v.trim()));
    if (parts.length !== 2 || parts.some((v) => !Number.isFinite(v))) return (raw as string) || 'Not specified';
    const [min, max] = parts;
    if (type === 'employees') return min.toLocaleString('en-US') + '–' + (max >= 10001 ? '10,000+' : max.toLocaleString('en-US')) + ' employees';
    return money(min) + '–' + money(max);
  };
  const fieldText = (id: string) => all(ll[id]);
  const company = parseJson(fieldText(LLF.companyJson)) as Record<string, any>;
  const contact = parseJson(fieldText(LLF.contactJson)) as Record<string, any>;
  const industries = arrayText(Array.isArray(company.category) ? company.category.map(labelize) : undefined) || fieldText(LLF.industryFilters) || fieldText(LLF.includedIndustries) || 'Not specified';
  const companyGeography = arrayText(company.country) || fieldText(LLF.countryFilters) || fieldText(LLF.includedCountries) || 'Worldwide';
  const contactGeography = [arrayText(contact.person_country), arrayText(contact.person_state)].filter(Boolean).join(' — ') || 'No separate contact-location restriction';
  const companySize = formatRange(fieldText(LLF.employeeRange), 'employees');
  const revenue = formatRange(company.revenue_range, 'revenue');
  const technology = arrayText(company.tech_stack) || 'Not specified';
  const personaText = fieldText(LLF.personas);
  const titles = (personaText.split(/\.\s+(?:Prioritize|Do not|Exclude)/i)[0] || '').trim() || arrayText(contact.titles) || arrayText(contact.job_titles) || 'Not specified';
  return [
    '## Target Audience Breakdown', '',
    `• **Target Industries:** ${industries}`,
    `• **Company Geography:** ${companyGeography}`,
    `• **Contact Geography:** ${contactGeography}`,
    `• **Company Size:** ${companySize}`,
    `• **Revenue Range:** ${revenue}`,
    `• **Technology:** ${technology}`,
    `• **Target Titles:** ${titles}`,
  ].join('\n');
}

/** Markdown (as the Airtable email used) → plain text for the SMTP email: headings, bold and quote marks dropped. Pure. */
export function plain(md: string): string {
  return md.split('\n').map((l) => l.replace(/^#{1,6}\s+/, '').replace(/^>\s?/, '').replace(/\*\*(.*?)\*\*/g, '$1')).join('\n').replace(/\n{4,}/g, '\n\n\n').trim();
}

/** The email (the automation's subject and body, the new link, plus the "why you get this" line). Pure. */
export function reviewEmail(x: { f: Record<string, unknown>; clientName: string; link: string; listNames: string; audience: string; portalUrl: string }): { subject: string; text: string } {
  const f = x.f, name = val(f[RF.name]);
  const md = [
    `# New Campaign Ready for Review\n\n**Campaign:** ${name}\n\n**Estimated Launch Date:** ${shortDate(f[RF.launch])}\n\nHi ${x.clientName} Team,\n\n`,
    `We've submitted a new campaign named **${name}** for your review inside your client portal.\n\n`,
    `> 👋 Please log in and click **Approve** or **Deny**. If no feedback is given, the campaign will auto-approve within 48 hours.\n\n---\n\n`,
    `# Review & Approve Campaign\n\n${x.link}\n\n---\n\n`,
    `# Campaign Preview\n\n**Campaign Type:** ${val(f[RF.type])}\n\n**Why we're running this campaign:**\n\n${val(f[RF.why])}\n\n---\n\n`,
    `# Lead List Details\n\n• **Lead List Name:** ${x.listNames}\n\n• **Number of Leads:**  ${all(f[RF.leads])}\n\n• **Lead List:** ${all(f[RF.listLink])}\n\n${x.audience}\n---\n\n`,
    ...([1, 2, 3, 4] as const).map((i) => `# Email ${i} Subject Line\n\n${val(f[RF[`s${i}`]])}\n\n## Email ${i} Copy\n\n${val(f[RF[`b${i}`]])}\n\n---\n\n`),
    `Thanks,\n\n**Dulcy Team**`,
  ].join('');
  const label = NOTIFY_TYPES.find((t) => t.key === REVIEW_KEY)?.label ?? 'Campaign review';
  const url = x.portalUrl.replace(/\/+$/, '');
  return {
    subject: 'Dulcy - New Campaign Ready for Review',
    text: `${plain(md)}\n\nYou get this email because you chose Email for "${label}" in your client portal. Change it there: ${url}/#/account/notifications`,
  };
}

/** The text (SMS) for the hook point: short (Alex 2026-12-01): the line, blank, the campaign name, blank, the link. Pure. */
export const reviewSms = (name: string, link: string) => `New campaign ready for your review\n\n${name || 'Campaign'}\n\n${link}`;

/** True when a text carries an old Softr portal path (never in a notice: Alex 2026-12-01, links go to the new portal). Pure. */
export const hasSoftrPath = (s: string) => /\/(?:campaign-calendar|campaign-overview|campaign-details|campaign-review)\b|[?&]modal=/i.test(s);

/** The portal notification row (Type Campaign; the title names the campaign so its View button opens the review). Pure. */
export function portalNote(name: string): { title: string; message: string } {
  return {
    title: `New campaign ready for your review - ${name || 'Campaign'}`.slice(0, 200),
    message: `We've submitted a new campaign named ${name || 'Campaign'} for your review. Please click Approve or Deny. If no feedback is given, the campaign will auto-approve within 48 hours.`,
  };
}

// ---------- the switch (no backfill) ----------
/** The moment the switch was first seen on (kept while on), or null while off (and forgotten). */
export async function switchOnSince(db: Db, on: boolean): Promise<Date | null> {
  if (!on) { await db.query(`DELETE FROM engine_switch_on WHERE key = $1`, [SWITCH_KEY]); return null; }
  await db.query(`INSERT INTO engine_switch_on (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`, [SWITCH_KEY]);
  const r = (await db.query(`SELECT on_since FROM engine_switch_on WHERE key = $1`, [SWITCH_KEY])).rows[0];
  return r ? new Date(r.on_since) : null;
}

// ---------- the look ----------
/**
 * HOOK POINT for client notification texts (SMS). No such sender exists yet (Text is "coming soon": the Twilio number
 * may only text the owner's phone, rule 2026-11-29). When one is built, pass it as ReviewNoticeDeps.text; it is called
 * once per login that chose Text for "Campaign needs your review".
 */
export type ClientNotifyText = (m: { userId: number; clientRec: string; key: NotifyKey; text: string }) => Promise<void>;

export interface ReviewNoticeDeps {
  db: Db;
  cfg: Pick<Config, 'reviewNoticeByEngine' | 'portalPublicUrl' | 'portalCodeSender' | 'smtpUser' | 'smtpPass' | 'smtpHost' | 'smtpPort' | 'slackBotToken' | 'slackBaseUrl' | 'airtableApiKey'>;
  at: Pick<AirtableClient, 'list' | 'get' | 'create' | 'update'>;
  /** SMTP sender (default: nodemailer when SMTP_USER / SMTP_PASS are set; none = no email). */
  mail?: SmtpSend | null;
  /** Post to a Slack channel (default: the Dulcy bot with SLACK_BOT_TOKEN; none = no Slack). */
  slackPost?: ((channel: string, text: string) => Promise<void>) | null;
  text?: ClientNotifyText;
  now?: Date;
  /** Wait between writing the claim and reading it back (ms; default 3000). */
  settleMs?: number;
  fetchImpl?: typeof fetch;
}
export interface ReviewOutcome { key: string; result: string }

interface Login { id: number; email: string; prefs: UserNotifyPrefs }
/** Active client logins of this client (its Workspace IDs group) with their choices (a login that never saved = defaults). */
async function loginsOf(db: Db, groupRecs: string[]): Promise<Login[]> {
  const client = (await getPrefs(db, groupRecs)).prefs;
  const base = defaultUserPrefs(client);
  const rows = (await db.query(`SELECT u.id, u.email, p.prefs FROM hq_users u LEFT JOIN client_user_notify_prefs p ON p.user_id = u.id
    WHERE u.role = 'client' AND NOT u.disabled AND NOT u.pending AND u.client_rec = ANY($1::text[]) ORDER BY u.id`, [groupRecs])).rows;
  return rows.map((r) => ({ id: Number(r.id), email: String(r.email), prefs: r.prefs ? normalizeUserPrefs(r.prefs, base) : base }));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const token = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);

async function setLocal(db: Db, key: string, state: string, detail: Record<string, unknown> = {}) {
  await db.query(`UPDATE review_notices SET state = $2, detail = detail || $3::jsonb, updated_at = now() WHERE key = $1`, [key, state, JSON.stringify(detail)]);
}

/**
 * One look: every campaign in Client Review whose current submission is new (at or after the switch, older than
 * GRACE_MS, no ledger attempt) gets the notice once. Off = nothing read. Returns what happened per submission.
 */
export async function reviewNoticeTick(d: ReviewNoticeDeps): Promise<ReviewOutcome[]> {
  const since = await switchOnSince(d.db, d.cfg.reviewNoticeByEngine);
  if (!since) return [];
  const now = (d.now ?? new Date()).getTime();
  const rows = await d.at.list(CAMPAIGNS, `{Workflow Stage}='Client Review'`, POLL_FIELDS, 100);
  const out: ReviewOutcome[] = [];
  for (const r of rows) {
    const submittedAt = normalizeTime(r.fields[RF.submitted]);
    if (!submittedAt || !inReview(r.fields)) continue;
    const t = Date.parse(submittedAt);
    if (t < since.getTime()) continue; // never backfill
    if (now - t < GRACE_MS) continue; // the automation's turn first; looked at again next time
    const key = submissionKey(r.id, submittedAt);
    const ledger = readLedger(r.fields[RF.ledger]);
    if (!ledger) { out.push({ key, result: 'skipped: the notification audit cannot be read' }); continue; }
    if (ledger.attempts[key]) continue; // the automation (or an earlier run) has it
    const st = { claimed: false };
    try { out.push({ key, result: await sendOne(d, r.id, submittedAt, key, st) }); }
    catch (e) {
      const why = String((e as Error)?.message ?? e).slice(0, 200);
      // Nothing claimed in the ledger yet (e.g. Airtable busy): forget it here, so the next look tries again.
      if (!st.claimed) await d.db.query(`DELETE FROM review_notices WHERE key = $1`, [key]).catch(() => undefined);
      else await setLocal(d.db, key, 'error', { error: why }).catch(() => undefined);
      out.push({ key, result: `error: ${why}${st.claimed ? '' : ' (tried again next look)'}` });
    }
  }
  return out;
}

async function sendOne(d: ReviewNoticeDeps, rec: string, submittedAt: string, key: string, st: { claimed: boolean }): Promise<string> {
  const { db, at, cfg } = d;
  // Once per submission on this server, whatever Airtable says later.
  const mine = await db.query(`INSERT INTO review_notices (key, campaign_rec, submitted_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING RETURNING key`, [key, rec, submittedAt]);
  if (!mine.rows.length) return 'skipped: already handled here';
  // 1) Claim in the ledger, wait, read back (the automation's claim-then-confirm).
  const before = await at.get(CAMPAIGNS, rec, [RF.ledger, RF.submitted, RF.stage, RF.exception]);
  const ledger = before ? readLedger(before.fields[RF.ledger]) : null;
  if (!before || !ledger || ledger.attempts[key] || normalizeTime(before.fields[RF.submitted]) !== submittedAt || !inReview(before.fields)) {
    await setLocal(db, key, 'skipped', { why: 'changed or claimed before the engine claimed it' });
    return 'skipped: changed or already claimed';
  }
  const claimToken = token();
  ledger.attempts[key] = { submittedAt, phase: 'claimed', claimToken, claimedAt: new Date().toISOString(), by: 'engine' };
  st.claimed = true; // from here on, a failure is never retried (a send may have happened)
  try { await at.update(CAMPAIGNS, rec, { [RF.ledger]: JSON.stringify(ledger) }); }
  catch (e) {
    // The claim write failed: retried next look only when the ledger surely does not hold it.
    const back = await at.get(CAMPAIGNS, rec, [RF.ledger]).catch(() => null);
    if (back && readLedger(back.fields[RF.ledger])?.attempts[key]?.claimToken !== claimToken) st.claimed = false;
    throw e;
  }
  if ((d.settleMs ?? 3000) > 0) await sleep(d.settleMs ?? 3000);
  const c = await at.get(CAMPAIGNS, rec, FULL_FIELDS);
  const confirmed = c ? readLedger(c.fields[RF.ledger]) : null;
  if (!c || confirmed?.attempts[key]?.claimToken !== claimToken) { await setLocal(db, key, 'skipped', { why: 'another run claimed it' }); return 'skipped: another run claimed it'; }
  if (normalizeTime(c.fields[RF.submitted]) !== submittedAt || !inReview(c.fields)) { await setLocal(db, key, 'stopped', { why: 'submission changed after the claim' }); return 'stopped: submission changed after the claim (nothing sent)'; }
  const f = c.fields;
  const wsRec = (Array.isArray(f[RF.client]) ? (f[RF.client] as unknown[]) : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).find((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x)) ?? '';
  const ws = await cachedWs(at);
  const group = wsRec ? groupOf(ws, wsRec) ?? ws.filter((w) => w.id === wsRec) : [];
  const groupRecs = group.length ? group.map((w) => w.id) : wsRec ? [wsRec] : [];
  const clientName = val(ws.find((w) => w.id === wsRec)?.fields.Name) || 'there';
  const link = reviewLink(cfg.portalPublicUrl, rec);
  const name = val(f[RF.name]);
  const did: string[] = [];

  // 2) Campaign Status = Waiting for Approval (the automation's first action).
  await at.update(CAMPAIGNS, rec, { [RF.status]: WAITING_STATUS });

  // 3) Slack, when the client's logins route this type there.
  const writeAttempt = async (patch: Partial<Attempt>) => {
    const cur = await at.get(CAMPAIGNS, rec, [RF.ledger]);
    const l = cur ? readLedger(cur.fields[RF.ledger]) : null;
    const a = l?.attempts[key];
    if (!l || !a || a.claimToken !== claimToken) throw new Error('the notification claim changed; stopped');
    Object.assign(a, patch);
    await at.update(CAMPAIGNS, rec, { [RF.ledger]: JSON.stringify(l) });
  };
  const channel = channelIdOf(all(f[RF.slack]));
  const post = d.slackPost !== undefined ? d.slackPost
    : cfg.slackBotToken ? async (ch: string, text: string) => { await createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl, fetchImpl: d.fetchImpl, timeoutMs: 15_000 }).post(ch, text); } : null;
  const wantSlack = groupRecs.length ? await slackWanted(db, groupRecs, REVIEW_KEY) : false;
  if (!wantSlack) { did.push('Slack: off for this client'); await writeAttempt({ slackSkipped: 'the client\'s logins turned Slack off for campaign reviews' }); }
  else if (!channel) { did.push('Slack: no channel'); await writeAttempt({ slackSkipped: 'no Slack channel on the client record' }); }
  else if (!post) { did.push('Slack: no bot token'); await writeAttempt({ slackSkipped: 'no Slack bot token on the server' }); }
  else {
    try { await post(channel, slackText({ clientName, link })); did.push('Slack: posted'); await writeAttempt({ phase: 'slack_sent', slackSentAt: new Date().toISOString() }); }
    catch (e) { did.push('Slack: failed'); await writeAttempt({ slackError: String((e as Error)?.message ?? e).slice(0, 160) }); }
  }

  // Recheck before email (the automation's check after Slack).
  const again = await at.get(CAMPAIGNS, rec, [RF.submitted, RF.stage, RF.exception]);
  if (!again || normalizeTime(again.fields[RF.submitted]) !== submittedAt || !inReview(again.fields)) {
    await setLocal(db, key, 'stopped', { did, why: 'submission changed after Slack' });
    return `stopped after Slack: submission changed (${did.join('; ')})`;
  }

  // 4) Email to each login that chose Email; 5) Text hook.
  const logins = groupRecs.length ? await loginsOf(db, groupRecs) : [];
  const emailTo = logins.filter((l) => l.prefs[REVIEW_KEY].email);
  const mail = d.mail !== undefined ? d.mail : smtpConfigured(cfg) ? nodemailerSend(cfg) : null;
  const emailed: number[] = [];
  if (emailTo.length && !mail) did.push('Email: SMTP not set up');
  else if (emailTo.length && mail) {
    const listIds = (Array.isArray(f[RF.lists]) ? (f[RF.lists] as unknown[]) : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x));
    let lists: AirtableRecord[] = [];
    if (listIds.length) lists = await at.list(LEAD_LISTS, `OR(${listIds.map((id) => `RECORD_ID()='${id}'`).join(',')})`, Object.values(LLF), listIds.length).catch(() => []);
    const byId = new Map(lists.map((l) => [l.id, l]));
    const listNames = listIds.map((id) => val(byId.get(id)?.fields[LLF.name])).filter(Boolean).join(', ');
    const audience = audienceBreakdown(listIds.length ? byId.get(listIds[0])?.fields ?? null : null);
    const m = reviewEmail({ f, clientName, link, listNames, audience, portalUrl: cfg.portalPublicUrl });
    for (const l of emailTo) {
      try { await mail({ from: cfg.portalCodeSender, to: l.email, subject: m.subject, text: m.text }); emailed.push(l.id); }
      catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'campaign review email not sent', key: key.slice(0, 40), err: safeReason(e, cfg) })); }
    }
    did.push(`Email: ${emailed.length} of ${emailTo.length}`);
  }
  const textTo = logins.filter((l) => l.prefs[REVIEW_KEY].sms);
  if (textTo.length) {
    if (!d.text) did.push(`Text: ${textTo.length} chose it, no text sender yet`);
    else for (const l of textTo) await d.text({ userId: l.id, clientRec: wsRec, key: REVIEW_KEY, text: reviewSms(name, link) }).catch(() => undefined);
  }
  await writeAttempt({ phase: 'completed', emailSentAt: new Date().toISOString(), emailedLogins: emailed.length });

  // 6) The portal notification (not for Dulcy's own record: no portal). Emailed logins are marked as already emailed
  //    for this row, so the plain notification email (portalNotify.ts) does not send it a second time.
  if (wsRec && wsRec !== DULCY_WS) {
    try {
      const n = portalNote(name);
      const noteId = await at.create(T.notifications, { [NOTE.title]: n.title, [NOTE.message]: n.message, [NOTE.client]: [wsRec], [NOTE.type]: 'Campaign' });
      for (const id of emailed) await db.query(`INSERT INTO client_note_sends (note_id, user_id, channel, ok) VALUES ($1, $2, 'email', true) ON CONFLICT (note_id, user_id, channel) DO NOTHING`, [noteId, id]);
      did.push('Portal: added');
    } catch (e) { did.push(`Portal: not added (${String((e as Error)?.message ?? e).slice(0, 80)})`); }
  }
  await setLocal(db, key, 'sent', { did });
  return `sent: ${did.join('; ')}`;
}

/** Look every `everyMin` minutes (one look at a time). Off with REVIEW_NOTICE_BY_ENGINE off (the switch moment is forgotten). */
export function startReviewNotices(db: Db, cfg: Config, at: Pick<AirtableClient, 'list' | 'get' | 'create' | 'update'>, o: { mail?: SmtpSend; fetchImpl?: typeof fetch } = {}): () => void {
  if (!cfg.reviewNoticeByEngine || cfg.reviewNoticeEveryMin <= 0) { void switchOnSince(db, false).catch(() => undefined); return () => undefined; }
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      const r = await reviewNoticeTick({ db, cfg, at, mail: o.mail, fetchImpl: o.fetchImpl });
      if (r.length) console.log(JSON.stringify({ level: 'info', message: 'campaign review notices', results: r.map((x) => ({ campaign: x.key.split(':')[0], result: x.result })) }));
    } catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'campaign review notices: look failed', err: safeReason(e, cfg) })); }
    finally { busy = false; }
  };
  void tick();
  const h = setInterval(() => void tick(), cfg.reviewNoticeEveryMin * 60_000);
  h.unref?.();
  return () => clearInterval(h);
}
