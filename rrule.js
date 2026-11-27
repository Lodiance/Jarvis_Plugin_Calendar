// RRULE expansion (RFC 5545 §3.3.10) for sources that send recurring events unexpanded: subscribed .ics feeds,
// and CalDAV servers that ignore <C:expand> (decisions/0003). Radicale expands for us and never gets here.
// Works on wall-clock time in the event's own zone ('YYYY-MM-DDTHH:MM:SS'), so a weekly 10:00 stays 10:00 across
// a DST change; caldav.js turns the results into instants. No imports, no time zones.
//
// Supported: FREQ=DAILY|WEEKLY|MONTHLY|YEARLY, INTERVAL, COUNT, UNTIL, BYDAY (with ordinals), BYMONTHDAY, BYMONTH,
// BYSETPOS, WKST. Anything else (BYWEEKNO, BYYEARDAY, BYHOUR…, HOURLY and finer) returns null: the caller shows
// only the first occurrence rather than guess.

const DAY = 864e5;
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const KNOWN = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'BYSETPOS', 'WKST']);
const MAX_PERIODS = 100000; // a daily rule from 1970 is ~20k; this only stops a runaway

// Day numbers (days since 1970-01-01) keep the arithmetic in plain integers.
const dn = (y, m, d) => Date.UTC(y, m - 1, d) / DAY;
const wday = n => (((n + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const ymd = n => new Date(n * DAY).toISOString().slice(0, 10);
const dayNum = s => dn(+s.slice(0, 4), +s.slice(5, 7), +s.slice(8, 10));

export function parseRule(text) {
  const r = {};
  for (const part of String(text).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) r[part.slice(0, i).trim().toUpperCase()] = part.slice(i + 1).trim();
  }
  return r;
}

// Starts of the occurrences of `rule` whose day is in [firstDay, lastDay] ('YYYY-MM-DD'), ascending, as wall-clock
// strings with `start`'s time of day. `start` itself is always the first occurrence and counts toward COUNT.
// `untilOk(local)` says whether an occurrence is still within UNTIL (the caller knows the zones). null: unsupported.
export function recur(rule, start, firstDay, lastDay, untilOk = () => true) {
  const r = typeof rule === 'string' ? parseRule(rule) : rule;
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(r.FREQ) || Object.keys(r).some(k => !KNOWN.has(k))) return null;
  const interval = Math.max(1, parseInt(r.INTERVAL, 10) || 1);
  const count = r.COUNT ? parseInt(r.COUNT, 10) : Infinity;
  const ints = v => (v ? v.split(',').map(Number) : null);
  const byMonth = ints(r.BYMONTH), byMonthDay = ints(r.BYMONTHDAY), bySetPos = ints(r.BYSETPOS);
  const byDay = r.BYDAY ? r.BYDAY.split(',').map(x => {
    const m = x.trim().toUpperCase().match(/^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/);
    return m && { n: m[1] ? +m[1] : 0, wd: WD.indexOf(m[2]) };
  }) : null;
  if ([byMonth, byMonthDay, bySetPos].some(a => a?.some(n => !Number.isInteger(n) || n === 0)) || byDay?.some(x => !x)) return null;
  const wkst = Math.max(0, WD.indexOf((r.WKST || 'MO').toUpperCase()));

  const s0 = dayNum(start), time = start.slice(10);
  const [y0, m0, d0] = [+start.slice(0, 4), +start.slice(5, 7), +start.slice(8, 10)];
  const first = dayNum(firstDay), last = dayNum(lastDay);
  const out = [];
  let emitted = 0, done = false;
  const emit = n => {
    const local = ymd(n) + time;
    if (n > last || !untilOk(local)) { done = true; return; }
    emitted++;
    if (n >= first) out.push(local);
    if (emitted >= count) done = true;
  };

  // Days of month y-m picked by BYMONTHDAY/BYDAY (ordinals count within the month); default: DTSTART's day.
  const inMonth = (y, m) => {
    const len = dim(y, m), base = dn(y, m, 1);
    let days = byMonthDay?.map(k => (k > 0 ? k : len + 1 + k)).filter(k => k >= 1 && k <= len).map(k => base + k - 1);
    if (byDay) {
      const hits = [];
      for (const { n, wd } of byDay) {
        const all = [];
        for (let k = (wd - wday(base) + 7) % 7; k < len; k += 7) all.push(base + k);
        if (!n) hits.push(...all); else { const pick = n > 0 ? all[n - 1] : all[all.length + n]; if (pick !== undefined) hits.push(pick); }
      }
      days = days ? days.filter(d => hits.includes(d)) : hits;
    }
    return days ?? (d0 <= len ? [base + d0 - 1] : []); // Feb 30 doesn't exist: skipped, as the RFC says
  };
  // BYDAY without BYMONTH in a yearly rule: ordinals count within the year.
  const inYear = y => {
    const base = dn(y, 1, 1), len = dn(y + 1, 1, 1) - base, hits = [];
    for (const { n, wd } of byDay) {
      const all = [];
      for (let k = (wd - wday(base) + 7) % 7; k < len; k += 7) all.push(base + k);
      if (!n) hits.push(...all); else { const pick = n > 0 ? all[n - 1] : all[all.length + n]; if (pick !== undefined) hits.push(pick); }
    }
    return hits;
  };
  const monthOk = n => !byMonth || byMonth.includes(+ymd(n).slice(5, 7));

  // One period's candidate days, or null once the period starts after `last`.
  function period(i) {
    if (r.FREQ === 'DAILY') {
      const n = s0 + i * interval;
      if (n > last) return null;
      const d = +ymd(n).slice(8, 10), len = dim(+ymd(n).slice(0, 4), +ymd(n).slice(5, 7));
      const ok = monthOk(n) && (!byMonthDay || byMonthDay.some(k => (k > 0 ? k : len + 1 + k) === d)) && (!byDay || byDay.some(x => x.wd === wday(n)));
      return ok ? [n] : [];
    }
    if (r.FREQ === 'WEEKLY') {
      const ws = s0 - ((wday(s0) - wkst + 7) % 7) + i * 7 * interval;
      if (ws > last) return null;
      const wds = byDay ? byDay.map(x => x.wd) : [wday(s0)];
      return wds.map(wd => ws + ((wd - wkst + 7) % 7)).filter(monthOk);
    }
    if (r.FREQ === 'MONTHLY') {
      const k = m0 - 1 + i * interval, y = y0 + Math.floor(k / 12), m = (k % 12) + 1;
      if (dn(y, m, 1) > last) return null;
      return byMonth && !byMonth.includes(m) ? [] : inMonth(y, m);
    }
    const y = y0 + i * interval;
    if (dn(y, 1, 1) > last) return null;
    if (byMonth) return byMonth.flatMap(m => inMonth(y, m));
    if (byMonthDay) return Array.from({ length: 12 }, (_, k) => inMonth(y, k + 1)).flat();
    if (byDay) return inYear(y);
    return inMonth(y, m0);
  }

  emit(s0);
  for (let i = 0; !done && i < MAX_PERIODS; i++) {
    const days = period(i);
    if (!days) break;
    let set = [...new Set(days)].sort((a, b) => a - b);
    if (bySetPos) set = [...new Set(bySetPos.map(p => (p > 0 ? set[p - 1] : set[set.length + p])).filter(n => n !== undefined))].sort((a, b) => a - b);
    for (const n of set) {
      if (n <= s0) continue; // DTSTART was emitted first
      emit(n);
      if (done) break;
    }
  }
  return out;
}
