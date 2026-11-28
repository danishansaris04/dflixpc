'use strict';
// LockManager.java ka port - ADMIN FILE / FOLDER LOCKS.
// Firebase (dflixadmin):  /locks/{driveId} = { name, kind:'folder'|'file', hide:bool, allow:{ '<deviceId>':'User name' } }
//  - Folder lock = uske andar ki har cheez locked.  - Live stream (1 sec me har PC par) + encrypted cache (offline / restart me bhi locked).
//  - Network error KABHI unlock nahi karta: lock hote hue parent chain na padh paye to item locked maana jata hai.
//  - Enforce: folder listing, search, /stream/, /page/, downloads, openFileStream.
const store = require('./store');
const net = require('./http');
const device = require('./device');
const fb = require('./fbwatch');

const S = 'locks';
let locks = new Map();                 // id -> { hide, allow:Set }
const PARENT = new Map();              // child -> parent ('' = root / unknown parent)
let started = false, onChange = () => {}, lastTreePublish = 0, getMeta = null;

class LockedError extends Error { constructor() { super('locked'); this.code = 'LOCKED'; } }

function parse(text) {
  const m = new Map();
  const s = String(text || '').trim();
  if (s.length < 2 || s === 'null') return m;
  const o = JSON.parse(s);
  for (const id of Object.keys(o || {})) {
    const e = o[id];
    if (!e || typeof e !== 'object') continue;
    m.set(id, { hide: e.hide === true, allow: new Set(e.allow && typeof e.allow === 'object' ? Object.keys(e.allow) : []) });
  }
  return m;
}
function same(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const o = b.get(k);
    if (!o || o.hide !== v.hide || o.allow.size !== v.allow.size) return false;
    for (const x of v.allow) if (!o.allow.has(x)) return false;
  }
  return true;
}
function applyText(body, notify) {
  let fresh;
  try { fresh = parse(body); } catch (e) { return; }                    // kharab data -> purani list rehti hai
  const changed = !same(fresh, locks);
  locks = fresh;
  if (changed) {
    try { store.setItem(S, 'l', String(body).trim() === 'null' ? '' : String(body)); } catch (e) { /* ignore */ }
    if (notify) onChange();
  }
}
function start(opts) {
  if (started) return;
  started = true;
  opts = opts || {};
  if (opts.onChange) onChange = opts.onChange;
  getMeta = opts.getMeta || null;
  try { const saved = store.getItem(S, 'l', ''); if (saved) locks = parse(saved); } catch (e) { /* ignore */ }
  fb.watch('/locks.json', (t) => applyText(t, true));
}

const any = () => locks.size > 0;
const myId = () => { try { return device.getDeviceId(); } catch (e) { return ''; } };
function isDirectLocked(id) {
  if (!id) return false;
  const l = locks.get(id);
  return !!l && !l.allow.has(myId());
}
function rememberParent(child, parent) { if (child) PARENT.set(child, parent || ''); }
function rememberParents(map) { if (map) for (const [k, v] of map) rememberParent(k, v); }

async function parentOf(token, id) {
  if (PARENT.has(id)) return PARENT.get(id);
  if (!getMeta) throw new Error('no meta');
  const m = await getMeta(token, id);
  const res = m && m.parents && m.parents.length ? m.parents[0] : '';
  PARENT.set(id, res);
  return res;
}
/** Ye item, ya uske upar ka koi bhi folder is PC ke liye locked hai? Fail-CLOSED: chain na padh paye to locked. */
async function isLocked(token, id, rootId) {
  if (!locks.size || !id) return false;
  try {
    let cur = id;
    for (let hop = 0; hop < 20 && cur; hop++) {
      if (isDirectLocked(cur)) return true;
      if (rootId && cur === rootId) return false;
      cur = await parentOf(token, cur);
    }
    return false;
  } catch (e) { return true; }
}

/** forUi=false (downloads, quality...) -> locked sab hata do. forUi=true -> hide:true hata do, baaki locked:true ke saath dikhao. */
function filterList(files, parentId, forUi) {
  try {
    for (const f of files) rememberParent(f.id, parentId);
    if (!locks.size) return files;
    const out = [];
    const me = myId();
    for (const f of files) {
      const l = locks.get(f.id);
      if (l && !l.allow.has(me)) {
        if (!forUi || l.hide) continue;
        f.locked = true;
      }
      out.push(f);
    }
    return out;
  } catch (e) { return files; }
}
/** Search: locked folder ke andar ki cheezein hata do; hide:true gayab, baaki locked:true. */
function filterSearch(results, indexParents, rootId) {
  if (!locks.size || !results) return results;
  try {
    const me = myId();
    const out = [];
    for (const f of results) {
      let pid = indexParents ? indexParents.get(f.id) : null;
      if (pid == null && f.parents && f.parents.length) pid = f.parents[0];
      let anc = false, cur = pid;
      for (let hop = 0; hop < 20 && cur; hop++) {
        if (isDirectLocked(cur)) { anc = true; break; }
        if (rootId && cur === rootId) break;
        let next = indexParents ? indexParents.get(cur) : null;
        if (next == null) next = PARENT.get(cur);
        cur = next;
      }
      if (anc) continue;
      const l = locks.get(f.id);
      if (l && !l.allow.has(me)) { if (l.hide) continue; f.locked = true; }
      out.push(f);
    }
    return out;
  } catch (e) { return results; }
}

/** Admin panel ke folder picker ke liye folder tree Firebase /tree me (12 ghante me ek baar). */
function publishTree(names, parents, rootId) {
  const now = Date.now();
  if (now - lastTreePublish < 10 * 60 * 1000) return;
  lastTreePublish = now;
  (async () => {
    try {
      const meta = await fb.getText('/treeMeta/at.json');
      const at = parseInt(meta == null ? '0' : meta.trim(), 10) || 0;
      const rq = await fb.getText('/treeSync/req.json');
      const req = parseInt(rq == null ? '0' : rq.trim(), 10) || 0;
      if (now - at < 12 * 3600 * 1000 && req <= at) return;
      const tree = {};
      for (const [id, name] of names) { const p = parents.get(id); tree[id] = { n: name, p: p == null ? rootId : p }; }
      await net.sendJson(fb.DB_URL + '/tree.json', 'PUT', tree);
      await net.sendJson(fb.DB_URL + '/treeMeta.json', 'PUT', { at: now, root: rootId, count: names.size });
    } catch (e) { /* ignore */ }
  })();
}

function _set(body) { applyText(body, true); }       // tests

module.exports = { LockedError, start, any, isDirectLocked, isLocked, filterList, filterSearch, rememberParents, rememberParent, publishTree, _set };
