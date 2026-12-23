// Two layers: the real process the way the Jarvis host runs it (key, manifest, x-plugin-secrets header), and the card
// and tools against a fake Radicale through app(), called with secrets the way the kit calls them.
// `node .jarvis-sdk/bin/jarvis-plugin.js check` goes further and checks the views against the component rules.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { app } from './plugin.js';
import { zonedToUtc } from './caldav.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(here, 'manifest.json'), 'utf8'));
const KEY = 'test-key';
let proc, base, dataDir, appDir, radicale, secrets, closeFake;

const call = (route, body, key = KEY, sec) => fetch(base + route, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { 'x-plugin-key': key, 'content-type': 'application/json',
    ...sec && { 'x-plugin-secrets': Buffer.from(JSON.stringify(sec)).toString('base64url') } },
  body: body === undefined ? undefined : JSON.stringify(body),
});

// --- fake Radicale: one calendar, resources by href with ETags; honours If-Match / If-None-Match ---
const ics = lines => ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', ...lines, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
const SEED = {
  '/u/cal/a.ics': ics(['UID:standup', 'DTSTART;TZID=Asia/Taipei:20261116T100000', 'DTEND;TZID=Asia/Taipei:20261116T110000',
    'SUMMARY:站會', 'LOCATION:3F', 'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC', 'BEGIN:VALARM', 'TRIGGER:-PT10M', 'END:VALARM']),
  '/u/cal/b.ics': ics(['UID:weekly', 'RECURRENCE-ID:20261118T020000Z', 'DTSTART:20261118T020000Z', 'DURATION:PT1H', 'SUMMARY:週會']),
  '/u/cal/c.ics': ics(['UID:xmas', 'DTSTART;VALUE=DATE:20261225', 'SUMMARY:聖誕節']),
};
let store, etagN, sabotage; // sabotage: the next PUT/DELETE finds the event changed elsewhere first
// account: 'ready' has the seeded calendar; 'empty' is a fresh Radicale until a MKCALENDAR; 'locked' refuses MKCALENDAR.
let account, made;
const reset = () => { store = new Map(Object.entries(SEED).map(([h, d]) => [h, { ics: d, etag: `"e${etagN = (etagN ?? 0) + 1}"` }])); sabotage = false; account = 'ready'; made = []; log = []; };
const EMPTY = `<?xml version="1.0"?><multistatus xmlns="DAV:"><response><href>/u/</href><propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response></multistatus>`;
const multistatus = body => `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${body}</multistatus>`;
// The ctag follows every change to the store, the way Radicale's does.
const ctag = () => [...store].map(([h, r]) => h + r.etag).join();
const PROPFIND = () => multistatus(`<response><href>/u/cal/</href><propstat><prop><displayname>個人</displayname>
  <resourcetype><collection/><C:calendar/></resourcetype><C:calendar-timezone>BEGIN:VTIMEZONE&#13;
TZID:Asia/Taipei&#13;
END:VTIMEZONE</C:calendar-timezone><getctag xmlns="http://calendarserver.org/ns/">${ctag()}</getctag></prop></propstat></response>`);
let log; // methods the fake has served since reset()
// What the iPhone does: change an event on the server, with a new ETag.
const editElsewhere = (uid, title) => {
  const r = [...store.values()].find(x => x.ics.includes('UID:' + uid));
  r.ics = r.ics.replace(/SUMMARY:[^\r\n]*/, 'SUMMARY:' + title); r.etag = `"e${++etagN}"`;
};
const report = body => {
  const uid = body.match(/<C:text-match[^>]*>([^<]*)</)?.[1];
  const hits = [...store].filter(([, r]) => !uid || r.ics.includes('UID:' + uid));
  return multistatus(hits.map(([h, r]) => `<response><href>${h}</href><propstat><prop><getetag>${r.etag}</getetag>` +
    `<C:calendar-data><![CDATA[${r.ics}]]></C:calendar-data></prop></propstat></response>`).join(''));
};
let radicaleDown = false;
function radicaleHandler(req, res, body) {
  if (radicaleDown) return res.writeHead(503).end();
  if (req.headers.authorization !== 'Basic ' + Buffer.from('u:pw').toString('base64')) return res.writeHead(401).end();
  const cur = store.get(req.url);
  if ((req.method === 'PUT' || req.method === 'DELETE') && sabotage && cur) {
    sabotage = false;
    cur.ics = cur.ics.replace(/SUMMARY:[^\r\n]*/, 'SUMMARY:別處改的'); cur.etag = `"e${++etagN}"`;
  }
  log.push(req.method);
  if (req.method === 'PROPFIND') return res.writeHead(207).end(account === 'ready' ? PROPFIND() : EMPTY);
  if (req.method === 'MKCALENDAR') {
    if (account === 'locked') return res.writeHead(403).end();
    made.push({ url: req.url, body }); account = 'ready';
    return res.writeHead(201).end();
  }
  if (req.method === 'REPORT') return res.writeHead(207).end(report(body));
  const im = req.headers['if-match'], inm = req.headers['if-none-match'];
  if ((inm === '*' && cur) || (im && im !== cur?.etag)) return res.writeHead(412).end();
  if (req.method === 'PUT') { store.set(req.url, { ics: body, etag: `"e${++etagN}"` }); return res.writeHead(cur ? 204 : 201).end(); }
  if (req.method === 'DELETE') { store.delete(req.url); return res.writeHead(204).end(); }
  res.writeHead(405).end();
}

const now = zonedToUtc('2026-11-16T10:30', 'Asia/Taipei');
// Bind the current `secrets` the way kit 0.4 does: cards(secrets), tools(input, secrets).
const plugin = () => {
  const p = app(() => now, appDir);
  return {
    cards: { upcoming: () => p.cards.upcoming(secrets) },
    tools: Object.fromEntries(Object.entries(p.tools).map(([k, f]) => [k, input => f(input, secrets)])),
  };
};
const good = () => ({ caldav_url: radicale + '/u/', caldav_user: 'u', caldav_password: 'pw' });
const byUid = uid => [...store.values()].find(r => r.ics.includes('UID:' + uid))?.ics;

before(async () => {
  const fake = http.createServer((req, res) => { let b = ''; req.on('data', c => { b += c; }).on('end', () => radicaleHandler(req, res, b)); });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  radicale = `http://127.0.0.1:${fake.address().port}`;
  closeFake = () => fake.close();

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `${manifest.id}-test-`));
  const port = await new Promise(resolve => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [path.join(here, 'plugin.js')], { env: { PORT: String(port), PLUGIN_KEY: KEY, DATA_DIR: dataDir, SystemRoot: process.env.SystemRoot ?? '' }, stdio: ['ignore', 'inherit', 'inherit'] });
  for (let i = 0; i < 50; i++) {
    try { if ((await call('/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('plugin did not start');
});
beforeEach(() => {
  reset();
  secrets = good();
  if (appDir) fs.rmSync(appDir, { recursive: true, force: true });
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), `${manifest.id}-app-`));
});
after(() => { closeFake?.(); proc?.kill(); for (const d of [dataDir, appDir]) if (d) fs.rmSync(d, { recursive: true, force: true }); });

// --- the process ---

test('process: refuses requests without the key, serves its manifest', async () => {
  assert.equal((await call('/manifest', undefined, 'wrong')).status, 401);
  assert.deepEqual(await (await call('/manifest')).json(), manifest);
});

test('process: without secrets the card asks for setup and tools fail with the same hint', async () => {
  const card = await (await call('/cards/upcoming')).json();
  assert.deepEqual([card.view.type, card.view.tone], ['callout', 'warn']);
  assert.match(card.view.text, /市集頁的「已安裝」/);
  assert.doesNotMatch(card.view.text, /#\/dev\/plugins/);
  for (const t of ['calendar.list', 'calendar.create', 'calendar.delete']) {
    const r = await call(`/tools/${t}`, { uid: 'x', title: 'x', start: '2026-11-16T10:00' });
    assert.equal(r.status, 500);
    assert.match((await r.json()).error, /尚未設定 Radicale/);
  }
});

test('process: x-plugin-secrets reaches the card and tools', async () => {
  const card = await (await call('/cards/upcoming', undefined, KEY, good())).json();
  assert.notEqual(card.view.type, 'callout'); // the process uses the real clock, so whether there are events depends on today
  const r = await call('/tools/calendar.list', { from: '2026-11-16' }, KEY, good());
  assert.deepEqual((await r.json()).result.events.map(e => e.uid), ['standup']);
});

test('process: /health carries setup (spec 0.4), ok only when Radicale answers', async () => {
  const health = async sec => (await (await call('/health', undefined, KEY, sec)).json());
  assert.deepEqual(await health(good()), { ok: true, version: manifest.version, setup: { ok: true } });
  const none = await health();
  assert.equal(none.ok, true);
  assert.deepEqual([none.setup.ok, none.setup.field], [false, 'caldav_url']);
});

test('setup: points at the field that is wrong', async () => {
  const s = sec => app(() => now, appDir).setup(sec);
  const field = async sec => (await s(sec)).field;
  assert.equal(await field({ ...good(), caldav_user: '' }), 'caldav_user');
  assert.equal(await field({ ...good(), caldav_url: 'radicale' }), 'caldav_url');
  assert.equal(await field({ ...good(), caldav_password: 'nope' }), 'caldav_password');
  assert.equal(await field({ ...good(), caldav_url: 'http://127.0.0.1:1/u/' }), 'caldav_url');
  const bad = await s({ ...good(), caldav_password: 'nope' });
  assert.doesNotMatch(bad.error, /nope/);
  assert.deepEqual(await s(good()), { ok: true });
  assert.deepEqual(made, []);
});

test('setup: a fresh Radicale account gets one calendar; one that refuses MKCALENDAR says so', async () => {
  const s = () => app(() => now, appDir).setup(good());
  account = 'empty';
  assert.deepEqual(await s(), { ok: true });
  assert.equal(made.length, 1);
  assert.match(made[0].url, /^\/u\/[\da-f-]{36}\/$/);
  assert.match(made[0].body, /<D:displayname>行事曆<\/D:displayname>[\s\S]*<C:comp name="VEVENT"\/>/);
  assert.deepEqual(await s(), { ok: true });
  assert.equal(made.length, 1); // the second test finds it and makes nothing
  account = 'locked';
  const r = await s();
  assert.deepEqual([r.ok, r.field], [false, 'caldav_url']);
  assert.match(r.error, /沒有行事曆/);
});

test('manifest: setup only labels declared secrets, settings is a declared tool', () => {
  assert.deepEqual(Object.keys(manifest.setup.secrets), manifest.permissions.secrets);
  const t = manifest.tools.find(t => t.name === manifest.setup.settings);
  assert.ok(t && ['read', 'internal'].includes(t.risk));
});

// --- reading (v0.1) ---

test('card: next 3 days from Radicale, in the calendar time zone', async () => {
  const { view } = await plugin().cards.upcoming();
  const agendas = view.children.filter(c => c.type === 'agenda');
  assert.deepEqual(agendas.map(a => a.items.map(i => [i.time, i.text])), [
    [['10:00–11:00', '站會 · 進行中']],
    [['10:00–11:00', '週會']],
  ]);
});

test('card: wrong password shows an error callout, missing password counts as not set up', async () => {
  secrets = { ...good(), caldav_password: 'nope' };
  assert.deepEqual((await plugin().cards.upcoming()).view.tone, 'error');
  secrets = { ...good(), caldav_password: '' };
  assert.deepEqual((await plugin().cards.upcoming()).view.tone, 'warn');
});

test('calendar.list: local times, defaults, validation', async () => {
  const { tools } = plugin();
  const all = (await tools['calendar.list']({ from: '2026-11-16', to: '2026-12-31' })).result.events;
  assert.deepEqual(all.map(e => [e.uid, e.start, e.end, e.allday, e.recurring]), [
    ['standup', '2026-11-16T10:00', '2026-11-16T11:00', undefined, undefined], // only what is true is listed
    ['weekly', '2026-11-18T10:00', '2026-11-18T11:00', undefined, true],
    ['xmas', '2026-12-25', '2026-12-25', true, undefined], // all-day end is the last day, inclusive
  ]);
  assert.equal(all[0].calendar, '個人');
  assert.deepEqual((await tools['calendar.list']({})).result.events.map(e => e.uid), ['standup']); // today only
  assert.deepEqual((await tools['calendar.list']({ from: '2026-11-16T10:45' })).result.events.map(e => e.uid), ['standup']);
  await assert.rejects(tools['calendar.list']({ from: '2026-11-01', to: '2027-01-15' }), /62/);
  await assert.rejects(tools['calendar.list']({ from: '11/16' }), /from 格式/);
  await assert.rejects(tools['calendar.list']({ from: '2026-11-20', to: '2026-11-10' }), /晚於/);
});

test('calendar.month and calendar.event return views', async () => {
  const { tools } = plugin();
  const m = await tools['calendar.month']({ month: '2026-12' });
  assert.deepEqual(m.result, { month: '2026-12', date: '2026-12-01', events: 1 });
  assert.equal(m.view.children[1].days.find(d => d.date === '2026-12-25').items[0].text, '聖誕節');

  const e = await tools['calendar.event']({ uid: 'standup', start: '2026-11-16T10:00' });
  assert.equal(e.result.title, '站會');
  assert.deepEqual(e.view.children[1].items.map(i => i.value), ['11/16（一） 10:00–11:00', '3F', '個人', '進行中']);
  const w = await tools['calendar.event']({ uid: 'weekly', start: '2026-11-18T10:00' });
  assert.equal(w.view.children[1].type, 'callout'); // recurring: edit on iPhone
  await assert.rejects(tools['calendar.event']({ uid: 'standup', start: '2026-11-17T10:00' }), /找不到/);
  await assert.rejects(tools['calendar.event']({ uid: 'standup' }), /start 必填/);
});

// --- writing (v0.2) ---

test('create: timed event with default 1h end, written as UTC, then that day\'s month view', async () => {
  const r = await plugin().tools['calendar.create']({ title: '看牙醫', start: '2026-11-20T15:00', location: '中山路', notes: 'a, b\nc' });
  assert.equal(r.notice, '已新增「看牙醫」');
  assert.equal(r.view.children[1].selected, '2026-11-20');
  const stored = store.get(`/u/cal/${r.result.uid}.ics`).ics;
  assert.match(stored, /DTSTART:20261120T070000Z\r\nDTEND:20261120T080000Z/);
  assert.match(stored, /DESCRIPTION:a\\, b\\nc/);
  const listed = (await plugin().tools['calendar.list']({ from: '2026-11-20' })).result.events;
  assert.deepEqual(listed.map(e => [e.title, e.start, e.end, e.location]), [['看牙醫', '2026-11-20T15:00', '2026-11-20T16:00', '中山路']]);
});

test('create: all-day from a date-only start, multi-day end inclusive, form datetime trimmed', async () => {
  const { tools } = plugin();
  const a = await tools['calendar.create']({ title: '旅行', start: '2026-11-20', end: '2026-11-22' });
  assert.match(store.get(`/u/cal/${a.result.uid}.ics`).ics, /DTSTART;VALUE=DATE:20261120\r\nDTEND;VALUE=DATE:20261123/);
  const b = await tools['calendar.create']({ title: '假日', allday: true, start: '2026-11-21T09:00' }); // what the form sends
  assert.match(store.get(`/u/cal/${b.result.uid}.ics`).ics, /DTSTART;VALUE=DATE:20261121\r\nDTEND;VALUE=DATE:20261122/);
  await assert.rejects(tools['calendar.create']({ title: 'x', start: '2026-11-20T10:00', end: '2026-11-20T09:00' }), /之後/);
  await assert.rejects(tools['calendar.create']({ title: ' ', start: '2026-11-20T10:00' }), /title 必填/);
  await assert.rejects(tools['calendar.create']({ title: 'x', start: '2026-11-20T10:00', calendar: '公司' }), /沒有叫「公司」/);
});

test('update: changes only what was sent and keeps alarms and unknown properties', async () => {
  const r = await plugin().tools['calendar.update']({ uid: 'standup', title: '站會（改）', location: '' });
  assert.equal(r.notice, '已更新「站會（改）」');
  const stored = byUid('standup');
  assert.match(stored, /SUMMARY:站會（改）/);
  assert.doesNotMatch(stored, /LOCATION/);
  assert.match(stored, /DTSTART;TZID=Asia\/Taipei:20261116T100000/); // times untouched
  assert.match(stored, /X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC/);
  assert.match(stored, /BEGIN:VALARM\r\nTRIGGER:-PT10M\r\nEND:VALARM/);
  assert.match(stored, /SEQUENCE:1/);
});

test('update: moving only the end keeps the start; moving the start resets the end to +1h', async () => {
  const { tools } = plugin();
  await tools['calendar.update']({ uid: 'standup', end: '2026-11-16T12:00' });
  assert.match(byUid('standup'), /DTSTART:20261116T020000Z\r\nDTEND:20261116T040000Z/);
  await tools['calendar.update']({ uid: 'standup', start: '2026-11-17T09:00' });
  assert.match(byUid('standup'), /DTSTART:20261117T010000Z\r\nDTEND:20261117T020000Z/);
  await assert.rejects(tools['calendar.update']({ uid: 'standup' }), /沒有要改的欄位/);
});

test('recurring events can be read but not edited, deleted or opened in the form', async () => {
  const { tools } = plugin();
  for (const [t, input] of [['calendar.update', { uid: 'weekly', title: 'x' }], ['calendar.delete', { uid: 'weekly' }], ['calendar.form', { uid: 'weekly' }]]) {
    await assert.rejects(tools[t](input), /重複行程/);
  }
  assert.match(byUid('weekly'), /SUMMARY:週會/);
});

test('412: changed elsewhere between read and write → no retry, show the latest version', async () => {
  const { tools } = plugin();
  sabotage = true;
  const r = await tools['calendar.update']({ uid: 'standup', title: '我改的' });
  assert.deepEqual([r.notice, r.result.conflict], ['行程在別處被改過，已重新載入', true]);
  assert.equal(r.view.children[0].text, '別處改的');
  assert.match(byUid('standup'), /SUMMARY:別處改的/);
  sabotage = true;
  const d = await tools['calendar.delete']({ uid: 'standup' });
  assert.equal(d.notice, '行程在別處被改過，已重新載入');
  assert.ok(byUid('standup')); // not deleted
});

test('changed on the iPhone while the form or the event was open → conflict, the iPhone version stays', async () => {
  const { tools } = plugin();
  const form = (await tools['calendar.form']({ uid: 'standup' })).view;
  editElsewhere('standup', 'iPhone 改的');
  const r = await tools['calendar.update']({ ...form.submit.input, title: '我改的' });
  assert.deepEqual([r.notice, r.result.conflict], ['行程在別處被改過，已重新載入', true]);
  assert.equal(r.view.children[0].text, 'iPhone 改的');
  assert.match(byUid('standup'), /SUMMARY:iPhone 改的/);

  const shown = (await tools['calendar.event']({ uid: 'standup', start: '2026-11-16T10:00' })).view;
  const del = shown.children.at(-1).children.find(b => b.label === '刪除').action;
  editElsewhere('standup', '又改了');
  const d = await tools[del.tool](del.input);
  assert.equal(d.notice, '行程在別處被改過，已重新載入');
  assert.ok(byUid('standup')); // not deleted

  // Without an etag (the AI's calls) the write goes through as before.
  assert.equal((await tools['calendar.update']({ uid: 'standup', title: 'AI 改的' })).notice, '已更新「AI 改的」');
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
// A plugin whose clock the test moves (decisions/0004 counts minutes).
const timed = (opts = {}) => {
  const clock = { t: +now };
  const p = app(() => new Date(clock.t), appDir, opts);
  return { clock, cards: { upcoming: () => p.cards.upcoming(secrets) },
    tools: Object.fromEntries(Object.entries(p.tools).map(([k, f]) => [k, input => f(input, secrets)])) };
};
const count = m => log.filter(x => x === m).length;

test('snapshot: after the first read nothing asks Radicale; a change elsewhere shows within 5 minutes or on 更新', async () => {
  await sleep(100); // earlier tests' background prefetches land here otherwise
  log.length = 0;
  const { clock, tools } = timed();
  await tools['calendar.month']({ date: '2026-11-16' });
  // November, then October and December in the background (real HTTP, so wait for them).
  for (let i = 0; i < 100 && count('REPORT') < 3; i++) await sleep(10);
  assert.deepEqual([count('PROPFIND'), count('REPORT')], [1, 3]);

  // Days, an event, both forms, the AI's list: all from the snapshot.
  log.length = 0;
  for (const date of ['2026-11-17', '2026-11-20']) await tools['calendar.month']({ date });
  await tools['calendar.event']({ uid: 'standup', start: '2026-11-16T10:00' });
  const form = (await tools['calendar.form']({ uid: 'standup' })).view;
  assert.equal(form.children[0].value, '站會');
  await tools['calendar.form']({ date: '2026-11-20' });
  await tools['calendar.list']({ from: '2026-12-01', to: '2026-12-31' });
  await sleep(50);
  assert.deepEqual(log, []);

  editElsewhere('standup', 'iPhone 改的');
  const title = async () => (await tools['calendar.list']({ from: '2026-11-16' })).result.events[0].title;
  clock.t += 4 * 60e3;
  assert.equal(await title(), '站會');
  assert.deepEqual(log, []);
  clock.t += 60e3; // 5 minutes: answered from the snapshot at once, synced behind it
  assert.equal(await title(), '站會');
  for (let i = 0; i < 100 && count('REPORT') < 3; i++) await sleep(10);
  assert.equal(await title(), 'iPhone 改的');
  assert.deepEqual([count('PROPFIND'), count('REPORT')], [1, 3]); // the months already read, read again

  // 更新 pressed twice at once: one sync. Again within 5 s of it: the snapshot, and nobody is told.
  editElsewhere('standup', '又改了');
  log.length = 0;
  clock.t += 6e3; // a sync finished just now (the one above) would answer from the snapshot
  const both = await Promise.all([1, 2].map(() => tools['calendar.sync']({ date: '2026-11-16' })));
  assert.deepEqual(both.map(r => r.notice), ['已重新讀取所有行事曆', '已重新讀取所有行事曆']);
  assert.deepEqual([count('PROPFIND'), count('REPORT')], [1, 3]); // forced: every month, ctag or not
  assert.equal(await title(), '又改了');
  log.length = 0;
  clock.t += 4e3;
  assert.equal((await tools['calendar.sync']({ date: '2026-11-16' })).notice, '已重新讀取所有行事曆');
  assert.deepEqual(log, []);
  clock.t += 2e3;
  await tools['calendar.sync']({ date: '2026-11-16' });
  assert.equal(count('PROPFIND'), 1);
});

test('snapshot: the card waits for a due sync; Radicale down keeps the last one and says so', async () => {
  await sleep(100);
  const { clock, cards } = timed();
  await cards.upcoming();
  editElsewhere('standup', 'iPhone 改的');
  clock.t += 5 * 60e3;
  const agenda = v => v.children.find(c => c.type === 'agenda').items.map(i => i.text);
  assert.deepEqual(agenda((await cards.upcoming()).view), ['iPhone 改的 · 進行中']); // nobody waits on the card
  radicaleDown = true;
  clock.t += 5 * 60e3;
  const v = (await cards.upcoming()).view;
  radicaleDown = false;
  assert.deepEqual(agenda(v), ['iPhone 改的 · 進行中']);
  assert.equal(v.children.at(-1).text, 'Radicale 暫時連不到，顯示的是上次的資料');
});

test('delete: removes the event and returns that day', async () => {
  const r = await plugin().tools['calendar.delete']({ uid: 'xmas' });
  assert.equal(r.notice, '已刪除「聖誕節」');
  assert.equal(r.view.children[1].selected, '2026-12-25');
  assert.equal(byUid('xmas'), undefined);
  await assert.rejects(plugin().tools['calendar.delete']({ uid: 'xmas' }), /找不到/);
});

test('form: new on a date, edit prefilled with all-day end inclusive', async () => {
  const { tools } = plugin();
  const n = (await tools['calendar.form']({ date: '2026-11-20' })).view;
  assert.equal(n.submit.tool, 'calendar.create');
  assert.equal(n.children.find(f => f.name === 'start').value, '2026-11-20T09:00');
  const trip = await tools['calendar.create']({ title: '旅行', start: '2026-11-20', end: '2026-11-22' });
  const e = (await tools['calendar.form']({ uid: trip.result.uid })).view;
  assert.deepEqual(e.submit.input, { uid: trip.result.uid, etag: store.get(`/u/cal/${trip.result.uid}.ics`).etag });
  assert.deepEqual(['title', 'allday', 'start', 'end'].map(n => { const f = e.children.find(c => c.name === n); return f.value ?? f.checked; }),
    ['旅行', true, '2026-11-20T00:00', '2026-11-22T00:00']);
  assert.equal(e.children.some(c => c.name === 'calendar'), false);
});

test('settings: form, validation, saved values used by the card; a broken file means defaults', async () => {
  const { tools, cards } = plugin();
  const form = (await tools['calendar.settings']({})).view;
  assert.deepEqual(form.children.map(c => [c.name, c.value]), [['timezone', ''], ['days', 3], ['calendar', '個人']]);
  const zone = form.children[0];
  assert.equal(zone.type, 'select');
  assert.deepEqual(zone.options.slice(0, 2), [{ value: '', label: '跟行事曆一樣（台北）' }, { value: 'Asia/Taipei', label: '台北（UTC+8）' }]);
  // A zone saved earlier that isn't in the short list stays selectable.
  await tools['calendar.settings']({ timezone: 'America/Sao_Paulo' });
  assert.ok((await tools['calendar.settings']({})).view.children[0].options.some(o => o.value === 'America/Sao_Paulo'));
  await assert.rejects(tools['calendar.settings']({ timezone: 'Mars/Base' }), /不認得的時區/);
  await assert.rejects(tools['calendar.settings']({ days: 20 }), /1–14/);
  assert.equal((await tools['calendar.settings']({ timezone: 'Europe/London', days: 1 })).notice, '已儲存設定');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(appDir, 'settings.json'), 'utf8')), { timezone: 'Europe/London', days: 1 });
  // 10:30 Taipei is 02:30 in London: still the 16th, but stand-up (02:00–03:00 UTC) shows in London time, one day only
  const titles = (await cards.upcoming()).view.children.filter(c => c.title).map(c => c.text);
  assert.deepEqual(titles, ['今天 · 11/16（一）']);
  fs.writeFileSync(path.join(appDir, 'settings.json'), '{broken');
  assert.equal((await cards.upcoming()).view.children.filter(c => c.title).length, 2); // days back to 3, tz back to Taipei
});

// --- other sources (v0.5, decisions/0003): read-only iCloud and subscribed feeds next to Radicale ---

let icloudBase, feedBase, icloudMode, feedHits, closeOthers;
const ICLOUD_EVENTS = ics(['UID:ic-weekly', 'DTSTART;TZID=Asia/Taipei:20261116T103000', 'DTEND;TZID=Asia/Taipei:20261116T113000',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4', 'SUMMARY:iCloud 會議']);
const FEED = ['BEGIN:VCALENDAR', 'X-WR-CALNAME:台灣假日', 'BEGIN:VEVENT', 'UID:holiday', 'DTSTART;VALUE=DATE:20261117', 'SUMMARY:補假',
  'END:VEVENT', 'BEGIN:VEVENT', 'UID:standup', 'DTSTART;TZID=Asia/Taipei:20261116T100000', 'DTEND;TZID=Asia/Taipei:20261116T110000',
  'SUMMARY:站會（訂閱裡也有）', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
const xmlEsc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
function icloudHandler(req, res) {
  if (icloudMode === 'down') return res.writeHead(503).end();
  if (req.headers.authorization !== 'Basic ' + Buffer.from('me@icloud.com:app-pw').toString('base64')) return res.writeHead(401).end();
  const ms = b => res.writeHead(207).end(multistatus(b));
  const go = () => {
    if (req.method === 'PROPFIND' && req.url === '/') return ms('<response><href>/</href><propstat><prop><current-user-principal><href>/123/principal/</href></current-user-principal></prop></propstat></response>');
    if (req.method === 'PROPFIND' && req.url === '/123/principal/') return ms(`<response><href>/123/principal/</href><propstat><prop><C:calendar-home-set><href>${icloudBase}/123/calendars/</href></C:calendar-home-set></prop></propstat></response>`);
    if (req.method === 'PROPFIND' && req.url === '/123/calendars/') return ms(
      '<response><href>/123/calendars/</href><propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response>' +
      '<response><href>/123/calendars/work/</href><propstat><prop><displayname>工作</displayname><resourcetype><collection/><C:calendar/></resourcetype>' +
      '<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set><getctag xmlns="http://calendarserver.org/ns/">w1</getctag></prop></propstat></response>' +
      '<response><href>/123/calendars/tasks/</href><propstat><prop><displayname>提醒事項</displayname><resourcetype><collection/><C:calendar/></resourcetype>' +
      '<C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set></prop></propstat></response>');
    // iCloud may ignore <C:expand>: the master comes back with its RRULE.
    if (req.method === 'REPORT' && req.url === '/123/calendars/work/') return ms(`<response><href>/123/calendars/work/x.ics</href><propstat><prop><getetag>"i1"</getetag><C:calendar-data>${xmlEsc(ICLOUD_EVENTS)}</C:calendar-data></prop></propstat></response>`);
    res.writeHead(404).end(); // includes a REPORT on the reminders list, which would fail the test
  };
  if (icloudMode === 'slow') setTimeout(go, 400); else go();
}
function feedHandler(req, res) {
  feedHits.push({ url: req.url, inm: req.headers['if-none-match'] });
  if (req.url !== '/holidays.ics') return res.writeHead(404).end();
  if (req.headers['if-none-match'] === '"f1"') return res.writeHead(304).end();
  res.writeHead(200, { 'content-type': 'text/calendar', etag: '"f1"' }).end(FEED);
}
before(async () => {
  const serve = h => new Promise(r => { const s = http.createServer((req, res) => { req.resume().on('end', () => h(req, res)); }).listen(0, '127.0.0.1', () => r(s)); });
  const [a, b] = await Promise.all([serve(icloudHandler), serve(feedHandler)]);
  icloudBase = `http://127.0.0.1:${a.address().port}`;
  feedBase = `http://127.0.0.1:${b.address().port}`;
  closeOthers = () => { a.close(); b.close(); };
});
beforeEach(() => { icloudMode = 'ok'; feedHits = []; });
after(() => closeOthers?.());

const everything = () => ({ ...good(), icloud_user: 'me@icloud.com', icloud_password: 'app-pw', ics_urls: `${feedBase}/holidays.ics` });
const withSources = (opts = {}, clock = () => now) => {
  const p = app(clock, appDir, { icloud: icloudBase + '/', budget: 250, ...opts });
  return {
    setup: s => p.setup(s),
    cards: { upcoming: () => p.cards.upcoming(secrets) },
    tools: Object.fromEntries(Object.entries(p.tools).map(([k, f]) => [k, input => f(input, secrets)])),
  };
};

test('sources: iCloud (expanded here) and a feed join Radicale, marked read-only; one copy of an event in two places', async () => {
  secrets = everything();
  const { tools } = withSources({ budget: 2000 });
  const list = (await tools['calendar.list']({ from: '2026-11-16', to: '2026-11-18' })).result.events;
  assert.deepEqual(list.map(e => [e.uid, e.start, e.calendar, e.source, e.readonly]), [
    ['standup', '2026-11-16T10:00', '個人', 'radicale', undefined], // the feed's copy of it is dropped
    ['ic-weekly', '2026-11-16T10:30', '工作', 'icloud', true],
    ['holiday', '2026-11-17', '台灣假日', 'ics', true],
    ['weekly', '2026-11-18T10:00', '個人', 'radicale', undefined],
    ['ic-weekly', '2026-11-18T10:30', '工作', 'icloud', true],
  ]);
  assert.equal(list.find(e => e.uid === 'ic-weekly').recurring, true);
  // COUNT=4 on Mondays and Wednesdays: 16, 18, 23, 25 November, all in the month view
  const m = await tools['calendar.month']({ month: '2026-11' });
  const cell = d => m.view.children[1].days.find(x => x.date === d).items.map(i => i.text);
  assert.deepEqual([cell('2026-11-17'), cell('2026-11-25'), cell('2026-11-30')], [['補假'], ['iCloud 會議'], []]);
});

test('sources: an iCloud meeting over a Radicale event is a conflict; its details say where to change it', async () => {
  secrets = everything();
  const { tools, cards } = withSources({ budget: 2000 });
  const today = (await cards.upcoming()).view.children.find(c => c.type === 'agenda').items;
  assert.deepEqual(today.map(i => [i.text, i.tone]), [['站會', 'error'], ['iCloud 會議', 'error']]);
  const e = await tools['calendar.event']({ uid: 'ic-weekly', start: '2026-11-16T10:30' });
  assert.deepEqual([e.result.source, e.result.readonly], ['icloud', true]);
  assert.equal(e.view.children[1].text, '這個行程來自 iCloud，請在 iPhone 修改');
  assert.ok(e.view.children[2].items.some(i => i.value === '工作（iCloud）'));
  assert.deepEqual(e.view.children.at(-1).children.map(b => b.label), ['回到月曆']);
  await assert.rejects(tools['calendar.update']({ uid: 'ic-weekly', title: 'x' }), /來自 iCloud/);
  await assert.rejects(tools['calendar.delete']({ uid: 'holiday' }), /訂閱的行事曆/);
  // only Radicale's calendars can be written to, and there's one
  assert.equal((await tools['calendar.form']({ date: '2026-11-20' })).view.children.some(c => c.name === 'calendar'), false);
});

test('sources: iCloud down or slow leaves Radicale alone and says so; a wrong app password asks for a new one', async () => {
  secrets = { ...good(), icloud_user: 'me@icloud.com', icloud_password: 'app-pw' };
  const clock = { t: +now };
  const s = withSources({}, () => new Date(clock.t));
  icloudMode = 'down';
  let view = (await s.cards.upcoming()).view;
  assert.deepEqual(view.children.filter(c => c.type === 'agenda')[0].items.map(i => i.text), ['站會 · 進行中']);
  assert.equal(view.children.at(-1).text, 'iCloud 暫時連不到');

  icloudMode = 'slow';
  view = (await s.cards.upcoming()).view; // nothing to fall back on yet: wait out the budget
  assert.equal(view.children.at(-1).text, 'iCloud 回應比較慢，這次沒有它的行程');
  await new Promise(r => setTimeout(r, 1800)); // discovery, the list and the month (400 ms each) land for the next request

  // In the snapshot by now: answered from it at once (no note, so no waiting).
  view = (await s.cards.upcoming()).view;
  assert.ok(!view.children.some(c => /iCloud/.test(c.text ?? '')));
  assert.ok(view.children.some(c => c.type === 'agenda' && c.items.some(i => i.text === 'iCloud 會議')));
  icloudMode = 'down';
  clock.t += 5 * 60e3; // due: the card's sync fails, the snapshot stays
  view = (await s.cards.upcoming()).view;
  assert.equal(view.children.at(-1).text, 'iCloud 暫時連不到，顯示的是上次的資料');
  assert.ok(view.children.some(c => c.type === 'agenda' && c.items.some(i => i.text === 'iCloud 會議')));

  icloudMode = 'ok';
  secrets = { ...secrets, icloud_password: 'wrong' };
  view = (await withSources().cards.upcoming()).view;
  assert.deepEqual([view.children.at(-1).type, view.children.at(-1).tone], ['callout', 'warn']);
  assert.match(view.children.at(-1).text, /App 專用密碼/);
  assert.doesNotMatch(JSON.stringify(view), /wrong|app-pw/);
});

test('sync: a day click fetches nothing again; 更新 reads every source now and says whether all of them answered', async () => {
  secrets = everything();
  const clock = { t: +now };
  const s = withSources({ budget: 2000 }, () => new Date(clock.t));
  await s.tools['calendar.month']({ month: '2026-11' });
  await new Promise(r => setTimeout(r, 100)); // the neighbouring months' prefetch
  feedHits = []; log = [];
  await s.tools['calendar.month']({ month: '2026-11', date: '2026-11-17' });
  assert.deepEqual([feedHits.length, log], [0, []]);
  clock.t += 6e3; // past the 5 s after the first read

  const r = await s.tools['calendar.sync']({ month: '2026-11', date: '2026-11-17' });
  assert.equal(feedHits.length, 1); // fetched though only seconds old
  assert.ok(log.includes('REPORT')); // Radicale's month read again though its ctag didn't move
  assert.deepEqual([r.result.synced, r.notice, r.view.children[1].selected], [true, '已重新讀取所有行事曆', '2026-11-17']);

  icloudMode = 'down';
  clock.t += 6e3; // past the 5 s in which another press is answered from the snapshot
  const r2 = await s.tools['calendar.sync']({ month: '2026-11' });
  assert.deepEqual([r2.result.synced, r2.notice], [false, '有些行事曆這次沒讀到，看月曆下方的說明']);
  assert.ok(r2.view.children.some(c => c.text === 'iCloud 暫時連不到，顯示的是上次的資料'));
});

test('feeds: kept in DATA_DIR under a hash, used after a restart, fetched again only when stale (304)', async () => {
  secrets = { ...good(), ics_urls: `${feedBase}/holidays.ics` };
  await withSources({ budget: 2000 }).tools['calendar.list']({ from: '2026-11-17' });
  assert.equal(feedHits.length, 1);
  const files = fs.readdirSync(path.join(appDir, 'feeds'));
  assert.deepEqual(files.map(f => f.replace(/^[\da-f]{32}/, '#')).sort(), ['#.ics', '#.json']);
  assert.doesNotMatch(fs.readFileSync(path.join(appDir, 'feeds', files.find(f => f.endsWith('.json'))), 'utf8'), /127\.0\.0\.1|holidays/);

  // restart: the disk copy is fresh, nothing fetched
  const r = await withSources().tools['calendar.list']({ from: '2026-11-17' });
  assert.deepEqual([r.result.events.map(e => e.title), feedHits.length], [['補假'], 1]);

  // 20 minutes later: shown at once from the copy, checked in the background with its ETag
  const later = withSources({}, () => new Date(+now + 20 * 60e3));
  assert.deepEqual((await later.tools['calendar.list']({ from: '2026-11-17' })).result.events.map(e => e.title), ['補假']);
  for (let i = 0; i < 50 && feedHits.length < 2; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(feedHits[1], { url: '/holidays.ics', inm: '"f1"' });
});

test('feeds: one per line (a list secret) or with spaces (an old host) both work', async () => {
  for (const sep of ['\n', ' ']) {
    secrets = { ...good(), ics_urls: [`${feedBase}/holidays.ics`, `webcal://127.0.0.1:1/x.ics`].join(sep) };
    const r = await withSources({ budget: 2000 }).tools['calendar.list']({ from: '2026-11-17' });
    assert.deepEqual(r.result.events.map(e => e.uid), ['holiday']);
    assert.match(r.result.notes.join(), /^第 2 個訂閱的行事曆讀不到/); // the second one, unreachable, counted as a source
  }
});

test('feeds: a broken address never fails the card; glued-together addresses are split', async () => {
  secrets = { ...good(), ics_urls: `${feedBase}/gone.ics${feedBase}/holidays.ics` };
  const r = await withSources({ budget: 2000 }).tools['calendar.list']({ from: '2026-11-17' });
  assert.deepEqual(r.result.events.map(e => e.uid), ['holiday']);
  assert.deepEqual(r.result.notes, ['第 1 個訂閱的行事曆讀不到：網址失效了，可能被重設過']);
  assert.doesNotMatch(r.result.notes[0], /gone|127/);
});

test('setup: optional sources are tested only when filled in, and point at their own field', async () => {
  const s = sec => withSources().setup(sec);
  assert.deepEqual(await s(good()), { ok: true });
  assert.deepEqual(await s(everything()), { ok: true });
  const field = async sec => (await s(sec)).field;
  assert.equal(await field({ ...good(), icloud_user: 'me@icloud.com' }), 'icloud_password');
  assert.equal(await field({ ...good(), icloud_password: 'app-pw' }), 'icloud_user');
  const bad = await s({ ...everything(), icloud_password: 'nope' });
  assert.deepEqual([bad.field, /App 專用密碼/.test(bad.error), /nope/.test(bad.error)], ['icloud_password', true, false]);
  const feed = await s({ ...good(), ics_urls: `${feedBase}/holidays.ics ftp://x` });
  assert.deepEqual([feed.field, feed.error], ['ics_urls', '第 2 個訂閱網址格式不對，要用 https:// 或 webcal:// 開頭；家裡的伺服器可以用 http://']);
  const gone = await s({ ...good(), ics_urls: `${feedBase}/gone.ics` });
  assert.deepEqual([gone.field, gone.error], ['ics_urls', '第 1 個訂閱網址讀不到：網址失效了，可能被重設過']);
  // Radicale is still checked first
  assert.equal(await field({ ...everything(), caldav_password: 'nope' }), 'caldav_password');
});
