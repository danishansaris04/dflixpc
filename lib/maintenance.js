'use strict';
// MaintenanceManager.java ka port. Admin panel Firebase (dflixadmin) me likhta hai:
//   /appconfig/maintenance = { on, title, message, reason, eta, until(ms), contact, at }
// "on" true hote hi har PC par full-screen maintenance page, player band, streaming 503.
// Live stream + encrypted cache (network error se maintenance khud band nahi hota).
const store = require('./store');
const fb = require('./fbwatch');

const S = 'maint';
let on = false, json = '{}', started = false, onChange = () => {};

function apply(body, notify) {
  let nowOn = false, j = '{}';
  try {
    const s = String(body || '').trim();
    if (s.length > 2 && s !== 'null') { const o = JSON.parse(s); nowOn = o.on === true; j = JSON.stringify(o); }
  } catch (e) { return; }
  const changed = nowOn !== on || j !== json;
  on = nowOn; json = j;
  if (changed) { store.setItem(S, 'm', j === '{}' ? '' : j); if (notify) onChange(); }
}
function start(cb) {
  if (started) return;
  started = true;
  if (cb) onChange = cb;
  try { const saved = store.getItem(S, 'm', ''); if (saved && saved.length > 2) apply(saved, false); } catch (e) { /* ignore */ }
  fb.watch('/appconfig/maintenance.json', (t) => apply(t, true));
}
const isOn = () => on;
const getJson = () => (on ? json : '{}');
// tests ke liye
function _set(body) { apply(body, true); }

module.exports = { start, isOn, getJson, _set };
