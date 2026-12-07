'use strict';
// LockManager port - admin file/folder LOCKS. Firebase /locks/{driveId} = { hide, allow:{deviceId:name} }.
// Folder lock = andar sab locked. Live + encrypted cache. Network error kabhi unlock nahi karta (parent chain na padh paye => locked).
const store = require('./store');
const fb = require('./fbwatch');
const device = require('./device');
const S = 'locks';
const PARENT = new Map();
let locks = new Map(), started = false, lastTreePublish = 0, onChanged = () => {}, drive = null;

function parse(json) {
  const m = new Map(); const s = String(json == null ? '' : json).trim();
  if (s.length < 2 || s === 'null') return m;
  const o = JSON.parse(s);
  for (const id of Object.keys(o || {})) {
    const e = o[id]; if (!e || typeof e !== 'object') continue;
    m.set(id, { hide: e.hide === true, allow: new Set(e.allow && typeof e.allow === 'object' ? Object.keys(e.allow) : []) });
  }
  return m;
}
function same(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) { const o = b.get(k); if (!o || o.hide !== v.hide || o.allow.size !== v.allow.size) return false; for (const x of v.allow) if (!o.allow.has(x)) return false; }
  return true;
}
async function refresh() {
  const body = await fb.getRaw('/locks.json');
  if (body == null) return;
  let fresh; try { fresh = parse(body); } catch (e) { return; }
  const changed = !same(fresh, locks); locks = fresh;
  store.setItem(S, 'data', body.trim() === 'null' ? '' : body);
  if (changed) onChanged();
}
function start(opts) {
  if (started) return; started = true;
  if (opts && opts.onChanged) onChanged = opts.onChanged;
  try { const saved = store.getItem(S, 'data', ''); if (saved) locks = parse(saved); } catch (e) { /* ignore */ }
  fb.watch('/locks.json', refresh);
}
const any = () => locks.size > 0;
const myId = () => { try { return device.getDeviceId(); } catch (e) { return ''; } };
function isDirectLocked(id) { if (!id) return false; const l = locks.get(id); return !!l && !l.allow.has(myId()); }
function rememberParent(c, p) { if (c) PARENT.set(c, p == null ? '' : p); }
function rememberParents(map) { if (map) for (const [k, v] of map) rememberParent(k, v); }
async function parentOf(token, id) {
  const p = PARENT.get(id); if (p !== undefined) return p;
  if (!drive) drive = require('./drive');
  const m = await drive.getMeta(token, id);
  const res = m && m.parents && m.parents.length ? m.parents[0] : '';
  PARENT.set(id, res); return res;
}
async function isLocked(token, id) {
  if (!locks.size || !id) return false;
  if (!drive) drive = require('./drive');
  try {
    let cur = id;
    for (let hop = 0; hop < 20 && cur; hop++) {
      if (isDirectLocked(cur)) return true;
      if (cur === drive.LOCKED_ROOT_FOLDER_ID) return false;
      cur = await parentOf(token, cur);
    }
    return false;
  } catch (e) { console.error('lock chain check failed -> locked:', e.message); return true; }
}
function filterList(files, parentId, forUi) {
  try {
    for (const f of files) rememberParent(f.id, parentId);
    if (!locks.size) return files;
    const out = [];
    for (const f of files) {
      const l = locks.get(f.id);
      if (l && !l.allow.has(myId())) { if (!forUi || l.hide) continue; f.locked = true; }
      out.push(f);
    }
    return out;
  } catch (e) { return files; }
}
function filterSearch(results, indexParents) {
  if (!locks.size || !results) return results;
  try {
    const out = [];
    for (const f of results) {
      let pid = indexParents ? indexParents.get(f.id) : null;
      if (pid == null && f.parents && f.parents.length) pid = f.parents[0];
      let blocked = false, cur = pid;
      for (let hop = 0; hop < 20 && cur; hop++) {
        if (isDirectLocked(cur)) { blocked = true; break; }
        if (drive && cur === drive.LOCKED_ROOT_FOLDER_ID) break;
        let next = indexParents ? indexParents.get(cur) : null;
        if (next == null) next = PARENT.get(cur);
        cur = next;
      }
      if (blocked) continue;
      const l = locks.get(f.id);
      if (l && !l.allow.has(myId())) { if (l.hide) continue; f.locked = true; }
      out.push(f);
    }
    return out;
  } catch (e) { return results; }
}
async function publishTree(names, parents, rootId) {
  const now = Date.now();
  if (now - lastTreePublish < 10 * 60 * 1000) return;
  lastTreePublish = now;
  try {
    const at = parseInt((await fb.getRaw('/treeMeta/at.json')) || '0', 10) || 0;
    const req = parseInt((await fb.getRaw('/treeSync/req.json')) || '0', 10) || 0;
    if (now - at < 12 * 3600 * 1000 && req <= at) return;
    const tree = {};
    for (const [id, n] of names) { const p = parents.get(id); tree[id] = { n, p: p == null ? rootId : p }; }
    await fb.putJson('/tree.json', tree);
    await fb.putJson('/treeMeta.json', { at: now, root: rootId, count: names.size });
  } catch (e) { console.error('publishTree:', e.message); }
}
module.exports = { start, any, isDirectLocked, isLocked, rememberParent, rememberParents, filterList, filterSearch, publishTree, _set: (m) => { locks = m; } };
