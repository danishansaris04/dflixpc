'use strict';
// DriveAuthSync port - admin ka shared Drive login. Firebase /appconfig/driveActive = {key,name,email,rt,ver}.
// Login-less PC active token le leta hai; admin token badle (ver) to har PC switch (~3 min). Kuch upload nahi => kuch nahi hota.
const store = require('./store');
const fb = require('./fbwatch');
const tokens = require('./tokens');
const S = 'driveauth';
let started = false, busy = null, onApplied = () => {};
function sync(timeoutMs) {
  if (busy) return busy;
  busy = (async () => {
    try {
      const body = await fb.getRaw('/appconfig/driveActive.json', timeoutMs || 12000);
      if (body && body.trim().length > 4 && body.trim() !== 'null') {
        const o = JSON.parse(body); const rt = String(o.rt || ''), ver = Number(o.ver) || 0;
        if (rt.length > 10 && (ver !== store.getItem(S, 'ver', -1) || !tokens.isLoggedIn())) {
          tokens.applyAdminToken(rt); store.setItem(S, 'ver', ver); store.setItem(S, 'name', String(o.name || ''));
          console.log('[D-FLIX] admin token laga: ' + (o.name || ''));
          try { onApplied(); } catch (e) { /* ignore */ }
        }
      }
    } catch (e) { console.error('driveauth sync:', e.message); }
    return tokens.isLoggedIn();
  })().finally(() => { busy = null; });
  return busy;
}
function start(opts) {
  if (started) return; started = true;
  if (opts && opts.onApplied) onApplied = opts.onApplied;
  const loop = () => { sync(12000).catch(() => {}).then(() => setTimeout(loop, 180000)); };
  loop();
}
module.exports = { start, sync };
