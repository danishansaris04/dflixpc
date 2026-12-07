'use strict';
// MaintenanceManager port. Firebase /appconfig/maintenance = {on,title,message,reason,eta,until,contact}. on => full-screen page, stream 503, player band.
const store = require('./store');
const fb = require('./fbwatch');
const S = 'maintenance';
let on = false, json = '{}', started = false, onChanged = () => {};
function apply(body, notify) {
  let nowOn = false, j = '{}';
  try { const s = String(body == null ? '' : body).trim(); if (s.length > 2 && s !== 'null') { const o = JSON.parse(s); nowOn = o.on === true; j = JSON.stringify(o); } } catch (e) { return; }
  const changed = nowOn !== on || j !== json; on = nowOn; json = j;
  if (changed && notify) onChanged();
}
async function refresh() {
  const body = await fb.getRaw('/appconfig/maintenance.json');
  if (body == null) return;                       // network error => maintenance khud band nahi hota
  apply(body, true); store.setItem(S, 'm', body.trim() === 'null' ? '' : body);
}
function start(opts) {
  if (started) return; started = true;
  if (opts && opts.onChanged) onChanged = opts.onChanged;
  try { const saved = store.getItem(S, 'm', ''); if (saved && saved.length > 2) apply(saved, false); } catch (e) { /* ignore */ }
  fb.watch('/appconfig/maintenance.json', refresh);
}
module.exports = { start, isOn: () => on, getJson: () => json, apply };
