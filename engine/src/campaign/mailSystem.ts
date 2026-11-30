// The recipient's mail system, from its MX, in the Lead List "SEG Providers" words. ONE classifier for:
//  - the bounce breakdown (campaign/bounceBreakdown.ts: blacklist bounces by receiving mail system, Alex 2026-11-30), and
//  - the Lead List SEG filter (leadlist/segFilter.ts: SEG Rule / SEG Providers applied before Verify pays MillionVerifier).
// So "exclude Custom Mail Server" on a bounce card cuts exactly the leads the breakdown counted as Custom Mail Server.
// Also the MX lookup itself: node:dns with a time limit, a few at a time, cached (memory, and Postgres when given).
import { Resolver } from 'node:dns/promises';
import type { Db } from '../db/pool.js';

/** The Lead Lists option that removes leads by email provider (Lead List Center "Exclude SEGs"). Exact Airtable names and IDs. */
export const LIST_EXCLUSION = {
  table: 'Lead Lists', rule: 'SEG Rule', ruleId: 'fldfmIbpySyuXFyhf', ruleValue: 'Exclude Selected',
  providers: 'SEG Providers', providersId: 'fldkfozG1Mpfgq9mI', screen: 'Lead List Center → Exclude SEGs',
} as const;
/** SEG Rule choices (airtable/SCHEMA.md). */
export const SEG_RULES = ['Allow All', 'Exclude Selected', 'Include Selected', 'Review Selected'] as const;
/** SEG Providers choices (airtable/SCHEMA.md), in the field's order. */
export const SEG_PROVIDERS = ['Outlook', 'Google', 'Mimecast', 'Proofpoint', 'Zoho', 'Custom Mail Server', 'Barracuda', 'Cloudflare', 'StackCP', 'Other'] as const;
export type SegProvider = (typeof SEG_PROVIDERS)[number];

export const CUSTOM_GROUP = 'Custom / self-hosted or small host';
export const UNKNOWN_GROUP = 'Unknown (no MX found)';
/** Named gateways: group name, MX pattern, the SEG Providers choice ('Other' = no choice of its own on the Lead List). */
const SEGS: [string, RegExp, SegProvider][] = [
  ['Mimecast', /mimecast/i, 'Mimecast'], ['Proofpoint', /pphosted|proofpoint|ppe-hosted/i, 'Proofpoint'], ['Barracuda', /barracuda(networks)?/i, 'Barracuda'],
  ['Cisco Secure Email', /iphmx|ironport|cisco/i, 'Other'], ['Sophos', /sophos/i, 'Other'], ['Symantec / Broadcom', /messagelabs|symantec/i, 'Other'],
  ['Trend Micro', /trendmicro|tmes\./i, 'Other'], ['Forcepoint', /mailcontrol|forcepoint/i, 'Other'], ['Fortinet', /fortimail/i, 'Other'],
  ['Hornetsecurity', /hornetsecurity/i, 'Other'], ['SpamTitan', /spamtitan/i, 'Other'], ['Mailprotector', /mailprotector/i, 'Other'], ['Zix', /zixmail|zix\./i, 'Other'],
  ['Trustwave', /mailmarshal|trustwave/i, 'Other'],
];
/**
 * The receiving mail system of one domain from its first MX host: { group, choice }. choice = the SEG Providers value
 * ('' = unknown: no MX / lookup failed; never cut on that). Custom Mail Server = everything not a named provider:
 * cPanel / Exim mail.<their-domain>, SpamExperts (antispamcloud), mtaroutes, siteprotect, GoDaddy (secureserver),
 * Rackspace (emailsrvr), IONOS, OVH and other small hosts. StackCP hosts are in the custom group but have their own choice. Pure.
 */
export function mailSystemOf(mx: string, recipientDomain = ''): { group: string; choice: SegProvider | '' } {
  const h = String(mx ?? '').toLowerCase().replace(/\.$/, '');
  if (!h) return { group: UNKNOWN_GROUP, choice: '' };
  if (/(^|\.)(google|googlemail)\.com$|aspmx/.test(h)) return { group: 'Google', choice: 'Google' };
  if (/outlook\.com$|protection\.outlook|office365|microsoft/.test(h)) return { group: 'Microsoft 365', choice: 'Outlook' };
  for (const [group, re, choice] of SEGS) if (re.test(h)) return { group, choice };
  if (/zoho/.test(h)) return { group: 'Zoho', choice: 'Zoho' };
  if (/mx\.cloudflare\.net$/.test(h)) return { group: 'Cloudflare', choice: 'Cloudflare' };
  if (/stackcp/.test(h)) return { group: CUSTOM_GROUP, choice: 'StackCP' };
  void recipientDomain;
  return { group: CUSTOM_GROUP, choice: 'Custom Mail Server' };
}

// ---------- MX lookups ----------
/** ok = an MX host; none = the domain has no MX (or does not exist); fail = no answer (timeout, server error). */
export type MxStatus = 'ok' | 'none' | 'fail';
export interface MxAnswer { mx: string; status: MxStatus }
const LOOKUP_TIMEOUT_MS = 5_000;
const NO_MX = new Set(['ENODATA', 'ENOTFOUND', 'NOTFOUND', 'ENONAME']);

async function dnsLookup(domain: string): Promise<MxAnswer> {
  const r = new Resolver({ timeout: 2_000, tries: 2 });
  let timer: NodeJS.Timeout | undefined;
  try {
    const got = await Promise.race([r.resolveMx(domain), new Promise<never>((_, no) => { timer = setTimeout(() => { r.cancel(); no(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })); }, LOOKUP_TIMEOUT_MS); })]);
    // A "null MX" (RFC 7505: exchange ".") means the domain takes no mail.
    const mx = [...got].sort((a, b) => a.priority - b.priority)[0]?.exchange ?? '';
    return mx && mx !== '.' ? { mx, status: 'ok' } : { mx: '', status: 'none' };
  } catch (e) {
    return { mx: '', status: NO_MX.has(String((e as { code?: string })?.code ?? '')) ? 'none' : 'fail' };
  } finally { if (timer) clearTimeout(timer); }
}
let resolver: (domain: string) => Promise<MxAnswer> = dnsLookup;
/** Tests: swap the DNS lookup (no network). No argument = back to real DNS. Clears the memory cache. */
export function setMxResolver(f?: (domain: string) => Promise<MxAnswer>) { resolver = f ?? dnsLookup; memory.clear(); }

/** The first MX host of one domain: '' when it has none; throws when DNS gave no answer (the bounce agent's lookup). */
export async function firstMx(domain: string): Promise<string> {
  const a = await resolver(domain);
  if (a.status === 'fail') throw new Error(`no DNS answer for ${domain}`);
  return a.mx;
}

const normDomain = (d: string) => String(d ?? '').trim().toLowerCase().replace(/\.$/, '');
/** Answers kept in memory (ok / none only; a failure is asked again next time). */
const memory = new Map<string, { a: MxAnswer; at: number }>();
const MEMORY_TTL_MS = 86_400_000;
const MEMORY_MAX = 50_000;

export interface MxLookupResult {
  answers: Map<string, MxAnswer>;
  /** Asked DNS this run / answered from a cache / not asked because DNS kept failing (all counted as fail). */
  looked: number; cached: number; skipped: number;
}
/**
 * MX answers for many domains: memory cache, then the Postgres cache (`mx_cache`, `ttlDays`), then DNS, `concurrency`
 * at a time (default 16, so 10,000 contacts never hammer DNS). After `maxConsecutiveFails` failures in a row DNS is
 * treated as down: the rest are not asked and count as fail. Only ok / none answers are cached.
 */
export async function lookupMx(domains: string[], opts: { db?: Db; concurrency?: number; ttlDays?: number; maxConsecutiveFails?: number } = {}): Promise<MxLookupResult> {
  const want = [...new Set(domains.map(normDomain).filter((d) => d && d.includes('.')))];
  const answers = new Map<string, MxAnswer>();
  let cached = 0;
  const now = Date.now();
  for (const d of want) {
    const hit = memory.get(d);
    if (hit && now - hit.at < MEMORY_TTL_MS) { answers.set(d, hit.a); cached++; }
  }
  const ttlDays = opts.ttlDays ?? 7;
  if (opts.db) {
    const ask = want.filter((d) => !answers.has(d));
    for (let i = 0; i < ask.length; i += 5000) {
      // "No MX" is kept one day only (a domain may get mail set up; a DNS hiccup must not stick for a week).
      const r = await opts.db.query(`SELECT domain, mx, status FROM mx_cache WHERE domain = ANY($1::text[]) AND checked_at > now() - CASE WHEN status = 'ok' THEN make_interval(days => $2) ELSE interval '1 day' END`, [ask.slice(i, i + 5000), ttlDays]);
      for (const row of r.rows) { const a = { mx: String(row.mx ?? ''), status: row.status as MxStatus }; answers.set(row.domain, a); memory.set(row.domain, { a, at: now }); cached++; }
    }
  }
  const queue = want.filter((d) => !answers.has(d));
  const fresh: [string, MxAnswer][] = [];
  const maxFails = opts.maxConsecutiveFails ?? 50;
  let fails = 0, looked = 0, skipped = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 16, queue.length)) }, async () => {
    for (let d = queue.shift(); d; d = queue.shift()) {
      if (fails >= maxFails) { answers.set(d, { mx: '', status: 'fail' }); skipped++; continue; }
      let a: MxAnswer;
      try { a = await resolver(d); } catch { a = { mx: '', status: 'fail' }; }
      looked++;
      fails = a.status === 'fail' ? fails + 1 : 0;
      answers.set(d, a);
      if (a.status !== 'fail') fresh.push([d, a]);
    }
  }));
  // 20+ domains asked and not one MX found = DNS is not answering properly (seen in a sandbox: every name "not found").
  // Those answers are used for this run (unknown: never cut) but not cached.
  if (looked >= 20 && !fresh.some(([, a]) => a.status === 'ok')) fresh.length = 0;
  for (const [d, a] of fresh) {
    memory.set(d, { a, at: Date.now() });
    if (memory.size > MEMORY_MAX) memory.delete(memory.keys().next().value!);
  }
  if (opts.db && fresh.length) {
    for (let i = 0; i < fresh.length; i += 1000) {
      const part = fresh.slice(i, i + 1000);
      await opts.db.query(
        `INSERT INTO mx_cache (domain, mx, status, checked_at) SELECT d, m, s, now() FROM unnest($1::text[], $2::text[], $3::text[]) AS u(d, m, s)
         ON CONFLICT (domain) DO UPDATE SET mx = EXCLUDED.mx, status = EXCLUDED.status, checked_at = EXCLUDED.checked_at`,
        [part.map((x) => x[0]), part.map((x) => x[1].mx), part.map((x) => x[1].status)]);
    }
  }
  return { answers, looked, cached, skipped };
}
