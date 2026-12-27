'use strict';
// Android ShareServer.java + PeerCopy.java + shareScan/shareFetch ka port (port 8766, 4-digit code)
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const dc = require('./crypto'), downloads = require('./downloads'), store = require('./store'), tmdb = require('./tmdb');
const PORT = 8766, H = dc.FILE_HEADER;
const STREAMS = 4, CHUNK = 8 * 1024 * 1024;
let server = null, starting = null, code = '', listJson = '{"items":[],"folderPosters":{}}';
const incoming = new Map();      // jo devices humse copy kar rahe hain
const wrong = new Map();         // ip -> {n, at}  (code guess karne se bachao)

const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeKey = (k) => String(k).replace(/[^A-Za-z0-9_-]/g, '_');
const deviceName = () => os.hostname() || 'PC';
const isPrivate = (a) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
const localIps = () => [].concat(...Object.values(os.networkInterfaces())).filter((n) => n && (n.family === 'IPv4' || n.family === 4) && !n.internal && isPrivate(n.address)).map((n) => n.address);

function readHeader(file) {
  const b = Buffer.alloc(H), fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, b, 0, H, 0); } finally { fs.closeSync(fd); }
  return dc.parseFileHeader(b);
}
function plainSize(id) {
  try { const f = downloads.fileFor(id); return readHeader(f).size || Math.max(0, fs.statSync(f).size - H); } catch (e) { return 0; }
}

// ---------- server (sharing device) ----------
function reply(res, status, body, type) {
  res.writeHead(status, { 'Content-Type': (type || 'text/plain') + '; charset=utf-8', 'Content-Length': Buffer.byteLength(body), Connection: 'close' });
  res.end(body);
}
const shared = () => { try { return JSON.parse(listJson); } catch (e) { return { items: [], folderPosters: {} }; } };

async function handle(req, res) {
  const u = new URL(req.url, 'http://x'), p = u.pathname, q = (k) => u.searchParams.get(k) || '';
  if (p === '/dflix/hello') return reply(res, 200, JSON.stringify({ app: 'dflix', name: deviceName() }), 'application/json');
  if (!p.startsWith('/dflix/')) return reply(res, 404, 'Not found');
  const who = req.socket.remoteAddress, w = wrong.get(who);
  if (w && w.n >= 20 && Date.now() - w.at < 5 * 60000) return reply(res, 401, 'Wrong code');
  if (q('c') !== code) { wrong.set(who, { n: (w ? w.n : 0) + 1, at: Date.now() }); return reply(res, 401, 'Wrong code'); }
  wrong.delete(who);
  if (p === '/dflix/list') {
    const o = shared();
    o.items = (o.items || []).map((i) => Object.assign({}, i, { size: plainSize(i.id) }));
    return reply(res, 200, JSON.stringify(o), 'application/json');
  }
  if (p === '/dflix/progress') {
    const d = { dev: q('dev'), state: q('state'), name: q('name'), at: Date.now() };
    ['done', 'total', 'speed', 'index', 'count'].forEach((k) => { d[k] = Number(q(k)) || 0; });
    incoming.set(d.dev, d);
    return reply(res, 200, 'ok');
  }
  if (p === '/dflix/subs') return reply(res, 200, '[]', 'application/json');   // PC downloads ke saath subtitle files save nahi hoti
  if (p.startsWith('/dflix/poster/')) {
    const buf = tmdb.readPoster(safeKey(p.slice('/dflix/poster/'.length).replace(/\.jpg$/, '')));
    if (!buf) return reply(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'max-age=31536000', Connection: 'close' });
    return res.end(buf);
  }
  if (!p.startsWith('/dflix/file/')) return reply(res, 404, 'Not found');
  const id = decodeURIComponent(p.slice('/dflix/file/'.length)), size = plainSize(id);
  if (!(shared().items || []).some((i) => i.id === id) || !size) return reply(res, 404, 'Not found');
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let start = 0, end = size - 1;
  if (m && m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else if (m && m[2]) start = Math.max(0, size - Number(m[2]));
  if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0 }); return res.end(); }
  const h = { 'Content-Type': 'application/octet-stream', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', Connection: 'close' };
  if (m) h['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  res.writeHead(m ? 206 : 200, h);
  await dc.readEncryptedRange(downloads.fileFor(id), start, end, res, () => !res.destroyed);
  res.end();
}

function getCode() {
  let c = store.getItem('share', 'code', '');
  if (String(c).length !== 4) { c = String(crypto.randomInt(1000, 10000)); store.setItem('share', 'code', c); }
  return c;
}
/** Sharing shuru (pehle se chal rahi ho to kuch nahi badalta) -> {ok, code, name, ips} */
async function start() {
  try {
    code = getCode();
    if (!server) {
      if (!starting) starting = new Promise((resolve, reject) => {
        const s = http.createServer((req, res) => handle(req, res).catch(() => res.destroy()));
        s.once('error', reject);
        s.listen(PORT, '0.0.0.0', () => { server = s; resolve(); });
      }).finally(() => { starting = null; });
      await starting;
    }
    return { ok: true, code, name: deviceName(), ips: localIps() };
  } catch (e) { return { ok: false, error: e.message }; }
}
function stop() { if (server) { server.close(); if (server.closeAllConnections) server.closeAllConnections(); server = null; } }
const isOn = () => !!server;
function setData(json) { if (json) listJson = String(json); }
function incomingStatus() {
  const now = Date.now();
  return JSON.stringify([...incoming.values()].map((d) => { if (d.state === 'copying' && now - d.at > 15000) d.state = 'lost'; return d; }));
}

// ---------- client ----------
function request(url, headers, timeout) {
  return new Promise((resolve, reject) => {
    const r = http.get(url, { headers: headers || {}, agent: false }, resolve);
    r.on('error', reject);
    r.setTimeout(timeout || 20000, () => r.destroy(new Error('Connection lost')));
  });
}
async function body(res) { const parts = []; for await (const c of res) parts.push(c); return Buffer.concat(parts); }
const checkIp = (ip) => { if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error('IP address galat hai'); };

/** Same Wi-Fi / hotspot par sharing wale D-FLIX devices -> [{ip,name}] */
async function scan() {
  const mine = localIps(), hosts = new Set();
  for (const ip of mine) {
    const prefix = ip.slice(0, ip.lastIndexOf('.') + 1);
    for (let n = 1; n <= 254; n++) if (!mine.includes(prefix + n)) hosts.add(prefix + n);
  }
  const list = [...hosts], found = [];
  let next = 0;
  await Promise.all(Array.from({ length: 48 }, async () => {
    while (next < list.length) {
      const ip = list[next++];
      try {
        const res = await request('http://' + ip + ':' + PORT + '/dflix/hello', null, 900);
        const o = JSON.parse((await body(res)).toString('utf8'));
        if (o.app === 'dflix') found.push({ ip, name: o.name || ip });
      } catch (e) { /* is address par D-FLIX nahi */ }
    }
  }));
  return found;
}
/** {ok:true, data:{items,folderPosters}} ya {ok:false, status} */
async function fetchList(ip, pin) {
  try {
    checkIp(ip);
    const res = await request('http://' + ip + ':' + PORT + '/dflix/list?c=' + enc(pin), null, 8000);
    if (res.statusCode !== 200) { res.resume(); return { ok: false, status: res.statusCode }; }
    return { ok: true, data: JSON.parse((await body(res)).toString('utf8')) };
  } catch (e) { return { ok: false, status: 0 }; }
}
const fileUrl = (ip, pin, id, name) => 'http://' + ip + ':' + PORT + '/dflix/file/' + enc(id) + '?n=' + enc(name) + '&c=' + enc(pin);

// ---------- copy (PeerCopy.java) ----------
let job = null;
let st = { state: 'idle', error: '', name: '', done: 0, total: 0, speed: 0, index: 0, count: 0, finished: [] };
const copyStatus = () => JSON.stringify(st);
function copyCancel() { if (job) { job.cancel = true; job.live.forEach((r) => r.destroy()); } }

async function report(base, pin, state) {
  try {
    const r = await request(base + 'progress?c=' + enc(pin) + '&dev=' + enc(deviceName()) + '&state=' + state + '&name=' + enc(st.name)
      + '&done=' + st.done + '&total=' + st.total + '&speed=' + st.speed + '&index=' + st.index + '&count=' + st.count, null, 2000);
    r.resume();
  } catch (e) { /* best effort */ }
}

async function copyPoster(base, pin, key) {
  const k = safeKey(key);
  if (!k || tmdb.readPoster(k)) return;
  try {
    const res = await request(base + 'poster/' + k + '.jpg?c=' + enc(pin), null, 8000);
    if (res.statusCode !== 200) return res.resume();
    tmdb.savePoster(k, 'data:image/jpeg;base64,' + (await body(res)).toString('base64'));
  } catch (e) { /* poster zaroori nahi */ }
}

async function remoteSize(url) {
  const res = await request(url, { Range: 'bytes=0-0' });
  res.resume();
  if (res.statusCode !== 206) throw new Error('Other device returned HTTP ' + res.statusCode);
  return Number(String(res.headers['content-range']).split('/')[1]);
}

/**
 * 4 connections se ek saath, 8 MB ke tukde. Yahan encrypt hokar ".xpart" me likhe jaate hain,
 * poore hue tukdon ke number ".xmap" me - isliye ruki hui copy wahin se shuru hoti hai.
 */
async function copyFile(j, url, id, before, tick) {
  const out = downloads.fileFor(id);
  if (fs.existsSync(out)) { st.done = before + plainSize(id); return; }
  const size = await remoteSize(url);
  if (!(size > 0)) throw new Error('Connection lost');
  const part = out + '.xpart', map = out + '.xmap', pieces = Math.ceil(size / CHUNK);
  const pieceLen = (p) => Math.min(CHUNK, size - p * CHUNK);
  const have = new Set();
  let ready = 0, iv = null;
  try {
    const lines = fs.readFileSync(map, 'utf8').split('\n');
    if (lines[0] === String(size)) {
      iv = readHeader(part).iv;
      lines.slice(1).filter(Boolean).forEach((l) => { const p = Number(l); if (p >= 0 && p < pieces && !have.has(p)) { have.add(p); ready += pieceLen(p); } });
    }
  } catch (e) { /* pehli baar */ }
  if (!ready) {
    const h = dc.newFileHeader(size); iv = h.iv;
    fs.writeFileSync(part, h.header);
    fs.writeFileSync(map, size + '\n');
  }
  let free = Infinity;
  try { const s = fs.statfsSync(path.dirname(out)); free = s.bavail * s.bsize; } catch (e) { /* purana Node */ }
  if (free < size - ready + 50 * 1024 * 1024) throw new Error('Not enough storage on this PC');

  let got = ready, next = 0, failed = null;
  const fd = fs.openSync(part, 'r+');
  const piece = async (p) => {
    let pos = p * CHUNK, tries = 0;
    const to = pos + pieceLen(p) - 1;
    while (!j.cancel && !failed) {
      let res = null;
      try {
        res = await request(url, { Range: 'bytes=' + pos + '-' + to });
        j.live.add(res);
        if (res.statusCode !== 206) throw new Error('Other device returned HTTP ' + res.statusCode);
        const cipher = dc.ctrAt(dc.fileKey(), iv, pos);
        for await (const c of res) {
          if (j.cancel || failed) return false;
          const d = c.subarray(0, to - pos + 1);
          fs.writeSync(fd, cipher.update(d), 0, d.length, H + pos);
          pos += d.length; got += d.length;
        }
        if (pos > to) return true;
        throw new Error('Connection lost');
      } catch (e) {
        if (j.cancel) return false;
        if (++tries >= 3) throw e;
        await sleep(1000);
      } finally { if (res) { j.live.delete(res); res.destroy(); } }
    }
    return false;
  };
  let mark = Date.now(), markBytes = got;
  const timer = setInterval(() => {
    st.done = before + got;
    const now = Date.now();
    if (now - mark >= 1000) { st.speed = Math.round(Math.max(0, got - markBytes) * 1000 / (now - mark)); mark = now; markBytes = got; tick(); }
  }, 500);
  try {
    await Promise.all(Array.from({ length: STREAMS }, async () => {
      while (!j.cancel && !failed && next < pieces) {
        const p = next++;
        if (have.has(p)) continue;
        try { if (await piece(p)) fs.appendFileSync(map, p + '\n'); } catch (e) { failed = e; }
      }
    }));
  } finally { clearInterval(timer); fs.closeSync(fd); }
  st.done = before + got;
  if (j.cancel) return;              // .xpart rehta hai, dobara copy par resume
  if (failed) throw failed;
  if (got !== size) throw new Error('Connection lost');
  fs.renameSync(part, out);
  for (const f of [map, out + '.part']) try { fs.unlinkSync(f); } catch (e) { /* nahi thi */ }
}

async function runCopy(j, ip, pin, data) {
  const base = 'http://' + ip + ':' + PORT + '/dflix/';
  try {
    const items = data.items || [];
    st.count = items.length;
    st.total = items.reduce((n, i) => n + (Number(i.size) || 0), 0);
    for (const k of data.posters || []) { if (j.cancel) break; await copyPoster(base, pin, k); }
    let before = 0;
    for (let i = 0; i < items.length && !j.cancel; i++) {
      const id = String(items[i].id), name = String(items[i].name);
      st.index = i + 1; st.name = name;
      report(base, pin, 'copying');
      await copyFile(j, fileUrl(ip, pin, id, name), id, before, () => report(base, pin, 'copying'));
      if (j.cancel) break;
      before = st.done;
      st.finished.push(id);
    }
    st.state = j.cancel ? 'cancelled' : 'done';
  } catch (e) {
    if (j.cancel) st.state = 'cancelled';
    else { st.state = 'error'; st.error = e.message || 'Connection lost'; }
  } finally {
    st.speed = 0;
    job = null;
    report(base, pin, st.state);
  }
}
/** data = JSON {items:[{id,name,size}], posters:[key]}. false = copy pehle se chal rahi hai */
function copyStart(ip, pin, data) {
  if (job) return false;
  checkIp(ip);
  const parsed = JSON.parse(data);
  job = { cancel: false, live: new Set() };
  st = { state: 'copying', error: '', name: '', done: 0, total: 0, speed: 0, index: 0, count: 0, finished: [] };
  runCopy(job, ip, pin, parsed);
  return true;
}

module.exports = { start, stop, isOn, setData, incomingStatus, scan, fetchList, fileUrl, copyStart, copyStatus, copyCancel };
