// HQ brings the Airtable copy of a client's calendar connection up to date from the calendar service
// (Alex 2026-12-03: "i just connected this calendar with the link but it didnt update"). Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calendarRecordOf } from '../src/hq/replier.js';

test('service status → Airtable select values', () => {
  assert.deepEqual(calendarRecordOf({ status: 'Connected', provider: 'calendly' }), { status: 'Connected', json: 'connected', provider: 'Calendly' });
  assert.deepEqual(calendarRecordOf({ status: 'Selection Required', provider: 'calendly' }), { status: 'Needs Attention', json: 'needs_attention', provider: 'Calendly' });
  assert.deepEqual(calendarRecordOf({ status: 'Reconnect Required', provider: 'google' }), { status: 'Needs Attention', json: 'needs_attention', provider: 'Google Calendar' });
  assert.deepEqual(calendarRecordOf({ status: 'Not Connected', provider: null }), { status: 'Not Connected', json: 'not_connected', provider: null });
  assert.equal(calendarRecordOf({ status: 'Connected', provider: 'ghl' }).provider, 'Other');
  assert.equal(calendarRecordOf({ status: 'Connected', provider: 'calcom' }).provider, 'Cal.com');
});
