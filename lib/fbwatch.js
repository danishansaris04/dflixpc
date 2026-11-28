'use strict';
// Firebase Realtime DB ko LIVE dekhne wala chhota helper (Android ke LockManager / MaintenanceManager ka stream loop).
//  - pehle poora JSON padhta hai (refresh), phir SSE stream kholta hai; kuch badle to turant dobara padhta hai.
//  - network error par purani value rehti hai (kabhi galti se unlock / maintenance-off nahi hota). Backoff 1s..30s.
const net = require('./http');

const DB_URL = process.env.DFLIX_ADMIN_DB || 'https://dflixadmin-default-rtdb.firebaseio.com';

async function getText(path) {
  try {
    const r = await net.getBuffer(DB_URL + path + (path.indexOf('?') < 0 ? '?' : '&') + 't=' + Date.now(), null, 10000);
    return r.status === 200 ? r.body.toString('utf8') : null;
  } catch (e) { return null; }
}

/** onText(bodyString) har naye snapshot par. Return: stop() */
function watch(path, onText) {
  let stopped = false, req = null;
  const refresh = async () => { const t = await getText(path); if (t != null && !stopped) onText(t); };
  const stream = () => new Promise((resolve) => {
    net.request(DB_URL + path, { headers: { Accept: 'text/event-stream' }, timeout: 15000 }).then((res) => {
      req = res;
      if (res.statusCode !== 200) { res.resume(); return resolve(); }
      let buf = '', ev = null, first = true;
      res.setEncoding('utf8');
      res.setTimeout(70000, () => res.destroy());
      res.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:') && (ev === 'put' || ev === 'patch')) {
            if (first) { first = false; continue; }          // pehla snapshot - refresh() already le chuka
            refresh();
          }
        }
      });
      res.on('end', resolve); res.on('close', resolve); res.on('error', resolve);
    }, () => resolve());
  });
  (async () => {
    let backoff = 1000;
    while (!stopped) {
      const t0 = Date.now();
      try { await refresh(); await stream(); } catch (e) { /* retry */ }
      backoff = Date.now() - t0 > 20000 ? 1000 : Math.min(backoff * 2, 30000);
      await new Promise((r) => setTimeout(r, backoff));
    }
  })();
  return () => { stopped = true; try { if (req) req.destroy(); } catch (e) { /* ignore */ } };
}

module.exports = { DB_URL, getText, watch };
