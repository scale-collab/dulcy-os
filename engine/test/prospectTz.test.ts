// Echo offers meeting times in the PROSPECT's time zone (Alex 2026-11-30: "a prospect in California gets Pacific
// times, not 3 or 6 pm Eastern"). The zone comes from the lead (EmailBison custom variables, place, phone area code);
// unknown = the client's zone, as before. Booking still uses the client's calendar; a picked time converts back.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { prospectTimeZone, zoneFromPhone, zoneFromPlace, zoneFromText } from '../src/agents/prospectTz.js';
import { fmtOffer } from '../src/agents/calendar.js';
import { pickSlot, fmtBooked } from '../src/agents/booking.js';
import { bookingForDraft, prospectZone } from '../src/agents/sean.js';
import { startFakeBison, type FakeBison, fakeOwnKeys } from './fakes/bison.js';

const NY = 'America/New_York', LA = 'America/Los_Angeles', CHI = 'America/Chicago';

test('the zone from the lead: a time zone variable, then the place (person before company), then the phone area code', () => {
  assert.deepEqual(prospectTimeZone({ vars: [{ name: 'Time Zone', value: 'Pacific' }, { name: 'State', value: 'New York' }] }), { tz: LA, why: 'Time Zone: Pacific' });
  assert.equal(prospectTimeZone({ vars: [{ name: 'timezone', value: 'America/Denver' }] })?.tz, 'America/Denver');
  assert.equal(prospectTimeZone({ vars: [{ name: 'state', value: 'California' }] })?.tz, LA);
  assert.equal(prospectTimeZone({ vars: { location: 'Austin, TX 78701' } })?.tz, CHI);
  assert.equal(prospectTimeZone({ vars: [{ name: 'company_location', value: 'Boston, MA' }, { name: 'city', value: 'San Diego' }] })?.tz, LA, 'the person\'s city before the company\'s');
  assert.equal(prospectTimeZone({ fields: { state: 'WA' } })?.tz, LA);
  assert.equal(prospectTimeZone({ phone: '+1 (415) 555-0100' })?.tz, LA);
  assert.match(prospectTimeZone({ phone: '312-555-0199' })!.why, /area code 312/);
  assert.equal(prospectTimeZone({ phone: '+44 20 7946 0000' }), null, 'not a North American number');
  assert.equal(prospectTimeZone({ vars: [{ name: 'industry', value: 'Texas BBQ' }] }), null, 'only place-like fields count');
  assert.equal(prospectTimeZone({}), null);
  assert.equal(zoneFromPlace('Washington'), LA);
  assert.equal(zoneFromPlace('Washington, DC'), NY);
  assert.equal(zoneFromPlace('Charleston, West Virginia'), NY);
  assert.equal(zoneFromPlace('Toronto, Ontario'), 'America/Toronto');
  assert.equal(zoneFromPlace('Germany'), null);
  assert.equal(zoneFromText('EST'), NY);
  assert.equal(zoneFromText('Mountain Time'), 'America/Denver');
  assert.equal(zoneFromPhone('6025550100'), 'America/Phoenix');
});

test('offered times are written in the prospect\'s zone ("Wed 12/2 at 11am PT"); the slots are still the client\'s calendar', async () => {
  assert.equal(fmtOffer('2026-12-02T19:00:00Z', LA), 'Wed 12/2 at 11am PT');
  assert.equal(fmtOffer('2026-12-02T19:30:00Z', CHI), 'Wed 12/2 at 1:30pm CT');
  const db = { query: async () => ({ rows: [] }) };
  const b = { slots: ['2026-12-02T19:00:00.000Z', '2026-12-03T20:00:00.000Z'], tz: NY, link: '' };
  const pt = await bookingForDraft(db, b, 'recWS', 'recROW', LA);
  assert.deepEqual(pt.slots, b.slots, 'the same calendar slots');
  assert.deepEqual(pt.times, ['Wed 12/2 at 11am PT', 'Thu 12/3 at 12pm PT']);
  assert.match(pt.text, /written in the prospect's time zone\): Wed 12\/2 at 11am PT or Thu 12\/3 at 12pm PT\./);
  const same = await bookingForDraft(db, b, 'recWS', 'recROW', NY);
  assert.match(same.times[0], /^Wed, Dec 2, 2:00 PM EST$/, 'unknown / same zone: written as before');
});

test('a picked time in the prospect\'s zone converts back to the right instant; office hours stay the client\'s', () => {
  const now = new Date('2026-11-30T17:00:00Z');
  const office = { tz: NY, start: '09:00', end: '17:00', noWeekends: true, noHolidays: true };
  // "Wednesday at 11 works" from California = 11am PT = 2pm ET on the client's calendar.
  const pick = pickSlot({ choice: 'accepts_offered', chosenLocal: '2026-12-02T11:00', tz: LA, offered: ['2026-12-02T19:00:00.000Z'], prospectText: 'Wednesday at 11 works', office, now });
  assert.deepEqual(pick, { kind: 'slot', start: '2026-12-02T19:00:00.000Z', offered: true });
  // 3pm PT = 6pm ET: outside the client's office hours, so not booked.
  const late = pickSlot({ choice: 'proposes_time', chosenLocal: '2026-12-02T15:00', tz: LA, offered: [], prospectText: 'Wednesday 3pm?', office, now });
  assert.equal(late.kind, 'retime');
  assert.match(fmtBooked('2026-12-02T19:00:00.000Z', LA), /11:00 AM PT$/, 'the confirmation the prospect reads is in their zone');
});

let bison: FakeBison;
before(async () => { bison = await startFakeBison(); });
after(() => bison.close());
test('prospectZone reads the EmailBison lead (custom variables); a missing lead or key falls back to the phone, else null', async () => {
  const cfg = { emailBisonKeys: { dulcy: bison.key, ...fakeOwnKeys() }, emailBisonTeams: {}, emailBisonBaseUrl: bison.url, bounceCheckKey: 'dulcy' };
  bison.leads['jane@acme.com'] = { id: 9, email: 'jane@acme.com', first_name: 'Jane', custom_variables: [{ name: 'State', value: 'California' }] };
  assert.equal((await prospectZone(cfg, 2, 'Jane@Acme.com', ''))?.tz, LA);
  assert.equal((await prospectZone(cfg, 2, 'nobody@acme.com', '(312) 555-0199'))?.tz, CHI, 'no lead in EmailBison: the phone');
  assert.equal(await prospectZone(cfg, 2, 'nobody@acme.com', ''), null, 'unknown: the caller keeps the client\'s zone');
  assert.equal((await prospectZone({ ...cfg, emailBisonKeys: {} }, 2, 'jane@acme.com', '415-555-0100'))?.tz, LA, 'no EmailBison key: the phone still works');
});
