// Subscribed .ics feeds (Google's private iCal address, webcal:// subscriptions): read-only (decisions/0003).
// The address is a secret (anyone holding it sees the events), so it never appears in errors, logs or file names:
// a feed is stored as DATA_DIR/feeds/<sha256 of the address>.ics with a .json beside it, and survives restarts.
// Stale feeds are fetched again in the background; only a feed never seen before makes the request wait.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseComponents } from './caldav.js';

export const FRESH_MS = 15 * 60e3; // re-fetch after this long
const RETRY_MS = 60e3;             // after a failure, wait this long before trying again
const COOLDOWN_MS = 5e3;           // the 更新 button, pressed again this soon after a fetch
const MAX_BYTES = 20 * 1024 * 1024;

// The secret holds several addresses separated by spaces, newlines or commas. The host's field is one line and a
// paste can lose the line breaks, so two addresses may arrive glued together: split before every scheme too.
export const feedUrls = v => (typeof v === 'string' ? v : '')
  .split(/[\s,]+|(?=(?:https?|webcal):\/\/)/i).map(s => s.trim()).filter(Boolean);

export const toHttp = u => u.replace(/^webcal:\/\//i, 'https://');
export const validFeedUrl = u => /^(https?|webcal):\/\//i.test(u) && URL.canParse(toHttp(u));

export class FeedError extends Error {}

const sha = s => createHash('sha256').update(s).digest('hex');
const nameOf = (text, url) => text.replace(/\r?\n[ \t]/g, '').match(/^X-WR-CALNAME[^:]*:(.*)$/mi)?.[1].replace(/\\([\\;,nN])/g, '$1').trim()
  || new URL(toHttp(url)).hostname;

export function feedStore(dataDir, clock = () => new Date()) {
  const dir = dataDir && path.join(dataDir, 'feeds');
  const mem = new Map(); // id → { name, version, comps, fetchedAt, etag, lastModified, error, triedAt, pending }

  const fromDisk = id => {
    if (!dir) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, id + '.json'), 'utf8'));
      const text = fs.readFileSync(path.join(dir, id + '.ics'), 'utf8');
      return { ...meta, comps: parseComponents(text) };
    } catch { return null; }
  };
  const save = (id, text, meta) => {
    if (!dir) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const [ext, body] of [['.ics', text], ['.json', JSON.stringify(meta)]]) {
        if (body === undefined) continue;
        const f = path.join(dir, id + ext); // write-then-rename: a backup may stop us mid-write
        fs.writeFileSync(f + '.tmp', body);
        fs.renameSync(f + '.tmp', f);
      }
    } catch {} // a full disk only costs the copy across restarts
  };

  async function refresh(id, url, entry) {
    const now = +clock();
    let res;
    try {
      res = await fetch(toHttp(url), {
        signal: AbortSignal.timeout(6000), redirect: 'follow',
        headers: { accept: 'text/calendar, */*', ...(entry?.etag && { 'if-none-match': entry.etag }), ...(entry?.lastModified && { 'if-modified-since': entry.lastModified }) },
      });
    } catch (e) {
      throw new FeedError(e.name === 'TimeoutError' ? '連線逾時' : '連不到');
    }
    if (res.status === 304 && entry) {
      const next = { ...entry, fetchedAt: now, error: null, triedAt: now };
      save(id, undefined, meta(next));
      return next;
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) throw new FeedError('網址失效了，可能被重設過');
    if (!res.ok) throw new FeedError(`伺服器回應 ${res.status}`);
    if (+res.headers.get('content-length') > MAX_BYTES) throw new FeedError('檔案太大');
    const text = await res.text();
    if (text.length > MAX_BYTES) throw new FeedError('檔案太大');
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new FeedError('不是行事曆的訂閱網址');
    const next = {
      name: nameOf(text, url), version: sha(text).slice(0, 16), comps: parseComponents(text), fetchedAt: now, triedAt: now, error: null,
      etag: res.headers.get('etag') ?? undefined, lastModified: res.headers.get('last-modified') ?? undefined,
    };
    save(id, text, meta(next));
    return next;
  }
  const meta = ({ name, version, fetchedAt, etag, lastModified }) => ({ name, version, fetchedAt, etag, lastModified });

  // One fetch per feed at a time; a request arriving meanwhile shares it.
  const inflight = new Map();
  function start(id, url) {
    if (inflight.has(id)) return inflight.get(id);
    const p = refresh(id, url, mem.get(id)).then(next => { mem.set(id, next); return next; }, e => {
      const msg = e instanceof FeedError ? e.message : '讀不到';
      const cur = mem.get(id);
      if (cur) { cur.error = msg; cur.triedAt = +clock(); }
      throw new FeedError(msg);
    }).finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  }

  return {
    // { name, version, comps, error } for `url`. A stale copy comes back at once while a fresh one is fetched;
    // `error` says the last try failed. Waits only for a feed with no copy yet, and rejects (FeedError) when that fails.
    // `force` (the 更新 button) fetches now and waits; on failure the copy comes back with `error` set. A press
    // within COOLDOWN_MS of the last fetch gets the copy (decisions/0004: presses in a row ask once).
    async get(url, { force = false } = {}) {
      const id = sha(toHttp(url)).slice(0, 32);
      if (!mem.has(id)) { const disk = fromDisk(id); if (disk) mem.set(id, disk); }
      const entry = mem.get(id);
      if (!entry) return start(id, url);
      if (force && (inflight.has(id) || +clock() - (entry.triedAt ?? 0) >= COOLDOWN_MS)) return start(id, url).catch(() => mem.get(id));
      const now = +clock();
      const due = now - (entry.fetchedAt ?? 0) > FRESH_MS && now - (entry.triedAt ?? 0) > (entry.error ? RETRY_MS : 0);
      if (due) start(id, url).catch(() => {});
      return entry;
    },
  };
}
