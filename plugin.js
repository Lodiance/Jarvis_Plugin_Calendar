// calendar: a Jarvis plugin (spec/calendar-spec.md; host contract: spec/plugin-spec.md in the Jarvis repo).
// The `upcoming` card; read tools (v0.1), write tools, form and settings (v0.2); read-only iCloud and subscribed
// feeds next to Radicale (v0.5, decisions/0003).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { servePlugin } from './plugin-kit.js';
import {
  listCalendars, discoverHome, makeCalendar, fetchEvents, findEvent, putEvent, deleteEvent, isRecurring, parseEvents,
  occurrences, newEventIcs, editEventIcs, localTime, zonedToUtc, nextDay, CalDavError,
} from './caldav.js';
import { feedStore, feedUrls, validFeedUrl } from './feeds.js';
import { upcomingView, monthView, eventView, formView, settingsView, readonlyText } from './views.js';

const manifest = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url)));
const MAX_RANGE_DAYS = 62;
const SETUP = '尚未設定 Radicale 連線，到 Jarvis 市集頁的「已安裝」填寫「Radicale 網址」「帳號」和「密碼」';
const RECURRING = '這是重複行程，請在 iPhone 修改';
const ICLOUD = 'https://caldav.icloud.com/';
const ICLOUD_AUTH = 'iCloud 的 Apple ID 或 App 專用密碼不對，到 Jarvis 市集頁的「已安裝」更新「Apple ID」和「App 專用密碼」';
// The host gives each request 8 s; Radicale's own timeout is 6 s. Other sources get this long, then last time's.
const EXTERNAL_BUDGET_MS = 4000;

const DAY = /^\d{4}-\d\d-\d\d$/, WHEN = /^\d{4}-\d\d-\d\d(T\d\d:\d\d)?$/, MONTH = /^\d{4}-\d\d$/;
function arg(v, re, name) {
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || !re.test(v) || Number.isNaN(Date.parse(v.slice(0, 10)))) throw new Error(`${name} 格式不對：${String(v).slice(0, 40)}`);
  return v;
}
function str(v, max, name) {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`${name} 要是文字`);
  const s = v.trim();
  if (s.length > max) throw new Error(`${name} 最多 ${max} 字`);
  return s;
}
const validTz = tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };
const addMonths = (ym, n) => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1 + n)).toISOString().slice(0, 7);
const pick = (cals, want) => want && cals.find(c => c.name === want || c.href === want || new URL(c.href).pathname === want);

// Local form/AI times → what caldav.js writes. All-day `end` comes in as the last day (inclusive) and goes out
// exclusive; a missing end is the same day, or one hour for timed events.
function resolveTimes({ allday, start, end }, tz) {
  if (allday) {
    const s = start.slice(0, 10), last = (end ?? s).slice(0, 10);
    if (last < s) throw new Error('結束要在開始之後');
    return { allday: true, start: s, end: nextDay(last) };
  }
  if (DAY.test(start)) throw new Error('start 要有時間（YYYY-MM-DDTHH:MM），或設 allday');
  if (end && DAY.test(end)) throw new Error('end 要有時間（YYYY-MM-DDTHH:MM）');
  const s = zonedToUtc(start, tz), e = end ? zonedToUtc(end, tz) : new Date(+s + 36e5);
  if (e <= s) throw new Error('結束要在開始之後');
  return { allday: false, start: s, end: e };
}

const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)).unref());
const trim = (map, max) => { while (map.size > max) map.delete(map.keys().next().value); };

// Kit 0.4 hands every handler this request's secrets ({} when unset): cards as (secrets), tools as (input, secrets).
// Radicale's caldav_url/user/password are required; icloud_user/password and ics_urls are optional read-only sources.
// clock() → now; dataDir holds settings.json (§4) and the feed copies. `icloud` and `budget` are for tests.
export function app(clock = () => new Date(), dataDir = process.env.DATA_DIR, { icloud = ICLOUD, budget = EXTERNAL_BUDGET_MS } = {}) {
  const creds = (s = {}) =>
    s.caldav_url && s.caldav_user && s.caldav_password ? { url: s.caldav_url, user: s.caldav_user, password: s.caldav_password } : null;
  const need = s => { const c = creds(s); if (!c) throw new Error(SETUP); return c; };

  // A broken or missing file means defaults; the card must never fail on it.
  const file = dataDir && path.join(dataDir, 'settings.json');
  const settings = () => {
    try { const s = JSON.parse(fs.readFileSync(file, 'utf8')); return s && typeof s === 'object' && !Array.isArray(s) ? s : {}; } catch { return {}; }
  };
  const daysOf = s => (Number.isInteger(s.days) && s.days >= 1 && s.days <= 14 ? s.days : 3);
  const tzOf = cals => {
    const t = settings().timezone;
    return (typeof t === 'string' && validTz(t) && t) || cals.find(k => k.timezone)?.timezone || 'Europe/London';
  };

  // A reader is one calendar from any source: { key, name, version, kind: radicale|icloud|ics, stale?, fetch(from, to, tz) }.
  // `key` stays in memory only (a feed's key holds its secret address).
  const caldavReader = (cal, c, kind) => ({
    key: [kind, c.url, c.user, cal.href].join('\n'), name: cal.name, version: cal.version, kind,
    fetch: (f, t, tz) => fetchEvents(cal, c, f, t, tz),
  });
  const homes = new Map(); // Apple ID → calendar home: finding it costs two round trips
  async function icloudList(c) {
    let home = homes.get(c.user);
    if (!home) { home = await discoverHome(c); homes.set(c.user, home); trim(homes, 4); }
    const at = { ...c, url: home };
    try { return (await listCalendars(at)).map(k => caldavReader(k, at, 'icloud')); } catch (e) { homes.delete(c.user); throw e; }
  }
  // iCloud is a round trip over the internet, Radicale one on the LAN. Clicking from day to day shouldn't wait for
  // iCloud each time: answer with the last list (and so the cached months) and check it again in the background;
  // a change shows up on the next request. Keyed with the password so a new one is tried at once. A failed check
  // drops the list, so the next request asks while it waits and says what went wrong.
  const listings = new Map(); // Apple ID + password → { readers, checking }
  async function icloudReaders(c, force) {
    const key = c.user + '\n' + c.password;
    const ask = () => icloudList(c).then(readers => { listings.set(key, { readers }); trim(listings, 4); return readers; },
      e => { listings.delete(key); throw e; });
    const hit = listings.get(key);
    if (!hit || force) return ask();
    hit.checking ??= ask().catch(() => {});
    return hit.readers;
  }
  const feeds = feedStore(dataDir, clock);
  async function feedReaders(url, force) {
    const f = await feeds.get(url, { force });
    return [{ key: 'ics\n' + url, name: f.name, version: f.version, kind: 'ics', stale: !!f.error,
      fetch: async (from, to, tz) => occurrences(f.comps, from, to, tz).map(e => ({ ...e, calendar: f.name })) }];
  }
  // decisions/0003: the read-only sources this request's secrets name. They never fail a request.
  // `force` (the 更新 button): ask every source now instead of answering with what we have.
  function externals(s = {}, force = false) {
    const out = [];
    if (s.icloud_user && s.icloud_password) {
      const c = { url: icloud, user: s.icloud_user, password: s.icloud_password, label: 'iCloud' };
      out.push({ id: 'icloud\n' + c.user, kind: 'icloud', readers: () => icloudReaders(c, force) });
    }
    for (const url of feedUrls(s.ics_urls).filter(validFeedUrl)) out.push({ id: 'ics\n' + url, kind: 'ics', readers: () => feedReaders(url, force) });
    return out;
  }

  // §2 快取: events by (calendar, time zone, month), reused while the calendar's version (ctag, or a feed's hash)
  // hasn't moved. Every request still lists the calendars (one PROPFIND), so a change from the iPhone or our own
  // write shows up on the next one. Calendars without a version are fetched every time. Promises are cached so a
  // prefetch and a request share one REPORT.
  const cache = new Map();
  const CACHE_MAX = 96;
  function monthEvents(r, ym, tz) {
    const tag = { source: r.kind, readonly: r.kind !== 'radicale' };
    const fetchMonth = () => r.fetch(zonedToUtc(ym + '-01', tz), zonedToUtc(addMonths(ym, 1) + '-01', tz), tz).then(l => l.map(e => ({ ...e, ...tag })));
    if (!r.version) return fetchMonth();
    const key = [r.key, tz, ym].join('\n');
    const hit = cache.get(key);
    cache.delete(key);
    if (hit?.version === r.version) { cache.set(key, hit); return hit.events; }
    const entry = { version: r.version, events: fetchMonth() };
    entry.events.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
    cache.set(key, entry);
    trim(cache, CACHE_MAX);
    return entry.events;
  }

  // One external source within the time left. Slow: last time's events for the same window, and the fetch goes on
  // to fill the cache for the next request. Failed: last time's, with a line saying so.
  const lastGood = new Map();
  const external = new Map(); // uid → kind, so a write to a read-only event can say where to change it
  async function settle(x, work, deadline, win) {
    const key = x.id + '\n' + win;
    const r = await Promise.race([work.then(v => ({ v }), e => ({ e })), sleep(deadline - Date.now()).then(() => ({ late: true }))]);
    if (r.v) {
      lastGood.delete(key); lastGood.set(key, r.v.events); trim(lastGood, 64);
      for (const e of r.v.events) external.set(e.uid, x.kind);
      trim(external, 5000);
      return { ...r.v, notes: r.v.readers.filter(k => k.stale).map(k => ({ tone: 'muted', text: `「${k.name}」暫時連不到，顯示的是上次的資料` })) };
    }
    if (r.e instanceof CalDavError && r.e.status === 401) return { events: [], readers: [], notes: [{ tone: 'warn', text: ICLOUD_AUTH }] };
    const prev = lastGood.get(key);
    const who = x.kind === 'icloud' ? 'iCloud ' : '有一個訂閱的行事曆';
    const text = r.late ? (prev ? `${who}回應比較慢，先顯示上次的資料` : `${who}回應比較慢，這次沒有它的行程`)
      : x.kind === 'ics' && !prev ? `有一個訂閱的行事曆讀不到：${r.e.message}`
      : prev ? `${who}暫時連不到，顯示的是上次的資料` : `${who}暫時連不到`;
    return { events: prev ?? [], readers: [], notes: [{ tone: 'muted', text }] };
  }
  // Months ('YYYY-MM' in tz) that [from, to) touches.
  function monthsOf(from, to, tz) {
    const out = [], last = localTime(new Date(Math.max(+from, +to - 1)), tz).slice(0, 7);
    for (let m = localTime(from, tz).slice(0, 7); m <= last; m = addMonths(m, 1)) out.push(m);
    return out;
  }

  // Every calendar's events overlapping [from, to) in the display time zone (§2 時區), Radicale's and the read-only
  // sources' together. `cals` are Radicale's (the ones we write to); `notes` say which other source is missing.
  async function load(c, from, to, secrets, force = false) {
    if (force) cache.clear();
    const exts = externals(secrets, force);
    const deadline = Date.now() + budget;
    const extReaders = exts.map(x => x.readers()); // start now, alongside Radicale's PROPFIND
    for (const p of extReaders) p.catch(() => {});
    const cals = await listCalendars(c);
    const tz = tzOf(cals), f = from(tz), t = to(tz), months = monthsOf(f, t, tz);
    const read = rs => Promise.all(rs.flatMap(r => months.map(m => monthEvents(r, m, tz)))).then(l => l.flat());
    const own = cals.map(k => caldavReader(k, c, 'radicale'));
    const [mine, ...others] = await Promise.all([read(own), ...exts.map((x, i) =>
      settle(x, extReaders[i].then(async readers => ({ readers, events: await read(readers) })), deadline, [tz, +f, +t].join('\n')))]);
    // An event spanning two months comes back in both, and one event can sit in two sources (an invitation in
    // iCloud and in Radicale): one copy each, Radicale's first since it's the one we can edit.
    const seen = new Set();
    const events = [...mine, ...others.flatMap(o => o.events)].filter(e => {
      const id = `${e.uid}\n${+e.start}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return e.start < t && (e.end > f || +e.end === +e.start && e.start >= f);
    });
    return { cals, tz, events, notes: others.flatMap(o => o.notes), readers: [...own, ...others.flatMap(o => o.readers)] };
  }

  // The stored, non-recurring event behind `uid`, ready to edit.
  async function target(c, uid) {
    if (typeof uid !== 'string' || !uid) throw new Error('uid 必填');
    const cals = await listCalendars(c);
    const tz = tzOf(cals);
    const hit = await findEvent(cals, c, uid);
    if (!hit && external.has(uid)) throw new Error(readonlyText(external.get(uid)));
    if (!hit) throw new Error('找不到這個行程，可能已經被刪除');
    if (isRecurring(hit.ics)) throw new Error(RECURRING);
    return { tz, hit, ev: { ...parseEvents(hit.ics, tz)[0], calendar: hit.cal.name } };
  }

  // §2: on 412 don't retry; show the current version instead.
  async function conflict(c, uid) {
    const cals = await listCalendars(c);
    const tz = tzOf(cals);
    const hit = await findEvent(cals, c, uid);
    if (!hit) return { result: { conflict: true, deleted: true, uid }, notice: '行程已經在別處被刪除' };
    const ev = { ...parseEvents(hit.ics, tz)[0], calendar: hit.cal.name };
    return { result: { conflict: true, uid }, view: eventView(ev, { now: clock(), tz }), notice: '行程在別處被改過，已重新載入' };
  }
  // The form and the event view carry the ETag they were drawn from, so a change made elsewhere while the user
  // was looking (e.g. on the iPhone) is caught here, not just one between our own read and write. AI calls send none.
  const changedSince = (etag, hit) => typeof etag === 'string' && etag !== '' && etag !== hit.etag;
  const on412 = (c, uid) => e => { if (e instanceof CalDavError && e.status === 412) return conflict(c, uid); throw e; };

  // §9: after a write, back to that day's month view with a notice.
  async function after(secrets, day, notice, result) {
    const { view } = await tools['calendar.month']({ date: day }, secrets);
    return { result, view, notice };
  }
  const dayOf = (times, tz) => (times.allday ? times.start : localTime(times.start, tz).slice(0, 10));

  async function month({ month, date } = {}, secrets, force = false) {
    const c = need(secrets), now = clock();
    let m = arg(month, MONTH, 'month');
    const d = arg(date, DAY, 'date');
    m ??= d?.slice(0, 7);
    const ym = tz => m ?? localTime(now, tz).slice(0, 7);
    const first = tz => zonedToUtc(ym(tz) + '-01', tz);
    const next = tz => zonedToUtc(addMonths(ym(tz), 1) + '-01', tz);
    const { readers, tz, events, notes } = await load(c, first, next, secrets, force);
    const view = monthView(events, { now, tz, month: m, date: d, notes });
    const shown = view.children[1];
    // Warm the months「‹」「›」lead to; not awaited, failures just mean a fetch later.
    for (const k of readers.filter(k => k.version)) for (const n of [-1, 1]) monthEvents(k, addMonths(ym(tz), n), tz).catch(() => {});
    return { result: { month: shown.month, date: shown.selected, events: events.length }, view, notes };
  }

  const tools = {
    async 'calendar.list'({ from, to } = {}, secrets) {
      const c = need(secrets), now = clock();
      const f = arg(from, WHEN, 'from');
      const t = arg(to, WHEN, 'to');
      const start = tz => zonedToUtc(f ?? localTime(now, tz).slice(0, 10), tz);
      const end = tz => { const v = t ?? (f ?? localTime(now, tz)).slice(0, 10); return zonedToUtc(DAY.test(v) ? nextDay(v) : v, tz); };
      // Range check needs a zone; the 62-day cap doesn't care which one.
      const span = (end('UTC') - start('UTC')) / 864e5;
      if (!(span > 0)) throw new Error('to 要晚於 from');
      if (span > MAX_RANGE_DAYS) throw new Error(`區間最多 ${MAX_RANGE_DAYS} 天`);
      const { tz, events, notes } = await load(c, start, end, secrets);
      const local = d => localTime(d, tz).slice(0, 16);
      const lastDay = e => localTime(new Date(Math.max(+e.start, +e.end - 1)), tz).slice(0, 10);
      events.sort((a, b) => a.start - b.start);
      return {
        result: events.map(e => ({
          uid: e.uid, start: e.allday ? local(e.start).slice(0, 10) : local(e.start), end: e.allday ? lastDay(e) : local(e.end),
          allday: e.allday, title: e.title, status: e.status, location: e.location, calendar: e.calendar, recurring: e.recurring,
          source: e.source, readonly: e.readonly,
        })),
        ...(notes.length && { notice: notes.map(n => n.text).join('；') }),
      };
    },

    async 'calendar.month'(input, secrets) {
      const { result, view } = await month(input, secrets);
      return { result, view };
    },

    // The 更新 button: every source read again, no cache. Within the same budget; a source that misses it says so
    // under the month as usual, and its fetch goes on for the next request.
    async 'calendar.sync'(input, secrets) {
      const { result, view, notes } = await month(input, secrets, true);
      return { result: { ...result, synced: !notes.length }, view, notice: notes.length ? '有些行事曆這次沒讀到，看月曆下方的說明' : '已重新讀取所有行事曆',
        refresh: true }; // the card too (host 0.5+, ignored before)
    },

    async 'calendar.event'({ uid, start } = {}, secrets) {
      const c = need(secrets), now = clock();
      if (typeof uid !== 'string' || !uid) throw new Error('uid 必填');
      const s = arg(start, WHEN, 'start');
      if (!s) throw new Error('start 必填');
      const day = s.slice(0, 10);
      const { tz, events } = await load(c, tz => zonedToUtc(day, tz), tz => zonedToUtc(nextDay(day), tz), secrets);
      const ev = events.find(e => e.uid === uid && localTime(e.start, tz).startsWith(s));
      if (!ev) throw new Error('找不到這個行程，可能已經被刪除或改了時間');
      return {
        result: { uid: ev.uid, title: ev.title, start: s, location: ev.location, description: ev.description, calendar: ev.calendar,
          recurring: ev.recurring, status: ev.status, source: ev.source, readonly: ev.readonly },
        view: eventView(ev, { now, tz, all: events }),
      };
    },

    async 'calendar.form'({ date, uid } = {}, secrets) {
      const c = need(secrets);
      if (uid) {
        const { tz, hit, ev } = await target(c, uid);
        return { result: { uid, title: ev.title }, view: formView({ ev, tz, etag: hit.etag }) };
      }
      const cals = await listCalendars(c);
      const tz = tzOf(cals);
      const d = arg(date, DAY, 'date') ?? localTime(clock(), tz).slice(0, 10);
      return { result: { date: d }, view: formView({ date: d, tz, cals, calendar: pick(cals, settings().calendar)?.name }) };
    },

    async 'calendar.create'(input = {}, secrets) {
      const c = need(secrets), now = clock();
      const title = str(input.title, 200, 'title');
      if (!title) throw new Error('title 必填');
      const start = arg(input.start, WHEN, 'start');
      if (!start) throw new Error('start 必填');
      const cals = await listCalendars(c);
      if (!cals.length) throw new Error('Radicale 上沒有行事曆');
      const tz = tzOf(cals);
      const cal = input.calendar ? pick(cals, input.calendar) : pick(cals, settings().calendar) || cals[0];
      if (!cal) throw new Error(`沒有叫「${String(input.calendar).slice(0, 40)}」的行事曆`);
      const times = resolveTimes({ allday: input.allday ?? DAY.test(start), start, end: arg(input.end, WHEN, 'end') }, tz);
      const uid = randomUUID();
      await putEvent(new URL(uid + '.ics', cal.href.replace(/\/?$/, '/')).href, c,
        newEventIcs(uid, { title, location: str(input.location, 200, 'location'), notes: str(input.notes, 4000, 'notes'), times }, now));
      return after(secrets, dayOf(times, tz), `已新增「${title}」`, { uid, title, calendar: cal.name });
    },

    async 'calendar.update'(input = {}, secrets) {
      const c = need(secrets), now = clock();
      const { tz, hit, ev } = await target(c, input.uid);
      if (changedSince(input.etag, hit)) return conflict(c, ev.uid);
      const f = { title: str(input.title, 200, 'title'), location: str(input.location, 200, 'location'), notes: str(input.notes, 4000, 'notes') };
      if (f.title === '') throw new Error('標題不能是空的');
      const s = arg(input.start, WHEN, 'start'), e = arg(input.end, WHEN, 'end');
      if (input.allday !== undefined || s || e) {
        const allday = input.allday ?? ev.allday;
        const curStart = localTime(ev.start, tz).slice(0, ev.allday ? 10 : 16);
        const curEnd = ev.allday ? localTime(new Date(Math.max(+ev.start, +ev.end - 1)), tz).slice(0, 10) : localTime(ev.end, tz).slice(0, 16);
        // Only the end moved: keep the start. Start or all-day changed without an end: §9 default end.
        f.times = resolveTimes({ allday, start: s ?? curStart, end: e ?? (!s && input.allday === undefined ? curEnd : undefined) }, tz);
      }
      if (Object.values(f).every(v => v === undefined)) throw new Error('沒有要改的欄位');
      const done = await putEvent(hit.href, c, editEventIcs(hit.ics, f, now), hit.etag).then(() => null, on412(c, ev.uid));
      if (done) return done;
      return after(secrets, f.times ? dayOf(f.times, tz) : localTime(ev.start, tz).slice(0, 10), `已更新「${f.title ?? ev.title}」`, { uid: ev.uid });
    },

    async 'calendar.delete'({ uid, etag } = {}, secrets) {
      const c = need(secrets);
      const { tz, hit, ev } = await target(c, uid);
      if (changedSince(etag, hit)) return conflict(c, ev.uid);
      const done = await deleteEvent(hit.href, c, hit.etag).then(() => null, on412(c, ev.uid));
      if (done) return done;
      return after(secrets, localTime(ev.start, tz).slice(0, 10), `已刪除「${ev.title}」`, { uid: ev.uid, deleted: true });
    },

    // §4. No parameters: return the form. Empty timezone/calendar clears that setting.
    async 'calendar.settings'(input = {}, secrets) {
      const s = settings();
      if (['timezone', 'days', 'calendar'].every(k => input[k] === undefined)) {
        const c = creds(secrets);
        const cals = c ? await listCalendars(c).catch(() => []) : [];
        return { result: s, view: settingsView({ settings: s, days: daysOf(s), cals }) };
      }
      if (input.timezone !== undefined) {
        const tz = str(input.timezone, 60, 'timezone');
        if (!tz) delete s.timezone;
        else if (!validTz(tz)) throw new Error(`不認得的時區：${tz}`);
        else s.timezone = tz;
      }
      if (input.days !== undefined) {
        if (!Number.isInteger(input.days) || input.days < 1 || input.days > 14) throw new Error('days 要是 1–14 的整數');
        s.days = input.days;
      }
      if (input.calendar !== undefined) {
        const v = str(input.calendar, 200, 'calendar');
        if (v) s.calendar = v; else delete s.calendar;
      }
      // Write-then-rename so a stop mid-write (backups stop the container) never leaves half a file.
      fs.writeFileSync(file + '.tmp', JSON.stringify(s, null, 2));
      fs.renameSync(file + '.tmp', file);
      return { result: s, notice: '已儲存設定' };
    },
  };

  // Spec 0.4 /health `setup`: the install wizard's "test connection". Missing → that field; then one PROPFIND.
  // A Radicale just deployed by the wizard (spec 0.5 `services`) has an empty account: make the first calendar
  // here. Only when there is none, so a second test finds it and makes nothing.
  // The optional sources are tested only when filled in, at the same time as Radicale; the first failure wins,
  // in the order the wizard shows the fields.
  async function setup(s = {}) {
    const all = await Promise.all([radicaleSetup(s), icloudSetup(s), feedsSetup(s)]);
    return all.find(r => !r.ok) ?? { ok: true };
  }
  async function icloudSetup(s) {
    if (!s.icloud_user && !s.icloud_password) return { ok: true };
    if (!s.icloud_user) return { ok: false, error: '有填 App 專用密碼，也要填 Apple ID', field: 'icloud_user' };
    if (!s.icloud_password) return { ok: false, error: '有填 Apple ID，也要填 App 專用密碼', field: 'icloud_password' };
    try {
      await icloudReaders({ url: icloud, user: s.icloud_user, password: s.icloud_password, label: 'iCloud' }, true);
      return { ok: true };
    } catch (e) {
      if (!(e instanceof CalDavError)) throw e;
      return e.status === 401
        ? { ok: false, error: 'iCloud 的 Apple ID 或 App 專用密碼不對。要用 App 專用密碼，不是登入 Apple ID 的密碼', field: 'icloud_password' }
        : { ok: false, error: e.message, field: 'icloud_user' };
    }
  }
  async function feedsSetup(s) {
    const urls = feedUrls(s.ics_urls);
    const bad = urls.findIndex(u => !validFeedUrl(u));
    if (bad >= 0) return { ok: false, error: `第 ${bad + 1} 個訂閱網址格式不對，要用 https:// 或 webcal:// 開頭`, field: 'ics_urls' };
    // A copy fetched in the last 15 minutes counts; a new address is fetched now. /health can come often.
    const errors = await Promise.all(urls.map(u => feeds.get(u).then(f => f.error, e => e.message)));
    const i = errors.findIndex(Boolean);
    return i < 0 ? { ok: true } : { ok: false, error: `第 ${i + 1} 個訂閱網址讀不到：${errors[i]}`, field: 'ics_urls' };
  }
  async function radicaleSetup(s) {
    const field = ['caldav_url', 'caldav_user', 'caldav_password'].find(k => !s[k]);
    if (field) return { ok: false, error: '還沒填完 Radicale 的網址、帳號和密碼', field };
    if (!URL.canParse(s.caldav_url)) return { ok: false, error: '網址格式不對', field: 'caldav_url' };
    try {
      const c = creds(s);
      if (!(await listCalendars(c)).length) {
        try { await makeCalendar(c, '行事曆'); } catch (e) { if (!(e instanceof CalDavError) || e.status === 401) throw e; }
        if (!(await listCalendars(c)).length) return { ok: false, error: '這個網址底下沒有行事曆，也沒辦法建立：網址要是 Radicale 的網址加上帳號，結尾要有 /', field: 'caldav_url' };
      }
      return { ok: true };
    } catch (e) {
      if (!(e instanceof CalDavError)) throw e;
      return { ok: false, error: e.message, field: e.status === 401 ? 'caldav_password' : 'caldav_url' };
    }
  }

  return {
    setup,
    cards: {
      async upcoming(secrets) {
        const c = creds(secrets);
        const callout = (tone, text) => ({ updated_at: new Date().toISOString(), view: { type: 'callout', tone, text } });
        if (!c) return callout('warn', SETUP);
        const now = clock(), days = daysOf(settings());
        try {
          const { tz, events, notes } = await load(c,
            tz => zonedToUtc(localTime(now, tz).slice(0, 10), tz),
            tz => { let d = localTime(now, tz).slice(0, 10); for (let i = 0; i < days; i++) d = nextDay(d); return zonedToUtc(d, tz); },
            secrets);
          return { updated_at: now.toISOString(), view: upcomingView(events, { now, tz, days, notes }) };
        } catch (e) {
          if (e instanceof CalDavError && e.status === 401) return callout('error', 'Radicale 帳號或密碼錯誤，到 Jarvis 市集頁的「已安裝」更新「帳號」和「密碼」');
          throw e; // non-2xx: the host keeps showing the last snapshot
        }
      },
    },
    tools,
  };
}

if (import.meta.main) {
  servePlugin({ manifest, ...app() });
}
