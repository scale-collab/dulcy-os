// Bounce breakdown, Alex's method (2026-11-30). Alex: "if our bounces are too high, this is the strategy: first look at
// the bounce codes. If it's 'doesn't exist', it's a verification issue. If it's spam or blacklist, next look if there's a
// majority, like if 50% of the bounces are custom mail servers, then we just exclude custom mail servers from the list,
// which is an option when we create campaigns. Anytime bounces are high, this is the answer we want to know before going
// ahead."
//
//  (a) one row per recipient (deduped); soft bounces (4xx, Gmail "Delay", "will retry") are left out of the hard math.
//  (b) each hard bounce: not found (verification) · blacklist / reputation (which list, which of OUR domains) · policy / other.
//  (c) blacklist bounces grouped by the recipient's receiving mail system (from its MX).
//  (d) one group with 50%+ of the blacklist bounces → exclude that group on the Lead List (SEG Rule = Exclude Selected +
//      SEG Providers); else rest the named domains (the ones blocked by 3+ receivers first).
// Pure code, no AI, no network: the MX records come in as a map (bounceAgent looks them up, cached).

/** The Lead Lists option that removes leads by email provider (Lead List Center "Exclude SEGs"). Exact Airtable names. */
export const LIST_EXCLUSION = {
  table: 'Lead Lists', rule: 'SEG Rule', ruleValue: 'Exclude Selected', providers: 'SEG Providers', screen: 'Lead List Center → Exclude SEGs',
} as const;

export type BounceClass = 'not_found' | 'blacklist' | 'policy';
export const CLASS_LABEL: Record<BounceClass, string> = { not_found: 'Not found (verification)', blacklist: 'Blacklist / reputation', policy: 'Policy / other' };

const NOT_FOUND = /(does not exist|doesn'?t exist|no such (user|mailbox|recipient)|user unknown|unknown (user|recipient)|recipient (address )?rejected: (user|address|mailbox)|address rejected|invalid (recipient|address|mailbox)|mailbox (unavailable|not found|does not exist)|recipient not found|address couldn'?t be found|no mailbox|account (has been )?disabled|5\.1\.1\b|5\.1\.10\b|5\.1\.0\b|5\.4\.1\b|5\.1\.2\b|unrouteable|domain not found|host not found|nxdomain)/i;
const LISTING = /(blacklist|black list|blocklist|block list|blocked using|listed (on|in|at|by)|dnsbl|\brbl\b|reputation|spamhaus|surbl|uribl|barracudacentral|spamcop|sophosxl|sorbs|invaluement|mailspike|cloudmark|\bS3140\b|\bS3150\b)/i;

/** Named blacklists, most specific first. */
const LISTS: [string, RegExp][] = [
  ['Spamhaus DBL', /dbl\.spamhaus|spamhaus dbl|domain block ?list/i],
  ['Spamhaus ZEN/SBL/XBL', /(zen|sbl|xbl|pbl|sbl-xbl)\.spamhaus/i],
  ['Spamhaus', /spamhaus/i],
  ['SURBL', /surbl/i],
  ['URIBL', /uribl/i],
  ['Barracuda BRBL', /barracudacentral|\bbrbl\b/i],
  ['SpamCop', /spamcop/i],
  ['Sophos XL', /sophosxl/i],
  ['SORBS', /sorbs/i],
  ['Invaluement', /invaluement/i],
  ['Mailspike', /mailspike/i],
  ['Cloudmark', /cloudmark/i],
  ['Microsoft block list', /\bS3140\b|\bS3150\b|banned sending ip|on our block list/i],
];

/** Every SMTP code in a notice: enhanced (5.1.1) and 3-digit (550). */
export function codesIn(text: string): string[] {
  const t = String(text ?? '');
  return [...new Set([...(t.match(/\b[245]\.\d{1,3}\.\d{1,3}\b/g) ?? []), ...(t.match(/\b[45]\d\d(?=[ -])/g) ?? [])])];
}

const DELAY = /(\(delay\)|delivery (has been |is )?delayed|delay(ed)? (notification|notice)|temporar(y|ily) (problem|failure|deferred|rejected|unavailable|blocked)|will (retry|keep trying|continue (to )?try(ing)?)|still trying|warning message only|has not yet been delivered|not been delivered yet|deferred|try again later|greylist)/i;
/** Soft = a 4xx code and no 5xx (RULES "soft bounce = any 4xx"), or a delay / retry notice with no 5xx code. Pure. */
export function isSoft(text: string): boolean {
  const codes = codesIn(text);
  if (codes.some((c) => c.startsWith('5'))) return false;
  if (codes.some((c) => c.startsWith('4'))) return true;
  return DELAY.test(String(text ?? ''));
}

/** The class of a hard bounce. Pure. */
export function classOf(text: string): BounceClass {
  const t = String(text ?? '');
  if (LISTING.test(t)) return 'blacklist';
  if (NOT_FOUND.test(t)) return 'not_found';
  return 'policy';
}

/** The blacklists a notice names ("Spamhaus DBL", "SURBL"…). "Reputation (no list named)" when none is. Pure. */
export function listsOf(text: string): string[] {
  const t = String(text ?? '');
  const out: string[] = [];
  for (const [name, re] of LISTS) {
    if (!re.test(t)) continue;
    if (name === 'Spamhaus' && out.some((x) => x.startsWith('Spamhaus'))) continue;
    out.push(name);
  }
  return out.length ? out : LISTING.test(t) ? ['Reputation (no list named)'] : [];
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * Which of OUR sending domains the listing lines of a notice name (e.g. SURBL "A URL in this email (ourdomain.com) is
 * listed on surbl.org"). A domain inside an email address (the sender line) does not count. Pure.
 */
export function namedDomains(text: string, ourDomains: string[]): string[] {
  const lines = String(text ?? '').split(/\r?\n|(?<=\.)\s+(?=[A-Z])/).filter((l) => LISTING.test(l));
  const out = new Set<string>();
  for (const d of ourDomains) {
    if (!d) continue;
    const re = new RegExp(`(^|[^A-Za-z0-9@._-])${esc(d)}(?![A-Za-z0-9-]|\\.[A-Za-z])`, 'i');
    if (lines.some((l) => re.test(l))) out.add(d.toLowerCase());
  }
  return [...out];
}

// ---------- (c) the receiving mail system, from the recipient's MX ----------
export const CUSTOM_GROUP = 'Custom / self-hosted or small host';
/** Group name → the SEG Providers choice that excludes it ('' = no exact choice on the Lead List). */
const SEGS: [string, RegExp, string][] = [
  ['Mimecast', /mimecast/i, 'Mimecast'], ['Proofpoint', /pphosted|proofpoint|ppe-hosted/i, 'Proofpoint'], ['Barracuda', /barracuda(networks)?/i, 'Barracuda'],
  ['Cisco Secure Email', /iphmx|ironport|cisco/i, ''], ['Sophos', /sophos/i, ''], ['Symantec / Broadcom', /messagelabs|symantec/i, ''],
  ['Trend Micro', /trendmicro|tmes\./i, ''], ['Forcepoint', /mailcontrol|forcepoint/i, ''], ['Fortinet', /fortimail/i, ''],
  ['Hornetsecurity', /hornetsecurity/i, ''], ['SpamTitan', /spamtitan/i, ''], ['Mailprotector', /mailprotector/i, ''], ['Zix', /zixmail|zix\./i, ''],
  ['Trustwave', /mailmarshal|trustwave/i, ''],
];
/** The receiving mail system of one recipient: { group, choice } (choice = the SEG Providers value). Pure. */
export function mailSystemOf(mx: string, recipientDomain = ''): { group: string; choice: string } {
  const h = String(mx ?? '').toLowerCase().replace(/\.$/, '');
  if (!h) return { group: 'Unknown (no MX found)', choice: '' };
  if (/(^|\.)(google|googlemail)\.com$|aspmx/.test(h)) return { group: 'Google', choice: 'Google' };
  if (/outlook\.com$|protection\.outlook|office365|microsoft/.test(h)) return { group: 'Microsoft 365', choice: 'Outlook' };
  for (const [group, re, choice] of SEGS) if (re.test(h)) return { group, choice };
  if (/zoho/.test(h)) return { group: 'Zoho', choice: 'Zoho' };
  if (/mx\.cloudflare\.net$/.test(h)) return { group: 'Cloudflare', choice: 'Cloudflare' };
  if (/stackcp/.test(h)) return { group: CUSTOM_GROUP, choice: 'StackCP' };
  // Everything else is a custom / self-hosted server or a small host: cPanel / Exim mail.<their-domain>, SpamExperts
  // (antispamcloud), mtaroutes, siteprotect, GoDaddy (secureserver), Rackspace (emailsrvr), IONOS, OVH…
  void recipientDomain;
  return { group: CUSTOM_GROUP, choice: 'Custom Mail Server' };
}

// ---------- the breakdown ----------
export interface NoticeIn { recipient: string; text: string; senderDomain?: string }
export interface Breakdown {
  notices: number; recipients: number; soft: number; hard: number;
  byClass: Record<BounceClass, number>;
  lists: [string, number][];
  /** Our sending domains in blacklist bounces: named in the notice, or (none named) the domain that sent it. */
  domains: { domain: string; bounces: number; receivers: number; named: boolean }[];
  groups: { group: string; n: number; choices: string[] }[];
  path: 'verification' | 'spam' | 'mixed' | 'none';
  fix: { kind: 'verification' | 'exclude' | 'rest' | 'none'; text: string; group?: string; choices?: string[]; domains?: string[] };
  lines: string[];
}
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));

/**
 * Alex's bounce breakdown from the bounce notices of one campaign. `mx` = recipient domain → its first MX host.
 * Notices newest first; one row per recipient (a hard notice wins over a soft one). Pure.
 */
export function bounceBreakdown(notices: NoticeIn[], ourDomains: string[], mx: Map<string, string>): Breakdown {
  const per = new Map<string, { text: string; soft: boolean; recipient: string; senderDomain: string }>();
  notices.forEach((n, i) => {
    const rcpt = String(n.recipient ?? '').toLowerCase();
    const key = rcpt || `#${i}`;
    const soft = isSoft(n.text);
    const prev = per.get(key);
    if (!prev || (prev.soft && !soft)) per.set(key, { text: n.text, soft, recipient: rcpt, senderDomain: String(n.senderDomain ?? '').toLowerCase() });
  });
  const rows = [...per.values()];
  const hardRows = rows.filter((r) => !r.soft);
  const soft = rows.length - hardRows.length;
  const byClass: Record<BounceClass, number> = { not_found: 0, blacklist: 0, policy: 0 };
  const lists = new Map<string, number>();
  const doms = new Map<string, { bounces: number; receivers: Set<string>; named: boolean }>();
  const groups = new Map<string, { n: number; choices: Set<string> }>();
  for (const r of hardRows) {
    const cls = classOf(r.text);
    byClass[cls]++;
    if (cls !== 'blacklist') continue;
    for (const l of listsOf(r.text)) lists.set(l, (lists.get(l) ?? 0) + 1);
    const rd = r.recipient.split('@')[1] ?? '';
    const named = namedDomains(r.text, ourDomains);
    const blamed = named.length ? named : r.senderDomain ? [r.senderDomain] : [];
    for (const d of blamed) {
      const e = doms.get(d) ?? { bounces: 0, receivers: new Set<string>(), named: false };
      e.bounces++; if (rd) e.receivers.add(rd); e.named = e.named || named.length > 0; doms.set(d, e);
    }
    const sys = mailSystemOf(rd ? mx.get(rd) ?? '' : '', rd);
    const g = groups.get(sys.group) ?? { n: 0, choices: new Set<string>() };
    g.n++; if (sys.choice) g.choices.add(sys.choice); groups.set(sys.group, g);
  }
  const hard = hardRows.length;
  const spam = byClass.blacklist + byClass.policy;
  const path: Breakdown['path'] = !hard ? 'none' : byClass.not_found / hard >= 0.5 ? 'verification' : spam / hard >= 0.5 || spam > byClass.not_found ? 'spam' : 'mixed';
  const groupList = [...groups.entries()].map(([group, g]) => ({ group, n: g.n, choices: [...g.choices].sort() })).sort((a, b) => b.n - a.n);
  const domList = [...doms.entries()].map(([domain, e]) => ({ domain, bounces: e.bounces, receivers: e.receivers.size, named: e.named }))
    .sort((a, b) => Number(b.receivers >= 3) - Number(a.receivers >= 3) || b.receivers - a.receivers || b.bounces - a.bounces || a.domain.localeCompare(b.domain));
  const bl = byClass.blacklist;

  let fix: Breakdown['fix'] = { kind: 'none', text: '' };
  if (path === 'verification') {
    fix = { kind: 'verification', text: `Verification problem: ${pct(byClass.not_found, hard)}% of the hard bounces are addresses that do not exist. Re-verify the leads not yet contacted (MillionVerifier) and drop risky / catch-all ones before going ahead.` };
  } else if (path === 'spam' && bl > 0) {
    const topG = groupList[0];
    const big = !!topG && bl >= 3 && topG.n / bl >= 0.5 && !/^Unknown/.test(topG.group);
    const mainstream = big && ['Google', 'Microsoft 365'].includes(topG.group);
    const restList = domList.map((d) => `${d.domain} (${d.receivers} receiver${d.receivers === 1 ? '' : 's'}${d.named ? '' : ', sent from it, not named'})`).join(', ');
    const rest = `Rest the named domains${restList ? `: ${restList}` : ' (no domain of ours was named; check the sending domains in the Spam Center)'}. Domains blocked by 3+ receivers first.`;
    if (big && !mainstream) {
      const choices = topG.choices.length ? topG.choices : [];
      const how = choices.length
        ? `on the Lead List set ${LIST_EXCLUSION.rule} = ${LIST_EXCLUSION.ruleValue} and tick ${LIST_EXCLUSION.providers}: ${choices.join(' + ')} (${LIST_EXCLUSION.screen})`
        : `${LIST_EXCLUSION.providers} has no choice for ${topG.group}, so remove those leads by hand`;
      fix = { kind: 'exclude', group: topG.group, choices, text: `Exclude ${topG.group} mail servers from the list: ${pct(topG.n, bl)}% of the blacklist bounces (${topG.n} of ${bl}) land there. ${how[0].toUpperCase()}${how.slice(1)}, then remove those leads not yet contacted from this campaign.` };
    } else {
      const note = mainstream ? `${topG.group} takes ${pct(topG.n, bl)}% of the blacklist bounces, but it is most of a normal list, so excluding it would cut most leads. ` : '';
      fix = { kind: 'rest', domains: domList.map((d) => d.domain), text: `${note}${rest}` };
    }
  }

  const lines: string[] = [];
  lines.push(`Bounce breakdown (Alex's method): ${notices.length} notice${notices.length === 1 ? '' : 's'} → ${rows.length} recipient${rows.length === 1 ? '' : 's'}; ${soft} soft (4xx / delay, will retry) left out → ${hard} hard.`);
  if (hard) {
    for (const k of ['not_found', 'blacklist', 'policy'] as BounceClass[]) {
      const tail = k === 'blacklist' && lists.size ? `  lists: ${[...lists.entries()].sort((a, b) => b[1] - a[1]).map(([l, v]) => `${l} ${v}`).join(', ')}` : '';
      lines.push(`  ${pad(CLASS_LABEL[k], 26)}${pad(String(byClass[k]), 4)}(${pct(byClass[k], hard)}%)${tail}`);
    }
  }
  if (domList.length) lines.push(`  Our domains in blacklist bounces: ${domList.slice(0, 8).map((d) => `${d.domain} ${d.bounces} (${d.receivers} receiver${d.receivers === 1 ? '' : 's'}${d.named ? '' : ', not named'})`).join(', ')}${domList.length > 8 ? `, +${domList.length - 8} more` : ''}`);
  if (bl) {
    lines.push(`  Blacklist bounces by receiving mail system (MX):`);
    for (const g of groupList) lines.push(`    ${pad(g.group, 36)}${pad(String(g.n), 4)}(${pct(g.n, bl)}%)`);
  }
  if (fix.text) lines.push(`→ ${fix.text}`);
  return { notices: notices.length, recipients: rows.length, soft, hard, byClass, lists: [...lists.entries()].sort((a, b) => b[1] - a[1]), domains: domList, groups: groupList, path, fix, lines };
}
