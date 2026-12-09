// Every connected system, one way in (Alex 2026-12-09): api_read for any GET, the Run Change "api" step for writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanPath, scrubSecrets, callService, SERVICE_NAMES } from '../src/hq/connected.js';
import { apiRead } from '../src/hq/chatApi.js';
import { checkSteps, stepLine } from '../src/agents/runChange.js';
import { createCloseClient } from '../src/providers/close.js';

const cfg: any = { closeApiKey: 'ck', fathomApiKey: 'fk', fathomBaseUrl: 'https://fathom.test', mercuryToken: 'mt', mercuryBaseUrl: 'https://mercury.test', discoLikeBaseUrl: 'https://d.test', leadMagicBaseUrl: 'https://l.test', millionVerifierBaseUrl: 'https://mv.test', millionVerifierApiKey: 'mvk', opusclipApiUrl: 'https://o.test', frameioApiUrl: 'https://f.test', typefullyApiKey: '' };
const db: any = {};

test('cleanPath refuses hosts and ".."; scrubSecrets drops keys', () => {
  assert.equal(cleanPath('/activity/sms/?lead_id=x'), '/activity/sms/?lead_id=x');
  for (const bad of ['https://evil.test/x', '//evil.test', '/a/../b', 'activity', '/a b']) assert.throws(() => cleanPath(bad));
  assert.deepEqual(scrubSecrets({ id: 1, api_key: 'x', nested: [{ access_token: 't', name: 'n' }] }), { id: 1, nested: [{ name: 'n' }] });
  assert.ok(SERVICE_NAMES.includes('close') && SERVICE_NAMES.includes('fathom') && SERVICE_NAMES.includes('xero'));
});

test('callService: auth, query, errors; MillionVerifier key goes in the query, never in an error', async () => {
  const seen: { url: string; headers: any }[] = [];
  const f = (async (url: string, init: any) => { seen.push({ url, headers: init.headers }); return url.includes('fail') ? new Response('nope', { status: 404 }) : new Response(JSON.stringify({ data: [{ id: 'acti_1', token: 's' }] }), { status: 200 }); }) as any;
  const r: any = await callService(db, cfg, 'close', 'GET', '/activity/sms/', { params: { lead_id: 'lead_1' }, fetchImpl: f });
  assert.deepEqual(r, { data: [{ id: 'acti_1' }] });
  assert.equal(seen[0].url, 'https://api.close.com/api/v1/activity/sms/?lead_id=lead_1');
  assert.match(seen[0].headers.authorization, /^Basic /);
  await callService(db, cfg, 'millionverifier', 'GET', '/bulkapi/v2/filelist', { fetchImpl: f });
  assert.match(seen[1].url, /key=mvk/);
  await assert.rejects(() => callService(db, cfg, 'millionverifier', 'GET', '/fail', { fetchImpl: f }), (e: Error) => /HTTP 404/.test(e.message) && !e.message.includes('mvk'));
  await assert.rejects(() => callService(db, cfg, 'typefully', 'GET', '/v2/x', { fetchImpl: f }), /not connected/);
  await assert.rejects(() => callService(db, cfg, 'nope', 'GET', '/x', { fetchImpl: f }), /unknown system/);
});

test('api_read: money only for Alex; Google only in his own chats', async () => {
  const f = (async () => new Response('{"ok":true}', { status: 200 })) as any;
  assert.deepEqual((await apiRead(db, cfg, { owner: true, asked: false }, { system: 'mercury', path: '/accounts' }, f)).data, { ok: true });
  await assert.rejects(() => apiRead(db, cfg, { owner: false, asked: false }, { system: 'mercury', path: '/accounts' }, f), /money/);
  await assert.rejects(() => apiRead(db, cfg, { owner: true, asked: true }, { system: 'google', path: '/gmail/v1/users/me/messages' }, f), /own chats/);
  assert.deepEqual((await apiRead(db, cfg, { owner: false, asked: true }, { system: 'fathom', path: '/meetings' }, f)).data, { ok: true });
});

test('Run Change api step: connected writes on a card; never money, logins or orders', async () => {
  const d: any = { at: {}, knowledgeDir: '.', workspace: async () => ({ teamId: 1, client: 'x' }), jobKinds: [] };
  const [s] = await checkSteps([{ system: 'api', service: 'close', method: 'POST', path: '/task/', body: '{"lead_id":"lead_1","text":"Call back"}' }], d);
  assert.deepEqual(s, { system: 'api', service: 'close', method: 'POST', path: '/task/', body: { lead_id: 'lead_1', text: 'Call back' } });
  assert.match(stepLine(s, 0), /^1\. Close \(CRM\): POST \/task\/ with/);
  await assert.rejects(() => checkSteps([{ system: 'api', service: 'mercury', method: 'POST', path: '/x' }], d), /never changed from a card/);
  await assert.rejects(() => checkSteps([{ system: 'api', service: 'cheapinboxes', method: 'POST', path: '/orders' }], d), /never changed/);
  await assert.rejects(() => checkSteps([{ system: 'api', service: 'close', method: 'POST', path: '/api_key/' }], d), /logins, billing or orders/);
  await assert.rejects(() => checkSteps([{ system: 'api', service: 'close', method: 'GET', path: '/lead/' }], d), /reads use api_read/);
});

test('Close recentInbound: incoming texts and calls on any lead, with the lead name', async () => {
  const f = (async (url: string) => {
    if (url.includes('activity/sms/')) return new Response(JSON.stringify({ data: [
      { id: 'acti_in', lead_id: 'lead_abc', direction: 'incoming', text: 'hey', date_created: '2026-12-09T15:05:00Z' },
      { id: 'acti_out', lead_id: 'lead_abc', direction: 'outgoing', text: 'yo', date_created: '2026-12-09T15:06:00Z' }] }), { status: 200 });
    if (url.includes('activity/call/')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (url.includes('lead/lead_abc/')) return new Response(JSON.stringify({ display_name: 'Rivera Co' }), { status: 200 });
    return new Response('{}', { status: 200 });
  }) as any;
  const c = createCloseClient('k', f)!;
  const r = await c.recentInbound!('2026-12-09T15:00:00Z');
  assert.deepEqual(r.map((x) => [x.leadName, x.a.type, x.a.text]), [['Rivera Co', 'SMS', 'hey']]);
});
