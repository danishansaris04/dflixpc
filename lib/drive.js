'use strict';
// DriveHelper.java ka port: Google Drive REST v3
const net = require('./http');
const locks = require('./locks');

const BASE = process.env.DFLIX_DRIVE_BASE || 'https://www.googleapis.com/drive/v3';
const LOCKED_ROOT_FOLDER_ID = '17s88x00QQXAnTQtFWasBIOcgRqziTEnQ';
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const FOLDER_ONLY_SEARCH_NAMES = ['web series', 'pakistani drama', 'tv shows', 'animation series'];
const CACHE_TTL = 10 * 60 * 1000;

const auth = (t) => ({ Authorization: 'Bearer ' + t });
const q = encodeURIComponent;


/** forUi=false (default): downloads / quality / subtitles - admin-locked items poore hata diye jaate hain.
 *  forUi=true: folder grid - locked items "locked:true" ke saath dikhte hain (jab tak admin ne "hide" na chuna ho). */
async function listFiles(token, folderId, forUi) {
  const parent = folderId || LOCKED_ROOT_FOLDER_ID;
  if (locks.any() && await locks.isLocked(token, parent, LOCKED_ROOT_FOLDER_ID)) return { error: 'locked', locked: true, files: [] };
  const query = q("'" + parent + "' in parents and trashed=false");
  const fields = q('nextPageToken,files(id,name,mimeType,size,modifiedTime)');
  const all = [];
  let pageToken = null;
  do {
    const url = BASE + '/files?q=' + query + '&fields=' + fields + '&pageSize=1000&orderBy=folder,name_natural'
      + (pageToken ? '&pageToken=' + q(pageToken) : '');
    const page = await net.getJson(url, auth(token));
    (page.files || []).forEach((f) => all.push(f));
    pageToken = page.nextPageToken || null;
  } while (pageToken);
  return { files: locks.filterList(all, parent, !!forUi) };
}

/** Subtitle dhundhne ke liye: poora folder (1000+ files) list karne ke bajay sirf video ke naam ke pehle word se milti files. */
async function listSimilarNames(token, folderId, base) {
  const word = (String(base || '').match(/[A-Za-z0-9\u00C0-\uFFFF]{3,}/) || [''])[0];
  if (!word) return listFiles(token, folderId);
  const query = q("'" + folderId + "' in parents and trashed=false and name contains '" + word.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'");
  const fields = q('nextPageToken,files(id,name)');
  const all = []; let pageToken = null;
  try {
    do {
      const url = BASE + '/files?q=' + query + '&fields=' + fields + '&pageSize=1000' + (pageToken ? '&pageToken=' + q(pageToken) : '');
      const page = await net.getJson(url, auth(token));
      (page.files || []).forEach((f) => all.push(f));
      pageToken = page.nextPageToken || null;
    } while (pageToken);
  } catch (e) { return listFiles(token, folderId); }   // query fail ho to purana tareeka
  return { files: all };
}

// ---------------------------------------------------------------------------------------------------
// FOLDER INDEX + SEARCH  (DriveHelper.java ka naya search ka port)
//  - Poora folder tree memory me ek baar banta hai (8 parallel, level-by-level, retry ke saath) aur disk par encrypted save hota hai,
//    isliye agli baar app khulte hi search INSTANT hai (index purana ho to background me refresh hota hai, tab bhi search chalta rehta hai).
//  - Folders ka match local index se (instant). Files ke liye Drive ka ek chhota query.
//  - Season / Episode / quality folders alag nahi dikhte - unki jagah main show folder ek baar dikhta hai.
// ---------------------------------------------------------------------------------------------------
const MAX_FILE_PAGES = 3;          // Drive se max 3 x 100 file matches
const MAX_FOLDER_RESULTS = 80;     // jin folders ka apna naam match kare
const MAX_TOTAL_FOLDERS = 160;     // matches + unke sub folders
const MAX_SUBS_PER_FOLDER = 40;
const MAX_FILE_RESULTS = 60;

// Season 1, S01, S01E02, Episode 2, Ep 2, E05, Saison 2 ... ye sirf "hisse" hain - search me main show folder dikhta hai
const SEASON_EP = /(\bseasons?[\s._-]*\d+|\bsaison[\s._-]*\d+|\bs\d{1,2}(e\d{1,3})?\b|\bepisodes?[\s._-]*\d+|\bep[\s._-]*\d+\b|\be\d{2,3}\b|\bcomplete[\s._-]+season)/i;
const SEASON_EP_G = new RegExp(SEASON_EP.source, 'gi');
const QUALITY_ONLY = /^\s*(\d{3,4}p|4k|uhd|hd|sd)\s*$/i;

let folderIndex = null;            // {names,lowerNames,parents,specialRoots,containers,ids,kids,time,errors,buildMs}
let refreshing = false, building = null;

const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function newIndex() {
  return { names: new Map(), lowerNames: new Map(), parents: new Map(), specialRoots: new Set(), containers: new Set(), ids: [], kids: new Map(), time: Date.now(), errors: 0, buildMs: 0 };
}

/** Special roots, containers aur name-sorted id list. */
function finishIndex(ix, rootId) {
  locks.rememberParents(ix.parents);
  locks.publishTree(ix.names, ix.parents, rootId);
  ix.containers.add(rootId);
  for (const id of ix.ids) {
    const name = (ix.names.get(id) || '').toLowerCase();
    if (FOLDER_ONLY_SEARCH_NAMES.includes(name)) ix.specialRoots.add(id);
    if (ix.parents.get(id) === rootId) ix.containers.add(id);        // root ka seedha bachcha = category
  }
  ix.specialRoots.forEach((id) => ix.containers.add(id));
  ix.ids.sort((a, b) => { const x = ix.lowerNames.get(a), y = ix.lowerNames.get(b); return x < y ? -1 : x > y ? 1 : 0; });
  ix.kids.clear();
  for (const id of ix.ids) {
    const par = ix.parents.get(id);
    let l = ix.kids.get(par);
    if (!l) { l = []; ix.kids.set(par, l); }
    l.push(id);
  }
}

async function fetchChildFolders(token, parentId) {
  const query = q("'" + parentId + "' in parents and trashed=false and mimeType='" + FOLDER + "'");
  const out = [];
  let tok = null;
  do {
    const page = await net.getJson(BASE + '/files?q=' + query + '&fields=' + q('nextPageToken,files(id,name)') + '&pageSize=1000'
      + (tok ? '&pageToken=' + q(tok) : ''), auth(token), 30000);
    for (const f of page.files || []) out.push([f.id, f.name || '', parentId]);       // 1 parent per query => parent pakka pata hai
    tok = page.nextPageToken || null;
  } while (tok);
  return out;
}

/** Level-by-level, 8 parallel, har folder 4 baar retry. Jo folder baar-baar fail ho use skip (errors me gina jata hai). */
async function scopedBfs(token, rootId, ix) {
  let level = [rootId];
  let depth = 0;
  while (level.length && depth++ < 25) {
    const results = new Array(level.length);
    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= level.length) return;
        let rows = null;
        for (let attempt = 0; attempt < 4 && !rows; attempt++) {
          try { rows = await fetchChildFolders(token, level[i]); } catch (e) { await sleep(400 * (attempt + 1)); }
        }
        results[i] = rows;
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, level.length) }, worker));
    const nextLevel = [];
    for (const rows of results) {
      if (!rows) { ix.errors++; continue; }
      for (const r of rows) {
        if (ix.names.has(r[0])) continue;
        ix.names.set(r[0], r[1]); ix.lowerNames.set(r[0], r[1].toLowerCase()); ix.parents.set(r[0], r[2]);
        ix.ids.push(r[0]); nextLevel.push(r[0]);
      }
    }
    level = nextLevel;
  }
}

async function buildIndex(token, rootId) {
  const ix = newIndex();
  let rootName = '';
  try { rootName = (await net.getJson(BASE + '/files/' + rootId + '?fields=' + q('id,name'), auth(token), 15000)).name || ''; } catch (e) { /* ignore */ }
  ix.names.set(rootId, rootName); ix.lowerNames.set(rootId, rootName.toLowerCase());
  const t0 = Date.now();
  await scopedBfs(token, rootId, ix);
  ix.buildMs = Date.now() - t0;
  finishIndex(ix, rootId);
  saveIndexToDisk(ix, rootId);
  return ix;
}

async function rebuildIndex(token, force) {
  if (!force && folderIndex) return folderIndex;
  if (building) return building;
  building = (async () => {
    try {
      const ix = await buildIndex(token, LOCKED_ROOT_FOLDER_ID);
      if (ix.errors > 0) ix.time = Date.now() - CACHE_TTL + 60000;      // adhura -> ~1 min me dobara try
      folderIndex = ix;
      return ix;
    } finally { building = null; }
  })();
  return building;
}

/** Index lautata hai. Purana ho to turant wahi deta hai aur background me naya banata hai. */
async function getIndex(token) {
  const cur = folderIndex;
  if (!cur) return rebuildIndex(token, false);
  if (!refreshing && Date.now() - cur.time > CACHE_TTL) {
    refreshing = true;
    rebuildIndex(token, true).catch(() => {}).then(() => { refreshing = false; });
  }
  return cur;
}
function warmFolderCache(token) { if (token) getIndex(token).catch(() => {}); }
function invalidateFolderCache() { folderIndex = null; }

// ---- disk copy (encrypted store): agli baar app khulte hi search instant ----
function saveIndexToDisk(ix, rootId) {
  try {
    const store = require('./store');
    store.setItem('folderindex', 'data', { root: rootId, rootName: ix.names.get(rootId) || '', n: ix.ids.map((id) => [id, ix.names.get(id), ix.parents.get(id)]) });
  } catch (e) { /* store ready nahi (test) - skip */ }
}
/** App start par ek baar (store tayyar hone ke baad): saved index load - search turant chalti hai. */
function initIndex() {
  if (folderIndex) return;
  try {
    const store = require('./store');
    const o = store.getItem('folderindex', 'data', null);
    if (!o || o.root !== LOCKED_ROOT_FOLDER_ID || !Array.isArray(o.n)) return;
    const ix = newIndex();
    ix.names.set(o.root, o.rootName || ''); ix.lowerNames.set(o.root, String(o.rootName || '').toLowerCase());
    for (const r of o.n) { ix.names.set(r[0], r[1]); ix.lowerNames.set(r[0], String(r[1]).toLowerCase()); ix.parents.set(r[0], r[2]); ix.ids.push(r[0]); }
    finishIndex(ix, o.root);
    ix.time = 0;                       // purana maana jayega -> background refresh, par abhi use ho sakta hai
    folderIndex = ix;
  } catch (e) { /* ignore */ }
}

// ---- helpers ----
const matchesAll = (lower, tokens) => { if (lower == null) return false; for (const t of tokens) if (t.length && !lower.includes(t)) return false; return true; };
const isStructural = (name) => !!name && (SEASON_EP.test(name) || QUALITY_ONLY.test(name));
/** "Money Heist Season 2" -> "Money Heist" */
function cleanBase(name) {
  let s = name.replace(SEASON_EP_G, ' ');
  s = s.replace(/\(\s*\)|\[\s*\]/g, ' ').replace(/[\s._-]+/g, ' ').trim();
  return s.replace(/[-:,(\[\s]+$/, '').trim();
}
/** startId se upar chalta hai jab tak Season/Episode/quality jaisa na ho. */
function nearestNonStructural(ix, startId) {
  let cur = startId;
  for (let hops = 0; cur && hops < 50; hops++) {
    const n = ix.names.get(cur);
    if (n == null) return null;
    if (!isStructural(n)) return cur;
    cur = ix.parents.get(cur);
  }
  return null;
}
/** Folder card ek baar jodta hai. Season-type (flat layout) ho to show ke naam se de-duplicate. */
function putFolderResult(ix, res, flatKeys, target) {
  const name = ix.names.get(target);
  if (name == null) return;
  const card = { id: target, mimeType: FOLDER };
  if (isStructural(name)) {
    const base = cleanBase(name);
    const key = base.length ? base.toLowerCase() : target;
    if (flatKeys.has(key)) return;
    flatKeys.add(key);
    card.name = base.length ? base : name;
    res.set('flat:' + key, card);
  } else {
    if (res.has(target)) return;
    card.name = name;
    res.set(target, card);
  }
}
function gatherSubFolders(ix, parentId, out, depth) {
  if (depth > 6) return;
  const kids = ix.kids.get(parentId);
  if (!kids) return;
  for (const k of kids) {
    if (out.length >= MAX_SUBS_PER_FOLDER * 2) return;
    if (isStructural(ix.names.get(k))) gatherSubFolders(ix, k, out, depth + 1);      // Season / 1080p folders ke andar bhi dekho
    else out.push(k);
  }
}
function collectFolderMatches(ix, tokens, folderRes, flatKeys) {
  const matched = [];
  for (const id of ix.ids) {
    if (folderRes.size >= MAX_FOLDER_RESULTS) break;
    if (!matchesAll(ix.lowerNames.get(id), tokens)) continue;
    const name = ix.names.get(id);
    let target = id;
    if (isStructural(name)) {                                  // Season / Episode / quality folder -> upar ke normal folder par
      const anc = nearestNonStructural(ix, ix.parents.get(id));
      if (anc != null && !ix.containers.has(anc)) target = anc;
    }
    putFolderResult(ix, folderRes, flatKeys, target);
    if (!isStructural(ix.names.get(target)) && !matched.includes(target)) matched.push(target);
  }
  // matched folders ke sub folders (matches ke baad)
  for (const m of matched) {
    const subs = [];
    gatherSubFolders(ix, m, subs, 0);
    let added = 0;
    for (const sub of subs) {
      if (folderRes.size >= MAX_TOTAL_FOLDERS || added >= MAX_SUBS_PER_FOLDER) break;
      if (folderRes.has(sub)) continue;
      putFolderResult(ix, folderRes, flatKeys, sub);
      added++;
    }
  }
}
function resolveShowFolderId(ix, startId) {
  if (!ix.specialRoots.size || !startId) return null;
  let cur = startId, prev = null;
  for (let hops = 0; cur && hops < 50; hops++) {
    if (ix.specialRoots.has(cur)) return prev || cur;
    prev = cur; cur = ix.parents.get(cur);
  }
  return null;
}

/** parents me se koi (ya Drive se upar chalte hue koi ancestor) hamare indexed tree me hai? */
async function attachedToTree(ix, token, parents) {
  if (!parents || !parents.length) return false;
  try {
    let frontier = parents.slice();
    for (let hops = 0; frontier.length && hops < 8; hops++) {
      if (frontier.some((p) => ix.names.has(p))) return true;
      const next = [];
      for (const p of frontier.slice(0, 4)) {
        try { const m = await net.getJson(BASE + '/files/' + p + '?fields=' + q('id,parents'), auth(token), 15000); (m.parents || []).forEach((x) => next.push(x)); } catch (e) { /* ignore */ }
      }
      frontier = next;
    }
  } catch (e) { /* ignore */ }
  return false;
}

async function queryFiles(token, tokens, folders) {
  let qs = '';
  for (const t of tokens) if (t.length) qs += "name contains '" + esc(t) + "' and ";
  qs += folders ? "trashed=false and mimeType = '" + FOLDER + "'" : "trashed=false and mimeType != '" + FOLDER + "'";
  const fields = q('nextPageToken,files(id,name,mimeType,size,modifiedTime,parents)');
  const all = [];
  let tok = null, pages = 0;
  do {
    const page = await net.getJson(BASE + '/files?q=' + q(qs) + '&fields=' + fields + '&pageSize=100' + (tok ? '&pageToken=' + q(tok) : ''), auth(token), 60000);
    (page.files || []).forEach((f) => all.push(f));
    tok = page.nextPageToken || null;
  } while (tok && ++pages < MAX_FILE_PAGES);
  return all;
}

/**
 * LOCKED_ROOT_FOLDER_ID ke andar search.
 *  - FOLDERS local index se (instant), FILES Drive se (ek chhota query, 3 page max).
 *  - Season / Episode folders (aur episode files) alag nahi dikhte - main show folder ek baar dikhta hai.
 *  - Pehle folders, phir files. Jis file ka parent folder pehle se match hai use skip (folder card usko represent karta hai).
 */
async function searchFiles(token, keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) return { files: [] };
  const ix = await getIndex(token);
  const tokens = kw.toLowerCase().split(/\s+/);
  const folderRes = new Map(), flatKeys = new Set();
  collectFolderMatches(ix, tokens, folderRes, flatKeys);

  const fileRes = new Map();
  let verified = 0;
  try {
    const files = await queryFiles(token, tokens, false);
    for (const f of files) {
      const parents = f.parents || [];
      const pid = parents.find((p) => ix.names.has(p)) || null;
      if (!pid) {
        // parent index me nahi (index adhura?) - Drive se verify; tree ke andar ho to file dikhao
        if (verified++ < 25 && await attachedToTree(ix, token, parents)) { if (fileRes.size < MAX_FILE_RESULTS) fileRes.set(f.id, f); }
        continue;
      }
      const fname = f.name || '';
      let target = null;
      const pname = ix.names.get(pid);
      const pidIsContainer = ix.containers.has(pid);
      if (isStructural(pname)) {                               // Season 1 / 1080p folder ke andar ki file
        const anc = nearestNonStructural(ix, pid);
        if (anc != null && !ix.containers.has(anc)) target = anc;
      } else if (!pidIsContainer && (SEASON_EP.test(fname) || matchesAll(ix.lowerNames.get(pid), tokens))) {
        target = pid;                                          // episode file, ya uska folder pehle se match -> folder dikhao
      }
      if (target != null) putFolderResult(ix, folderRes, flatKeys, target);
      else if (fileRes.size < MAX_FILE_RESULTS) fileRes.set(f.id, f);
    }
  } catch (e) { /* file lookup fail (network) - folder results phir bhi milte hain */ }

  // safety net: Drive ko mile par hamare index me nahi wale folders (bada folder poora padha na gaya ho)
  try {
    const fh = await queryFiles(token, tokens, true);
    let checked = 0;
    for (const f of fh) {
      if (checked >= 30) break;
      if (ix.names.has(f.id) || folderRes.has(f.id)) continue;
      if (isStructural(f.name || '')) continue;
      checked++;
      if (await attachedToTree(ix, token, f.parents)) folderRes.set(f.id, { id: f.id, name: f.name || '', mimeType: FOLDER });
    }
  } catch (e) { /* ignore */ }

  return { files: locks.filterSearch(Array.from(folderRes.values()).concat(Array.from(fileRes.values())), ix.parents, LOCKED_ROOT_FOLDER_ID) };
}

/** INSTANT, network nahi: sirf folders, memory index se. Har keystroke par UI se sync bulaya jata hai. ready:false = index abhi bana nahi. */
function searchLocal(keyword) {
  try {
    const ix = folderIndex;
    const kw = String(keyword || '').trim();
    let out = [];
    if (ix && kw) {
      const res = new Map();
      collectFolderMatches(ix, kw.toLowerCase().split(/\s+/), res, new Set());
      out = locks.filterSearch(Array.from(res.values()), ix.parents, LOCKED_ROOT_FOLDER_ID);
    }
    return { ready: !!ix, files: out };
  } catch (e) { return { ready: false, files: [] }; }
}

function countDesc(ix, id, depth) {
  const k = ix.kids.get(id);
  if (!k || depth > 20) return 0;
  let n = k.length;
  for (const c of k) n += countDesc(ix, c, depth + 1);
  return n;
}
/** "#debug" search ke liye: index me asal me kya hai. */
function debugInfo() {
  const ix = folderIndex;
  if (!ix) return 'Index abhi bana nahi (None).';
  let sb = 'Folders in index: ' + ix.ids.length;
  sb += '\nBuild: ' + ix.buildMs + ' ms, unreadable folders: ' + ix.errors;
  sb += '\nIndex age: ' + (ix.time === 0 ? 'disk copy (refresh pending)' : Math.round((Date.now() - ix.time) / 1000) + 's');
  sb += '\n\nTop-level folders:';
  let n = 0;
  for (const id of ix.ids) {
    if (ix.parents.get(id) === LOCKED_ROOT_FOLDER_ID) {
      sb += '\n- ' + ix.names.get(id) + ' (' + countDesc(ix, id, 0) + ')';
      if (++n >= 25) { sb += '\n...'; break; }
    }
  }
  sb += '\n\nWeb-series roots found: ';
  if (!ix.specialRoots.size) sb += 'NONE';
  ix.specialRoots.forEach((id) => { sb += ix.names.get(id) + '; '; });
  return sb;
}

// ---- file info (shortcut follow + size), 10 min cache ----
const infoCache = new Map();
async function resolveFileInfo(token, fileId) {
  const hit = infoCache.get(fileId);
  if (hit && Date.now() - hit.time < CACHE_TTL) return hit;
  let cur = fileId, result = null;
  for (let hop = 0; hop < 5; hop++) {
    const meta = await net.getJson(BASE + '/files/' + cur + '?fields=' + q('id,mimeType,size,shortcutDetails'), auth(token), 15000);
    if (meta.mimeType !== SHORTCUT) { result = { id: cur, size: parseInt(meta.size || '0', 10) || 0 }; break; }
    const t = meta.shortcutDetails && meta.shortcutDetails.targetId;
    if (!t) { result = { id: cur, size: 0 }; break; }
    cur = t;
  }
  if (!result) result = { id: cur, size: 0 };
  result.time = Date.now();
  infoCache.set(fileId, result);
  return result;
}
async function resolveActualFileId(token, id) { return (await resolveFileInfo(token, id)).id; }

async function findFileIdInFolder(token, folderId, fileName) {
  const parent = !folderId || folderId === 'root' ? LOCKED_ROOT_FOLDER_ID : folderId;
  const esc = fileName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const query = q("'" + parent + "' in parents and trashed=false and name = '" + esc + "'");
  const j = await net.getJson(BASE + '/files?q=' + query + '&fields=' + q('files(id,name)') + '&pageSize=1', auth(token));
  return j.files && j.files.length ? j.files[0].id : null;
}
async function getParentId(token, fileId) {
  const m = await net.getJson(BASE + '/files/' + fileId + '?fields=parents', auth(token));
  return m.parents && m.parents.length ? m.parents[0] : null;
}
async function getMeta(token, id) {
  return net.getJson(BASE + '/files/' + id + '?fields=' + q('id,name,mimeType,parents'), auth(token));
}
/** raw response (stream) - Range support. */
async function openFileStream(token, fileId, range, signal) {
  if (locks.any() && await locks.isLocked(token, fileId, LOCKED_ROOT_FOLDER_ID)) throw new locks.LockedError();
  return openFileStreamUnchecked(token, fileId, range, signal);
}
/** Lock check ke bina - sirf StreamCache workers ke liye (har chunk par check nahi; server / prefetch me ek baar hota hai). */
function openFileStreamUnchecked(token, fileId, range, signal) {
  const h = auth(token);
  if (range) h.Range = range;
  return net.request(BASE + '/files/' + fileId + '?alt=media', { headers: h, timeout: 25000, signal });
}

// ---------------- multi quality ----------------
const QUALITY_RE = /(2160|1440|1080|720|576|540|480|360|240)\s*p|\b4k\b|\buhd\b/i;
function qualityHeight(name) {
  const m = QUALITY_RE.exec(name || '');
  if (!m) return 0;
  return m[1] ? parseInt(m[1], 10) : 2160;
}
function qualityLabel(h) { return h >= 5000 ? 'Auto' : h >= 2160 ? '4K' : h + 'p'; }
function formatSize(n) {
  if (!(n > 0)) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let d = n, i = 0;
  while (d >= 1024 && i < u.length - 1) { d /= 1024; i++; }
  return d >= 10 || i === 0 ? d.toFixed(0) + ' ' + u[i] : d.toFixed(1) + ' ' + u[i];
}
const sizeOf = (f) => parseInt(f.size || '0', 10) || 0;
const VIDEO_EXT = /\.(mkv|mp4|avi|mov|webm|ts|m4v|wmv|flv|mpg|mpeg|3gp)$/i;
function isVideoItem(f) { return (f.mimeType || '').startsWith('video/') || VIDEO_EXT.test(f.name || ''); }
const isFolderItem = (f) => f.mimeType === FOLDER;

async function firstVideoInFolder(token, folderId) {
  const arr = (await listFiles(token, folderId)).files || [];
  return arr.find((f) => !isFolderItem(f) && isVideoItem(f)) || null;
}

async function resolveMulti(token, folderId, preferHeight) {
  const kids = (await listFiles(token, folderId)).files || [];
  let q2 = [];
  let directVideo = null;
  const kidsVideos = [];
  for (const f of kids) {
    if (isFolderItem(f)) {
      const h = qualityHeight(f.name);
      if (h > 0) q2.push({ h, label: qualityLabel(h), fid: f.id });
    } else if (isVideoItem(f)) { kidsVideos.push(f); if (!directVideo) directVideo = f; }
  }
  if (!q2.length && kidsVideos.length >= 2) {
    const n = kidsVideos.length;
    const hs = kidsVideos.map((f) => qualityHeight(f.name));
    let real = hs.every((h) => h > 0) && new Set(hs).size === n;
    if (real) {
      q2 = kidsVideos.map((f, i) => ({ h: hs[i], label: qualityLabel(hs[i]), fid: f.id, file: f.id, fname: f.name }));
    } else {
      const idx = kidsVideos.map((_, i) => i).sort((x, y) => {
        const sx = sizeOf(kidsVideos[x]), sy = sizeOf(kidsVideos[y]);
        return sx !== sy ? sy - sx : kidsVideos[x].name.localeCompare(kidsVideos[y].name);
      });
      q2 = idx.map((i, r) => {
        const f = kidsVideos[i], sz = formatSize(sizeOf(f));
        const lab = (hs[i] > 0 ? qualityLabel(hs[i]) + (sz ? ' \u00B7 ' : '') : '') + (sz || (hs[i] > 0 ? '' : 'Original'));
        return { h: 5000 + (n - 1 - r), label: lab, fid: f.id, file: f.id, fname: f.name };
      });
    }
  }
  const res = { sid: folderId };
  if (!q2.length) {
    if (!directVideo) throw new Error('No video found in this folder');
    return Object.assign(res, { fileId: directVideo.id, fileName: directVideo.name || '', height: 0, label: '', variants: [] });
  }
  q2.sort((a, b) => b.h - a.h);
  let order = q2.slice();
  if (preferHeight > 0) {
    const want = preferHeight;
    const key = (v) => (v.h <= want ? 0 : 100000) + Math.abs(v.h - want);
    order.sort((a, b) => key(a) - key(b));
  }
  for (const v of order) {
    if (!v.file) {
      const file = await firstVideoInFolder(token, v.fid);
      if (!file) continue;
      v.file = file.id; v.fname = file.name || '';
    }
    res.fileId = v.file; res.fileName = v.fname; res.height = v.h; res.label = v.label;
    res.variants = q2.map((s) => { const o = { label: s.label, h: s.h, fid: s.fid }; if (s.file) { o.file = s.file; o.fname = s.fname; } return o; });
    return res;
  }
  throw new Error('No video found inside the quality folders');
}

module.exports = {
  LOCKED_ROOT_FOLDER_ID, listFiles, listSimilarNames, searchFiles, searchLocal, debugInfo, initIndex, warmFolderCache, invalidateFolderCache,
  resolveFileInfo, resolveActualFileId, findFileIdInFolder, getParentId, getMeta, openFileStream, openFileStreamUnchecked,
  qualityHeight, qualityLabel, firstVideoInFolder, resolveMulti, isVideoItem,
};
