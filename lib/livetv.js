'use strict';
// JioActivity.java ka port: Live TV (files Google Drive se). Yahan sirf network headers lagte hain, baaki sab page ki JavaScript me.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { PassThrough } = require('stream');
const { URL } = require('url');
const paths = require('./paths');
const store = require('./store');
const tokens = require('./tokens');
const drive = require('./drive');
const dnet = require('./http');

const HOME = 'https://tv.dflix.local/';
const DRIVE_FOLDER = '1L1obnJldLCfiUbtSZHeK61JnIytNjgCA';
const FILES = ['index.html', 'app.js', 'tv.css', 'hls.min.js'];
const UA = 'plaYtv/7.1.3 (Linux;Android 14) ExoPlayerLib/2.11.7';
const FULL = 0, COOKIE = 1, PLAIN = 2;
const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };

let electron = null, win = null, media = {}, master = '', ipcReady = false;

const alive = () => !!win && !win.isDestroyed();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pageFile = (name) => paths.p('livetv', name);
const sizeOf = (f) => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
const allSaved = () => FILES.every((n) => sizeOf(pageFile(n)) > 0);
const stamp = (f) => (f.id || '') + '|' + (f.modifiedTime || '');

/** Sirf nayi ya badli hui file download karo. Pehle sab .tmp me, sab poori aane par hi purani files badlo. */
async function download(onProgress) {
  fs.mkdirSync(paths.p('livetv'), { recursive: true });
  let token = null, list = null;
  for (let attempt = 1; !list; attempt++) {
    let step = 'Google login';
    try {
      token = await tokens.getValidAccessToken();
      if (!token) throw new Error('token nahi mila');
      step = 'Drive file list';
      const r = await drive.listFiles(token, DRIVE_FOLDER, false);
      if (r.error) throw new Error(r.error);
      list = r.files;
    } catch (e) {
      if (attempt >= 3) throw new Error(step + ': ' + e.message);
      await sleep(2000 * attempt);
    }
  }
  const changed = list.filter((f) => {
    // folder aur Google Docs download nahi hote
    if (String(f.mimeType || '').startsWith('application/vnd.google-apps') || /[\\/]/.test(f.name) || f.name === '..') return false;
    return !(sizeOf(pageFile(f.name)) > 0 && stamp(f) === store.getItem('livetv_files', f.name, ''));
  });
  const total = changed.reduce((n, f) => n + Number(f.size || 0), 0);
  let done = 0, shown = -1;
  for (const f of changed) {
    const size = Number(f.size || 0);
    let got = 0;
    for (let attempt = 1; ; attempt++) {
      got = 0;
      try {
        const res = await drive.openFileStream(token, f.id, null);
        if (res.statusCode >= 400) { res.resume(); throw new Error('HTTP ' + res.statusCode); }
        const fd = fs.openSync(pageFile(f.name + '.tmp'), 'w');
        try {
          for await (const chunk of res) {
            fs.writeSync(fd, chunk);
            got += chunk.length;
            const percent = total > 0 ? Math.min(100, Math.floor((done + got) * 100 / total)) : 0;
            if (percent !== shown) { shown = percent; onProgress(percent); }
          }
        } finally { fs.closeSync(fd); }
        if (got !== size) throw new Error(f.name + ' poori download nahi hui');
        break;
      } catch (e) {
        if (attempt >= 3) throw new Error(f.name + ': ' + e.message);
        await sleep(2000 * attempt);
      }
    }
    done += got;
  }
  for (const f of changed) {
    fs.renameSync(pageFile(f.name + '.tmp'), pageFile(f.name));
    store.setItem('livetv_files', f.name, stamp(f));
  }
  for (const n of FILES) if (!(sizeOf(pageFile(n)) > 0)) throw new Error(n + ' Drive folder me nahi mili');
}

// ---------- stream relay ----------
const isStream = (url) => /^https:\/\/([a-z0-9-]+\.)*(cdn|media)\.jio\.com\/.*/.test(url) && !url.includes('/dare_images/');

/** Java ke HttpURLConnection jaisa: redirect follow karta hai. */
async function open(url, headers, body, timeout, hops) {
  const u = new URL(url);
  const res = await new Promise((resolve, reject) => {
    const req = (u.protocol === 'http:' ? http : https).request(u, { method: body ? 'POST' : 'GET', headers }, resolve);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  if ([301, 302, 303, 307].includes(res.statusCode) && res.headers.location && (hops || 0) < 5) {
    res.resume();
    return open(new URL(res.headers.location, u).href, headers, res.statusCode === 307 ? body : null, timeout, (hops || 0) + 1);
  }
  return res;
}

function streamHeaders(range, mode) {
  const h = { 'User-Agent': UA };
  if (mode === FULL) Object.keys(media).forEach((k) => { h[k] = String(media[k]); });
  else if (mode === COOKIE && media.Cookie) h.Cookie = String(media.Cookie);
  if (range) h.Range = range;
  return h;
}

async function relay(url, range) {
  const p = url.split('?')[0];
  const full = master.includes('/HLS/') || p.endsWith('.key') || p.endsWith('.pkey')
    || (!master.includes('bpk-tv/') && !p.endsWith('.m3u8'));
  const first = full ? FULL : url === master ? PLAIN : COOKIE;
  let res = await open(url, streamHeaders(range, first), null, 15000);
  // Har channel ka CDN alag headers maangta hai: reject ho to baaki tareeke try karo
  for (let mode = FULL; mode <= PLAIN && res.statusCode >= 400 && res.statusCode < 500; mode++) {
    if (mode === first) continue;
    res.resume();
    res = await open(url, streamHeaders(range, mode), null, 15000);
  }
  for (const s of res.headers['set-cookie'] || []) if (s.startsWith('__hdnea')) media.Cookie = s.split(';')[0];
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': p.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'application/octet-stream',
  };
  if (res.statusCode >= 400) { res.resume(); const empty = new PassThrough(); empty.end(); return { statusCode: res.statusCode, headers, data: empty }; }
  for (const k of ['content-length', 'content-range']) if (res.headers[k]) headers[k] = res.headers[k];
  return { statusCode: res.statusCode, headers, data: res };
}

/** Jio.request(url, headers, body) */
async function request(url, headers, body) {
  try {
    if (!/^https:\/\/(jiotvapi\.media\.jio\.com|auth\.media\.jio\.com|jiotv\.data\.cdn\.jio\.com|mitthu786\.github\.io)\/.*/.test(url)) return JSON.stringify({ status: 0, body: '' });
    const h = Object.assign({}, JSON.parse(headers));
    const data = body ? Buffer.from(String(body), 'utf8') : null;
    if (data) {
      h['Content-Length'] = data.length;
      if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const res = await open(url, h, data, 10000);
    return JSON.stringify({ status: res.statusCode, body: (await dnet.readAll(res)).toString('utf8') });
  } catch (e) { return JSON.stringify({ status: 0, body: '' }); }
}

// ---------- page + baaki https requests ----------
function reply(callback, statusCode, type, text) {
  const data = new PassThrough(); data.end(text);
  callback({ statusCode, headers: { 'Content-Type': type }, data });
}

/** Jo na page hai na Jio stream (logo, fonts waghera) wo jaisa hai waisa hi aage bhej do. */
function passThrough(req, callback) {
  const out = electron.net.request({ method: req.method, url: req.url, session: electron.session.fromPartition('livetv-net'), redirect: 'follow' });
  Object.keys(req.headers).forEach((k) => { try { out.setHeader(k, req.headers[k]); } catch (e) { /* restricted header */ } });
  out.on('response', (res) => {
    const data = new PassThrough();
    res.on('data', (d) => data.write(d));
    res.on('end', () => data.end());
    res.on('error', () => data.destroy());
    const headers = Object.assign({}, res.headers);
    delete headers['content-encoding']; delete headers['content-length'];     // Chromium ne already decode kar diya hai
    callback({ statusCode: res.statusCode, headers, data });
  });
  out.on('error', () => reply(callback, 502, 'text/plain', ''));
  (req.uploadData || []).forEach((u) => { if (u.bytes) out.write(u.bytes); });
  out.end();
}

function handle(req, callback) {
  const url = req.url;
  if (url.startsWith(HOME)) {
    const name = path.basename(decodeURIComponent(new URL(url).pathname)) || 'index.html';
    if (name === '__loading.html') return reply(callback, 200, 'text/html; charset=utf-8', LOADING);
    const file = pageFile(name);
    if (!(sizeOf(file) > 0)) return reply(callback, 404, 'text/plain', '');
    return callback({ statusCode: 200, headers: { 'Content-Type': (MIME[path.extname(name)] || 'application/octet-stream') + '; charset=utf-8' }, data: fs.createReadStream(file) });
  }
  if (isStream(url)) {
    const range = req.headers.Range || req.headers.range;
    return relay(url, range).then(callback, () => reply(callback, 502, 'text/plain', ''));
  }
  passThrough(req, callback);
}

const LOADING = `<!doctype html><meta charset="utf-8"><title>DFLIX LIVE</title><style>
body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#050508;color:#fff;font-family:Segoe UI,sans-serif;text-align:center}
h1{margin:0;font-size:30px;letter-spacing:.12em}#track{width:min(420px,80vw);height:10px;border-radius:5px;background:#26262f;margin:28px 0 14px;overflow:hidden}
#fill{width:0;height:100%;background:linear-gradient(90deg,#00a8c0,#00e5ff)}#num{font-size:22px;font-weight:700;color:#00e5ff;min-height:30px}#label{color:#8e8e93}
button{display:none;margin-top:16px;padding:10px 22px;cursor:pointer}</style>
<h1>DFLIX LIVE</h1><div id="track"><div id="fill"></div></div><div id="num"></div><div id="label"></div>
<button id="retry" onclick="Jio.retry()">Dobara try karo</button>`;

const ui = (code) => { if (alive()) win.webContents.executeJavaScript(code).catch(() => {}); };
const setText = (id, t) => ui('document.getElementById(' + JSON.stringify(id) + ').textContent=' + JSON.stringify(t));

async function startDownload() {
  const mine = win;
  const installed = allSaved();
  await mine.loadURL(HOME + '__loading.html').catch(() => {});
  setText('label', installed ? 'Live TV update check ho raha hai...' : 'Live TV download shuru ho raha hai...');
  let failed = null;
  try {
    await download((percent) => {
      ui('document.getElementById("fill").style.width="' + percent + '%"');
      setText('num', percent + '%');
      setText('label', installed ? 'Live TV update ho raha hai...' : 'Live TV download ho raha hai...');
    });
  } catch (e) { failed = e.message; }
  if (mine !== win || !alive()) return;
  if (!failed || allSaved()) {
    await win.loadURL(HOME + 'index.html').catch(() => {});
    if (alive()) win.webContents.clearHistory();           // Back se download screen par na jaye
  } else {
    setText('label', 'Download nahi hua: ' + failed);
    ui('document.getElementById("track").style.display="none";document.getElementById("num").style.display="none";var b=document.getElementById("retry");b.style.display="block";b.focus()');
  }
}

function initIpc() {
  if (ipcReady) return;
  ipcReady = true;
  const { ipcMain } = electron;
  const ours = (e) => alive() && e.sender === win.webContents;
  ipcMain.on('jio:request', (e, url, headers, body) => {
    if (!ours(e)) { e.returnValue = null; return; }
    request(url, headers, body).then((r) => { e.returnValue = r; });
  });
  ipcMain.on('jio:requestAsync', (e, id, url, headers) => {
    if (!ours(e)) return;
    request(url, headers, '').then((r) => ui('onAsync(' + JSON.stringify(id) + ',' + JSON.stringify(r) + ')'));
  });
  ipcMain.on('jio:setMedia', (e, headers, url) => {
    if (ours(e)) { try { media = JSON.parse(headers); master = String(url); } catch (x) { console.error('setMedia', x.message); } }
    e.returnValue = true;
  });
  ipcMain.on('jio:setLandscape', (e, on) => { if (ours(e)) win.setFullScreen(on); });
  ipcMain.on('jio:retry', (e) => { if (ours(e)) startDownload(); });
}

function openLive(el, opts) {
  electron = el;
  initIpc();
  if (alive()) { if (win.isMinimized()) win.restore(); return win.focus(); }
  const ses = electron.session.fromPartition('persist:livetv');
  if (!ses.protocol.isProtocolIntercepted('https')) ses.protocol.interceptStreamProtocol('https', handle);
  win = new electron.BrowserWindow({ width: 1280, height: 780, icon: opts.icon, title: 'D-FLIX Live TV', autoHideMenuBar: true, backgroundColor: '#050508',
    webPreferences: { session: ses, preload: path.join(__dirname, 'livetv-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, autoplayPolicy: 'no-user-gesture-required', backgroundThrottling: false } });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e, to) => { if (!to.startsWith(HOME)) e.preventDefault(); });
  // Android back button = Esc / Alt+Left
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !(input.key === 'Escape' || (input.alt && input.key === 'ArrowLeft'))) return;
    if (win.isFullScreen()) { if (input.key === 'Escape') win.setFullScreen(false); return; }
    e.preventDefault();
    if (wc.canGoBack()) wc.goBack(); else win.close();
  });
  const guard = setInterval(() => { if (opts.blocked()) close(); }, 3000);
  win.on('closed', () => { clearInterval(guard); win = null; media = {}; master = ''; });
  startDownload();
}

function close() { if (alive()) win.destroy(); }

module.exports = { open: openLive, close, download, relay, request, isStream };
