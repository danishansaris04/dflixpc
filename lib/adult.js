'use strict';
// AdultManager port - FAMILY MODE. Firebase /adult/{key} = {t,y,k,s,e,segs:[{s,e,l}]} (seconds), /appconfig/adultText.
// Live + encrypted store (offline bhi). On/off har PC ka setting (default ON). File NAAM se match hoti hai.
const store = require('./store');
const fb = require('./fbwatch');
const tmdb = require('./tmdb');
const S = 'adult';
const DEFAULT_TEXT = 'Is scene me adult content hai';
const SE = /\bS(\d{1,2})\s?E(\d{1,3})\b/i;
let entries = [], text = DEFAULT_TEXT, version = 0, started = false;
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
function addSeg(en, j) {
  if (!j || typeof j !== 'object') return;
  const s = Number.isFinite(+j.s) ? +j.s : -1, e = Number.isFinite(+j.e) ? +j.e : -1;
  if (s >= 0 && e > s) en.segs.push({ s, e, label: String(j.l || '') });
}
function parse(json) {
  const out = []; const str = String(json == null ? '' : json).trim();
  if (str.length < 2 || str === 'null') return out;
  const o = JSON.parse(str);
  for (const k of Object.keys(o || {})) {
    const e = o[k]; if (!e || typeof e !== 'object' || !e.t) continue;
    const en = { t: String(e.t), y: String(e.y || ''), k: String(e.k || 'movie'), season: +e.s || 0, ep: +e.e || 0, segs: [] };
    if (Array.isArray(e.segs)) e.segs.forEach((g) => addSeg(en, g));
    else if (e.segs && typeof e.segs === 'object') Object.keys(e.segs).forEach((i) => addSeg(en, e.segs[i]));
    if (en.segs.length) { en.segs.sort((a, b) => a.s - b.s); out.push(en); }
  }
  return out;
}
async function refresh() {
  const body = await fb.getRaw('/adult.json', 15000);
  if (body != null) { try { entries = parse(body); version++; store.setItem(S, 'data', body.trim() === 'null' ? '' : body); } catch (e) { /* purani list */ } }
  const tx = await fb.getRaw('/appconfig/adultText.json', 15000);
  if (tx != null) {
    let v = tx.trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) { try { v = JSON.parse(v); } catch (e) { /* as is */ } } else if (v === 'null') v = '';
    if (!v) v = DEFAULT_TEXT;
    if (v !== text) { text = v; version++; store.setItem(S, 'text', v); }
  }
}
function start() {
  if (started) return; started = true;
  try { const t = store.getItem(S, 'text', ''); if (t) text = t; const d = store.getItem(S, 'data', ''); if (d) entries = parse(d); } catch (e) { /* ignore */ }
  fb.watch('/adult.json', refresh);
}
function segsFor(...names) {
  if (!entries.length) return null;
  for (const raw of names) {
    if (!raw) continue;
    let fs_, fy = '', ss = -1, ee = -1;
    try { const p = tmdb.parseFilename(String(raw)); fs_ = slug(p.title); if (p.year) fy = p.year; } catch (e) { continue; }
    const m = SE.exec(raw); if (m) { ss = parseInt(m[1], 10); ee = parseInt(m[2], 10); }
    if (!fs_) continue;
    let best = null, bestScore = 0;
    for (const en of entries) {
      const tv = en.k === 'tv';
      if (tv && (en.season !== ss || en.ep !== ee)) continue;
      if (!tv && ss >= 0) continue;
      let score;
      if (fs_ === en.t) score = 3; else if (fs_.startsWith(en.t + '_')) score = 1; else continue;
      if (en.y && fy) { if (en.y !== fy) continue; score += 2; }
      if (score > bestScore) { bestScore = score; best = en; }
    }
    if (best) return best.segs;
  }
  return null;
}
module.exports = { start, isFamily: () => store.getItem(S, 'family', true) !== false, setFamily: (on) => store.setItem(S, 'family', !!on),
  getText: () => text, getVersion: () => version, segsFor, slug, parse, _setEntries: (e) => { entries = e; version++; } };
