// What 0.6.0 promises when a server is slow, huge or hostile, and the shapes plugin spec 0.9 asks for (calendar-spec
// §2 連線的限制, §10). Its own fake CalDAV and feed servers: every knob is in `sv` and `feed`, reset before each test.
// Times are a tenth of the real ones: `limit` 700 ms for 7 s, `writeMin` 300 ms for 3 s.
import { test, before, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { app } from './plugin.js';
import { discoverHome, listCalendars, mayVisit } from './caldav.js';

const now = new Date('2026-11-16T02:30:00Z'); // 10:30 in Taipei
const sleep = ms => new Promise(r => setTimeout(r, ms));
const listen = h => new Promise(r => { const s = http.createServer(h).listen(0, '127.0.0.1', () => r(s)); });
const at = s => `http://127.0.0.1:${s.address().port}`;
const multistatus = b => `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${b}</multistatus>`;
const event = (uid, lines = []) => ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', `UID:${uid}`, 'DTSTART:20261116T010000Z', 'DTEND:20261116T020000Z',
  ...(lines.length ? lines : [`SUMMARY:行程 ${uid}`]), 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');

let radicale, other, feeds, sv, feed, dir, made;
// The CalDAV fake. `other` is a second host that must never be sent the password.
function caldav(req, res) {
  let body = '';
  req.on('data', c => { body += c; }).on('end', async () => {
    sv.log.push(req.method);
    if (req.method === 'PUT' && sv.put !== 'refuse') {
      if (req.headers['if-none-match'] === '*' && sv.store.has(req.url)) return res.writeHead(412).end();
      sv.store.set(req.url, { ics: body, etag: `"${++sv.v}"` });
      if (sv.put === 'silent') return; // stored, but the answer never comes
    }
    if (req.method === 'DELETE') { sv.store.delete(req.url); sv.v++; }
    await sleep(sv.delay);
    if (sv.redirect && req.method === 'PROPFIND') return res.writeHead(307, { location: sv.redirect }).end();
    if (req.method === 'PROPFIND') return res.writeHead(207).end(multistatus(sv.cals.map(c =>
      `<response><href>${sv.calHost}/u/${c.id}/</href><propstat><prop><displayname>${c.name}</displayname><resourcetype><collection/><C:calendar/></resourcetype>` +
      `<C:calendar-timezone>TZID:Asia/Taipei</C:calendar-timezone><getctag xmlns="http://calendarserver.org/ns/">${sv.v}</getctag></prop></propstat></response>`).join('')));
    if (req.method === 'REPORT') {
      if (sv.flood) { res.writeHead(207); return flood(res); }
      const uid = body.match(/<C:text-match[^>]*>([^<]*)</)?.[1];
      const hits = [...sv.store].filter(([h, r]) => h.startsWith(req.url) && (!uid || r.ics.includes('UID:' + uid)));
      return res.writeHead(207).end(multistatus(hits.map(([h, r]) => `<response><href>${sv.eventHost}${h}</href><propstat><prop><getetag>${r.etag}</getetag>` +
        `<C:calendar-data><![CDATA[${r.ics}]]></C:calendar-data></prop></propstat></response>`).join('')));
    }
    res.writeHead(req.method === 'PUT' ? 201 : 204).end();
  });
}
// 40 MB without a content-length, or until the reader hangs up.
function flood(res) {
  const chunk = Buffer.alloc(256 * 1024, 'A');
  let n = 0;
  const more = () => {
    if (res.destroyed) return;
    if (n >= 160) return res.end();
    n++; made.flood = n * chunk.length;
    if (res.write(chunk)) setImmediate(more); else res.once('drain', more);
  };
  more();
}
const small = (uid = 'f1') => event(uid, ['SUMMARY:補假']).replace('BEGIN:VCALENDAR', 'BEGIN:VCALENDAR\r\nX-WR-CALNAME:假日');

before(async () => {
  [radicale, other, feeds] = await Promise.all([
    listen(caldav),
    listen((req, res) => { made.other.push({ method: req.method, auth: req.headers.authorization }); req.resume(); res.writeHead(207).end(multistatus('')); }),
    listen(async (req, res) => {
      feed.hits.push(req.url);
      await sleep(feed.delay);
      if (feed.flood) { res.writeHead(200); return flood(res); }
      if (res.destroyed) return;
      res.writeHead(200).end(feed.body(req.url));
    }),
  ]);
});
beforeEach(() => {
  sv = { log: [], v: 1, delay: 0, put: 'ok', redirect: null, flood: false, calHost: '', eventHost: '', cals: [{ id: 'cal', name: '個人' }],
    store: new Map([['/u/cal/a.ics', { ics: event('a'), etag: '"a"' }]]) };
  feed = { hits: [], delay: 0, flood: false, body: () => small() };
  made = { other: [], flood: 0 };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-limits-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
after(() => { for (const s of [radicale, other, feeds]) { s.closeAllConnections(); s.close(); } });

const good = () => ({ caldav_url: at(radicale) + '/u/', caldav_user: 'u', caldav_password: 'pw' });
const plugin = ({ secrets = good, clock = () => now, ...opts } = {}) => {
  const p = app(clock, dir, opts);
  const s = () => (typeof secrets === 'function' ? secrets() : secrets);
  return { setup: () => p.setup(s()), card: () => p.cards.upcoming(s()),
    ...Object.fromEntries(Object.entries(p.tools).map(([k, f]) => [k.replace('calendar.', ''), input => f(input ?? {}, s())])) };
};
const timed = async p => { const t = Date.now(); const r = await p.then(v => ({ v }), e => ({ e })); return { ...r, ms: Date.now() - t }; };
const FAST = { limit: 700, writeMin: 300 };

// --- B1: the password only goes where the person said ---

test('password: a calendar on another host is refused, and the test connection says so', async () => {
  sv.calHost = at(other);
  await assert.rejects(plugin().list(), /別的主機/);
  const r = await plugin().setup();
  assert.deepEqual([r.ok, r.field], [false, 'caldav_url']);
  assert.match(r.error, /別的主機/);
  assert.doesNotMatch(r.error, /127\.0\.0\.1|pw/);
  assert.deepEqual(made.other, []);
});

test('password: an event on another host is neither changed nor deleted there', async () => {
  sv.eventHost = at(other);
  for (const go of [p => p.delete({ uid: 'a' }), p => p.update({ uid: 'a', title: 'x' })]) await assert.rejects(go(plugin()), /別的主機/);
  assert.deepEqual(made.other, []);
});

test('password: a redirect is followed on the same host only', async () => {
  sv.redirect = at(other) + '/u/';
  await assert.rejects(plugin().list(), /別的主機/);
  assert.deepEqual(made.other, []);
  const s = await listen((req, res) => { req.resume(); if (req.url === '/old/') return res.writeHead(301, { location: '/u/' }).end(); caldav(req, res); });
  sv.redirect = null;
  const cals = await listCalendars({ url: at(s) + '/old/', user: 'u', password: 'pw' });
  s.close();
  assert.deepEqual(cals.map(c => c.name), ['個人']);
});

test('password: iCloud may move between icloud.com hosts over https, nowhere else', async () => {
  const c = { url: 'https://caldav.icloud.com/', domain: 'icloud.com' };
  const ok = u => mayVisit(u, c);
  assert.deepEqual(['https://p12-caldav.icloud.com/1/', 'https://p12-caldav.icloud.com:443/1/', 'https://icloud.com/'].map(ok), [true, true, true]);
  assert.deepEqual(['http://p12-caldav.icloud.com/', 'https://icloud.com.evil.example/', 'https://evilicloud.com/', 'https://p1.icloud.com:8443/'].map(ok), [false, false, false, false]);
  assert.equal(mayVisit('https://p12-caldav.icloud.com/', { url: 'https://caldav.icloud.com/' }), false); // Radicale: the same origin only
  // the calendar home a server names is checked before it becomes the base for the rest
  const s = await listen((req, res) => { req.resume(); res.writeHead(207).end(multistatus(
    `<response><propstat><prop><current-user-principal><href>/p/</href></current-user-principal><C:calendar-home-set><href>${at(other)}/h/</href></C:calendar-home-set></prop></propstat></response>`)); });
  await assert.rejects(discoverHome({ url: at(s) + '/', user: 'u', password: 'pw' }), /別的主機/);
  s.close();
});

// --- B2: an answer within the host's 8 s, and never a wrong one about a write ---

test('slow: the first read gives up in time, goes on behind it, and the next one has it', async () => {
  sv.delay = 450;
  const p = plugin(FAST);
  const first = await timed(p.list());
  assert.match(first.e?.message ?? '', /回應太慢/);
  assert.ok(first.ms < 800, `${first.ms} ms`);
  await sleep(400);
  assert.deepEqual((await p.list()).result.events.map(e => e.uid), ['a']);
});

test('slow: create is not started when there is no time left for it; tried again it works', async () => {
  sv.delay = 450;
  const p = plugin(FAST);
  const first = await timed(p.create({ title: 'x', start: '2026-11-16T15:00' }));
  assert.match(first.e?.message ?? '', /沒有改動/);
  assert.ok(first.ms < 800, `${first.ms} ms`);
  await sleep(200);
  assert.equal(sv.store.size, 1);
  const again = await timed(p.create({ title: 'x', start: '2026-11-16T15:00' }));
  assert.ok(again.ms < 800, `${again.ms} ms`);
  // saved, but the calendar could not be read again in time: said, and no month that lacks the event
  assert.deepEqual([again.v?.notice, again.v?.view], ['已新增「x」，月曆稍後會更新', undefined]);
  assert.equal(sv.store.size, 2);
  await sleep(1000); // the sync went on
  assert.ok((await p.list()).result.events.some(e => e.title === 'x'));
});

test('slow: update and delete, given up while looking for the event, find it at once the next time', async () => {
  const p = plugin(FAST);
  await p.list();
  sv.delay = 350;
  for (const [go, done] of [[() => p.update({ uid: 'a', title: '改' }), /已更新「改」/], [() => p.delete({ uid: 'a' }), /已刪除/]]) {
    const first = await timed(go());
    assert.match(first.e?.message ?? '', /沒有改動/);
    assert.ok(first.ms < 800, `${first.ms} ms`);
    await sleep(500);
    const again = await timed(go());
    assert.match(again.v?.notice ?? String(again.e), done);
    assert.ok(again.ms < 800, `${again.ms} ms`);
    await sleep(1200); // its sync
  }
  assert.equal(sv.store.size, 0);
});

test('unsure: a create nobody answered can be sent again without making two; two on purpose are two', async () => {
  const p = plugin(FAST);
  await p.list();
  const x = { title: '看牙醫', start: '2026-11-16T15:00' };
  sv.put = 'silent';
  const first = await timed(p.create(x));
  assert.match(first.e?.message ?? '', /不確定有沒有存進去/);
  assert.ok(first.ms < 800, `${first.ms} ms`);
  sv.put = 'ok';
  assert.match((await p.create(x)).notice, /^已新增「看牙醫」/);
  assert.equal(sv.store.size, 2); // a and one dentist
  await p.create(x);
  assert.equal(sv.store.size, 3); // answered last time, so this is another one
});

test('unsure: nothing listening means nothing was saved, and says only that', async () => {
  const p = plugin({ ...FAST, secrets: { ...good(), caldav_url: 'http://127.0.0.1:1/u/' } });
  await assert.rejects(p.create({ title: 'x', start: '2026-11-16T15:00' }), /無法連線 Radicale/);
});

test('slow: 更新 and the card answer from the snapshot when a sync takes too long', async () => {
  const clock = { t: +now };
  const p = plugin({ limit: 2500, clock: () => new Date(clock.t) }); // syncs get limit − 2 s
  await p.month({});
  await sleep(100);
  sv.delay = 800;
  clock.t += 6 * 60e3;
  const r = await timed(p.sync({}));
  assert.ok(r.ms < 750, `${r.ms} ms`);
  assert.equal(r.v.result.synced, false);
  assert.deepEqual(r.v.result.notes, ['Radicale 回應比較慢，先顯示上次的資料']);
  const card = await timed(p.card());
  assert.ok(card.ms < 750 && card.v.view.children.some(c => c.type === 'agenda'));
});

// --- B3: sizes ---

test('size: a feed over 5 MB is stopped, named by its number, and not fetched again at once', async () => {
  feed.flood = true;
  const secrets = { ...good(), ics_urls: `${at(feeds)}/a.ics` };
  const p = plugin({ secrets });
  const r = await p.list();
  assert.deepEqual(r.result.events.map(e => e.uid), ['a']);
  assert.deepEqual(r.result.notes, ['第 1 個訂閱的行事曆讀不到：檔案太大（上限 5 MB）']);
  assert.ok(made.flood < 12e6, `${made.flood} bytes sent`);
  await p.list();
  assert.equal(feed.hits.length, 1);
  const s = await p.setup(); // the person pressing "test" does ask again
  assert.deepEqual([s.field, s.error], ['ics_urls', '第 1 個訂閱網址讀不到：檔案太大（上限 5 MB）']);
  assert.equal(feed.hits.length, 2);
});

test('size: a feed that grew too big keeps its last copy and says why; a big copy left by 0.5 is dropped', async () => {
  const clock = { t: +now }, secrets = { ...good(), ics_urls: `${at(feeds)}/a.ics` };
  const p = plugin({ secrets, clock: () => new Date(clock.t) });
  await p.list();
  feed.flood = true;
  clock.t += 20 * 60e3;
  await p.sync({});
  const r = await p.list();
  assert.deepEqual(r.result.notes, ['「假日」（第 1 個訂閱）檔案太大（上限 5 MB），顯示的是上次的資料']);
  assert.ok(r.result.events.some(e => e.uid === 'f1'));

  feed.flood = false;
  const f = path.join(dir, 'feeds', fs.readdirSync(path.join(dir, 'feeds')).find(n => n.endsWith('.ics')));
  fs.appendFileSync(f, Buffer.alloc(6 * 1024 * 1024, ' '));
  feed.hits = [];
  assert.ok((await plugin({ secrets }).list()).result.events.some(e => e.uid === 'f1'));
  assert.equal(feed.hits.length, 1); // not read from the disk
  assert.ok(fs.statSync(f).size < 1024);
});

test('size: all feeds together have a limit too', async () => {
  const pad = 'X-PAD:' + 'a'.repeat(4.5 * 1024 * 1024);
  feed.body = u => small('f' + u.replace(/\D/g, '')).replace('END:VCALENDAR', pad + '\r\nEND:VCALENDAR');
  const p = plugin({ secrets: { ...good(), ics_urls: [1, 2, 3].map(n => `${at(feeds)}/${n}.ics`).join('\n') } });
  const r = await p.list();
  assert.equal(r.result.events.filter(e => e.source === 'ics').length, 2);
  assert.equal(r.result.notes.length, 1);
  assert.match(r.result.notes[0], /^第 \d 個訂閱的行事曆讀不到：所有訂閱加起來太大（上限 10 MB）$/);
});

test('size: a CalDAV answer without an end is stopped', async () => {
  sv.flood = true;
  await assert.rejects(plugin().list(), /資料太大/);
  assert.ok(made.flood < 12e6, `${made.flood} bytes sent`);
});

// --- B4: clearing an address clears its copy ---

test('feeds: a cleared address takes its files along, also one still being fetched', async () => {
  const files = () => (fs.existsSync(path.join(dir, 'feeds')) ? fs.readdirSync(path.join(dir, 'feeds')).length : 0);
  let urls = `${at(feeds)}/a.ics\n${at(feeds)}/b.ics`;
  const p = plugin({ secrets: () => ({ ...good(), ics_urls: urls }) });
  await p.list();
  assert.equal(files(), 4);
  urls = `${at(feeds)}/b.ics`;
  await p.card(); // the host reads the card again when a value is cleared
  assert.equal(files(), 2);
  urls = '';
  await p.card();
  assert.equal(files(), 0);

  feed.delay = 150;
  urls = `${at(feeds)}/c.ics`;
  const reading = p.list();
  await sleep(50);
  urls = '';
  await p.card();
  await reading;
  assert.equal(files(), 0);

  // cleared while we were not running, and Radicale with it
  feed.delay = 0;
  urls = `${at(feeds)}/a.ics`;
  await p.list();
  assert.equal(files(), 2);
  await plugin({ secrets: {} }).card();
  assert.equal(files(), 0);
});

// --- B5, A2: what the model and the home page get ---

test('calendar.list: fits the 8000 characters the model gets, and says how many are left out', async () => {
  const uid = i => `6F9619FF-8B86-D011-B42D-00C04FC9${String(i).padStart(4, '0')}`;
  for (let i = 0; i < 100; i++) sv.store.set(`/u/cal/${i}.ics`, { ics: event(uid(i), [`SUMMARY:每週專案進度會議 ${i}`, 'LOCATION:3F 大會議室']), etag: `"${i}"` });
  const { result } = await plugin().list();
  assert.ok(JSON.stringify(result).length <= 8000);
  assert.ok(result.events.length > 30, `${result.events.length}`);
  assert.equal(result.events.length + result.omitted, 101);
  const small = (await plugin().list({ from: '2026-12-01' })).result;
  assert.deepEqual(small, { events: [], omitted: 0, notes: [] });
  sv.store = new Map([['/u/cal/a.ics', { ics: event('a', ['SUMMARY:' + '長'.repeat(9000)]), etag: '"a"' }]]);
  assert.equal((await plugin().list()).result.events.length, 1); // one huge title doesn't push itself out
});

test('calendar.event: notes too long for the model are cut with a word about it; the screen has all of them', async () => {
  sv.store.set('/u/cal/a.ics', { ics: event('a', ['SUMMARY:會議', 'DESCRIPTION:' + '字'.repeat(9000)]), etag: '"a"' });
  const r = await plugin().event({ uid: 'a', start: '2026-11-16T09:00' });
  assert.match(r.result.description, /字…（太長，後面沒有列出）$/);
  assert.ok(JSON.stringify(r.result).length <= 8000);
  assert.ok(JSON.stringify(r.view).includes('字'.repeat(9000)));
});

test('timeline: an array of what is on, every item with a title, at most 50, without the cancelled', async () => {
  sv.store.set('/u/cal/b.ics', { ics: event('b', ['LOCATION:3F']), etag: '"b"' }); // no SUMMARY
  sv.store.set('/u/cal/c.ics', { ics: event('c', ['SUMMARY:取消的', 'STATUS:CANCELLED']), etag: '"c"' });
  const { result } = await plugin().timeline({ from: '2026-11-16', to: '2026-11-17' });
  assert.deepEqual(result, [
    { uid: 'a', title: '行程 a', start: '2026-11-16T09:00', end: '2026-11-16T10:00', allday: false },
    { uid: 'b', title: '（無標題）', start: '2026-11-16T09:00', end: '2026-11-16T10:00', allday: false, location: '3F' },
  ]);
  for (let i = 0; i < 60; i++) sv.store.set(`/u/cal/x${i}.ics`, { ics: event('x' + i), etag: `"${i}"` });
  assert.equal((await plugin().timeline({ from: '2026-11-16', to: '2026-11-17' })).result.length, 50);
});

test('manifest: plugin spec 0.9', () => {
  const m = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url)));
  assert.equal(m.spec, '0.9');
  assert.deepEqual(m.permissions.network, { hosts: ['*.icloud.com'], from_secrets: ['caldav_url', 'ics_urls'] });
  const t = m.tools.find(t => t.name === m.timeline);
  assert.deepEqual([t.risk, t.input], ['read', { from: 'string', to: 'string' }]);
  for (const t of m.tools) {
    assert.ok(t.title.length >= 1 && t.title.length <= 20, t.name);
    assert.doesNotMatch(t.description, /notice/, t.name); // the model never sees it
  }
  assert.ok(m.tools.find(t => t.name === 'calendar.delete').input.title);
  assert.ok(m.tools.find(t => t.name === 'calendar.update').input.current_title);
});

// --- A5, A7: the host turns the model's simplified characters into traditional ones ---

test('titles sent along for the person to read never block a write', async () => {
  const p = plugin();
  assert.match((await p.update({ uid: 'a', current_title: '不一樣', title: '新的' })).notice, /已更新「新的」/);
  assert.match((await p.delete({ uid: 'a', title: '不一樣' })).notice, /已刪除「新的」/);
});

test('a calendar whose name has simplified characters can still be chosen, by the code in the error', async () => {
  sv.cals = [{ id: 'cal', name: '個人' }, { id: '5B2E-9', name: '工作会议' }];
  const p = plugin();
  const asModel = '工作會議'; // what arrives when the model copies the name
  const e = await p.create({ title: 'x', start: '2026-11-16T15:00', calendar: asModel }).then(() => null, e => e);
  assert.match(e.message, /沒有叫「工作會議」的行事曆/);
  const code = e.message.match(/工作会议（代號 ([^）]+)）/)?.[1];
  assert.equal(code, '5B2E-9');
  assert.doesNotMatch(e.message, /\/u\//); // the path has the account name in it
  assert.equal((await p.create({ title: 'x', start: '2026-11-16T15:00', calendar: code })).result.calendar, '工作会议');

  await assert.rejects(p.settings({ calendar: asModel }), /工作会议（代號 5B2E-9）/);
  assert.equal(fs.existsSync(path.join(dir, 'settings.json')), false);
  await p.settings({ calendar: code });
  assert.equal((await p.create({ title: 'y', start: '2026-11-16T15:00' })).result.calendar, '工作会议');
  assert.equal((await p.settings({})).view.children.find(c => c.name === 'calendar').value, '工作会议');
});

test('a default calendar that no longer exists: saved in the first one, and said', async () => {
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ calendar: '工作會議' })); // what 0.5 could leave behind
  const r = await plugin().create({ title: 'x', start: '2026-11-16T15:00' });
  assert.equal(r.notice, '已新增「x」。找不到設定裡的預設行事曆，存進「個人」');
});

// --- B6 ---

test('setup: the message about addresses says when http is fine', async () => {
  const r = await plugin({ secrets: { ...good(), ics_urls: 'ftp://x' } }).setup();
  assert.equal(r.error, '第 1 個訂閱網址格式不對，要用 https:// 或 webcal:// 開頭；家裡的伺服器可以用 http://');
  assert.equal((await plugin({ secrets: { ...good(), ics_urls: `${at(feeds)}/a.ics` } }).setup()).ok, true);
});
