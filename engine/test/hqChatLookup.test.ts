// HQ chat look-up tools (Alex 2026-11-30: "which campaign is 607?" must never fail again): airtable_lookup over the
// main base's tables by NAME (the repo's schema snapshot), the secret-field denylist, owner/member rules, and the
// EmailBison read tools against a fake EmailBison. Fake data only; no live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SECRET_FIELD, LOOKUP_TABLES, ENGINE_TABLES, airtableLookup, equalsFormula, searchFormula, isSecretField, normalizeSchema, _resetLookupSchema, type SchemaTable,
} from '../src/hq/chatLookup.js';
import { bisonCampaign, bisonFind, _setChatBisonFetch } from '../src/hq/chatBison.js';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { upsertUser } from '../src/hq/auth.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SNAPSHOT = normalizeSchema(JSON.parse(fs.readFileSync(path.join(REPO, 'airtable/schema/dulcy-base.schema.json'), 'utf8')).tables);
const owner = { owner: true }, member = { owner: false };

// ---------- A fake Airtable that evaluates the formulas the lookup writes ----------
type Rows = Record<string, Record<string, Record<string, unknown>>>;
let rows: Rows = {};
let lists: { table: string; formula: string; fields: string[]; max: number; sort?: unknown }[] = [];

/** Airtable formula → JS, for the shapes the lookup writes ({F}, &, =, AND/OR/NOT/FIND/LOWER/TRIM/RECORD_ID). */
function evalFormula(formula: string, table: string, id: string, row: Record<string, unknown>): boolean {
  if (!formula) return true;
  const t: SchemaTable | undefined = SNAPSHOT.find((x) => x.id === table) ?? EXTRA.find((x) => x.id === table);
  const valueOf = (name: string) => {
    const f = t?.fields.find((x) => x.name === name);
    const v = f ? row[f.id] : row[name];
    return Array.isArray(v) ? v.join(', ') : v ?? '';
  };
  let js = ''; let i = 0;
  while (i < formula.length) {
    const c = formula[i];
    if (c === "'") { let j = i + 1; let str = ''; while (formula[j] !== "'") { if (formula[j] === '\\') { str += formula[j + 1]; j += 2; } else str += formula[j++]; } js += JSON.stringify(str); i = j + 1; continue; }
    if (c === '{') { const j = formula.indexOf('}', i); js += `V(${JSON.stringify(formula.slice(i + 1, j))})`; i = j + 1; continue; }
    if (c === '&') { js += '+'; i++; continue; }
    if (c === '=' && formula[i - 1] !== '!' && formula[i - 1] !== '<' && formula[i - 1] !== '>') { js += '=='; i++; continue; }
    js += c; i++;
  }
  const fn = new Function('V', 'AND', 'OR', 'NOT', 'FIND', 'LOWER', 'TRIM', 'RECORD_ID', `return (${js});`);
  return Boolean(fn(valueOf, (...a: unknown[]) => a.every(Boolean), (...a: unknown[]) => a.some(Boolean), (a: unknown) => !a,
    (s: string, h: string) => String(h).indexOf(String(s)) + 1, (s: unknown) => String(s).toLowerCase(), (s: unknown) => String(s).trim(), () => id));
}
const EXTRA: SchemaTable[] = ENGINE_TABLES;
const fakeAt = {
  async list(table: string, formula: string, fields: string[], max = 100, opts: { sortField?: string } = {}) {
    lists.push({ table, formula, fields, max, sort: opts.sortField });
    return Object.entries(rows[table] ?? {}).filter(([id, r]) => evalFormula(formula, table, id, r)).slice(0, max)
      .map(([id, r]) => ({ id, fields: Object.fromEntries(Object.entries(r).filter(([k]) => fields.includes(k))) }));
  },
};

// Field IDs from the snapshot, by table and name.
const F = (table: string, name: string) => {
  const t = SNAPSHOT.find((x) => x.name === table)!; const f = t.fields.find((x) => x.name === name);
  if (!f) throw new Error(`no ${table}.${name} in the snapshot`);
  return f.id;
};
const CAMPAIGNS = 'tblAVAA6uBPaMj28P', WS = 'tblcjRBGJEWh5KgOt', LISTS = 'tblVOg9BkPOMmnitt', ACCOUNTS = 'tblMSOBJ0wMgxSg4l', DOMAINS = 'tblJHdcoT1x3vh3DN', DECISIONS = 'tbldkqPZFBxeEVqg3';
const TWM = 'recWS000000000001', ACME = 'recWS000000000002';

function world(): Rows {
  return {
    [WS]: {
      [TWM]: { [F('Workspace IDs', 'Name')]: 'Twenty West Media (Internal)', [F('Workspace IDs', 'ID')]: 12, [F('Workspace IDs', 'Status')]: 'Active', [F('Workspace IDs', 'EmailBison API')]: 'SECRET-BISON-KEY-123', [F('Workspace IDs', 'Logins')]: 'gmail: alex / hunter2', [F('Workspace IDs', 'Xero Contact ID')]: 'xero-abc', [F('Workspace IDs', 'Total Investment')]: 9000 },
      [ACME]: { [F('Workspace IDs', 'Name')]: 'Acme Roofing', [F('Workspace IDs', 'ID')]: 7, [F('Workspace IDs', 'Status')]: 'Active' },
    },
    [CAMPAIGNS]: {
      recCA000000000607: { [F('Campaigns', 'Name')]: '[Twenty West Media (Internal)] Smaller-Scale Beauty Product Brands - Generic Emails', [F('Campaigns', 'ID')]: 607, [F('Campaigns', 'Campaign Status')]: 'Paused', [F('Campaigns', 'Client')]: [TWM], [F('Campaigns', 'Emails Sent')]: 5272, [F('Campaigns', 'EmailBison API (from Client)')]: ['SECRET-BISON-KEY-123'] },
      recCA000000000609: { [F('Campaigns', 'Name')]: '[Twenty West Media (Internal)] Food & Beverage - Generic Emails', [F('Campaigns', 'ID')]: 609, [F('Campaigns', 'Campaign Status')]: 'Active', [F('Campaigns', 'Client')]: [TWM] },
      recCA000000000700: { [F('Campaigns', 'Name')]: '[Acme] Roofers TX', [F('Campaigns', 'ID')]: 700, [F('Campaigns', 'Campaign Status')]: 'Active', [F('Campaigns', 'Client')]: [ACME] },
    },
    [LISTS]: {
      recLL000000000001: { [F('Lead Lists', 'File Name')]: 'Acme - TX roofers v2', [F('Lead Lists', 'Lead List Stage')]: 'Verified', [F('Lead Lists', 'Client')]: [ACME], [F('Lead Lists', 'Number of leads')]: 1840 },
      recLL000000000002: { [F('Lead Lists', 'File Name')]: 'TWM - beauty brands', [F('Lead Lists', 'Lead List Stage')]: 'Sample' },
    },
    [ACCOUNTS]: {
      recEA000000000001: { [F('Email Accounts', 'Email Account')]: 'alex@trytwm.com', [F('Email Accounts', 'Email ID')]: 4411, [F('Email Accounts', 'Status')]: 'Resting', [F('Email Accounts', 'Login Password')]: 'pw-hunter2', [F('Email Accounts', 'warmup_score')]: 97 },
      recEA000000000002: { [F('Email Accounts', 'Email Account')]: 'sam@acmeroofs.co', [F('Email Accounts', 'Email ID')]: 4412, [F('Email Accounts', 'Status')]: 'Active' },
    },
    [DOMAINS]: {
      recDO000000000001: { [F('Domains', 'Domain')]: 'trytwm.com', [F('Domains', 'Domain Health')]: 'Healthy', [F('Domains', 'Annual Cost')]: 12, [F('Domains', 'Blacklist Count')]: 0 },
    },
    [DECISIONS]: {
      recDE000000000001: { fldxt2f4sQhBHje9E: 'Pause campaign 607 (bounce 4.6%)', fld165gTuw6x42nUz: 'Atlas', fldtrMYNj5kHZgtf2: 'New', fldF1Mzz8TG8SKv82: 'Pause Campaign' },
      recDE000000000002: { fldxt2f4sQhBHje9E: 'Buy Clay credits ($349)', fld165gTuw6x42nUz: 'Ledger', fldtrMYNj5kHZgtf2: 'New' },
    },
  };
}
beforeEach(() => { rows = world(); lists = []; _resetLookupSchema(); });
const look = (u: { owner: boolean }, input: any) => airtableLookup(fakeAt, REPO, u, input);

// ---------- Coverage: the 607-style lookups across tables ----------
test('airtable_lookup: campaign by EmailBison id 607 (number field), with the client name instead of a record id', async () => {
  const r = await look(member, { table: 'campaigns', field_equals: { ID: 607 } });
  assert.equal(r.source, 'Campaigns');
  assert.equal(r.data.rows!.length, 1);
  const row = r.data.rows![0] as any;
  assert.equal(row.ID, 607);
  assert.match(row.Name, /Smaller-Scale Beauty/);
  assert.deepEqual(row.Client, ['Twenty West Media (Internal)'], 'linked client shown by name');
  assert.equal(row['Campaign Status'], 'Paused', 'found though not active');
  assert.match(lists[0].formula, /^\{ID\}=607$/);
  assert.ok(!JSON.stringify(r).includes('SECRET-BISON-KEY'), 'the key lookup is never read');
});

test('airtable_lookup: client by name, lead list by name, inbox by email, domain by name, decision by title', async () => {
  const client = await look(owner, { table: 'clients', search: 'twenty west' });
  assert.deepEqual(client.data.rows!.map((x: any) => [x.Name, x.ID]), [['Twenty West Media (Internal)', 12]]);
  const ws = await look(owner, { table: 'Workspace IDs', field_equals: { Name: 'acme roofing' } });
  assert.equal((ws.data.rows![0] as any).ID, 7, 'table by its Airtable name; text equality ignores case');

  const list = await look(member, { table: 'lead lists', search: 'TX roofers' });
  assert.deepEqual(list.data.rows!.map((x: any) => [x['File Name'], x['Lead List Stage'], x['Number of leads']]), [['Acme - TX roofers v2', 'Verified', 1840]]);
  assert.deepEqual((list.data.rows![0] as any).Client, ['Acme Roofing']);

  const inbox = await look(member, { table: 'inboxes', field_equals: { 'Email Account': 'Alex@TryTWM.com' }, fields: ['Email Account', 'Email ID', 'Status', 'warmup_score'] });
  assert.deepEqual(inbox.data.rows, [{ record_id: 'recEA000000000001', 'Email Account': 'alex@trytwm.com', 'Email ID': 4411, Status: 'Resting', warmup_score: 97 }]);

  const dom = await look(member, { table: 'domains', search: 'trytwm.com', fields: ['Domain', 'Domain Health', 'Annual Cost'] });
  assert.equal((dom.data.rows![0] as any).Domain, 'trytwm.com');
  assert.equal((dom.data.rows![0] as any)['Domain Health'], 'Healthy');
  assert.ok(!('Annual Cost' in (dom.data.rows![0] as any)), 'members never see money fields');
  const domOwner = await look(owner, { table: 'domains', search: 'trytwm.com', fields: ['Domain', 'Annual Cost'] });
  assert.equal((domOwner.data.rows![0] as any)['Annual Cost'], 12, 'the owner does');

  const dec = await look(owner, { table: 'decisions', search: 'pause 607' });
  assert.deepEqual(dec.data.rows!.map((x: any) => [x.Title, x.Agent, x.Status]), [['Pause campaign 607 (bounce 4.6%)', 'Atlas', 'New']]);
  // Search by number words works too (607 inside the name).
  const byWord = await look(owner, { table: 'campaigns', search: 'beauty' });
  assert.equal((byWord.data.rows![0] as any).ID, 607);
});

test('airtable_lookup: list_fields, unknown field hints, record_id, limit cap 50, sort', async () => {
  const lf = await look(member, { table: 'campaigns', list_fields: true });
  const names = (lf.data as any).fields.map((f: any) => f.name);
  assert.ok(names.includes('Campaign Status') && names.includes('ID'));
  assert.ok(!names.some((n: string) => SECRET_FIELD.test(n)), 'no secret field is even listed');
  assert.ok((lf.data as any).hidden_fields > 0);
  await assert.rejects(look(owner, { table: 'campaigns', field_equals: { 'No Such Field': 1 } }), /No field named "No Such Field".*list_fields/);
  const one = await look(owner, { table: 'campaigns', record_id: 'recCA000000000700', fields: ['Name', 'Nope'] });
  assert.deepEqual(one.data.rows!.map((x: any) => x.Name), ['[Acme] Roofers TX']);
  assert.deepEqual((one.data as any).unknown_fields, ['Nope']);
  await look(owner, { table: 'campaigns', limit: 500, sort_field: 'ID', sort_desc: true });
  const big = lists.find((l) => l.table === CAMPAIGNS && l.sort)!;
  assert.equal(big.max, 51, 'at most 50 rows (+1 to know there are more)');
  assert.equal(big.sort, F('Campaigns', 'ID'));
  await assert.rejects(look(owner, { table: 'Portal Users' }), /Unknown table/);
  await assert.rejects(look(owner, { table: 'API' }), /Unknown table/, 'the API (keys) table is never offered');
});

// ---------- Secrets and money ----------
test('secret-field denylist: keys, passwords, tokens, logins, webhooks, 2FA, Xero ids never read, searched or matched', async () => {
  for (const n of ['EmailBison API', 'EmailBison API (from Client)', 'EmailGuard API', 'HeyReach Workspace API', 'API Key', 'api_key', 'Logins', 'Login Password', 'Login URL', 'Password',
    'LinkedIn Password', 'ci_password', 'Mailbox Password', '2FA secret key', 'Webhook Secret', 'Webhook URL', 'Access Token', 'Refresh token', 'Xero Contact ID', 'Xero Invoice ID',
    'Workspace Key', 'Client Secret', 'Credentials', 'Bearer', 'SMTP Password', 'IMAP Host', 'OAuth Code', 'Authorization']) {
    assert.ok(isSecretField(n), `${n} must be a secret field`);
  }
  for (const n of ['Name', 'Campaign Status', 'Email Account', 'Domain', 'Homepage Keywords', 'Lead List Stage', 'Total Leads', 'ID', 'Client', 'Notes', 'Bounced %']) {
    assert.ok(!isSecretField(n), `${n} is not a secret`);
  }
  // Every field of the real snapshot that holds a credential is caught by the pattern.
  const leaks = SNAPSHOT.flatMap((t) => t.fields.filter((f) => /password|\bapi\b|login|2fa|token|xero|secret/i.test(f.name) && !isSecretField(f.name)).map((f) => `${t.name}.${f.name}`));
  assert.deepEqual(leaks, []);

  const all = await look(owner, { table: 'clients', search: 'twenty', fields: ['Name', 'EmailBison API', 'Logins', 'Xero Contact ID'] });
  const txt = JSON.stringify(all);
  assert.ok(!/SECRET-BISON-KEY|hunter2|xero-abc/.test(txt), txt);
  assert.deepEqual((all.data as any).not_shown.map((x: string) => x.replace(/ \(.*/, '')), ['EmailBison API', 'Logins', 'Xero Contact ID']);
  for (const l of lists) assert.ok(!l.fields.includes(F('Workspace IDs', 'EmailBison API')) && !l.fields.includes(F('Workspace IDs', 'Logins')), 'a secret field is never requested from Airtable');
  await assert.rejects(look(owner, { table: 'clients', field_equals: { 'EmailBison API': 'SECRET-BISON-KEY-123' } }), /secret field/, 'no guessing a key by matching');
  await assert.rejects(look(owner, { table: 'email_accounts', field_equals: { 'Login Password': 'pw-hunter2' } }), /secret field/);
  // Search never looks inside a secret field.
  const s = await look(owner, { table: 'clients', search: 'SECRET-BISON-KEY' });
  assert.equal(s.data.rows!.length, 0);
  for (const l of lists) assert.ok(!/EmailBison API|Logins|Password/.test(l.formula), l.formula);
});

test('members: no owner-only tables, no money fields, no Ledger/Sienna rows', async () => {
  await assert.rejects(look(member, { table: 'client_invoices' }), /owner-only/);
  await assert.rejects(look(member, { table: 'contracts' }), /owner-only/);
  await assert.rejects(look(member, { table: 'content' }), /owner-only/);
  const inv = await look(owner, { table: 'client_invoices', list_fields: true });
  assert.ok((inv.data as any).fields.length > 0, 'the owner can');
  const ws = await look(member, { table: 'clients', search: 'twenty', fields: ['Name', 'Total Investment'] });
  assert.ok(!JSON.stringify(ws).includes('9000'));
  assert.match((ws.data as any).not_shown[0], /Total Investment \(owner only\)/);
  const dec = await look(member, { table: 'decisions' });
  assert.deepEqual(dec.data.rows!.map((x: any) => x.Agent), ['Atlas'], 'Ledger\'s money card hidden from members');
  const decOwner = await look(owner, { table: 'decisions' });
  assert.equal(decOwner.data.rows!.length, 2);
  assert.ok(LOOKUP_TABLES.filter((t) => t.ownerOnly).length >= 8);
});

test('formulas (pure): numbers, text, linked contains, checkbox; quotes escaped; search words AND-ed', () => {
  assert.equal(equalsFormula({ id: 'f', name: 'ID', type: 'number' }, '607'), '{ID}=607');
  assert.equal(equalsFormula({ id: 'f', name: 'Name', type: 'singleLineText' }, "O'Brien"), "LOWER(TRIM({Name}&''))='o\\'brien'");
  assert.equal(equalsFormula({ id: 'f', name: 'Client', type: 'multipleRecordLinks' }, 'Acme'), "FIND('acme',LOWER({Client}&''))");
  assert.equal(equalsFormula({ id: 'f', name: 'Hide', type: 'checkbox' }, false), 'NOT({Hide})');
  assert.equal(searchFormula([{ id: 'a', name: 'A', type: 'singleLineText' }, { id: 'b', name: 'B', type: 'email' }], 'x y'), "AND(FIND('x',LOWER({A}&''&' '&{B}&'')),FIND('y',LOWER({A}&''&' '&{B}&'')))");
});

test('schema: Airtable\'s live schema read is used first (options), the snapshot when it fails', async () => {
  const live = { ...fakeAt, tables: async () => [{ id: CAMPAIGNS, name: 'Campaigns', primaryFieldId: 'fldN', fields: [{ id: 'fldN', name: 'Campaign Name (new)', type: 'singleLineText' }, { id: F('Campaigns', 'ID'), name: 'ID', type: 'number' }] }] };
  rows[CAMPAIGNS].recCA000000000607.fldN = 'renamed';
  const r = await airtableLookup(live, REPO, owner, { table: 'campaigns', field_equals: { ID: 607 } });
  assert.equal((r.data.rows![0] as any)['Campaign Name (new)'], 'renamed');
  _resetLookupSchema();
  const broken = { ...fakeAt, tables: async () => { throw new Error('403'); } };
  const r2 = await airtableLookup(broken, REPO, owner, { table: 'campaigns', field_equals: { ID: 607 } });
  assert.match((r2.data.rows![0] as any).Name, /Beauty/);
});

// ---------- EmailBison (fake HTTP) ----------
// 2026-12-01: each workspace is read with its own key (ws12, ws7); the engine never switches workspaces.
const OWN_KEYS: Record<string, number> = { 'eb-own-ws12': 12, 'eb-own-ws7': 7 };
const bisonCfg = { emailBisonKeys: { dulcy: 'eb-key', ws12: 'eb-own-ws12', ws7: 'eb-own-ws7' }, emailBisonBaseUrl: 'https://bison.test', bounceCheckKey: 'dulcy' };
let bisonCalls: string[] = [];
const CAMPS: Record<number, any[]> = {
  12: [{ id: 607, name: '[Twenty West Media (Internal)] Smaller-Scale Beauty Product Brands - Generic Emails', status: 'paused', emails_sent: 5272, total_leads: 3000, total_leads_contacted: 2600, unique_replies: 31, interested: 4, bounced: 120, completion_percentage: 86.67 }],
  7: [{ id: 700, name: '[Acme] Roofers TX', status: 'active', emails_sent: 100, bounced: 1 }],
};
function fakeBison(): typeof fetch {
  return (async (url: string, init: any) => {
    const u = new URL(url); const method = init?.method ?? 'GET';
    bisonCalls.push(`${method} ${u.pathname}`);
    const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (u.pathname.includes('switch-workspace')) return new Response(JSON.stringify({ message: 'TEST FAKE: never switch' }), { status: 500 });
    const team = OWN_KEYS[String(init?.headers?.authorization ?? '').replace('Bearer ', '')] ?? 0;
    if (method !== 'GET') throw new Error(`write call ${method} ${u.pathname}`);
    if (u.pathname === '/api/campaigns') return ok({ data: CAMPS[team] ?? [], meta: { last_page: 1 } });
    const m = /^\/api\/campaigns\/(\d+)(\/sender-emails)?$/.exec(u.pathname);
    if (m && m[2]) return ok({ data: [{ id: 1, status: 'connected' }, { id: 2, status: 'connected' }, { id: 3, status: 'connected' }], meta: { last_page: 1 } });
    if (m) return ok({ data: { ...(CAMPS[team] ?? []).find((c) => c.id === Number(m[1])), max_emails_per_day: 400, max_new_leads_per_day: 120, plain_text: true, open_tracking: false, secret_thing: 'nope' } });
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
}
before(() => _setChatBisonFetch(fakeBison()));
after(() => _setChatBisonFetch(undefined));

test('emailbison_campaign: 607 read live in its client\'s workspace (from Airtable), stats + limits + senders, GETs only', async () => {
  bisonCalls = [];
  const r = await bisonCampaign(fakeAt, bisonCfg, { campaign_id: 607 });
  assert.equal(r.data.name, '[Twenty West Media (Internal)] Smaller-Scale Beauty Product Brands - Generic Emails');
  assert.deepEqual(r.data.workspace, { id: 12, client: 'Twenty West Media (Internal)' });
  assert.equal(r.data.status, 'paused');
  assert.equal(r.data.stats.emails_sent, 5272);
  assert.equal(r.data.stats.bounce_pct, 2.28);
  assert.equal(r.data.settings.max_emails_per_day, 400);
  assert.equal(r.data.settings.max_new_leads_per_day, 120);
  assert.ok(!('secret_thing' in r.data.settings), 'settings are an allowlist');
  assert.equal(r.data.senders, 3);
  assert.ok(bisonCalls.every((c) => c.startsWith('GET ')), bisonCalls.join(', '));
  assert.equal(bisonCalls.filter((c) => c.includes('switch')).length, 0, 'never a switch-workspace call');
  await assert.rejects(bisonCampaign(fakeAt, bisonCfg, { campaign_id: 999 }), /not found in 2 EmailBison workspace/);
  await assert.rejects(bisonCampaign(fakeAt, { ...bisonCfg, emailBisonKeys: {} }, { campaign_id: 607 }), /not connected/);
});

test('emailbison_find: by name words across the known workspaces, or in one client', async () => {
  const r = await bisonFind(fakeAt, bisonCfg, { search: 'roofers' });
  assert.deepEqual(r.data.campaigns.map((c: any) => [c.campaign_id, c.workspace.client]), [[700, 'Acme Roofing']]);
  const one = await bisonFind(fakeAt, bisonCfg, { search: 'beauty', workspace: 'twenty west' });
  assert.deepEqual(one.data.campaigns.map((c: any) => c.campaign_id), [607]);
  assert.equal(one.data.workspaces_searched, 1);
});

test('2026-12-01: a workspace with no own key is skipped (said once), never switched to', async () => {
  bisonCalls = [];
  const noAcme = { ...bisonCfg, emailBisonKeys: { dulcy: 'eb-key', ws12: 'eb-own-ws12' } };
  const r = await bisonFind(fakeAt, noAcme, { search: 'roofers' });
  assert.deepEqual(r.data.campaigns, []);
  assert.match(r.note, /skipped 1 workspace with no own key/);
  await assert.rejects(bisonCampaign(fakeAt, noAcme, { campaign_id: 700 }), /not found in 1 EmailBison workspace.*skipped 1 workspace with no own key \(run bison-keys-sync\)/);
  assert.equal(bisonCalls.filter((c) => c.includes('switch')).length, 0);
});

// ---------- Through the chat: every agent has the tools and is told to use them ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });
function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined, ...bisonCfg };
}

test('chat: Riley answers "which campaign is 607?" with airtable_lookup; the instruction is in every agent\'s prompt', { skip }, async () => {
  await db.query(`TRUNCATE hq_chat_messages, hq_chat_threads RESTART IDENTITY CASCADE`).catch(() => undefined);
  await upsertUser(db, 'alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  const alex = { id: Number((await db.query(`SELECT id FROM hq_users WHERE email='alex@dulcy.io'`)).rows[0].id), email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
  const seen: { tools: string[]; stable: string[] }[] = [];
  let script: any[] = [
    { content: [{ type: 'tool_use', id: 't1', name: 'airtable_lookup', input: { table: 'campaigns', field_equals: { ID: 607 } } }], stop_reason: 'tool_use' },
    { content: [{ type: 'tool_use', id: 't2', name: 'emailbison_campaign', input: { campaign_id: 607 } }], stop_reason: 'tool_use' },
  ];
  const results: string[] = [];
  const model: ChatModel = async (stable, _v, messages, tools) => {
    seen.push({ tools: tools.map((t) => t.name), stable });
    const last = messages.at(-1) as any;
    if (Array.isArray(last?.content) && last.content[0]?.type === 'tool_result') results.push(String(last.content[0].content));
    return script.shift() ?? { content: [{ type: 'text', text: '607 is Twenty West Media: Smaller-Scale Beauty Product Brands, paused. Sources: Airtable Campaigns, EmailBison' }], stop_reason: 'end_turn' };
  };
  const r = await chatTurn({ db, cfg: cfg(), at: fakeAt as any, model, user: alex }, { agent: 'Riley', message: 'Which campaign is 607?' });
  assert.deepEqual(r.reply.tools.map((t) => t.name), ['airtable_lookup', 'emailbison_campaign']);
  assert.match(results[0], /Smaller-Scale Beauty/);
  assert.match(results[1], /"max_emails_per_day":400/);
  assert.deepEqual(r.reply.sources, ['Campaigns', 'EmailBison (live)']);
  for (const t of ['airtable_lookup', 'emailbison_campaign', 'emailbison_find']) assert.ok(seen[0].tools.includes(t), t);
  assert.match(seen[0].stable[0], /use airtable_lookup \/ emailbison_\* before saying you can't find it\. Never tell Alex to look it up himself/);
});

// 2026-12-03: Echo could not get past the first rows of one client's 253 replies (no paging), so it lost row ids.
test('airtable_lookup: page walks a long listing (same filter, sort, limit); next_page until the end', async () => {
  const p1 = await look(owner, { table: 'campaigns', fields: ['Name'], limit: 1, sort_field: 'ID' });
  assert.equal((p1.data as any).page, 1); assert.equal((p1.data as any).next_page, 2);
  const p2 = await look(owner, { table: 'campaigns', fields: ['Name'], limit: 1, sort_field: 'ID', page: 2 });
  assert.equal(p2.data.rows!.length, 1);
  assert.equal(lists[lists.length - 1].max, 3, 'reads skip + limit + 1');
  assert.notEqual(p2.data.rows![0].record_id, p1.data.rows![0].record_id);
  const p3 = await look(owner, { table: 'campaigns', fields: ['Name'], limit: 1, sort_field: 'ID', page: 3 });
  assert.equal((p3.data as any).next_page, undefined, 'the last page');
  await look(owner, { table: 'campaigns', limit: 50, page: 999 });
  assert.ok(lists[lists.length - 1].max <= 1001, 'paging reaches at most 1000 rows');
});
