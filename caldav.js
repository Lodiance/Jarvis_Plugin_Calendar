// CalDAV client and the slice of iCalendar this plugin reads (spec §2 讀取/時區, §5 狀態). No dependencies.
// creds = { url, user, password, label?, domain? }: Radicale's three secrets, or another CalDAV server (iCloud) with
// `label` naming it in error messages and `domain` where it may send us (mayVisit). Error messages never include the
// credentials or the URL.
import { randomUUID } from 'node:crypto';
import { recur } from './rrule.js';

export class CalDavError extends Error {
  constructor(status, message, { unsent = false } = {}) { super(message); this.status = status; this.unsent = unsent; }
}
// After a write failed this way nobody knows whether it was saved: no answer, or a proxy's in place of the server's.
export const isUnsure = e => e instanceof CalDavError && !e.unsent && [0, 502, 504].includes(e.status);

// The password goes to the origin the person typed in and nowhere else, whatever addresses the server answers with
// (hrefs, redirects). iCloud spreads accounts over hosts of its own (`domain`): those too, over https on 443.
export function mayVisit(href, { url, domain }) {
  const to = new URL(href);
  return to.origin === new URL(url).origin
    || !!domain && to.protocol === 'https:' && to.port === '' && (to.hostname === domain || to.hostname.endsWith('.' + domain));
}
function vet(href, creds) {
  if (!mayVisit(href, creds)) throw new CalDavError(0, `${creds.label ?? 'Radicale'} 給的網址在別的主機上，為了保護密碼沒有連過去`, { unsent: true });
  return href;
}

// A body as text, given up on once it is over `max` bytes (content-length may be missing or wrong) or once all the
// bodies being read are over MAX_READING together: the container has 256 MB. `turn` (feeds.js): waited for before
// reading on past the first BIG bytes.
export class TooBig extends Error {}
const MAX_READING = 40 * 1024 * 1024, BIG = 256 * 1024;
let reading = 0;
export async function readText(res, max, turn) {
  const chunks = [];
  let n = 0, release;
  try {
    if (+res.headers.get('content-length') > max) throw new TooBig();
    for await (const c of res.body ?? []) {
      n += c.length; reading += c.length;
      if (n > max || reading > MAX_READING) throw new TooBig();
      chunks.push(c);
      if (turn && !release && n > BIG) release = await turn();
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  } catch (e) {
    res.body?.cancel().catch(() => {});
    throw e;
  } finally { reading -= n; release?.(); }
}
export const MAX_DAV = 5 * 1024 * 1024; // one CalDAV answer: a month of one calendar is a few hundred KB at most
const DAV_MS = 6000;
// The connection never opened, so nothing was sent.
const UNSENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

const NS = 'xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/"';

async function dav(method, url, creds, body, { headers = { depth: '1', 'content-type': 'application/xml; charset=utf-8' }, ok = [207], timeout = DAV_MS } = {}) {
  const { user, password, label: who = 'Radicale' } = creds;
  const signal = AbortSignal.timeout(timeout);
  try {
    // Redirects are followed here, not by fetch: it drops the password on the way to another host (iCloud's own
    // included), and would send an event's text to any host at all.
    for (let hops = 0; hops < 5; hops++) {
      const res = await fetch(vet(url, creds), {
        method, body, signal, redirect: 'manual',
        headers: { authorization: 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64'), ...headers },
      });
      const to = [301, 302, 307, 308].includes(res.status) && res.headers.get('location');
      if (!to && ok.includes(res.status)) return await readText(res, MAX_DAV);
      res.body?.cancel().catch(() => {});
      if (to) { url = new URL(to, url).href; continue; }
      if (res.status === 401) throw new CalDavError(401, `${who} 帳號或密碼錯誤`);
      if (res.status === 412) throw new CalDavError(412, '行程在別處被改過');
      throw new CalDavError(res.status, `${who} 回應 ${res.status}`);
    }
    throw new CalDavError(0, `${who} 一直轉到別的網址`, { unsent: true });
  } catch (e) {
    if (e instanceof CalDavError) throw e;
    if (e instanceof TooBig) throw new CalDavError(0, `${who} 給的資料太大`);
    throw new CalDavError(0, e.name === 'TimeoutError' ? `連線 ${who} 逾時` : `無法連線 ${who}`, { unsent: UNSENT.has(e.cause?.code) });
  }
}

// ponytail: regex XML reading, enough for a multistatus (no nested same-name elements). Swap for a real
// parser if a server ever sends something stranger than Radicale does.
const els = (xml, name) => [...xml.matchAll(new RegExp(
  `<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>)`, 'g'))].map(m => m[1] ?? '');
const ENT = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const unxml = (s = '') => {
  const cdata = s.match(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/);
  if (cdata) return cdata[1];
  return s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, e) =>
    e[0] !== '#' ? ENT[e.toLowerCase()] ?? all
      : String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)));
};

// `url` may be the user's calendar home or a single calendar; both come back as a list.
// `version` is the calendar's ctag (or sync-token): it changes whenever anything in the calendar does, so cached
// events stay valid while it doesn't. null when the server sends neither.
// Calendars that can't hold events (iCloud's reminder lists) are left out.
export async function listCalendars(creds) {
  const xml = await dav('PROPFIND', creds.url, creds,
    `<?xml version="1.0" encoding="utf-8"?><D:propfind ${NS}><D:prop><D:displayname/><D:resourcetype/><C:calendar-timezone/>` +
    `<C:supported-calendar-component-set/><CS:getctag/><D:sync-token/></D:prop></D:propfind>`);
  return els(xml, 'response').flatMap(r => {
    if (!els(els(r, 'resourcetype')[0] ?? '', 'calendar').length) return [];
    const comps = els(r, 'supported-calendar-component-set')[0];
    if (comps && /<(?:[\w-]+:)?comp\b/.test(comps) && !/name\s*=\s*["']VEVENT["']/i.test(comps)) return [];
    const href = vet(new URL(unxml(els(r, 'href')[0]).trim(), creds.url).href, creds); // here too, so setup finds out
    const name = unxml(els(r, 'displayname')[0]).trim() || decodeURIComponent(href.split('/').filter(Boolean).pop());
    const timezone = unxml(els(r, 'calendar-timezone')[0]).match(/^TZID:(.+)$/m)?.[1].trim();
    const version = unxml(els(r, 'getctag')[0]).trim() || unxml(els(r, 'sync-token')[0]).trim() || null;
    return [{ href, name, timezone, version }];
  });
}

// The calendar home behind a server's root (RFC 6764 §6: current-user-principal → calendar-home-set), for servers
// like iCloud where the person only knows the host. A URL that is already a home (no principal) comes back as is.
export async function discoverHome(creds) {
  const one = { depth: '0', 'content-type': 'application/xml; charset=utf-8' };
  const href = (xml, prop, base) => {
    const h = unxml(els(els(xml, prop)[0] ?? '', 'href')[0]).trim();
    return h ? vet(new URL(h, base).href, creds) : null; // the home becomes the base for everything after
  };
  const ask = (url, prop) => dav('PROPFIND', url, creds,
    `<?xml version="1.0" encoding="utf-8"?><D:propfind ${NS}><D:prop><${prop}/></D:prop></D:propfind>`, { headers: one });
  const principal = href(await ask(creds.url, 'D:current-user-principal'), 'current-user-principal', creds.url);
  if (!principal) return creds.url;
  return href(await ask(principal, 'C:calendar-home-set'), 'calendar-home-set', principal) ?? principal;
}

// MKCALENDAR (RFC 4791 §5.3.1) an event calendar called `name` under the account root `creds.url`; returns its href.
export async function makeCalendar(creds, name) {
  const href = new URL(randomUUID() + '/', creds.url.replace(/\/?$/, '/')).href;
  await dav('MKCALENDAR', href, creds,
    `<?xml version="1.0" encoding="utf-8"?><C:mkcalendar ${NS}><D:set><D:prop><D:displayname>${xmlText(name)}</D:displayname>` +
    `<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>`,
    { headers: { 'content-type': 'application/xml; charset=utf-8' }, ok: [201] });
  return href;
}

// Radicale expands recurring events into one VEVENT per occurrence. A server that ignores <C:expand> sends the
// RRULE back, and occurrences() expands it here instead; one that refuses it gets asked again without.
// Each event carries its resource's `etag`, so a later write can tell whether it changed since (§2 寫入).
export async function fetchEvents(cal, creds, from, to, tz) {
  const t = d => d.toISOString().replace(/[-:]|\.\d+/g, '');
  const range = `start="${t(from)}" end="${t(to)}"`;
  const query = data => `<?xml version="1.0" encoding="utf-8"?><C:calendar-query ${NS}><D:prop><D:getetag/>${data}</D:prop>` +
    `<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range ${range}/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`;
  const xml = await dav('REPORT', cal.href, creds, query(`<C:calendar-data><C:expand ${range}/></C:calendar-data>`)).catch(e => {
    if (e instanceof CalDavError && [400, 403, 415, 501].includes(e.status)) return dav('REPORT', cal.href, creds, query('<C:calendar-data/>'));
    throw e;
  });
  return els(xml, 'response').flatMap(r => {
    const etag = unxml(els(r, 'getetag')[0]).trim() || undefined;
    return occurrences(unxml(els(r, 'calendar-data')[0]), from, to, tz).map(e => ({ ...e, calendar: cal.name, etag }));
  });
}

// --- writing (§2 寫入): find the stored resource by UID, then PUT/DELETE it with its ETag ---

const xmlText = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const unfold = ics => ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
const hasUid = (ics, uid) => unfold(ics).some(l => /^UID[;:]/i.test(l) && l.slice(l.indexOf(':') + 1) === uid);

// The stored (unexpanded) resource holding `uid`: { cal, href, etag, ics }, or null.
export async function findEvent(cals, creds, uid) {
  const hits = await Promise.all(cals.map(async cal => {
    const xml = await dav('REPORT', cal.href, creds,
      `<?xml version="1.0" encoding="utf-8"?><C:calendar-query ${NS}><D:prop><D:getetag/><C:calendar-data/></D:prop>` +
      `<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:prop-filter name="UID">` +
      `<C:text-match collation="i;octet">${xmlText(uid)}</C:text-match></C:prop-filter></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`);
    return els(xml, 'response').map(r => ({
      cal, href: new URL(unxml(els(r, 'href')[0]).trim(), cal.href).href,
      etag: unxml(els(r, 'getetag')[0]).trim(), ics: unxml(els(r, 'calendar-data')[0]),
    }));
  }));
  return hits.flat().find(h => hasUid(h.ics, uid)) ?? null; // text-match is a substring match
}

// Without `etag` it only creates (If-None-Match: *); with it, only overwrites that exact version.
export const putEvent = (href, creds, ics, etag, timeout) => dav('PUT', href, creds, ics, {
  headers: { 'content-type': 'text/calendar; charset=utf-8', ...(etag ? { 'if-match': etag } : { 'if-none-match': '*' }) },
  ok: [200, 201, 204], timeout,
});
export const deleteEvent = (href, creds, etag, timeout) => dav('DELETE', href, creds, undefined, { headers: { 'if-match': etag }, ok: [200, 204], timeout });

export const isRecurring = ics => unfold(ics).some(l => /^(RRULE|RECURRENCE-ID)[;:]/i.test(l));

// --- iCalendar ---

const text = p => p?.value.replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c)) ?? '';
export const nextDay = ymd => new Date(Date.parse(ymd + 'T00:00Z') + 864e5).toISOString().slice(0, 10);

function duration(v) {
  const m = v.match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return 0;
  const [, sign, w = 0, d = 0, h = 0, mi = 0, s = 0] = m;
  return (sign === '-' ? -1 : 1) * ((((+w * 7 + +d) * 24 + +h) * 60 + +mi) * 60 + +s) * 1000;
}

// Floating times and all-day dates are read in `tz`; unknown TZIDs (e.g. Outlook names) fall back to it too.
function time(p, tz) {
  const [, y, mo, d, h = '00', mi = '00', s = '00', z] = p.value.match(/^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z)?)?/);
  const local = `${y}-${mo}-${d}T${h}:${mi}:${s}`;
  if (z) return new Date(local + 'Z');
  try { return zonedToUtc(local, p.params.TZID ?? tz); } catch { return zonedToUtc(local, tz); }
}

// Raw VEVENT properties ({NAME: {value, params}}). EXDATE and RDATE may repeat, so they come back as lists;
// every other property keeps its last value. VEVENTs without DTSTART are dropped, and so are properties nothing here
// reads: a feed's events all stay in memory (`each`: what to keep of one, feeds.js).
const MULTI = new Set(['EXDATE', 'RDATE']);
const READ = new Set([...MULTI, 'UID', 'SUMMARY', 'DTSTART', 'DTEND', 'DURATION', 'STATUS', 'LOCATION', 'DESCRIPTION', 'RRULE', 'RECURRENCE-ID']);
export function parseComponents(ics, each = ev => ev) {
  const out = [];
  let ev = null, depth = 0;
  for (const [line] of ics.replace(/\r?\n[ \t]/g, '').matchAll(/[^\r\n]+/g)) { // no array of every line: feeds are big
    const m = line.match(/^([\w-]+)((?:;(?:"[^"]*"|[^:;"])*)*):(.*)$/);
    if (!m) continue;
    const [, rawName, rawParams, value] = m;
    const name = rawName.toUpperCase();
    if (name === 'BEGIN') { if (ev) depth++; else if (value.trim() === 'VEVENT') { ev = {}; depth = 1; } continue; }
    if (name === 'END') { if (ev && --depth === 0) { if (ev.DTSTART) out.push(each(ev)); ev = null; } continue; }
    if (!ev || depth !== 1 || !READ.has(name)) continue; // skip VCALENDAR/VTIMEZONE props and nested VALARMs
    const params = Object.fromEntries([...rawParams.matchAll(/;([\w-]+)=("[^"]*"|[^;]*)/g)]
      .map(([, k, v]) => [k.toUpperCase(), v.replace(/^"|"$/g, '')]));
    if (MULTI.has(name)) (ev[name] ??= []).push({ value, params }); else ev[name] = { value, params };
  }
  return out;
}
export const parseEvents = (ics, tz) => parseComponents(ics).map(p => toEvent(p, tz));

// The events of `ics` (text, or parseComponents() output) overlapping [from, to), recurring ones expanded by
// rrule.js. An occurrence with a RECURRENCE-ID override shows the override; EXDATEs are left out; a rule rrule.js
// doesn't support shows only its first occurrence. All-day occurrences are dates in `tz`, as in toEvent().
export function occurrences(ics, from, to, tz) {
  const comps = typeof ics === 'string' ? parseComponents(ics) : ics;
  const masters = new Map();
  for (const p of comps) if ((p.RRULE || p.RDATE) && !p['RECURRENCE-ID']) masters.set(text(p.UID), p);
  const overrides = new Map();
  const out = [];
  for (const p of comps) {
    const uid = text(p.UID);
    if (masters.get(uid) === p) continue;
    if (p['RECURRENCE-ID'] && masters.has(uid)) (overrides.get(uid) ?? overrides.set(uid, []).get(uid)).push(p);
    else out.push(toEvent(p, tz));
  }
  for (const [uid, p] of masters) out.push(...expand(p, overrides.get(uid) ?? [], from, to, tz));
  return out.filter(e => e.start < to && (e.end > from || (+e.end === +e.start && e.start >= from)));
}

const validZone = z => { try { new Intl.DateTimeFormat('en', { timeZone: z }); return true; } catch { return false; } };
// 'YYYYMMDD[THHMMSS[Z]]' → 'YYYY-MM-DDTHH:MM:SS' as written (no zone applied).
const wall = v => {
  const m = v.match(/^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d))?/);
  return m && `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}`;
};

function expand(p, overrides, from, to, tz) {
  const base = toEvent(p, tz);
  const { allday } = base;
  // The rule runs in DTSTART's own zone: UTC for '...Z', its TZID if known, else the display zone (as in time()).
  const id = p.DTSTART.params.TZID;
  const zone = /Z$/.test(p.DTSTART.value) ? 'UTC' : id && validZone(id) ? id : tz;
  const start = wall(p.DTSTART.value);
  const length = +base.end - +base.start;
  const days = allday ? Math.round(length / 864e5) : 0;
  // An occurrence's identity, for EXDATE and RECURRENCE-ID: its date (all-day) or its instant.
  const keyOf = q => (allday ? wall(q.value).slice(0, 10) : +time(q, tz));
  const keyLocal = local => (allday ? local.slice(0, 10) : +zonedToUtc(local, zone));
  const excluded = new Set((p.EXDATE ?? []).flatMap(q => q.value.split(',').filter(wall).map(value => keyOf({ value, params: q.params }))));
  const replaced = new Map(overrides.map(o => [keyOf(o['RECURRENCE-ID']), o]));

  const u = p.RRULE?.value.split(';').find(x => /^UNTIL=/i.test(x))?.slice(6);
  const until = !u || !wall(u) ? null : u.length === 8 ? { day: wall(u).slice(0, 10) } : /Z$/.test(u) ? { at: Date.parse(wall(u) + 'Z') } : { local: wall(u) };
  const untilOk = local => !until || (until.day ? local.slice(0, 10) <= until.day : until.at ? +zonedToUtc(local, zone) <= until.at : local <= until.local);
  // Days in the rule's zone that can hold an occurrence overlapping [from, to).
  const firstDay = localTime(new Date(+from - length - 864e5), zone).slice(0, 10), lastDay = localTime(to, zone).slice(0, 10);
  const starts = p.RRULE ? recur(p.RRULE.value, start, firstDay, lastDay, untilOk) : [start];
  if (!starts) return [{ ...base, recurring: true }];
  for (const q of p.RDATE ?? []) {
    if (q.params.VALUE === 'PERIOD') continue;
    for (const value of q.value.split(',')) {
      const w = wall(value);
      if (!w) continue;
      const local = /Z$/.test(value) ? localTime(new Date(w + 'Z'), zone) : allday ? w.slice(0, 10) + start.slice(10) : w;
      if (!starts.includes(local)) starts.push(local);
    }
  }
  const out = [];
  for (const local of starts) {
    const key = keyLocal(local);
    if (excluded.has(key)) continue;
    const o = replaced.get(key);
    if (o) { replaced.delete(key); out.push({ ...toEvent(o, tz), recurring: true }); continue; }
    if (allday) {
      let d = local.slice(0, 10);
      const s = zonedToUtc(d, tz);
      for (let i = 0; i < days; i++) d = nextDay(d);
      out.push({ ...base, start: s, end: zonedToUtc(d, tz), recurring: true });
    } else {
      const s = zonedToUtc(local, zone);
      out.push({ ...base, start: s, end: new Date(+s + length), recurring: true });
    }
  }
  // Overrides whose original slot is outside the window may have been moved into it.
  for (const o of replaced.values()) out.push({ ...toEvent(o, tz), recurring: true });
  return out;
}

function toEvent(p, tz) {
  const allday = p.DTSTART.params.VALUE === 'DATE' || p.DTSTART.value.length === 8;
  const start = time(p.DTSTART, tz);
  const end = p.DTEND ? time(p.DTEND, tz)
    : p.DURATION ? new Date(+start + duration(p.DURATION.value))
    : allday ? zonedToUtc(nextDay(p.DTSTART.value.replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3')), tz)
    : start;
  return {
    uid: text(p.UID), title: text(p.SUMMARY), start, end, allday,
    status: (p.STATUS?.value ?? '').toUpperCase(),
    location: text(p.LOCATION), description: text(p.DESCRIPTION),
    recurring: !!(p.RRULE || p['RECURRENCE-ID']),
  };
}

// --- time zones ---

// Wall-clock time of `date` in `tz` as 'YYYY-MM-DDTHH:MM:SS'. Building a formatter costs far more than using one
// and a month view calls this thousands of times, so keep one per zone.
const formatters = new Map();
const formatter = tz => {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('sv-SE', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    if (formatters.size > 50) formatters.clear();
    formatters.set(tz, f);
  }
  return f;
};
export const localTime = (date, tz) => formatter(tz).format(date).replace(' ', 'T');

// 'YYYY-MM-DD', 'YYYY-MM-DDTHH:MM' or 'YYYY-MM-DDTHH:MM:SS' read as wall-clock time in `tz`.
export function zonedToUtc(local, tz) {
  const [d, t = '00:00'] = local.split('T');
  const naive = Date.parse(`${d}T${t.length === 5 ? t + ':00' : t}Z`);
  if (Number.isNaN(naive)) throw new RangeError(`bad time: ${local}`);
  const offset = at => Date.parse(localTime(new Date(at), tz) + 'Z') - at;
  return new Date(naive - offset(naive - offset(naive))); // second pass settles which side of a DST change
}

// --- §5 status: one per event, first match wins ---

export function classify(events, now = new Date()) {
  const busy = events.filter(e => !e.allday && e.status !== 'CANCELLED');
  return events.map(e => ({
    ...e,
    ...(e.status === 'CANCELLED' ? { state: 'cancelled', tone: 'muted', strike: true }
      : !e.allday && busy.some(o => o !== e && o.start < e.end && e.start < o.end) ? { state: 'conflict', tone: 'error' }
      : e.status === 'TENTATIVE' ? { state: 'tentative', tone: 'warn' }
      : e.start <= now && now < e.end ? { state: 'ongoing', tone: 'accent' }
      : e.end <= now ? { state: 'ended', tone: 'muted' }
      : { state: 'normal' }),
  }));
}

// --- iCalendar writing ---
// Fields: title, location, notes (strings; '' removes) and times = { allday, start, end }:
// all-day → 'YYYY-MM-DD' strings with `end` exclusive; timed → Dates, written as UTC (no VTIMEZONE needed).

const esc = s => String(s).replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/[,;]/g, '\\$&');
const utc = d => d.toISOString().replace(/[-:]|\.\d+/g, '');
// Lines are at most 75 octets (RFC 5545 §3.1); never split inside a character.
function fold(line) {
  const out = [];
  let cur = '', bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > 75) { out.push(cur); cur = ' '; bytes = 1; }
    cur += ch; bytes += n;
  }
  return [...out, cur].join('\r\n');
}
const PROPS = { title: ['SUMMARY'], location: ['LOCATION'], notes: ['DESCRIPTION'], times: ['DTSTART', 'DTEND', 'DURATION'] };
function propLines(f) {
  const out = [];
  if (f.title) out.push('SUMMARY:' + esc(f.title));
  if (f.location) out.push('LOCATION:' + esc(f.location));
  if (f.notes) out.push('DESCRIPTION:' + esc(f.notes));
  if (f.times) {
    const { allday, start, end } = f.times;
    out.push(...(allday
      ? [`DTSTART;VALUE=DATE:${start.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${end.replace(/-/g, '')}`]
      : [`DTSTART:${utc(start)}`, `DTEND:${utc(end)}`]));
  }
  return out;
}

export const newEventIcs = (uid, f, now = new Date()) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Jarvis//calendar//ZH', 'BEGIN:VEVENT',
  'UID:' + uid, 'DTSTAMP:' + utc(now), ...propLines(f), 'END:VEVENT', 'END:VCALENDAR',
].map(fold).join('\r\n') + '\r\n';

// Rewrites only the fields present in `f`; every other line (alarms, attendees, X- props, VTIMEZONE) stays.
export function editEventIcs(ics, f, now = new Date()) {
  const drop = new Set(['DTSTAMP', 'LAST-MODIFIED', 'SEQUENCE',
    ...Object.keys(PROPS).filter(k => f[k] !== undefined).flatMap(k => PROPS[k])]);
  const out = [];
  let depth = 0, seq = 0;
  for (const l of unfold(ics)) {
    if (!l) continue;
    const name = l.match(/^[\w-]+/)?.[0].toUpperCase();
    if (name === 'BEGIN' && depth) depth++;
    else if (name === 'BEGIN' && /^BEGIN:VEVENT$/i.test(l.trim())) {
      depth = 1;
      out.push(l, 'DTSTAMP:' + utc(now), 'LAST-MODIFIED:' + utc(now), ...propLines(f));
      continue;
    } else if (name === 'END' && depth && --depth === 0) out.push(`SEQUENCE:${seq + 1}`);
    else if (depth === 1 && drop.has(name)) { if (name === 'SEQUENCE') seq = parseInt(l.split(':')[1], 10) || 0; continue; }
    out.push(l);
  }
  return out.map(fold).join('\r\n') + '\r\n';
}
