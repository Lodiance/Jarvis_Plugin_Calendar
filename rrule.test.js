// RRULE expansion: rrule.js on wall-clock strings, and caldav.js occurrences() on whole feeds (decisions/0003).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recur } from './rrule.js';
import { occurrences, zonedToUtc, localTime } from './caldav.js';

const days = list => list.map(s => s.slice(0, 10));

test('daily, weekly, interval, count, until', () => {
  assert.deepEqual(days(recur('FREQ=DAILY;COUNT=3', '2026-11-16T10:00:00', '2026-01-01', '2026-12-31')), ['2026-11-16', '2026-11-17', '2026-11-18']);
  assert.deepEqual(days(recur('FREQ=DAILY;INTERVAL=10', '2026-11-16T10:00:00', '2026-11-01', '2026-12-10')), ['2026-11-16', '2026-11-26', '2026-12-06']);
  // MO,WE,FR from a Monday; UNTIL is checked by the caller's function
  assert.deepEqual(days(recur('FREQ=WEEKLY;BYDAY=MO,WE,FR', '2026-11-16T10:00:00', '2026-11-16', '2026-11-22', l => l < '2026-11-20')),
    ['2026-11-16', '2026-11-18']);
  // every other week, Tuesday and Thursday, starting on a Tuesday
  assert.deepEqual(days(recur('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH', '2026-11-17T09:00:00', '2026-11-01', '2026-12-10')),
    ['2026-11-17', '2026-11-19', '2026-12-01', '2026-12-03']);
  // COUNT counts from DTSTART even before the window
  assert.deepEqual(days(recur('FREQ=WEEKLY;COUNT=3', '2026-11-02T09:00:00', '2026-11-10', '2026-12-31')), ['2026-11-16']);
  assert.equal(recur('FREQ=WEEKLY', '2026-11-16T10:00:00', '2026-11-16', '2026-11-16')[0], '2026-11-16T10:00:00'); // time of day kept
});

test('monthly and yearly: ordinals, negative days, set positions, missing days skipped', () => {
  // second Tuesday
  assert.deepEqual(days(recur('FREQ=MONTHLY;BYDAY=2TU', '2026-11-10T10:00:00', '2026-11-01', '2027-02-28')), ['2026-11-10', '2026-12-08', '2027-01-12', '2027-02-09']);
  // last weekday of the month
  assert.deepEqual(days(recur('FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', '2026-11-30T18:00:00', '2026-11-01', '2027-01-31')),
    ['2026-11-30', '2026-12-31', '2027-01-29']);
  assert.deepEqual(days(recur('FREQ=MONTHLY;BYMONTHDAY=-1', '2026-11-30T08:00:00', '2026-11-01', '2027-02-28')), ['2026-11-30', '2026-12-31', '2027-01-31', '2027-02-28']);
  // the 31st only in months that have one
  assert.deepEqual(days(recur('FREQ=MONTHLY', '2026-10-31T08:00:00', '2026-10-01', '2027-01-31')), ['2026-10-31', '2026-12-31', '2027-01-31']);
  // birthday on Feb 29: only leap years
  assert.deepEqual(days(recur('FREQ=YEARLY', '2024-02-29T00:00:00', '2024-01-01', '2032-12-31')), ['2024-02-29', '2028-02-29', '2032-02-29']);
  // Thanksgiving: fourth Thursday of November
  assert.deepEqual(days(recur('FREQ=YEARLY;BYMONTH=11;BYDAY=4TH', '2025-11-27T00:00:00', '2025-01-01', '2027-12-31')), ['2025-11-27', '2026-11-26', '2027-11-25']);
  assert.deepEqual(days(recur('FREQ=YEARLY;INTERVAL=2', '2026-03-01T00:00:00', '2026-01-01', '2031-12-31')), ['2026-03-01', '2028-03-01', '2030-03-01']);
});

test('unsupported rules give null, an old daily rule still ends', () => {
  for (const r of ['FREQ=HOURLY', 'FREQ=YEARLY;BYWEEKNO=20', 'FREQ=DAILY;BYHOUR=9,17', 'FREQ=MONTHLY;BYDAY=XX', 'FREQ=MONTHLY;BYMONTHDAY=0']) {
    assert.equal(recur(r, '2026-11-16T10:00:00', '2026-11-01', '2026-12-31'), null, r);
  }
  assert.deepEqual(days(recur('FREQ=DAILY', '1990-01-01T07:00:00', '2026-11-16', '2026-11-17')), ['2026-11-16', '2026-11-17']);
});

// --- occurrences(): what a subscribed feed (or iCloud without <C:expand>) hands us ---

const TZ = 'Asia/Taipei';
const feed = (...events) => ['BEGIN:VCALENDAR', 'X-WR-CALNAME:測試', ...events.flatMap(e => ['BEGIN:VEVENT', ...e, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');
const month = (ym, tz = TZ) => [zonedToUtc(ym + '-01', tz), zonedToUtc(ym === '2026-12' ? '2027-01-01' : `${ym.slice(0, 5)}${String(+ym.slice(5) + 1).padStart(2, '0')}-01`, tz)];
const local = (evs, tz = TZ) => evs.map(e => localTime(e.start, tz).slice(0, 16)).sort();

test('occurrences: weekly in its own zone across DST, EXDATE, override moved, all in the display zone', () => {
  const ics = feed(
    ['UID:w', 'DTSTART;TZID=America/New_York:20261026T090000', 'DTEND;TZID=America/New_York:20261026T100000', 'RRULE:FREQ=WEEKLY;COUNT=4',
      'EXDATE;TZID=America/New_York:20261102T090000', 'SUMMARY:standup'],
    ['UID:w', 'RECURRENCE-ID;TZID=America/New_York:20261109T090000', 'DTSTART;TZID=America/New_York:20261110T150000',
      'DTEND;TZID=America/New_York:20261110T160000', 'SUMMARY:standup (moved)'],
    ['UID:single', 'DTSTART:20261105T010000Z', 'DTEND:20261105T020000Z', 'SUMMARY:one-off'],
  );
  const evs = occurrences(ics, ...month('2026-11', 'America/New_York'), TZ);
  // 09:00 New York is 21:00 Taipei before Nov 1 (EDT) and 22:00 after (EST)
  assert.deepEqual(evs.filter(e => e.uid === 'w').map(e => [localTime(e.start, 'America/New_York').slice(0, 16), e.title, e.recurring]).sort(), [
    ['2026-11-10T15:00', 'standup (moved)', true],
    ['2026-11-16T09:00', 'standup', true],
  ]);
  assert.equal(localTime(evs.find(e => e.title === 'standup').start, TZ).slice(11, 16), '22:00');
  assert.equal(evs.find(e => e.uid === 'single').recurring, false);
  // October's only occurrence, still in EDT
  assert.deepEqual(local(occurrences(ics, ...month('2026-10', 'America/New_York'), TZ)), ['2026-10-26T21:00']);
});

test('occurrences: all-day yearly with UNTIL, multi-day length kept, RDATE added', () => {
  const ics = feed(
    ['UID:trip', 'DTSTART;VALUE=DATE:20251220', 'DTEND;VALUE=DATE:20251223', 'RRULE:FREQ=YEARLY;UNTIL=20271231', 'SUMMARY:年假'],
    ['UID:extra', 'DTSTART;VALUE=DATE:20261201', 'RDATE;VALUE=DATE:20261215,20261225', 'SUMMARY:加開'],
  );
  const evs = occurrences(ics, ...month('2026-12'), TZ);
  const trip = evs.filter(e => e.uid === 'trip');
  assert.deepEqual(trip.map(e => [localTime(e.start, TZ).slice(0, 10), localTime(e.end, TZ).slice(0, 10), e.allday]), [['2026-12-20', '2026-12-23', true]]);
  assert.deepEqual(local(evs.filter(e => e.uid === 'extra')).map(s => s.slice(0, 10)), ['2026-12-01', '2026-12-15', '2026-12-25']);
  assert.equal(occurrences(ics, zonedToUtc('2028-12-01', TZ), zonedToUtc('2029-01-01', TZ), TZ).filter(e => e.uid === 'trip').length, 0);
});

test('occurrences: an unsupported rule shows only its first time; a long-running event from an earlier month overlaps', () => {
  const ics = feed(
    ['UID:odd', 'DTSTART:20261103T010000Z', 'DURATION:PT1H', 'RRULE:FREQ=MINUTELY;INTERVAL=30', 'SUMMARY:怪規則'],
    ['UID:long', 'DTSTART;VALUE=DATE:20261030', 'DTEND;VALUE=DATE:20261103', 'RRULE:FREQ=YEARLY', 'SUMMARY:跨月'],
  );
  const evs = occurrences(ics, ...month('2026-11'), TZ);
  assert.deepEqual(evs.map(e => [e.uid, e.recurring]).sort(), [['long', true], ['odd', true]]);
  assert.deepEqual(local(evs.filter(e => e.uid === 'odd')), ['2026-11-03T09:00']);
});
