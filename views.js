// Component trees for the card (§6), month dialog (§7) and event details (§8). Pure functions: events in, view out.
// Written for host spec 0.2; newer props ride along and an older host drops them and still draws the rest:
// 0.3 `bars`, `allday`, `strike`, calendar `items`/`selected`; 0.6 calendar `list`, item `time`, day `actions`
// (without them the month has no day list, so the manifest asks for 0.6).
// ponytail: no `adaptive` wrapper, `dialog: "wide"` or `grid` ratios yet; their shape isn't in plugin-spec.md.
// Add them when 0.3 lands there.
import { classify, localTime, nextDay } from './caldav.js';

export const NO_TITLE = '（無標題）';
const WD = '日一二三四五六';
const wd = ymd => WD[new Date(ymd + 'T00:00Z').getUTCDay()];
const md = ymd => `${+ymd.slice(5, 7)}/${+ymd.slice(8, 10)}`;
const mdw = ymd => `${md(ymd)}（${wd(ymd)}）`;
const STATE_LABEL = { cancelled: '已取消', conflict: '時間衝突', tentative: '未確認', ongoing: '進行中', ended: '已結束', normal: '一般' };

// Read-only sources (decisions/0003): where the event came from, and where to change it.
const SOURCE_LABEL = { icloud: 'iCloud', ics: '訂閱' };
export const readonlyText = kind => (kind === 'icloud' ? '這個行程來自 iCloud，請在 iPhone 修改' : '這個行程來自訂閱的行事曆，不能在這裡修改');
// Lines under the card or the month for a source that is missing or out of date: muted, or a warn callout.
const noteViews = (notes = []) => notes.map(n => (n.tone === 'warn' ? { type: 'callout', tone: 'warn', text: n.text } : { type: 'text', text: n.text, tone: 'muted' }));

// Local 'YYYY-MM-DD' days an event touches (end exclusive); a zero-length event sits on its start day.
function daysOf(ev, tz) {
  const first = localTime(ev.start, tz).slice(0, 10);
  const last = localTime(new Date(Math.max(+ev.start, +ev.end - 1)), tz).slice(0, 10);
  const out = [first];
  while (out.at(-1) < last) out.push(nextDay(out.at(-1)));
  return out;
}

// Sorted, classified events per local day, limited to `keys`.
function byDay(events, keys, tz, now) {
  const map = new Map(keys.map(k => [k, []]));
  for (const ev of classify(events, now)) for (const d of daysOf(ev, tz)) map.get(d)?.push(ev);
  for (const list of map.values()) list.sort((a, b) => b.allday - a.allday || a.start - b.start);
  return map;
}

const eventInput = (ev, tz) => ({ uid: ev.uid, start: ev.allday ? localTime(ev.start, tz).slice(0, 10) : localTime(ev.start, tz).slice(0, 16) });

// Time column for one day of the agenda: "10:00–11:00", "全天", or partial for events crossing midnight.
function timeOn(ev, day, tz) {
  if (ev.allday) return '全天';
  const s = localTime(ev.start, tz), e = localTime(ev.end, tz);
  const [sd, ed] = [s.slice(0, 10), e.slice(0, 10)];
  if (sd === ed || +ev.end === +ev.start) return `${s.slice(11, 16)}–${e.slice(11, 16)}`;
  if (day === sd) return `${s.slice(11, 16)}–${md(ed)} ${e.slice(11, 16)}`;
  return day === daysOf(ev, tz).at(-1) ? `–${e.slice(11, 16)}` : '整天';
}

const agendaItem = (ev, day, tz) => ({
  time: timeOn(ev, day, tz),
  text: (ev.title || NO_TITLE) + (ev.state === 'ongoing' ? ' · 進行中' : ''),
  ...(ev.tone && { tone: ev.tone }),
  ...(ev.allday && { allday: true }),
  ...(ev.strike && { strike: true }),
  action: { tool: 'calendar.event', input: eventInput(ev, tz) },
});

// §6 `upcoming`, narrow layout.
export function upcomingView(events, { now = new Date(), tz, days = 3, max = 8, notes }) {
  const today = localTime(now, tz).slice(0, 10);
  const keys = [today];
  while (keys.length < days) keys.push(nextDay(keys.at(-1)));
  const groups = byDay(events, keys, tz, now);
  const children = [{ type: 'row', align: 'end', children: [
    { type: 'button', label: '月曆', action: { tool: 'calendar.month', input: { month: today.slice(0, 7) } } },
  ] }];
  let shown = 0, hidden = 0;
  for (const [day, list] of groups) {
    const take = list.slice(0, Math.max(0, max - shown));
    hidden += list.length - take.length;
    if (!take.length) continue;
    shown += take.length;
    const label = day === today ? `今天 · ${mdw(day)}` : day === keys[1] ? `明天 · ${mdw(day)}` : mdw(day);
    children.push({ type: 'text', text: label, title: true }, { type: 'agenda', bars: true, items: take.map(ev => agendaItem(ev, day, tz)) });
  }
  if (!shown) children.push({ type: 'text', text: `接下來 ${days} 天沒有行程`, tone: 'muted' });
  if (hidden) children.push({ type: 'text', text: `還有 ${hidden} 個行程，打開月曆查看`, tone: 'muted' });
  children.push(...noteViews(notes));
  return { type: 'stack', children };
}

const shiftMonth = (ym, n) => { const d = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1 + n)); return d.toISOString().slice(0, 7); };
const monthDays = ym => { const out = []; for (let d = ym + '-01'; d.startsWith(ym); d = nextDay(d)) out.push(d); return out; };
// Strongest tone on a day, for the 0.2 calendar cell (which has one tone per day).
const RANK = ['error', 'warn', 'accent'];

const MONTH_BYTES = 56 * 1024; // the calendar's days; the rest of the month view is a few KB

// §7 `calendar.month`. `events` should cover the whole month. Without `date`, today if it's in `month`, else the 1st.
export function monthView(events, { now = new Date(), tz, month, date, notes }) {
  const today = localTime(now, tz).slice(0, 10);
  month ??= (date ?? today).slice(0, 7);
  date ??= today.startsWith(month) ? today : month + '-01';
  const groups = byDay(events, monthDays(month), tz, now);
  const go = input => ({ tool: 'calendar.month', input });
  // Spec 0.6 `list: true`: the host draws the selected day's list (with its date heading) and switches days itself, so
  // every day of the month is here with its `time`s and buttons. Buttons carry their own day: the host never fills in
  // the selected one. `action` stays for an older host, which switches days by calling us (and draws no list).
  const daysUpTo = cap => [...groups].map(([d, list]) => {
    const live = list.filter(e => e.state !== 'cancelled');
    const tone = RANK.find(t => live.some(e => e.tone === t));
    return {
      date: d,
      ...(list.length && { text: `${list.length} 個` }),
      ...(tone && { tone }),
      action: go({ month, date: d }),
      items: list.slice(0, cap).map(ev => ({
        time: timeOn(ev, d, tz), text: ev.title || NO_TITLE,
        ...(ev.tone && { tone: ev.tone }), ...(ev.allday && { allday: true }), ...(ev.strike && { strike: true }),
        action: { tool: 'calendar.event', input: eventInput(ev, tz) },
      })),
      actions: [
        { label: '＋ 新增', style: 'primary', action: { tool: 'calendar.form', input: { date: d } } },
        { label: '更新', action: { tool: 'calendar.sync', input: { month, date: d } } },
      ],
    };
  });
  // The host's limit is 64 KB for the whole tree. Only a month with hundreds of events gets near it: show fewer per day.
  let days;
  for (const cap of [20, 12, 8, 5, 3]) { days = daysUpTo(cap); if (JSON.stringify(days).length < MONTH_BYTES) break; }
  return { type: 'stack', children: [
    { type: 'row', align: 'between', children: [
      { type: 'button', label: '‹', action: go({ month: shiftMonth(month, -1) }) },
      { type: 'text', text: `${month.slice(0, 4)} 年 ${+month.slice(5, 7)} 月`, title: true },
      { type: 'button', label: '›', action: go({ month: shiftMonth(month, 1) }) },
      { type: 'button', label: '今天', action: go({ month: today.slice(0, 7), date: today }) },
      { type: 'button', label: '設定', action: { tool: 'calendar.settings', input: {} } },
    ] },
    { type: 'calendar', month, selected: date, list: true, days },
    { type: 'row', children: [
      { type: 'badge', text: '進行中', tone: 'accent' }, { type: 'badge', text: '未確認', tone: 'warn' },
      { type: 'badge', text: '時間衝突', tone: 'error' }, { type: 'badge', text: '已取消', tone: 'muted' },
      { type: 'text', text: '底色＝全天', tone: 'muted' },
    ] },
    ...noteViews(notes),
  ] };
}

function span(ev, tz) {
  const s = localTime(ev.start, tz), e = localTime(ev.end, tz);
  if (ev.allday) {
    const last = daysOf(ev, tz).at(-1);
    return last === s.slice(0, 10) ? `${mdw(s.slice(0, 10))} 全天` : `${mdw(s.slice(0, 10))}–${mdw(last)} 全天`;
  }
  const end = s.slice(0, 10) === e.slice(0, 10) ? e.slice(11, 16) : `${mdw(e.slice(0, 10))} ${e.slice(11, 16)}`;
  return `${mdw(s.slice(0, 10))} ${s.slice(11, 16)}–${end}`;
}

// §8 `calendar.event`. `ev` must come from the same day's events so conflicts are known; pass `all` for that.
// Events from iCloud or a subscription are read-only: the calendar says where from, and there's no edit or delete.
export function eventView(ev, { now = new Date(), tz, all = [ev] }) {
  const c = classify(all, now).find(e => e.uid === ev.uid && +e.start === +ev.start) ?? classify([ev], now)[0];
  const from = SOURCE_LABEL[c.source];
  const locked = c.readonly || c.recurring;
  return { type: 'stack', children: [
    { type: 'text', text: c.title || NO_TITLE, title: true, ...(c.tone && { tone: c.tone }) },
    ...(c.readonly ? [{ type: 'callout', tone: 'muted', text: readonlyText(c.source) }]
      : c.recurring ? [{ type: 'callout', tone: 'muted', text: '這是重複行程，請在 iPhone 修改' }] : []),
    { type: 'fields', items: [
      { label: '時間', value: span(c, tz) },
      ...(c.location ? [{ label: '地點', value: c.location }] : []),
      ...(c.calendar ? [{ label: '行事曆', value: from ? `${c.calendar}（${from}）` : c.calendar }] : []),
      { label: '狀態', value: STATE_LABEL[c.state] },
    ] },
    ...(c.description ? [{ type: 'text', text: c.description, pre: true }] : []),
    { type: 'row', align: 'end', children: [
      ...(locked ? [] : [
        { type: 'button', label: '編輯', action: { tool: 'calendar.form', input: { uid: c.uid } } },
        { type: 'button', label: '刪除', style: 'danger', confirm: `刪除「${c.title || NO_TITLE}」？`, action: { tool: 'calendar.delete', input: { uid: c.uid, ...(c.etag && { etag: c.etag }) } } },
      ]),
      { type: 'button', label: '回到月曆', action: { tool: 'calendar.month', input: { date: localTime(c.start, tz).slice(0, 10) } } },
    ] },
  ] };
}

// §9 add/edit form. `ev` (parsed, non-recurring) means edit; otherwise a new event on `date`.
// All-day `end` in the form is the last day, inclusive; the date fields are datetime, all-day takes the date part.
// `etag` is the version the edit form was drawn from; `calendar.update` refuses to write over a newer one.
export function formView({ ev, etag, date, tz, cals = [], calendar }) {
  const local = d => localTime(d, tz).slice(0, 16);
  const start = ev ? local(ev.start) : `${date}T09:00`;
  const end = !ev ? undefined : ev.allday ? daysOf(ev, tz).at(-1) + 'T00:00' : local(ev.end);
  return { type: 'form', submit: ev
    ? { tool: 'calendar.update', input: { uid: ev.uid, ...(etag && { etag }) }, label: '儲存' }
    : { tool: 'calendar.create', label: '新增', style: 'primary' }, children: [
    { type: 'input', name: 'title', label: '標題', value: ev?.title ?? '', required: true, max_length: 200 },
    { type: 'checkbox', name: 'allday', label: '全天', checked: ev?.allday ?? false },
    { type: 'date', name: 'start', label: '開始', mode: 'datetime', value: start, required: true },
    { type: 'date', name: 'end', label: '結束（留空：一小時；全天則同一天）', mode: 'datetime', ...(end && { value: end }) },
    { type: 'input', name: 'location', label: '地點', value: ev?.location ?? '', max_length: 200 },
    { type: 'input', name: 'notes', label: '備註', value: ev?.description ?? '', multiline: true, max_length: 4000 },
    // Moving an event between calendars isn't supported, so only new events pick one.
    ...(!ev && cals.length > 1 ? [{ type: 'select', name: 'calendar', label: '行事曆', value: calendar ?? cals[0].name,
      options: cals.map(c => ({ value: c.name, label: c.name })) }] : []),
  ] };
}

// §4 settings form; `settings` is what's saved, `cals` the calendars to choose from.
// The host's `select` is the browser's own (no search), so only common zones; a saved one that isn't listed stays
// selectable. Offsets are today's, so they follow daylight saving.
const ZONES = [
  ['Asia/Taipei', '台北'], ['Asia/Hong_Kong', '香港'], ['Asia/Shanghai', '上海'], ['Asia/Tokyo', '東京'], ['Asia/Seoul', '首爾'],
  ['Asia/Singapore', '新加坡'], ['Asia/Bangkok', '曼谷'], ['Asia/Kolkata', '印度'], ['Asia/Dubai', '杜拜'],
  ['Australia/Sydney', '雪梨'], ['Pacific/Auckland', '奧克蘭'], ['Europe/London', '倫敦'], ['Europe/Paris', '巴黎'],
  ['Europe/Berlin', '柏林'], ['America/New_York', '紐約'], ['America/Chicago', '芝加哥'], ['America/Denver', '丹佛'],
  ['America/Los_Angeles', '洛杉磯'], ['Pacific/Honolulu', '檀香山'], ['UTC', '世界標準時間'],
];
const offset = (tz, now) => new Intl.DateTimeFormat('en', { timeZone: tz, timeZoneName: 'shortOffset' })
  .formatToParts(now).find(p => p.type === 'timeZoneName').value.replace('GMT', 'UTC');
function zoneOptions(saved, calTz, now) {
  const zones = saved && !ZONES.some(([z]) => z === saved) ? [[saved, saved], ...ZONES] : ZONES;
  const fallback = calTz ? ZONES.find(([z]) => z === calTz)?.[1] ?? calTz : '行事曆沒設定，會用倫敦時間';
  return [{ value: '', label: `跟行事曆一樣（${fallback}）` }, ...zones.map(([z, name]) => ({ value: z, label: `${name}（${offset(z, now)}）` }))];
}

export const settingsView = ({ settings, days, cals, now = new Date() }) => ({ type: 'form', submit: { tool: 'calendar.settings', label: '儲存' }, children: [
  { type: 'select', name: 'timezone', label: '時區', value: settings.timezone ?? '',
    options: zoneOptions(settings.timezone, cals.find(k => k.timezone)?.timezone, now) },
  { type: 'number', name: 'days', label: '卡片顯示今天起幾天', value: days, min: 1, max: 14, step: 1 },
  ...(cals.length ? [{ type: 'select', name: 'calendar', label: '新增行程預設寫入', value: settings.calendar ?? cals[0].name,
    options: cals.map(c => ({ value: c.name, label: c.name })) }] : []),
] });
