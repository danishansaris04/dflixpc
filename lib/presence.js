'use strict';
// PresenceManager.java ka port: naam, device details, online/lastSeen heartbeat, remote BLOCK,
// LIVE ACTIVITY (kaun si screen / folder / search, kya chal raha hai, position), watch history,
// admin control (max quality / message) aur Telemetry ka extra data.
const store = require('./store');
const net = require('./http');
const device = require('./device');
const telemetry = require('./telemetry');
const tokens = require('./tokens');

const DB_URL = process.env.DFLIX_ADMIN_DB || 'https://dflixadmin-default-rtdb.firebaseio.com';
const CYCLE_MS = 30000;
const WATCH_CYCLE_MS = 15000;
const MAX_HISTORY = 3;            // Firebase me har user ke sirf last 3 titles rehte hain

let activeCount = 0, started = false, blocked = false, lastSentActive = false;
let onBlockedChange = () => {}, onControl = () => {}, getInfo = () => ({}), timer = null, streamReq = null, ctlReq = null;
let running = false, again = false, debounce = null;
const prunedKeys = new Set();

const S = 'user';
const getName = () => store.getItem(S, 'name', '');
const isBlocked = () => store.getItem(S, 'blocked', false);
const isBlockedCached = () => blocked;
const fbKey = (s) => { const k = String(s || '').replace(/[^A-Za-z0-9_\-]/g, '_'); return k.length > 120 ? k.slice(0, 120) : k; };

// ---------------- live activity state ----------------
let curScreen = '', curFolder = '', curSearch = '';
let watch = null;                 // {key,title,episode,file,type,folder,quality,epIndex,epTotal,pos,dur,playing,startedAt,watchedMs,lastTick,lastAdvance}
let pendingFinal = null, pendingFinalKey = null;

function saveName(name) {
  name = String(name || '').trim().slice(0, 30);
  store.setItem(S, 'name', name);
  if (!store.getItem(S, 'firstSeen', 0)) store.setItem(S, 'firstSeen', Date.now());
  syncNow();
}

function setActive(b) {
  const n = b ? 1 : 0;
  if (n === activeCount) return;
  activeCount = n;
  if (n) telemetry.sessionStart(); else telemetry.sessionStop();
  syncNow();
}

/** Cycle ko jaldi chalao (chhote batch me - bahut saare reports ek saath ho to ek hi request jati hai). */
function syncNow(delay) {
  if (debounce) return;
  debounce = setTimeout(() => {
    debounce = null;
    if (running) { again = true; return; }
    running = true;
    cycle().catch(() => {}).then(() => { running = false; if (again) { again = false; syncNow(); } });
  }, delay == null ? 250 : delay);
}

function setBlocked(b) {
  const changed = b !== blocked;
  blocked = b;
  store.setItem(S, 'blocked', b);
  if (changed) onBlockedChange(b);
}

// ---------------- live activity API ----------------
/** UI se: user kis screen / folder / search par hai. */
function reportScreen(screen, folder, search) {
  screen = String(screen || '').slice(0, 40);
  folder = String(folder || ''); if (folder.length > 300) folder = folder.slice(folder.length - 300);
  search = String(search || '').slice(0, 80);
  const changed = screen !== curScreen || folder !== curFolder || search !== curSearch;
  curScreen = screen; curFolder = folder; curSearch = search;
  if (changed) syncNow();
}
const getFolderPath = () => curFolder;

/** Player se (har tick par): kya chal raha hai. Sasta hai - network background cycle karta hai. */
function updateWatch(w) {
  if (!w || !w.key) return;
  const now = Date.now();
  let wake = false;
  if (!watch || watch.key !== w.key) {
    if (watch) finishWatchInternal();                         // episode badla: purana flush
    watch = {
      key: w.key, startedAt: now, watchedMs: store.getItem(S, 'wt_' + fbKey(w.key), 0), lastTick: now, lastAdvance: 0,
      pos: -1, playing: false,
    };
    wake = true;
  }
  const advanced = w.pos !== watch.pos;
  if (advanced && watch.pos >= 0) {
    const d = now - watch.lastTick;
    if (d > 0 && d < 3000) watch.watchedMs += d;              // gaps (pause / freeze) ginte nahi
    watch.lastAdvance = now;
  }
  watch.lastTick = now;
  const playing = now - watch.lastAdvance < 2500;
  if (playing !== watch.playing) wake = true;
  Object.assign(watch, {
    title: w.title || '', episode: w.episode || '', file: w.file || '', type: w.type || '', folder: w.folder || curFolder,
    quality: w.quality || 0, epIndex: w.epIndex || 0, epTotal: w.epTotal || 0, pos: Math.round(w.pos || 0), dur: Math.round(w.dur || 0), playing,
  });
  if (wake) syncNow();
}

/** Player band hone par. */
function stopWatch() {
  if (!watch) return;
  finishWatchInternal();
  watch = null;
  syncNow();
}

function historyJson(done) {
  return {
    title: watch.title, episode: watch.episode, file: watch.file, type: watch.type, folder: watch.folder, quality: watch.quality,
    pos: watch.pos, dur: watch.dur, done: !!done, watchedSec: Math.floor(watch.watchedMs / 1000), ts: { '.sv': 'timestamp' },
  };
}
function finishWatchInternal() {
  try {
    store.setItem(S, 'wt_' + fbKey(watch.key), watch.watchedMs);
    const fin = watch.dur > 0 && watch.pos >= watch.dur - 15000;
    if (fin) telemetry.count('completed'); else if (watch.watchedMs > 30000) telemetry.count('abandoned');
    pendingFinal = historyJson(fin);
    pendingFinalKey = fbKey(watch.key);
  } catch (e) { /* ignore */ }
}

// ---------------- Firebase helpers ----------------
const patch = (p, obj) => net.sendJson(DB_URL + p, 'PATCH', obj);
async function del(p) { try { await net.sendJson(DB_URL + p, 'DELETE', {}); } catch (e) { /* ignore */ } }
async function get(p) {
  try {
    const r = await net.getBuffer(DB_URL + p + (p.indexOf('?') < 0 ? '?' : '&') + 't=' + Date.now(), null, 10000);
    return r.status === 200 ? r.body.toString('utf8') : null;     // network fail => null (kisi ko unblock nahi karta)
  } catch (e) { return null; }
}

async function writeHistory(id, key, h) {
  await patch('/users/' + id + '/history/' + key + '.json', h);
  if (!prunedKeys.has(id + '/' + key)) { prunedKeys.add(id + '/' + key); await pruneHistory(id); }
}
async function pruneHistory(id) {
  try {
    const res = await get('/users/' + id + '/history.json');
    if (!res || res.trim() === 'null') return;
    const all = JSON.parse(res);
    const keys = Object.keys(all || {});
    if (keys.length <= MAX_HISTORY) return;
    keys.sort((a, b) => ((all[a] && all[a].ts) || 0) - ((all[b] && all[b].ts) || 0));    // purana pehle
    for (let i = 0; i < keys.length - MAX_HISTORY; i++) await del('/users/' + id + '/history/' + keys[i] + '.json');
  } catch (e) { /* ignore */ }
}

// ---------------- main cycle ----------------
async function cycle() {
  const name = getName();
  if (!name) return;
  const id = device.getDeviceId();

  // player band hua tha -> uski aakhri history ek baar likho
  if (pendingFinal && pendingFinalKey) {
    const f = pendingFinal, k = pendingFinalKey; pendingFinal = null; pendingFinalKey = null;
    try { await writeHistory(id, k, f); } catch (e) { /* ignore */ }
  }

  const active = activeCount > 0;
  if (!active && !lastSentActive) return;

  const o = Object.assign({
    name, deviceId: id, firstSeen: store.getItem(S, 'firstSeen', Date.now()),
    online: active, lastSeen: { '.sv': 'timestamp' },
  }, getInfo());

  // live activity
  o.page = active ? curScreen : '';
  o.folder = active ? curFolder : '';
  o.search = active ? curSearch : '';
  if (active && watch) {
    o.watching = {
      key: fbKey(watch.key), title: watch.title, episode: watch.episode, file: watch.file, type: watch.type, folder: watch.folder,
      quality: watch.quality, epIndex: watch.epIndex, epTotal: watch.epTotal, pos: watch.pos, dur: watch.dur,
      playing: Date.now() - watch.lastAdvance < 2500, startedAt: watch.startedAt, watchedSec: Math.floor(watch.watchedMs / 1000), at: { '.sv': 'timestamp' },
    };
  } else o.watching = null;                                    // PATCH me null = key hat jati hai

  if (active) {
    await telemetry.ensureEmail();
    // access token khatam ho gaya ho to abhi renew karo, taaki admin ko asli token state dikhe
    try { const ts = tokens.statusJson(); if (ts.hasRefresh && !ts.accessValid && !ts.revoked) await tokens.getValidAccessToken(); } catch (e) { /* ignore */ }
    telemetry.fill(o);
  }

  try {
    await patch('/users/' + id + '.json', o);
    lastSentActive = active;
  } catch (e) { return; /* offline: block cached rehta hai */ }

  if (active && watch) {
    try {
      store.setItem(S, 'wt_' + fbKey(watch.key), watch.watchedMs);
      await writeHistory(id, fbKey(watch.key), historyJson(watch.dur > 0 && watch.pos >= watch.dur - 15000));
    } catch (e) { /* ignore */ }
  }

  if (active) {
    // admin -> user control (max quality / message)
    const ctl = await get('/users/' + id + '/control.json');
    if (ctl != null && telemetry.saveControl(ctl)) onControl(telemetry.getControl());
    const res = await get('/users/' + id + '/blocked.json');
    if (res != null) setBlocked(res.trim() === 'true');
  }
}

// ---------------- live streams (instant block / control) ----------------
async function sse(path, timeoutMs, onEvent, setReq) {
  const res = await net.request(DB_URL + path, { headers: { Accept: 'text/event-stream' }, timeout: timeoutMs });
  setReq(res);
  await new Promise((resolve) => {
    let buf = '', ev = null;
    res.setEncoding('utf8');
    res.setTimeout(timeoutMs, () => res.destroy());
    res.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:') && (ev === 'put' || ev === 'patch')) { try { onEvent(JSON.parse(line.slice(5))); } catch (e) { /* ignore */ } }
      }
    });
    res.on('end', resolve); res.on('close', resolve); res.on('error', resolve);
  });
}
async function streamBlocked() {
  const id = device.getDeviceId();
  await sse('/users/' + id + '/blocked.json', 70000, (o) => { if ((o.path || '/') === '/') setBlocked(o.data === true); }, (r) => { streamReq = r; });
}
async function streamControl() {
  // admin ne message / limit bheji -> turant (30s ka intezaar nahi)
  const id = device.getDeviceId();
  await sse('/users/' + id + '/control.json', 70000, async () => {
    const ctl = await get('/users/' + id + '/control.json');
    if (ctl != null && telemetry.saveControl(ctl)) onControl(telemetry.getControl());
  }, (r) => { ctlReq = r; });
}

async function loopForever(fn) {
  let backoff = 1000;
  for (;;) {
    const t0 = Date.now();
    try { await fn(); } catch (e) { /* retry */ }
    backoff = Date.now() - t0 > 20000 ? 1000 : Math.min(backoff * 2, 30000);
    await new Promise((r) => setTimeout(r, backoff));
  }
}

function ensureStarted(opts) {
  if (started) return;
  started = true;
  getInfo = opts.getInfo; onBlockedChange = opts.onBlockedChange; if (opts.onControl) onControl = opts.onControl;
  blocked = isBlocked();
  const tick = () => { syncNow(0); timer = setTimeout(tick, watch ? WATCH_CYCLE_MS : CYCLE_MS); };
  timer = setTimeout(tick, CYCLE_MS);
  // play / pause badalne par jaldi report (tick se pata chalta hai)
  setInterval(() => { if (watch && (Date.now() - watch.lastAdvance < 2500) !== watch.playing) { watch.playing = !watch.playing; syncNow(); } }, 2000);
  loopForever(streamBlocked);
  loopForever(streamControl);
}

async function goOffline() {
  activeCount = 0;
  telemetry.sessionStop();
  const name = getName();
  if (watch) { finishWatchInternal(); watch = null; }
  if (!name || !lastSentActive) return;
  const id = device.getDeviceId();
  try {
    if (pendingFinal && pendingFinalKey) { await patch('/users/' + id + '/history/' + pendingFinalKey + '.json', pendingFinal); pendingFinal = null; }
    await patch('/users/' + id + '.json', { online: false, watching: null, lastSeen: { '.sv': 'timestamp' } });
  } catch (e) { /* ignore */ }
}

module.exports = {
  getName, saveName, isBlocked, isBlockedCached, setActive, syncNow, ensureStarted, goOffline,
  reportScreen, getFolderPath, updateWatch, stopWatch,
};
