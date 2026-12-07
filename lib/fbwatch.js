'use strict';
// Firebase (dflixadmin) live helper: ek baar padho + SSE se badlaav par dobara. Network error par purana data rehta hai.
const net = require('./http');
const DB_URL = process.env.DFLIX_ADMIN_DB || 'https://dflixadmin-default-rtdb.firebaseio.com';
async function getRaw(path, timeout) {
  try { const r = await net.getBuffer(DB_URL + path + '?t=' + Date.now(), null, timeout || 10000); return r.status === 200 ? r.body.toString('utf8') : null; }
  catch (e) { return null; }
}
async function putJson(path, obj) { try { await net.sendJson(DB_URL + path, 'PUT', obj); return true; } catch (e) { return false; } }
async function sseOnce(path, onChange) {
  const res = await net.request(DB_URL + path, { headers: { Accept: 'text/event-stream' }, timeout: 70000 });
  await new Promise((resolve) => {
    let buf = '', ev = null, first = true;
    res.setEncoding('utf8'); res.setTimeout(70000, () => res.destroy());
    res.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:') && (ev === 'put' || ev === 'patch')) { if (first) { first = false; continue; } Promise.resolve().then(onChange).catch(() => {}); }
      }
    });
    res.on('end', resolve); res.on('close', resolve); res.on('error', resolve);
  });
}
function watch(path, refresh) {
  let stopped = false;
  (async () => {
    let backoff = 1000;
    while (!stopped) {
      const t0 = Date.now();
      try { await refresh(); await sseOnce(path, refresh); } catch (e) { /* retry */ }
      backoff = Date.now() - t0 > 20000 ? 1000 : Math.min(backoff * 2, 30000);
      await new Promise((r) => setTimeout(r, backoff));
    }
  })();
  return { stop() { stopped = true; } };
}
module.exports = { DB_URL, getRaw, putJson, watch };
