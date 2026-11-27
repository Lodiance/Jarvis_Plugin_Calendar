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
// decisions/0004 (user, 2026-11-28): sync each account every 5 minutes, or on 更新; presses within 5 s of a finished
// sync are answered from the snapshot. The card comes every 300 s (manifest ttl): the slack keeps it from just missing.
const SYNC_MS = 5 * 60e3, SYNC_SLACK_MS = 20e3, COOLDOWN_MS = 5e3, RETRY_MS = 60e3;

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
    key: [kind, c.url, c.user, cal.href].join('\n'), name: cal.name, version: cal.version, kind, cal,
    fetch: (f, t, tz) => fetchEvents(cal, c, f, t, tz),
  });
  const homes = new Map(); // Apple ID → calendar home: finding it costs two round trips
  async function icloudList(c) {
    let home = homes.get(c.user);
    if (!home) { home = await discoverHome(c); homes.set(c.user, home); trim(homes, 4); }
    const at = { ...c, url: home };
    try { return (await listCalendars(at)).map(k => caldavReader(k, at, 'icloud')); } catch (e) { homes.delete(c.user); throw e; }
  }

  // decisions/0004: one snapshot per CalDAV account (Radicale, iCloud): its calendars and every month read so far.
  // Requests read the snapshot and never wait for the network, except for a month or an account not read yet
  // (the first open after a restart). A snapshot older than SYNC_MS is synced in the background by the request that
  // finds it so; the 更新 button syncs now. One sync per account at a time: a request arriving meanwhile shares it,
  // and a press within COOLDOWN_MS of the last finished sync (of any kind) is answered from the snapshot without asking.
  // Keyed with the password, so new credentials start a fresh snapshot.
  const snaps = new Map();   // id → { readers, at (last finished sync), triedAt, error }
  const running = new Map(); // id → { p, force }
  const radicaleSource = c => ({ id: ['radicale', c.url, c.user, c.password].join('\n'),
    list: () => listCalendars(c).then(cals => cals.map(k => caldavReader(k, c, 'radicale'))) });
  const icloudSource = c => ({ id: ['icloud', c.user, c.password].join('\n'), list: () => icloudList(c) });

  // List the calendars; a calendar whose version moved (or has none, or all of them when forced) gets its months
  // read again. The new list replaces the old only once they're in, so a request meanwhile sees a whole snapshot.
  async function syncSource({ id, list }, force) {
    const prev = snaps.get(id);
    const next = await list();
    const fills = await Promise.all(next.flatMap(r => {
      const old = prev?.readers.find(o => o.key === r.key);
      if (!force && old && r.version && old.version === r.version) return [];
      return monthsCached(r.key).map(({ tz, ym }) => fillMonth(r, ym, tz));
    }));
    for (const [key, entry] of fills) keep(key, entry);
    const now = +clock();
    snaps.set(id, { readers: next, at: now, triedAt: now, error: null });
    trim(snaps, 8);
    return next;
  }
  // `chain`: start after the one running (a write needs a list made after it), instead of sharing it.
  function startSync(src, { force = false, chain = false } = {}) {
    const cur = running.get(src.id);
    if (cur && !chain && (cur.force || !force)) return cur.p;
    const p = (cur ? cur.p.catch(() => {}) : Promise.resolve()).then(() => syncSource(src, force)).catch(e => {
      const s = snaps.get(src.id);
      // Wrong credentials: drop it, so the next request asks while it waits and says so.
      if (e instanceof CalDavError && e.status === 401) snaps.delete(src.id);
      else if (s) { s.error = e; s.triedAt = +clock(); }
      throw e;
    }).finally(() => { if (running.get(src.id)?.p === p) running.delete(src.id); });
    running.set(src.id, { p, force });
    return p;
  }
  // { readers, error }: `error` says the snapshot is older than it should be because the last sync failed.
  // `wait` (the card, refreshed by the host every 5 minutes with nobody waiting on it): a due sync is awaited.
  async function readersOf(src, { force = false, wait = false } = {}) {
    const snap = snaps.get(src.id), now = +clock();
    if (!snap) return { readers: await startSync(src, { force }) };
    const settled = p => p.then(readers => ({ readers }), e => {
      if (e instanceof CalDavError && e.status === 401) throw e;
      return { readers: snap.readers, error: e };
    });
    if (force) return now - snap.at < COOLDOWN_MS && !running.has(src.id) ? { readers: snap.readers } : settled(startSync(src, { force }));
    const due = now - snap.at >= SYNC_MS - SYNC_SLACK_MS && now - snap.triedAt >= (snap.error ? RETRY_MS : 0);
    if (due && wait) return settled(startSync(src));
    if (due) startSync(src).catch(() => {});
    return { readers: snap.readers, error: snap.error };
  }
  async function icloudReaders(c, opts) {
    const { readers, error } = await readersOf(icloudSource(c), opts);
    return { readers, stale: error ? ['iCloud 暫時連不到，顯示的是上次的資料'] : [] };
  }
  const feeds = feedStore(dataDir, clock);
  async function feedReaders(url, { force } = {}) {
    const f = await feeds.get(url, { force });
    return { stale: f.error ? [`「${f.name}」暫時連不到，顯示的是上次的資料`] : [], readers: [{ key: 'ics\n' + url, name: f.name, version: f.version, kind: 'ics',
      fetch: async (from, to, tz) => occurrences(f.comps, from, to, tz).map(e => ({ ...e, calendar: f.name })) }] };
  }
  // decisions/0003: the read-only sources this request's secrets name. They never fail a request.
  // `opts` ({ force, wait }, readersOf): the 更新 button asks every source now; the card waits for a due sync.
  // readers() → { readers, stale: [note text] }.
  function externals(s = {}, opts = {}) {
    const out = [];
    if (s.icloud_user && s.icloud_password) {
      const c = { url: icloud, user: s.icloud_user, password: s.icloud_password, label: 'iCloud' };
      out.push({ id: 'icloud\n' + c.user, kind: 'icloud', readers: () => icloudReaders(c, opts) });
    }
    for (const url of feedUrls(s.ics_urls).filter(validFeedUrl)) out.push({ id: 'ics\n' + url, kind: 'ics', readers: () => feedReaders(url, opts) });
    return out;
  }

  // §2 快取: events by (calendar, time zone, month), kept while the calendar's version (ctag, or a feed's hash) is
  // the one in the snapshot. A sync fills in new versions before the snapshot moves to them (syncSource), so a
  // request finds them here; only a month never read waits for its REPORT. Promises are cached so a prefetch and a
  // request share one; `list` is the result once in, for lookups that must not wait (cachedEvent).
  const cache = new Map();
  const CACHE_MAX = 96;
  const monthKey = (r, ym, tz) => [r.key, tz, ym].join('\n');
  const readMonth = (r, ym, tz) => {
    const tag = { source: r.kind, readonly: r.kind !== 'radicale' };
    return r.fetch(zonedToUtc(ym + '-01', tz), zonedToUtc(addMonths(ym, 1) + '-01', tz), tz).then(l => l.map(e => ({ ...e, ...tag })));
  };
  const keep = (key, entry) => { cache.delete(key); cache.set(key, entry); trim(cache, CACHE_MAX); };
  function monthEvents(r, ym, tz) {
    const key = monthKey(r, ym, tz), hit = cache.get(key);
    if (hit && hit.version === r.version) { keep(key, hit); return hit.events; }
    const entry = { rkey: r.key, tz, ym, version: r.version, events: readMonth(r, ym, tz) };
    entry.events.then(l => { entry.list = l; }, () => { if (cache.get(key) === entry) cache.delete(key); });
    keep(key, entry);
    return entry.events;
  }
  const monthsCached = rkey => [...cache.values()].filter(e => e.rkey === rkey);
  // A sync's read of a month it already has. Put in place with the new list (syncSource), not before: until then
  // requests still use the old list and its versions.
  async function fillMonth(r, ym, tz) {
    const list = await readMonth(r, ym, tz);
    return [monthKey(r, ym, tz), { rkey: r.key, tz, ym, version: r.version, events: Promise.resolve(list), list }];
  }
  // The event behind `uid` in Radicale's snapshot (the edit form opens without asking), or null.
  function cachedEvent(readers, uid) {
    const keys = new Set(readers.map(r => r.key));
    for (const e of cache.values()) if (keys.has(e.rkey)) { const hit = e.list?.find(x => x.uid === uid); if (hit) return hit; }
    return null;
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
      return { ...r.v, notes: r.v.stale.map(text => ({ tone: 'muted', text })) };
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
  // `opts` ({ force, wait }): see readersOf. Without them, nothing here touches the network once the months are in.
  async function load(c, from, to, secrets, opts = {}) {
    const exts = externals(secrets, opts);
    const deadline = Date.now() + budget;
    const extReaders = exts.map(x => x.readers()); // start now, alongside Radicale's
    for (const p of extReaders) p.catch(() => {});
    const { readers: own, error } = await readersOf(radicaleSource(c), opts);
    const cals = own.map(r => r.cal);
    const tz = tzOf(cals), f = from(tz), t = to(tz), months = monthsOf(f, t, tz);
    const read = rs => Promise.all(rs.flatMap(r => months.map(m => monthEvents(r, m, tz)))).then(l => l.flat());
    const [mine, ...others] = await Promise.all([read(own), ...exts.map((x, i) =>
      settle(x, extReaders[i].then(async v => ({ ...v, events: await read(v.readers) })), deadline, [tz, +f, +t].join('\n')))]);
    const ownNotes = error ? [{ tone: 'muted', text: 'Radicale 暫時連不到，顯示的是上次的資料' }] : [];
    // An event spanning two months comes back in both, and one event can sit in two sources (an invitation in
    // iCloud and in Radicale): one copy each, Radicale's first since it's the one we can edit.
    const seen = new Set();
    const events = [...mine, ...others.flatMap(o => o.events)].filter(e => {
      const id = `${e.uid}\n${+e.start}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return e.start < t && (e.end > f || +e.end === +e.start && e.start >= f);
    });
    return { cals, tz, events, notes: [...ownNotes, ...others.flatMap(o => o.notes)], readers: [...own, ...others.flatMap(o => o.readers)] };
  }
  // Radicale's calendars from the snapshot, for the form, settings and writes.
  const calsOf = async c => (await readersOf(radicaleSource(c))).readers.map(r => r.cal);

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

  // §9: after a write, back to that day's month view with a notice. Our own write is the one change we know of:
  // sync Radicale now (after any sync already running, which may have listed before the write) so it shows.
  async function after(secrets, day, notice, result) {
    await startSync(radicaleSource(need(secrets)), { chain: true }).catch(() => {});
    const { view } = await tools['calendar.month']({ date: day }, secrets);
    return { result, view, notice };
  }
  const dayOf = (times, tz) => (times.allday ? times.start : localTime(times.start, tz).slice(0, 10));

  async function month({ month, date } = {}, secrets, opts = {}) {
    const c = need(secrets), now = clock();
    let m = arg(month, MONTH, 'month');
    const d = arg(date, DAY, 'date');
    m ??= d?.slice(0, 7);
    const ym = tz => m ?? localTime(now, tz).slice(0, 7);
    const first = tz => zonedToUtc(ym(tz) + '-01', tz);
    const next = tz => zonedToUtc(addMonths(ym(tz), 1) + '-01', tz);
    const { readers, tz, events, notes } = await load(c, first, next, secrets, opts);
    const view = monthView(events, { now, tz, month: m, date: d, notes });
    const shown = view.children[1];
    // Warm the months「‹」「›」lead to; not awaited, failures just mean a fetch later.
    for (const k of readers) for (const n of [-1, 1]) monthEvents(k, addMonths(ym(tz), n), tz).catch(() => {});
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
      const { result, view, notes } = await month(input, secrets, { force: true });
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
        // From the snapshot: opening the form must not wait. Saving checks the ETag, so a change made on the
        // iPhone since the last sync is caught there (§2 寫入) instead of being overwritten.
        if (typeof uid !== 'string') throw new Error('uid 必填');
        const own = (await readersOf(radicaleSource(c))).readers;
        const ev = cachedEvent(own, uid);
        if (ev) {
          if (ev.recurring) throw new Error(RECURRING);
          const tz = tzOf(own.map(r => r.cal));
          return { result: { uid, title: ev.title }, view: formView({ ev, tz, etag: ev.etag }) };
        }
        const { tz, hit, ev: found } = await target(c, uid); // not read yet (another month, or the AI): ask
        return { result: { uid, title: found.title }, view: formView({ ev: found, tz, etag: hit.etag }) };
      }
      const cals = await calsOf(c);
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
      const cals = await calsOf(c);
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
        const cals = c ? await calsOf(c).catch(() => []) : [];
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
      await icloudList({ url: icloud, user: s.icloud_user, password: s.icloud_password, label: 'iCloud' }); // a real test, not the snapshot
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
            secrets, { wait: true });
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
