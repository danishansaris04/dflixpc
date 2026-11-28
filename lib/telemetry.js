'use strict';
// Telemetry.java ka PC port. Admin panel ke liye extra info (PresenceManager inhe Firebase /users/{deviceId} me bhejta hai):
//   device   : battery %, charging, free storage, network (WiFi / Ethernet), Wi-Fi naam, approx location (IP se), lang, timezone, VM?, install / update date
//   usage    : launches, din ke hisaab se seconds (14 din), streak, kis ghante khola (histogram)
//   stats    : counters (buffering, playerError, unsupported, subtitleUse, completed / abandoned ...)
//   settings : last speed / audio / subtitle
//   events   : last 30 events (download, search, search-not-found, quality, player error ...)
//   searches : last 25 search keywords (hit = mila / nahi mila)
//   lastCrash: last crash ka stack trace (PC par save, agli baar bhejta hai)
//   email    : login wala Google account
// Remote control (admin -> user): /users/{id}/control = { maxQuality: 480, msg: {id, text} }
// Sab kuch encrypted store ("stats") me rehta hai.
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const store = require('./store');
const net = require('./http');
const tokens = require('./tokens');
const paths = require('./paths');

const S = 'stats';
const MAX_EVENTS = 30;
const MAX_SEARCHES = 25;

let sessionStartMs = 0;
let hooks = { isOnline: () => true, rootDir: path.join(__dirname, '..') };

const gi = (k, d) => store.getItem(S, k, d);
const si = (k, v) => store.setItem(S, k, v);
const pad = (n) => (n < 10 ? '0' + n : '' + n);
const dayKey = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const today = () => dayKey(new Date());

function init(h) { hooks = Object.assign(hooks, h || {}); }

// ======================================================== crash log
function saveCrash(trace) {
  try {
    trace = String(trace || '');
    if (trace.length > 1800) trace = trace.slice(0, 1800);
    si('crash', trace); si('crashAt', Date.now()); si('crashCount', gi('crashCount', 0) + 1);
    store.flushAll();
  } catch (e) { /* ignore */ }
}
let crashInstalled = false;
/** Ek baar app start par: crash ka stack trace yaad rakhta hai taaki agli baar admin ko bheja ja sake. */
function installCrashHandler(app) {
  if (crashInstalled) return; crashInstalled = true;
  // uncaughtExceptionMonitor: sirf dekhta hai, Electron ka default behaviour nahi badalta
  process.on('uncaughtExceptionMonitor', (err) => saveCrash(err && err.stack ? err.stack : err));
  process.on('unhandledRejection', (r) => { try { event('error', String(r && r.message ? r.message : r)); } catch (e) { /* ignore */ } });
  if (app && app.on) {
    app.on('render-process-gone', (e, wc, d) => { if (d && d.reason !== 'clean-exit') saveCrash('render-process-gone: ' + d.reason + ' (' + d.exitCode + ')'); });
    app.on('child-process-gone', (e, d) => { if (d && d.reason !== 'clean-exit' && d.reason !== 'killed') saveCrash('child-process-gone ' + (d.type || '') + ': ' + d.reason + ' (' + d.exitCode + ')'); });
  }
}

// ======================================================== session / usage
function sessionStart() {
  sessionStartMs = Date.now();
  try {
    si('launches', gi('launches', 0) + 1);
    const hours = Object.assign({}, gi('hours', {}));
    const h = String(new Date().getHours());
    hours[h] = (hours[h] || 0) + 1;
    si('hours', hours);
    if (!gi('firstOpen', 0)) si('firstOpen', Date.now());
  } catch (e) { /* ignore */ }
}
function sessionStop() {
  const start = sessionStartMs; sessionStartMs = 0;
  if (start <= 0) return;
  const sec = Math.floor((Date.now() - start) / 1000);
  if (sec <= 0 || sec > 12 * 3600) return;
  try {
    const days = Object.assign({}, gi('days', {}));
    const d = today();
    days[d] = (days[d] || 0) + sec;
    const keys = Object.keys(days).sort();
    while (keys.length > 14) delete days[keys.shift()];       // sirf 14 naye din
    si('days', days);
  } catch (e) { /* ignore */ }
}
function usageJson() {
  const days = Object.assign({}, gi('days', {}));
  if (sessionStartMs > 0) { const d = today(); days[d] = (days[d] || 0) + Math.floor((Date.now() - sessionStartMs) / 1000); }
  let streak = 0;
  const cal = new Date();
  if (!(days[dayKey(cal)] > 0)) cal.setDate(cal.getDate() - 1);
  while (days[dayKey(cal)] > 0 && streak < 365) { streak++; cal.setDate(cal.getDate() - 1); }
  return { launches: gi('launches', 0), days, streak, hours: gi('hours', {}), firstOpen: gi('firstOpen', 0) };
}

// ======================================================== counters / settings / events / searches
function count(key) { try { const st = Object.assign({}, gi('stats', {})); st[key] = (st[key] || 0) + 1; si('stats', st); } catch (e) { /* ignore */ } }
function setting(key, value) {
  try { const st = Object.assign({}, gi('settings', {})); st[key] = value == null ? '' : String(value).slice(0, 60); si('settings', st); } catch (e) { /* ignore */ }
}
function event(type, detail) {
  if (!type) return;
  detail = String(detail == null ? '' : detail).slice(0, 140);
  try {
    const old = gi('events', []);
    const neu = old.slice(Math.max(0, old.length - (MAX_EVENTS - 1)));
    neu.push({ t: String(type), d: detail, at: Date.now() });
    si('events', neu);
  } catch (e) { /* ignore */ }
}
/** Search log (events se alag, taaki dusre events ise dhakel na dein). */
function search(keyword, found) {
  keyword = String(keyword || '').trim().slice(0, 80);
  if (!keyword) return;
  try {
    const old = gi('searches', []);
    const last = old[old.length - 1];
    if (last && String(last.q).toLowerCase() === keyword.toLowerCase()) { last.hit = !!found; last.at = Date.now(); si('searches', old.slice()); return; }
    const neu = old.slice(Math.max(0, old.length - (MAX_SEARCHES - 1)));
    neu.push({ q: keyword, hit: !!found, at: Date.now() });
    si('searches', neu);
  } catch (e) { /* ignore */ }
}
/** UI ka logEvent(type, detail): search / search_miss ko search log me bhi daalta hai. */
function logFromUi(type, detail) {
  type = String(type || ''); detail = String(detail || '');
  if (type === 'search' || type === 'search_miss') search(detail, type === 'search');
  event(type, detail);
}

// ======================================================== device snapshot (async, cached)
function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    try { execFile(cmd, args, { windowsHide: true, timeout: timeout || 6000, maxBuffer: 1 << 20 }, (err, out) => resolve(err ? '' : String(out || ''))); }
    catch (e) { resolve(''); }
  });
}
async function wmicOrPs(wmicArgs, psCmd) {
  let out = await run('wmic', wmicArgs, 6000);
  if (out.trim()) return out;
  out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], 9000);
  return out;
}

const dev = { battery: null, charging: null, free: null, total: null, network: 'offline', wifi: '', loc: null, vm: false, t: { bat: 0, disk: 0, net: 0, loc: 0, vm: 0 }, busy: {} };

async function refreshBattery() {
  const out = await wmicOrPs(['path', 'Win32_Battery', 'get', 'EstimatedChargeRemaining,BatteryStatus', '/format:csv'],
    "Get-WmiObject Win32_Battery | ForEach-Object { 'x,' + $_.BatteryStatus + ',' + $_.EstimatedChargeRemaining }");
  const line = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[^,]*,\d+,\d+$/.test(l))[0];
  if (!line) { dev.battery = null; dev.charging = null; return; }          // desktop PC: battery nahi
  const p = line.split(',');
  dev.battery = Math.max(0, Math.min(100, parseInt(p[2], 10)));
  dev.charging = [2, 3, 6, 7, 8, 9].indexOf(parseInt(p[1], 10)) >= 0;
}
async function refreshDisk() {
  const root = path.parse(paths.dataDir || process.cwd()).root || 'C:\\';
  const letter = (root[0] || 'C').toUpperCase() + ':';
  const out = await wmicOrPs(['logicaldisk', 'where', "DeviceID='" + letter + "'", 'get', 'FreeSpace,Size', '/format:csv'],
    "Get-WmiObject Win32_LogicalDisk -Filter \"DeviceID='" + letter + "'\" | ForEach-Object { 'x,' + $_.FreeSpace + ',' + $_.Size }");
  const line = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[^,]*,\d+,\d+$/.test(l))[0];
  if (!line) return;
  const p = line.split(',');
  dev.free = Math.round((parseInt(p[1], 10) / 1073741824) * 10) / 10;
  dev.total = Math.round((parseInt(p[2], 10) / 1073741824) * 10) / 10;
}
async function refreshNetwork() {
  let ssid = '';
  if (process.platform === 'win32') {
    const out = await run('netsh', ['wlan', 'show', 'interfaces'], 5000);
    const m = /^\s*SSID\s*:\s*(.+)$/m.exec(out);
    const st = /^\s*State\s*:\s*(.+)$/im.exec(out);
    const connected = !st || (/connected/i.test(st[1]) && !/disconnected/i.test(st[1]));
    if (m && connected) ssid = m[1].trim();
  }
  let online = true; try { online = !!hooks.isOnline(); } catch (e) { /* ignore */ }
  dev.wifi = ssid;
  dev.network = ssid ? 'WiFi' : (online ? 'Ethernet / LAN' : 'offline');
}
async function refreshLocation() {
  // PC me GPS nahi hota -> IP se shehar-level approx location (accuracy ~5 km). IP address khud store/send nahi hota.
  const tries = [
    async () => { const j = await net.getJson('https://ipwho.is/', { Accept: 'application/json' }, 8000); return j && j.success !== false && typeof j.latitude === 'number' ? { lat: j.latitude, lng: j.longitude, place: [j.city, j.region, j.country].filter(Boolean).join(', ') } : null; },
    async () => { const j = await net.getJson('https://ipapi.co/json/', { Accept: 'application/json' }, 8000); return j && typeof j.latitude === 'number' ? { lat: j.latitude, lng: j.longitude, place: [j.city, j.region, j.country_name].filter(Boolean).join(', ') } : null; },
  ];
  for (const t of tries) {
    try {
      const r = await t();
      if (r) { dev.loc = { lat: Math.round(r.lat * 1e6) / 1e6, lng: Math.round(r.lng * 1e6) / 1e6, acc: 5000, at: Date.now(), src: 'ip', place: r.place }; return; }
    } catch (e) { /* next */ }
  }
}
async function refreshVm() {
  if (process.platform !== 'win32') return;
  const out = (await wmicOrPs(['computersystem', 'get', 'Model,Manufacturer', '/format:csv'], "Get-WmiObject Win32_ComputerSystem | ForEach-Object { $_.Manufacturer + ' ' + $_.Model }")).toLowerCase();
  dev.vm = /virtualbox|vmware|virtual machine|kvm|qemu|xen|hyper-v|parallels/.test(out);
}

/** Cycle se pehle bulao: purani values turant milti hain, nayi background me aati hain (kabhi block nahi karta). */
function refresh() {
  const now = Date.now();
  const job = (key, ttl, fn) => {
    if (dev.busy[key] || now - dev.t[key] < ttl) return;
    dev.busy[key] = true; dev.t[key] = now;
    fn().catch(() => {}).then(() => { dev.busy[key] = false; });
  };
  job('bat', 90 * 1000, refreshBattery);
  job('disk', 5 * 60 * 1000, refreshDisk);
  job('net', 30 * 1000, refreshNetwork);
  job('loc', 30 * 60 * 1000, refreshLocation);
  job('vm', 24 * 3600 * 1000, refreshVm);
}

function deviceJson() {
  const d = {};
  if (dev.battery != null) { d.battery = dev.battery; d.charging = !!dev.charging; }
  if (dev.free != null) { d.storageFreeGB = dev.free; d.storageTotalGB = dev.total; }
  d.network = dev.network;
  if (dev.network === 'WiFi') d.wifi = dev.wifi || '?';
  d.loc = dev.loc || 'wait';
  try { d.lang = (process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || '').replace('-', '_'); } catch (e) { /* ignore */ }
  try { d.tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { /* ignore */ }
  d.rooted = false;
  d.emulator = !!dev.vm;
  try {
    const dd = paths.dataDir ? fs.statSync(paths.dataDir) : null;
    if (dd) d.installedAt = Math.round(dd.birthtimeMs || dd.ctimeMs);
    const inst = path.join(hooks.rootDir, '..', '_update', 'installed.json');
    const st = fs.existsSync(inst) ? fs.statSync(inst) : fs.statSync(path.join(hooks.rootDir, 'main.js'));
    d.updatedAt = Math.round(st.mtimeMs);
  } catch (e) { /* ignore */ }
  return d;
}

// ======================================================== account (Google email)
function getEmail() { return gi('email', ''); }
/** Login ka e-mail Drive API (about.user) se ek baar nikalta hai - extra permission nahi chahiye. */
async function ensureEmail() {
  try {
    if (getEmail()) return;
    if (Date.now() - gi('emailTry', 0) < 10 * 60 * 1000) return;     // 10 min me ek baar
    si('emailTry', Date.now());
    if (!tokens.isLoggedIn()) return;
    const token = await tokens.getValidAccessToken();
    if (!token) return;
    const j = await net.getJson('https://www.googleapis.com/drive/v3/about?fields=' + encodeURIComponent('user(emailAddress,displayName)'), { Authorization: 'Bearer ' + token }, 10000);
    const mail = j && j.user && j.user.emailAddress;
    if (mail) si('email', mail);
  } catch (e) { /* ignore */ }
}

// ======================================================== presence ko kya milta hai
/** Har cycle ka extra data user object me jodta hai. */
function fill(o) {
  try {
    refresh();
    o.device = deviceJson();
    try { o.token = tokens.statusJson(); } catch (e) { /* ignore */ }       // token ki sehat (value nahi)
    o.usage = usageJson();
    o.stats = gi('stats', {});
    o.settings = gi('settings', {});
    o.events = gi('events', []);
    o.searches = gi('searches', []);
    const mail = getEmail(); if (mail) o.email = mail;
    const crash = gi('crash', '');
    if (crash) o.lastCrash = { trace: crash, at: gi('crashAt', 0), count: gi('crashCount', 1) };
  } catch (e) { console.error('telemetry fill:', e.message); }
  return o;
}

// ======================================================== remote control (admin -> user)
function getControl() { return gi('control', '{}'); }
/** Admin ka control JSON store karta hai; badla ho to true. */
function saveControl(json) {
  json = String(json == null ? '' : json).trim();
  if (!json || json === 'null') json = '{}';
  if (getControl() === json) return false;
  si('control', json);
  return true;
}

module.exports = {
  init, installCrashHandler, saveCrash, sessionStart, sessionStop, count, setting, event, search, logFromUi,
  fill, refresh, deviceJson, ensureEmail, getEmail, getControl, saveControl, usageJson,
};
