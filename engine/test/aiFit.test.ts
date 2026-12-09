// AI fit check (Alex 2026-12-09): prompt, answer parsing, batching, cache key, hard facts + AI, and the run with a
// fake AI and a fake answer store (no database, no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aiFitCompanies, batches, briefHash, checkCompaniesWithAi, companyLine, fitBatchPrompt, fitStatsLine, NOT_CHECKED, parseFitAnswer, pool, shortReason } from '../src/leadlist/aiFit.js';
import { onboardingForFit } from '../src/agents/onboardingKnowledge.js';
import { PermanentError, RetryableError } from '../src/errors.js';
import { fitPreview, previewReport } from '../src/leadlist/fitPreview.js';
import { fitWithAi, hardFactReasons, type Company } from '../src/leadlist/fit.js';
import { qualityOf } from '../src/leadlist/filterTune.js';

const brief = { clientContext: 'Human Marketing: CRO and ads for Shopify DTC brands.', thesis: 'US DTC brands $5M-$30M; free AI search scorecard.', targeting: 'US Shopify DTC brands' };
const co = (domain: string, over: Partial<Company> = {}): Company => ({ domain, name: domain.split('.')[0], description: `${domain} sells things`, industry_groups: ['Retail'], keywords: ['skincare', 'serum'], employees: 40, country: 'US', ...over });

test('the cache key changes with the client or thesis, not with spacing', () => {
  assert.equal(briefHash(brief), briefHash({ ...brief, thesis: `  ${brief.thesis}  ` }));
  assert.notEqual(briefHash(brief), briefHash({ ...brief, thesis: 'US roofers' }));
  assert.notEqual(briefHash(brief), briefHash({ ...brief, clientContext: 'Another client' }));
});

test('one company line carries all the data we have, trimmed', () => {
  const line = companyLine(co('https://www.glowco.com/', { name: 'Glow Co', description: 'x'.repeat(900), address: '1 Main St, Austin TX' }));
  assert.match(line, /^domain: glowco\.com \| name: Glow Co \| description: x+…/);
  assert.match(line, /industries: Retail/);
  assert.match(line, /keywords: skincare, serum/);
  assert.match(line, /employees: 40 \| country: US \| address: 1 Main St/);
  assert.ok(line.length < 1000);
  // The homepage text DiscoLike holds: 800 characters, pipes kept out of the line format.
  const withText = companyLine(co('glowco.com'), `Clean skincare | shop serums ${'y'.repeat(2000)}`);
  assert.match(withText, /\| homepage: Clean skincare \/ shop serums y+…$/);
  assert.equal(withText.split('homepage: ')[1].length, 800);
});

test('a reason is 8 words or fewer', () => {
  assert.equal(shortReason('a skincare brand that sells serums online direct to consumers'), 'a skincare brand that sells serums online direct');
  assert.equal(parseFitAnswer({ results: [{ domain: 'a.com', tier: 'cut', reason: 'one two three four five six seven eight nine ten' }] }, ['a.com']).get('a.com')?.reason, 'one two three four five six seven eight');
});

test('the prompt gives the client, the thesis and one numbered line per company', () => {
  const p = fitBatchPrompt(brief, [co('a.com'), co('b.com')]);
  assert.match(p, /CLIENT \(what they sell, who they sell to, the offer, the ideal customer\): Human Marketing/);
  assert.match(p, /CAMPAIGN THESIS .*free AI search scorecard/);
  assert.match(p, /COMPANIES \(2\):\n1\. domain: a\.com.*\n2\. domain: b\.com/);
});

test('answers: tiers mapped, reasons kept; missing / unknown / foreign domains = Tier 2 not checked', () => {
  const m = parseFitAnswer({ results: [
    { domain: 'A.com', tier: '1', reason: 'skincare DTC brand' },
    { domain: 'b.com', tier: 'cut', reason: 'coin minter, not a consumer brand' },
    { domain: 'c.com', tier: 'maybe', reason: '?' },
    { domain: 'zzz.com', tier: '1', reason: 'not asked' },
    { domain: 'a.com', tier: 'cut', reason: 'duplicate ignored' },
  ] }, ['a.com', 'b.com', 'c.com', 'd.com']);
  assert.deepEqual(m.get('a.com'), { tier: 'Tier 1', reason: 'skincare DTC brand', checked: true });
  assert.equal(m.get('b.com')?.tier, 'Cut');
  assert.deepEqual(m.get('c.com'), { tier: 'Tier 2', reason: NOT_CHECKED, checked: false });
  assert.deepEqual(m.get('d.com'), { tier: 'Tier 2', reason: NOT_CHECKED, checked: false });
  assert.equal(m.has('zzz.com'), false);
  assert.equal(parseFitAnswer('garbled', ['x.com']).get('x.com')?.checked, false);
  assert.equal(parseFitAnswer({ results: [{ domain: 'y.com', tier: 'Tier 2', reason: '' }] }, ['y.com']).get('y.com')?.tier, 'Tier 2');
});

test('batches and the bounded pool keep order', async () => {
  assert.deepEqual(batches([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  let running = 0; let most = 0;
  const out = await pool([1, 2, 3, 4, 5, 6], 2, async (x) => { running++; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 5)); running--; return x * 10; });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.equal(most, 2);
});

test('hard facts cut first; then the AI decides; an AI problem never cuts', () => {
  const K = { employeeMax: 100, countries: ['us'], excludedDomains: ['client.com'] };
  assert.match(fitWithAi(co('client.com'), K, { tier: 'Tier 1', reason: 'x', checked: true }).reasons[0], /client exclusion list/);
  assert.match(fitWithAi(co('big.com', { employees: 500 }), K, undefined).reasons[0], /500 employees, above 100/);
  assert.equal(fitWithAi(co('a.com'), K, { tier: 'Tier 1', reason: 'clear DTC brand', checked: true }).decision, 'fit');
  const cut = fitWithAi(co('b.com'), K, { tier: 'Cut', reason: 'philanthropy adviser', checked: true });
  assert.deepEqual([cut.decision, cut.reasons], ['drop', ['AI: philanthropy adviser']]);
  const unk = fitWithAi(co('c.com'), K, undefined);
  assert.deepEqual([unk.decision, unk.signals], ['maybe', [NOT_CHECKED]]);
  // No word lists: a company that never says the campaign's words is not cut by code.
  assert.deepEqual(hardFactReasons(co('d.com', { description: 'Handmade candles', keywords: [] }), { ...K, excludeKeywords: ['candles'], includeKeywords: ['shopify'] }), []);
});

/** A fake job context: answers kept in memory, paid() just runs the call. */
function fakeCtx(store = new Map<string, { tier: string; reason: string }>(), over: Record<string, unknown> = {}, texts = new Map<string, string>()) {
  const db = {
    async query(sql: string, v: any[] = []) {
      if (sql.startsWith('SELECT domain, text FROM lead_company_text')) return { rows: (v[0] as string[]).filter((d) => texts.has(d)).map((d) => ({ domain: d, text: texts.get(d) })) };
      if (sql.startsWith('INSERT INTO lead_company_text')) { (v[0] as string[]).forEach((d, i) => texts.set(d, v[1][i])); return { rows: [] }; }
      if (sql.startsWith('SELECT domain, tier, reason FROM lead_company_fit')) return { rows: (v[1] as string[]).filter((d) => store.has(`${v[0]}|${d}`)).map((d) => ({ domain: d, ...store.get(`${v[0]}|${d}`)! })) };
      if (sql.startsWith('INSERT INTO lead_company_fit')) { (v[2] as string[]).forEach((d, i) => store.set(`${v[0]}|${d}`, { tier: v[3][i], reason: v[4][i] })); return { rows: [] }; }
      throw new Error(`unexpected SQL ${sql}`);
    },
  };
  return { cfg: { fitBatch: 2, fitParallel: 2, fitTextParallel: 2, fitTextBudgetS: 60 }, dryRun: false, db, paid: (c: any) => c.run(), log: async () => {}, ...over } as any;
}

test('every company is asked once; a re-run or a grown list only asks the new ones', async () => {
  const store = new Map();
  const asked: string[][] = [];
  const asker = { model: 'claude-haiku-5-5', ask: async (user: string, onUsage: (u: any) => void) => {
    const ds = [...user.matchAll(/domain: ([^ |]+)/g)].map((m) => m[1]);
    asked.push(ds); onUsage({ input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 });
    return { results: ds.map((d) => ({ domain: d, tier: d.startsWith('cut') ? 'cut' : '1', reason: 'r' })) };
  } };
  const first = await aiFitCompanies(fakeCtx(store), brief, [co('a.com'), co('b.com'), co('cut.com')], { asker });
  assert.equal(asked.length, 2); // 3 companies, 2 per call
  assert.equal(first.fits.get('cut.com')?.tier, 'Cut');
  assert.equal(first.stats.asked, 3);
  assert.ok(first.stats.estCostUsd > 0);
  asked.length = 0;
  const grown = await aiFitCompanies(fakeCtx(store), brief, [co('a.com'), co('b.com'), co('cut.com'), co('new.com')], { asker });
  assert.deepEqual(asked, [['new.com']]);
  assert.deepEqual([grown.stats.fromCache, grown.stats.asked], [3, 1]);
  assert.match(fitStatsLine(grown.stats), /4 companies \(3 already checked, 1 asked in 1 calls\)/);
  asked.length = 0;
  await aiFitCompanies(fakeCtx(store), { ...brief, thesis: 'new thesis' }, [co('a.com')], { asker });
  assert.deepEqual(asked, [['a.com']]); // a new brief checks again
});

test('a failing AI keeps every company as Tier 2 "not checked" and says so', async () => {
  const asker = { model: 'claude-haiku-5-5', ask: async () => { throw new Error('overloaded'); } };
  const ctx = fakeCtx();
  const realTimeout = global.setTimeout;
  (global as any).setTimeout = (fn: () => void) => realTimeout(fn, 0);
  try {
    const r = await checkCompaniesWithAi(ctx, brief, [co('a.com'), co('b.com', { country: 'CA' })], { countries: ['us'] }, { asker });
    assert.deepEqual(r.results.map((x) => x.decision), ['maybe', 'drop']);
    assert.equal(r.stats.notChecked, 2);
    assert.equal(r.stats.failedCalls, 1);
    assert.match(fitStatsLine(r.stats), /2 not checked \(AI unavailable\): kept as Tier 2/);
  } finally { (global as any).setTimeout = realTimeout; }
  // No AI at all (no key): nothing asked, nothing cut.
  const none = await aiFitCompanies(fakeCtx(), brief, [co('a.com')], { asker: null });
  assert.equal(none.fits.get('a.com')?.checked, false);
  // Dry run: nothing asked.
  let calls = 0;
  await aiFitCompanies(fakeCtx(new Map(), { dryRun: true }), brief, [co('a.com')], { asker: { model: 'm', ask: async () => { calls++; return {}; } } });
  assert.equal(calls, 0);
});

test('the tune sample quality reads the AI results', () => {
  const q = qualityOf([{ domain: 'a', decision: 'fit', reasons: [], signals: [] }, { domain: 'b', decision: 'maybe', reasons: [], signals: [] }, { domain: 'c', decision: 'drop', reasons: [], signals: [] }, { domain: 'd', decision: 'drop', reasons: [], signals: [] }]);
  assert.deepEqual(q, { n: 4, usable: 0.5, tier1: 0.25 });
});

test('homepage text: fetched once per domain (kept, "" when none), put in the prompt; a failing fetch never blocks', async () => {
  const texts = new Map<string, string>();
  const fetched: string[] = [];
  const fetcher = async (d: string) => {
    fetched.push(d);
    if (d === 'none.com') throw new PermanentError('DiscoLike refused the request: HTTP 404');
    if (d === 'down.com') throw new RetryableError('DiscoLike: HTTP 503');
    return `Welcome to ${d}: clean skincare for sensitive skin`;
  };
  const prompts: string[] = [];
  const asker = { model: 'claude-haiku-5-5', ask: async (user: string) => { prompts.push(user); const ds = [...user.matchAll(/domain: ([^ |]+)/g)].map((m) => m[1]); return { results: ds.map((d) => ({ domain: d, tier: '2', reason: 'r' })) }; } };
  const realTimeout = global.setTimeout;
  (global as any).setTimeout = (fn: () => void) => realTimeout(fn, 0);
  try {
    const r = await aiFitCompanies(fakeCtx(new Map(), {}, texts), brief, [co('a.com'), co('none.com'), co('down.com')], { asker, texts: fetcher });
    assert.match(prompts.join('\n'), /domain: a\.com .*\| homepage: Welcome to a\.com: clean skincare/);
    assert.doesNotMatch(prompts.join('\n'), /domain: none\.com[^\n]*homepage/);
    assert.equal(r.stats.asked, 3, 'every company still checked');
    assert.equal(r.stats.textFound, 1);
    assert.equal(r.stats.textCalls, 1 + 1 + 3, 'a.com once, none.com once (404 = none), down.com 3 tries');
    assert.match(fitStatsLine(r.stats), /homepage text for 1 \(5 DiscoLike calls, \d+s\)/);
    assert.deepEqual([texts.has('a.com'), texts.get('none.com'), texts.has('down.com')], [true, '', false], 'kept: found and none; a failure is tried again next time');
  } finally { (global as any).setTimeout = realTimeout; }
  // A new brief re-checks the companies but never pulls their text again.
  fetched.length = 0;
  await aiFitCompanies(fakeCtx(new Map(), {}, texts), { ...brief, thesis: 'another' }, [co('a.com'), co('none.com')], { asker, texts: fetcher });
  assert.deepEqual(fetched, []);
  // Switched off / no key: no text, the check still runs.
  const off = await aiFitCompanies(fakeCtx(), brief, [co('b.com')], { asker, texts: null });
  assert.deepEqual([off.stats.asked, off.stats.textCalls], [1, 0]);
});

test('homepage text is a second look: only for companies the first pass would cut or that have almost no description', async () => {
  const long = 'A family-run online shop selling clean skincare serums and moisturisers for sensitive skin across the US.';
  const fetched: string[] = [];
  const fetcher = async (d: string) => { fetched.push(d); return `Welcome to ${d}: we sell skincare serums`; };
  const asker = { model: 'claude-haiku-5-5', ask: async (user: string) => {
    const ds = [...user.matchAll(/domain: ([^ |]+)/g)].map((m) => m[1]);
    // First pass (no homepage text) cuts cut.com; with its homepage text it is a fit.
    return { results: ds.map((d) => ({ domain: d, tier: d === 'cut.com' && !/homepage: Welcome to cut\.com/.test(user) ? 'cut' : '1', reason: 'r' })) };
  } };
  const r = await aiFitCompanies(fakeCtx(), brief, [co('keep.com', { description: long }), co('cut.com', { description: long }), co('thin.com', { description: '' })], { asker, texts: fetcher });
  assert.deepEqual(fetched.sort(), ['cut.com', 'thin.com'], 'a kept company with a real description needs no text');
  assert.equal(r.fits.get('cut.com')?.tier, 'Tier 1', 'the second look (with homepage text) wins');
  assert.equal(r.fits.get('keep.com')?.tier, 'Tier 1');
});

test('the client context comes from the onboarding form: what they sell, who for, the offer (trimmed)', () => {
  const f = {
    fld1AjmO7gSRAZTnw: 'CRO and paid ads for Shopify DTC brands',
    fldBdGrbpf3ukfG8F: 'Step 1 audit, step 2 build (left out)',
    fldi996B3unyxPEhw: 'Ad costs up, conversion flat',
    fldt14pabzQ15V55U: 'US DTC brands doing $5M-$30M a year',
    fld75VfkhG2sJLtj2: ['Retail', 'Consumer goods'],
    fldje1pp7U1qllFd1: 'Senior team, no juniors ' + 'z'.repeat(600),
    fldwswWg39Y34CcnG: 'Money back (left out)',
    fldw2xB6XiZLowwHI: 'Case study (proof is left out)',
  };
  const t = onboardingForFit(f);
  assert.match(t, /^What the company sells: What EXACTLY do you sell\? CRO and paid ads for Shopify DTC brands/);
  assert.match(t, /Who it is for: Who EXACTLY is your Target Market\? US DTC brands doing \$5M-\$30M a year Industry of your ideal clients: Retail, Consumer goods/);
  assert.match(t, /Offer and differentiation: Why do clients choose you instead of competitors\? Senior team, no juniors z+…/);
  assert.doesNotMatch(t, /left out|Case study/);
  assert.ok(onboardingForFit(f, 200).length <= 200);
  assert.equal(onboardingForFit(null), '');
});

test('fit preview: saved tiers vs the AI, sample cuts with reasons, and it writes nothing to the list', async () => {
  const saved = [
    { domain: 'brand.com', tier: 'Tier 2', data: { name: 'Brand', description: 'skincare brand' } },
    { domain: 'minter.com', tier: 'Tier 1', data: { name: 'Minter', description: 'coin minter' } },
    { domain: 'gone.com', tier: 'Cut', data: { name: 'Gone', description: 'skincare' } },
  ];
  const writes: string[] = [];
  const store = new Map();
  const base = fakeCtx(store);
  const db = {
    async query(sql: string, v: any[] = []) {
      if (sql.startsWith('SELECT count(*)')) return { rows: [{ n: 3 }] };
      if (sql.startsWith('SELECT domain, tier, data FROM lead_companies')) { assert.deepEqual(v, ['recAAAAAAAAAAAAAA', 2]); return { rows: saved.slice(0, 2) }; }
      if (sql.startsWith('SELECT profile')) return { rows: [] };
      if (/^\s*(UPDATE|DELETE)|INTO lead_companies|lead_list_sheets/.test(sql)) writes.push(sql);
      return base.db.query(sql, v);
    },
  };
  const asker = { model: 'claude-haiku-5-5', ask: async (user: string, onUsage: (u: any) => void) => {
    onUsage({ input: 2000, output: 200, cacheRead: 0, cacheWrite: 0 });
    return { results: [{ domain: 'brand.com', tier: '1', reason: 'DTC skincare brand' }, { domain: 'minter.com', tier: 'cut', reason: 'coin minter, not a consumer brand' }] };
  } };
  const { setFitAskerForTests } = await import('../src/leadlist/aiFit.js');
  setFitAskerForTests(asker);
  try {
    const r = await fitPreview({ ...base, db } as any, 'recAAAAAAAAAAAAAA', { ...brief, excludedDomains: [] }, 2);
    assert.deepEqual([r.checked, r.total], [2, 3]);
    assert.deepEqual(r.after, { 'Tier 1': 1, Cut: 1 });
    assert.deepEqual(r.moves, { 'Tier 2 → Tier 1': 1, 'Tier 1 → Cut': 1 });
    assert.deepEqual(r.cuts, [{ domain: 'minter.com', name: 'Minter', reason: 'AI: coin minter, not a consumer brand' }]);
    assert.deepEqual(writes, [], 'nothing written to tiers or sheets');
    const text = previewReport(r, 'recAAAAAAAAAAAAAA');
    assert.match(text, /2 of 3 saved companies checked \(nothing written/);
    assert.match(text, /New \(AI\): +Tier 1 1 · Tier 2 0 · Cut 1/);
    assert.match(text, /Changes: Tier 2 → Tier 1: 1 · Tier 1 → Cut: 1/);
    assert.match(text, /AI: 1 calls \(claude-haiku-5-5\), 2,000 tokens in \/ 200 out, est\. \$0\.\d{4}/);
    assert.match(text, /- minter\.com \(Minter\): AI: coin minter/);
  } finally { setFitAskerForTests(undefined); }
});
