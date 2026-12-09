import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fathomMatch, fathomMeetings } from '../src/hq/chatFathom.js';

const meeting = (id: string, title: string, at: string, invitees: { name: string; email: string }[]) => ({
  recording_id: id, title, share_url: `https://fathom.video/share/${id}`, created_at: at, recorded_by: { name: 'Alex', email: 'scale@dulcy.io' },
  calendar_invitees: invitees, transcript: [{ speaker: { display_name: 'Ila' }, text: 'hello', timestamp: '00:00:01' }], default_summary: { markdown_formatted: '## Purpose\nPlan' },
});

test('fathomMatch: every word in title or attendees; attendee filter', () => {
  const m = { title: 'BigPxl weekly', recordedBy: 'Alex', recordedByEmail: 'scale@dulcy.io', invitees: [{ name: 'Ila Shah', email: 'ila@bigpxl.com', external: true }] };
  assert.equal(fathomMatch(m, 'bigpxl'), true);
  assert.equal(fathomMatch(m, 'ila weekly'), true);
  assert.equal(fathomMatch(m, 'dylan'), false);
  assert.equal(fathomMatch(m, '', 'ila@bigpxl'), true);
  assert.equal(fathomMatch(m, '', 'dylan'), false);
});

test('fathomMeetings: search returns links; recording_id returns transcript', async () => {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const items = [meeting('1', 'BigPxl sync', '2026-09-28T15:00:00Z', [{ name: 'Ila', email: 'ila@bigpxl.com' }, { name: 'Dylan', email: 'dylan@bigpxl.com' }]), meeting('2', 'Other', '2026-09-27T15:00:00Z', [])];
    return new Response(JSON.stringify({ items, next_cursor: '' }), { status: 200 });
  }) as unknown as typeof fetch;
  const cfg = { fathomApiKey: 'k', fathomBaseUrl: 'https://x.test' };
  const r: any = await fathomMeetings(cfg, { search: 'dylan', from: '2026-09-01', to: '2026-09-30' }, f);
  assert.equal(r.data.meetings.length, 1);
  assert.equal(r.data.meetings[0].link, 'https://fathom.video/share/1');
  assert.ok(!calls[0].includes('include_transcript'));
  const one: any = await fathomMeetings(cfg, { recording_id: '1', from: '2026-09-01', to: '2026-09-30' }, f);
  assert.match(one.data.transcript, /Ila: hello/);
  assert.match(one.data.summary, /Plan/);
  await assert.rejects(() => fathomMeetings({ fathomBaseUrl: 'x' } as any, {}), /not connected/);
});
