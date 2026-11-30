// Alex's bounce breakdown (2026-11-30): soft out, dedupe, not found / blacklist / policy, blacklist bounces by receiving
// mail system, and the fix: exclude a 50%+ group on the Lead List, else rest the named domains.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bounceBreakdown, classOf, isSoft, listsOf, mailSystemOf, namedDomains, CUSTOM_GROUP, LIST_EXCLUSION } from '../src/campaign/bounceBreakdown.js';
import { withBreakdown, mxFor, setMxLookup } from '../src/stages/bounceAgent.js';

// Fixture bounce texts (shapes seen in EmailBison's bounced folder; addresses made up).
const SURBL = (d: string) => `Undelivered Mail Returned to Sender\nThis is the mail system at host mx1.example-host.net.\n<buyer@{R}>: host mail.{R}[1.2.3.4] said: 554 5.7.1 Message rejected: A URL in this email (${d}) is listed on surbl.org (in reply to end of DATA command)\nFrom: Alex <alex@${d}>`;
const SPAMHAUS_DBL = (d: string) => `Delivery has failed to these recipients or groups:\nRemote Server returned '550 5.7.1 Service unavailable; Sender domain ${d} blocked using dbl.spamhaus.org; https://www.spamhaus.org/query/dbl?domain=${d}'`;
const SPAMHAUS_IP = `Remote Server returned '554 5.7.1 Service unavailable; Client host [203.0.113.9] blocked using zen.spamhaus.org; https://www.spamhaus.org/query/ip/203.0.113.9'`;
const GMAIL_DELAY = `Delivery Status Notification (Delay)\n** Delivery incomplete **\nThere was a temporary problem delivering your message to buyer@acme.com. Gmail will retry for 46 more hours. You'll be notified if the delivery fails permanently.\nThe response was:\n421 4.7.0 [203.0.113.9] Our system has detected an unusual rate of unsolicited mail. Try again later.`;
const NOT_FOUND = `Address not found\nYour message wasn't delivered to nobody@acme.com because the address couldn't be found, or is unable to receive mail.\nThe response from the remote server was:\n550 5.1.1 The email account that you tried to reach does not exist.`;
const MIMECAST = `Undeliverable: Quick question\nRemote Server returned '550 Administrative prohibition - envelope blocked - https://community.mimecast.com/docs/DOC-1369#550 [abc123.us123]'`;

test('soft bounces: Gmail Delay and 4xx are soft; a 5xx is hard even with retry words', () => {
  assert.equal(isSoft(GMAIL_DELAY), true);
  assert.equal(isSoft('451 4.7.1 Greylisted, please try again later'), true);
  assert.equal(isSoft(NOT_FOUND), false);
  assert.equal(isSoft(SURBL('dulcy-mail.com')), false);
  assert.equal(isSoft('Delivery Status Notification (Delay) — no code given'), true);
});

test('classes, named lists and our named domains', () => {
  assert.equal(classOf(NOT_FOUND), 'not_found');
  assert.equal(classOf(SURBL('dulcy-mail.com')), 'blacklist');
  assert.equal(classOf(SPAMHAUS_DBL('getdulcy.co')), 'blacklist');
  assert.equal(classOf(SPAMHAUS_IP), 'blacklist');
  assert.equal(classOf(MIMECAST), 'policy');
  assert.equal(classOf('5.7.1 Unfortunately, messages from [1.2.3.4] weren\'t sent. Part of their network is on our block list (S3150)'), 'blacklist');
  assert.deepEqual(listsOf(SURBL('dulcy-mail.com')), ['SURBL']);
  assert.deepEqual(listsOf(SPAMHAUS_DBL('getdulcy.co')), ['Spamhaus DBL']);
  assert.deepEqual(listsOf(SPAMHAUS_IP), ['Spamhaus ZEN/SBL/XBL']);
  assert.deepEqual(listsOf('550 5.7.1 rejected: poor sender reputation'), ['Reputation (no list named)']);
  const ours = ['dulcy-mail.com', 'getdulcy.co', 'other.com'];
  assert.deepEqual(namedDomains(SURBL('dulcy-mail.com'), ours), ['dulcy-mail.com'], 'the From line (alex@dulcy-mail.com) does not count on its own');
  assert.deepEqual(namedDomains(SPAMHAUS_DBL('getdulcy.co'), ours), ['getdulcy.co']);
  assert.deepEqual(namedDomains('Blocked: listed on spamhaus. From alex@other.com', ours), [], 'an address is not a named domain');
  assert.deepEqual(namedDomains(SURBL('dulcy-mail.com.evil.net'), ours), [], 'a longer domain is not ours');
});

test('receiving mail system from MX: Google, Microsoft, SEGs, and custom / small hosts', () => {
  assert.deepEqual(mailSystemOf('aspmx.l.google.com'), { group: 'Google', choice: 'Google' });
  assert.deepEqual(mailSystemOf('acme-com.mail.protection.outlook.com'), { group: 'Microsoft 365', choice: 'Outlook' });
  assert.deepEqual(mailSystemOf('us-smtp-inbound-1.mimecast.com'), { group: 'Mimecast', choice: 'Mimecast' });
  assert.deepEqual(mailSystemOf('mx0a-00123.pphosted.com'), { group: 'Proofpoint', choice: 'Proofpoint' });
  assert.equal(mailSystemOf('acme.iphmx.com').group, 'Cisco Secure Email');
  assert.equal(mailSystemOf('d123.mx.sophos.com').group, 'Sophos');
  for (const mx of ['mail.acme-plumbing.com', 'mx.spamexperts.com', 'mx1.antispamcloud.com', 'mx1.mtaroutes.com', 'inbound.siteprotect.com', 'smtp.secureserver.net', 'mx1.emailsrvr.com'])
    assert.deepEqual(mailSystemOf(mx, 'acme-plumbing.com'), { group: CUSTOM_GROUP, choice: 'Custom Mail Server' }, mx);
  assert.deepEqual(mailSystemOf('mx.stackcp.com'), { group: CUSTOM_GROUP, choice: 'StackCP' });
  assert.equal(mailSystemOf('').group, 'Unknown (no MX found)');
});

const mxMap = (m: Record<string, string>) => new Map(Object.entries(m));

test('blacklist majority on custom servers → exclude them on the Lead List (SEG Rule / SEG Providers); soft and duplicates left out', () => {
  const notices = [
    ...Array.from({ length: 6 }, (_, i) => ({ recipient: `a${i}@small${i}.com`, text: SURBL('dulcy-mail.com'), senderDomain: 'dulcy-mail.com' })),
    { recipient: 'a0@small0.com', text: SURBL('dulcy-mail.com'), senderDomain: 'dulcy-mail.com' }, // same recipient again
    ...Array.from({ length: 2 }, (_, i) => ({ recipient: `g${i}@gco${i}.com`, text: SPAMHAUS_DBL('getdulcy.co'), senderDomain: 'getdulcy.co' })),
    ...Array.from({ length: 3 }, (_, i) => ({ recipient: `d${i}@delay${i}.com`, text: GMAIL_DELAY, senderDomain: 'getdulcy.co' })),
    { recipient: 'n@acme.com', text: NOT_FOUND, senderDomain: 'getdulcy.co' },
    { recipient: 'm@bigco.com', text: MIMECAST, senderDomain: 'getdulcy.co' },
  ];
  const mx = mxMap({ ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`small${i}.com`, `mail.small${i}.com`])), 'gco0.com': 'aspmx.l.google.com', 'gco1.com': 'aspmx.l.google.com', 'bigco.com': 'eu-smtp-inbound-1.mimecast.com' });
  const bd = bounceBreakdown(notices, ['dulcy-mail.com', 'getdulcy.co'], mx);
  assert.deepEqual([bd.notices, bd.recipients, bd.soft, bd.hard], [14, 13, 3, 10]);
  assert.deepEqual(bd.byClass, { not_found: 1, blacklist: 8, policy: 1 });
  assert.deepEqual(bd.lists, [['SURBL', 6], ['Spamhaus DBL', 2]]);
  assert.equal(bd.path, 'spam');
  assert.deepEqual(bd.groups.map((g) => [g.group, g.n]), [[CUSTOM_GROUP, 6], ['Google', 2]]);
  assert.equal(bd.fix.kind, 'exclude');
  assert.equal(bd.fix.group, CUSTOM_GROUP);
  assert.deepEqual(bd.fix.choices, ['Custom Mail Server']);
  assert.match(bd.fix.text, /75% of the blacklist bounces \(6 of 8\)/);
  assert.match(bd.fix.text, new RegExp(`${LIST_EXCLUSION.rule} = Exclude Selected and tick SEG Providers: Custom Mail Server`));
  assert.deepEqual(bd.domains.map((d) => [d.domain, d.bounces, d.receivers, d.named]), [['dulcy-mail.com', 6, 6, true], ['getdulcy.co', 2, 2, true]]);
  const block = bd.lines.join('\n');
  assert.match(block, /14 notices → 13 recipients; 3 soft \(4xx \/ delay, will retry\) left out → 10 hard/);
  assert.match(block, /Blacklist \/ reputation\s+8\s+\(80%\)\s+lists: SURBL 6, Spamhaus DBL 2/);
  assert.match(block, /Custom \/ self-hosted or small host\s+6\s+\(75%\)/);
});

test('no 50% group → rest the named domains, the ones blocked by 3+ receivers first; Google majority is not "exclude Google"', () => {
  const n = (r: string, d: string, text = SPAMHAUS_DBL(d)) => ({ recipient: r, text, senderDomain: d });
  const notices = [
    n('a@x1.com', 'two.com'), n('b@x2.com', 'two.com'),
    n('c@y1.com', 'three.com'), n('d@y2.com', 'three.com'), n('e@y3.com', 'three.com'),
    n('f@z1.com', 'sent.com', '550 5.7.1 rejected: poor sender reputation'),
  ];
  const mx = mxMap({ 'x1.com': 'aspmx.l.google.com', 'x2.com': 'x.mail.protection.outlook.com', 'y1.com': 'mail.y1.com', 'y2.com': 'mx0a.pphosted.com', 'y3.com': 'x.mail.protection.outlook.com', 'z1.com': 'us-smtp-inbound-1.mimecast.com' });
  const bd = bounceBreakdown(notices, ['two.com', 'three.com', 'sent.com'], mx);
  assert.equal(bd.fix.kind, 'rest');
  assert.deepEqual(bd.fix.domains, ['three.com', 'two.com', 'sent.com']);
  assert.match(bd.fix.text, /^Rest the named domains: three\.com \(3 receivers\), two\.com \(2 receivers\), sent\.com \(1 receiver, sent from it, not named\)/);
  // Google with 50%+ of the blacklist bounces: rest the domains (Google is most of a normal list).
  const g = bounceBreakdown([n('a@g1.com', 'two.com'), n('b@g2.com', 'two.com'), n('c@g3.com', 'two.com'), n('d@m1.com', 'two.com')], ['two.com'],
    mxMap({ 'g1.com': 'aspmx.l.google.com', 'g2.com': 'aspmx.l.google.com', 'g3.com': 'alt1.aspmx.l.google.com', 'm1.com': 'mail.m1.com' }));
  assert.equal(g.fix.kind, 'rest');
  assert.match(g.fix.text, /^Google takes 75% of the blacklist bounces, but it is most of a normal list/);
});

test('mostly 5.1.1 → verification; only soft bounces → no fix', () => {
  const bd = bounceBreakdown([
    ...Array.from({ length: 4 }, (_, i) => ({ recipient: `n${i}@acme${i}.com`, text: NOT_FOUND })),
    { recipient: 's@b.com', text: SURBL('dulcy-mail.com') },
  ], ['dulcy-mail.com'], new Map());
  assert.equal(bd.path, 'verification');
  assert.equal(bd.fix.kind, 'verification');
  assert.match(bd.fix.text, /80% of the hard bounces are addresses that do not exist/);
  const soft = bounceBreakdown([{ recipient: 'a@b.com', text: GMAIL_DELAY }], [], new Map());
  assert.deepEqual([soft.soft, soft.hard, soft.fix.kind], [1, 0, 'none']);
});

test('the card: blacklist breakdown sets the fix and headline; an account fix keeps its own; the block is on the facts', () => {
  const bd = bounceBreakdown(Array.from({ length: 4 }, (_, i) => ({ recipient: `a${i}@s${i}.com`, text: SURBL('dulcy-mail.com'), senderDomain: 'dulcy-mail.com' })), ['dulcy-mail.com'],
    mxMap(Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`s${i}.com`, 'mx1.antispamcloud.com']))));
  const d = { cause: 'domain', headline: 'Spam problem: our sending domains (blacklist / reputation)', facts: ['Bounce 5%'], fix: 'Keep it paused. Check the domains.' };
  const out = withBreakdown(d, bd, true);
  assert.equal(out.headline, `Spam problem: blacklist, 100% of those bounces on ${CUSTOM_GROUP}`);
  assert.match(out.fix, /^Keep it paused\. Exclude Custom \/ self-hosted or small host mail servers from the list/);
  assert.match(out.fix, /More from the diagnosis: Keep it paused\. Check the domains\./);
  assert.match(out.facts[0], /^Bounce breakdown \(Alex's method\)/);
  assert.equal(out.facts.at(-1), 'Bounce 5%');
  const acct = withBreakdown({ ...d, cause: 'account', fix: 'Remove inbox 13' }, bd, true);
  assert.equal(acct.fix, 'Remove inbox 13');
  assert.match(acct.facts[0], /^Bounce breakdown/);
});

test('MX lookups are cached and a failed lookup is ""', async () => {
  let calls = 0;
  setMxLookup(async (d) => { calls++; if (d === 'bad.com') throw new Error('timeout'); return `mx.${d}`; });
  const a = await mxFor(['a.com', 'A.com', 'bad.com', '']);
  assert.deepEqual([...a.entries()].sort(), [['a.com', 'mx.a.com'], ['bad.com', '']]);
  await mxFor(['a.com', 'bad.com']);
  assert.equal(calls, 2, 'second run served from the cache');
});
