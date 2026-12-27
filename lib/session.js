'use strict';
// PlayerActivity.java ka logic (engine-independent): resume, history, series next/prev, auto-next,
// multi-quality switch, subtitle discovery, block => band. Engine = mpv (sab formats) ya built-in HTML5 fallback.
const tokens = require('./tokens');
const drive = require('./drive');
const history = require('./history');
const server = require('./server');
const adult = require('./adult');

const SUB_RE = /\.(srt|vtt|ass|ssa)$/i;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const stripExt = (n) => String(n || '').replace(/\.[A-Za-z0-9]{2,4}$/, '');
const LANG = { en: 'English', hi: 'Hindi', ur: 'Urdu', ar: 'Arabic', es: 'Spanish', fr: 'French', de: 'German', ta: 'Tamil', te: 'Telugu', bn: 'Bengali', pt: 'Portuguese', ru: 'Russian', tr: 'Turkish', id: 'Indonesian', ko: 'Korean', ja: 'Japanese', zh: 'Chinese', ml: 'Malayalam', kn: 'Kannada', pa: 'Punjabi', eng: 'English', hin: 'Hindi', urd: 'Urdu', ara: 'Arabic' };

function subLabel(fileName, base) {
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot + 1).toUpperCase() : 'SUB';
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const idx = stem.toLowerCase().indexOf(base.toLowerCase());
  let rest = idx >= 0 && base ? stem.slice(idx + base.length) : stem;
  rest = rest.replace(/^[\s._\-[(]+|[\s._\-\])]+$/g, '');
  let lang = /^[A-Za-z]{2,3}$/.test(rest) && LANG[rest.toLowerCase()] ? LANG[rest.toLowerCase()] : rest;
  if (!lang) lang = 'Subtitle';
  return lang + ' (' + ext + ')';
}

// ---- smarter subtitle matching (PlayerActivity.java: SubMatcher / pickSubs / collectDriveSubs ka port) ----
const EP_TAG = /s(\d{1,2})[ ._-]?e(\d{1,3})|\b(\d{1,2})x(\d{2,3})\b/i;
const TITLE_CUT = /[\s(\[-]+((19|20)\d{2}|\d{3,4}p|4k|uhd|bluray|brrip|web-?dl|webrip|hdrip|hdtv|x26[45]|hevc|s\d{1,2}(e\d{1,3})?|\d{1,2}x\d{2})\b/i;
const isSubName = (n) => SUB_RE.test(n);
const baseName = (name) => { name = String(name || ''); const dot = name.lastIndexOf('.'); return dot > 0 && name.length - dot <= 6 ? name.slice(0, dot) : name; };
/** "Show.S01E04.720p" -> "1x4" ("1x04" bhi wahi), episode tag na ho to null */
function episodeTag(str) {
  const m = EP_TAG.exec(String(str || ''));
  if (!m) return null;
  const a = m[1] != null ? m[1] : m[3], b = m[2] != null ? m[2] : m[4];
  const x = parseInt(a, 10), y = parseInt(b, 10);
  return isNaN(x) || isNaN(y) ? null : x + 'x' + y;
}
/** "Attack.on.Titan.2015.1080p" -> "attackontitan" */
function titleKey(str) {
  let t = String(str || '').replace(/[._]+/g, ' ');
  const m = TITLE_CUT.exec(t);
  if (m && m.index > 0) t = t.slice(0, m.index);
  return norm(t);
}
const isEnglishLabel = (label) => { const x = String(label || '').toLowerCase(); return x.startsWith('english') || x.includes('eng'); };
const isSubsFolderName = (n) => /^(subs?|subtitles?|srt|captions?|cc|english|eng|subtitlesen|engsubs?|englishsubs?)$/.test(norm(n));

/** Decides which subtitle files belong to the video that is playing */
class SubMatcher {
  constructor(videoBase, titleStem) {
    const f = norm(videoBase);
    this.full = /^\d{3,4}p$/.test(f) ? '' : f;                  // sirf "1080p" movie ke baare me kuch nahi batata
    const tb = norm(titleStem);
    this.titleBase = /^\d{3,4}p$/.test(tb) ? '' : tb;
    this.key1 = titleKey(videoBase);
    this.key2 = titleKey(titleStem);
    const t = episodeTag(videoBase);
    this.tag = t != null ? t : episodeTag(titleStem);
  }
  hasTag() { return this.tag != null; }
  /** -1 = dusra episode (skip), 0 = bas usi folder me hai, 1..4 = behtar match */
  score(subFileName) {
    const stem = norm(baseName(subFileName));
    if (this.full.length && stem.includes(this.full)) return 4;
    const st = episodeTag(subFileName);
    if (this.tag != null && st != null) return this.tag === st ? 3 : -1;
    if (this.key1.length >= 3 && stem.includes(this.key1)) return 2;
    if (this.key2.length >= 3 && stem.includes(this.key2)) return 2;
    if (this.titleBase.length >= 3 && stem.includes(this.titleBase)) return 1;
    return 0;
  }
}
function pickSubs(all, allowLoose, looseMax) {
  const found = [], loose = [];
  for (const s of all) { if (s.score >= 1) found.push(s); else loose.push(s); }
  // naam se kuch match nahi hua: folder me gine-chune subtitle files hain to wo isi video ki hain
  if (!found.length && allowLoose && loose.length && loose.length <= (looseMax || 6)) found.push(...loose);
  return found;
}

class Session {
  /** engine: {load(url,title,startMs), addSub(url,label), osd(msg), setInfo(obj), quit()} ; deps.presence optional */
  constructor(engine, opts) {
    this.engine = engine;
    this.opts = opts || {};
    this.closed = false; this.switching = false;
    this.pos = 0; this.dur = 0; this.lastSave = 0;
    this.gen = 0;
  }

  async start(req) {
    // req: {fileId, fileName, local, metaJson}
    this.local = !!req.local;
    this.peerUrl = req.peerUrl || '';                 // dusre device se stream
    this.folderAtStart = this.opts.folderPath ? this.opts.folderPath() : '';      // video shuru karte waqt user kis folder me tha
    this.fileId = req.fileId; this.title = req.fileName || ''; this.fileName = this.title; this.stateId = req.fileId;
    this.hType = ''; this.hKey = ''; this.hTitle = ''; this.hParent = '';
    this.playlist = null; this.playIndex = -1; this.variants = null; this.curHeight = 0; this.titleIsFolder = false;
    if (req.metaJson) {
      try {
        const m = JSON.parse(req.metaJson);
        this.hType = m.htype || ''; this.hKey = m.hkey || ''; this.hTitle = m.htitle || ''; this.hParent = m.hparent || '';
        this.playlist = m.playlist || null; this.playIndex = typeof m.pindex === 'number' ? m.pindex : -1;
        if (m.mq) {
          if (m.mq.sid) this.stateId = m.mq.sid;
          if (m.mq.fname) this.fileName = m.mq.fname;
          this.curHeight = m.mq.h || 0; this.variants = m.mq.variants || null; this.titleIsFolder = true;
        }
      } catch (e) { /* ignore */ }
    }
    const resume = history.playState(this.stateId).pos || 0;
    this.recordHistory();
    this.publishInfo();
    this.resolveAdult();
    await this.engine.load(this.urlFor(this.fileId, this.fileName), this.shownTitle(), resume);
    this.discoverSubtitles();
  }

  urlFor(id, name) { if (this.peerUrl) return this.peerUrl; return this.local ? server.localUrl(id, name) : server.streamUrl(id, name); }
  shownTitle() {
    let t = this.hType === 'series' && this.playlist ? this.stripEp(this.title) : stripExt(this.title);
    if (this.playlist && this.playIndex >= 0 && this.playlist.length > 1) t += '   [Episode ' + (this.playIndex + 1) + '/' + this.playlist.length + ']';
    return t;
  }
  stripEp(n) { return stripExt(n); }
  currentUrl() { return this.urlFor(this.fileId, this.fileName); }
  /** Abhi jo chal raha hai uska request (engine badalne ke liye, jaise web player -> mpv) */
  exportReq() {
    const meta = { htype: this.hType, hkey: this.hKey, htitle: this.hTitle, hparent: this.hParent };
    if (this.playlist) { meta.playlist = this.playlist; meta.pindex = this.playIndex; }
    if (this.titleIsFolder) meta.mq = { sid: this.stateId, h: this.curHeight, variants: this.variants, fname: this.fileName };
    return { fileId: this.fileId, fileName: this.title, local: this.local, peerUrl: this.peerUrl, metaJson: JSON.stringify(meta) };
  }
  recordHistory() {
    if (!this.hKey || !this.stateId) return;
    const t = this.hTitle || stripExt(this.title);
    history.record(this.hKey, this.hType, t, this.hParent, this.stateId, this.title, this.titleIsFolder);
  }
  qLabel(h) {
    for (const v of this.variants || []) if (v.h === h) return v.label || drive.qualityLabel(h);
    return drive.qualityLabel(h);
  }
  publishInfo() {
    this.engine.setInfo && this.engine.setInfo({
      hasPrev: !!(this.playlist && this.playIndex > 0),
      hasNext: !!(this.playlist && this.playIndex >= 0 && this.playIndex + 1 < this.playlist.length),
      hasQuality: !!(this.variants && this.variants.length > 1),
      quality: this.curHeight ? this.qLabel(this.curHeight) : '',
      variants: (this.variants || []).map((v) => ({ h: v.h, label: v.label })),
      title: this.shownTitle(),
      episodes: this.playlist && this.playlist.length > 1 ? this.playlist.map((e) => stripExt(e.name)) : [],
      index: this.playIndex,
    });
  }

  // ---- Family Mode (adult scenes) ----
  // Web player: black screen + text + mute + Skip (player.html). mpv: scene shuru hote hi scene ke baad tak skip.
  resolveAdult() {
    try {
      this.adultVer = adult.getVersion();
      this.adultSegs = adult.segsFor(this.fileName, this.title) || [];
      this.adultSkipTo = 0;
      if (this.engine.setAdult) this.engine.setAdult({ family: adult.isFamily(), segs: this.adultSegs, text: adult.getText() });
    } catch (e) { /* ignore */ }
  }
  adultTick(posMs) {
    if (this.adultVer !== adult.getVersion()) this.resolveAdult();
    if (this.engine.setAdult || !this.engine.seekMs) return;
    if (!adult.isFamily() || !this.adultSegs || !this.adultSegs.length) return;
    if (this.adultSkipTo && posMs < this.adultSkipTo) return;
    this.adultSkipTo = 0;
    for (const g of this.adultSegs) {
      if (posMs >= g.s * 1000 - 300 && posMs < g.e * 1000) {
        this.adultSkipTo = g.e * 1000 + 500;
        this.engine.seekMs(this.adultSkipTo);
        this.engine.osd('Family Mode: adult scene skip kiya');
        return;
      }
    }
  }

  // ---- engine events ----
  onTick(posMs, durMs) {
    this.pos = posMs; if (durMs > 0) this.dur = durMs;
    this.adultTick(posMs);
    const now = Date.now();
    if (now - this.lastSave > 5000 && posMs > 0) { this.lastSave = now; this.savePos(); }
    this.reportWatch();
  }
  /** Abhi kya chal raha hai - admin panel (Firebase) ke liye. */
  reportWatch() {
    if (!this.opts.watch || !this.stateId) return;
    const series = this.hType === 'series';
    const main = this.hTitle || stripExt(this.title);
    try {
      this.opts.watch({
        key: this.stateId, title: main, episode: series ? stripExt(this.title) : '', file: this.fileName, type: series ? 'series' : 'movie',
        folder: this.folderAtStart || '', quality: this.curHeight,
        epIndex: series && this.playIndex >= 0 ? this.playIndex + 1 : 0, epTotal: series && this.playlist ? this.playlist.length : 0,
        pos: this.pos, dur: this.dur,
      });
    } catch (e) { /* ignore */ }
  }
  savePos() { if (this.stateId && this.pos > 0) history.savePos(this.stateId, this.pos, this.dur); }
  onEnded() {
    history.markDone(this.stateId, this.dur);
    if (this.playlist && this.playIndex >= 0 && this.playIndex + 1 < this.playlist.length) this.switchToEpisode(this.playIndex + 1, false);
    else this.engine.quit();
  }
  onClosed() { if (this.closed) return; this.closed = true; this.savePos(); try { this.opts.stopWatch && this.opts.stopWatch(); } catch (e) { /* ignore */ } }
  command(name, arg) {
    if (name === 'next') this.switchToEpisode(this.playIndex + 1, true);
    else if (name === 'prev') this.switchToEpisode(this.playIndex - 1, true);
    else if (name === 'quality') this.cycleQuality(arg);
    else if (name === 'episode' && typeof arg === 'number' && arg !== this.playIndex) this.switchToEpisode(arg, true);
  }

  // ---- series ----
  async switchToEpisode(target, manual) {
    if (!this.playlist || this.playIndex < 0 || this.switching) return;
    if (target < 0 || target >= this.playlist.length) { if (manual) this.engine.osd(target < 0 ? 'Ye pehla episode hai' : 'Ye aakhri episode hai'); return; }
    const n = this.playlist[target];
    if (!n || !n.id) return;
    if (manual) this.savePos();
    if (!n.multi) return this.applyEpisode(target, n.id, n.name, n.id, n.name, null, 0, false, manual);
    this.switching = true; this.engine.osd('Episode load ho raha hai...');
    try {
      const token = await tokens.getValidAccessToken();
      const r = await drive.resolveMulti(token, n.id, this.curHeight);
      this.applyEpisode(target, n.id, n.name, r.fileId, r.fileName || n.name, r.variants, r.height, true, manual);
    } catch (e) { this.engine.osd("Episode load nahi hua - internet check karein"); }
    finally { this.switching = false; }
  }
  applyEpisode(target, sid, shownTitle, fileId, fileName, variants, height, multi, manual) {
    this.playIndex = target; this.fileId = fileId; this.stateId = sid; this.fileName = fileName; this.title = shownTitle;
    this.titleIsFolder = multi; this.variants = variants; this.curHeight = height;
    history.clearPlayState(sid);
    this.pos = 0; this.dur = 0;
    this.recordHistory(); this.publishInfo();
    this.resolveAdult();
    this.engine.osd((manual ? 'Episode: ' : 'Agla episode: ') + stripExt(shownTitle) + (multi && height ? '  (' + this.qLabel(height) + ')' : ''));
    this.engine.load(this.urlFor(fileId, fileName), this.shownTitle(), 0);
    this.discoverSubtitles();
  }

  // ---- quality ----
  async cycleQuality(wantH) {
    if (this.switching) return;
    if (!this.variants || this.variants.length < 2) return this.engine.osd('Is video ki sirf ek quality hai');
    let v;
    if (wantH) v = this.variants.find((x) => x.h === wantH);
    else { const i = this.variants.findIndex((x) => x.h === this.curHeight); v = this.variants[(i + 1) % this.variants.length]; }
    if (!v || v.h === this.curHeight) return;
    this.switching = true; this.engine.osd('Quality: ' + (v.label || drive.qualityLabel(v.h)) + ' ...');
    const pos = this.pos; this.savePos();
    try {
      let fid = v.file, fname = v.fname;
      if (!fid) {
        const token = await tokens.getValidAccessToken();
        const f = await drive.firstVideoInFolder(token, v.fid);
        if (!f) throw new Error('none');
        fid = f.id; fname = f.name; v.file = fid; v.fname = fname;
      }
      this.curHeight = v.h; this.fileId = fid; this.fileName = fname;
      if (this.hKey) history.setQualityPref(this.hKey, v.h);
      this.publishInfo();
      await this.engine.load(this.urlFor(fid, fname), this.shownTitle(), pos);
      this.engine.osd('Quality: ' + (v.label || drive.qualityLabel(v.h)));
      this.discoverSubtitles();
    } catch (e) { this.engine.osd('Ye quality abhi available nahi hai'); }
    finally { this.switching = false; }
  }

  // ---- subtitles ----
  // Video ke folder me, phir 3 folder upar tak (quality -> episode -> season -> show), har ek ke "Subs"/"Subtitles" folder samet.
  // Naam bilkul same hona zaroori nahi: movie ka title ya S01E02 tag kaafi hai. Sabse nazdeek wale folder ke subtitles jeette hain.
  // Best match (English pehle) apne aap on hota hai.
  async collectDriveSubs(token, folderId, mt, out, seen, base, depth, videoCount) {
    const arr = (await drive.listFiles(token, folderId)).files || [];
    const subFolders = [];
    for (const f of arr) {
      const n = f.name || '';
      if (f.mimeType === 'application/vnd.google-apps.folder') {
        if (depth === 0 && isSubsFolderName(n)) subFolders.push(f.id);
        else if (depth === 1 && mt.score(n) >= 1) subFolders.push(f.id);          // Subs/<is episode ka folder>/
        continue;
      }
      if (videoCount && drive.isVideoItem(f)) videoCount[0]++;
      if (!isSubName(n)) continue;
      if (seen.has(f.id)) continue;                                                // Drive id se dedupe
      const sc = mt.score(n);
      if (sc < 0) continue;
      seen.add(f.id);
      out.push({ driveId: f.id, name: n, score: sc, label: subLabel(n, base) });
    }
    if (depth < 2) for (const id of subFolders) { try { await this.collectDriveSubs(token, id, mt, out, seen, base, depth + 1, null); } catch (e) { /* skip */ } }
  }

  async discoverSubtitles() {
    if (this.peerUrl) return;
    const myGen = ++this.gen;
    const base = stripExt(this.fileName || this.title);
    if (!base || !this.fileId) return;
    const mt = new SubMatcher(base, stripExt(this.title));
    try {
      const token = await tokens.getValidAccessToken();
      if (!token) return;
      const real = await drive.resolveActualFileId(token, this.fileId);
      let folder = await drive.getParentId(token, real);
      const seen = new Set();
      let found = [];
      for (let level = 0; level < 4 && folder; level++) {
        if (myGen !== this.gen || this.closed) return;
        const all = [], vids = [0];
        try { await this.collectDriveSubs(token, folder, mt, all, seen, base, 0, vids); } catch (e) { /* is folder ka list fail */ }
        // generic naam ("English.srt") tab maane jate hain jab folder bahut episodes ke beech shared na ho
        const loose = !mt.hasTag() || vids[0] <= 3 || level === 0;
        const f2 = pickSubs(all, loose, 12);
        if (f2.length) { found = found.concat(f2); break; }
        let up = null; try { up = await drive.getParentId(token, folder); } catch (e) { /* ignore */ }
        folder = up;
      }
      if (!found.length || myGen !== this.gen || this.closed) return;
      found.sort((x, y) => (x.score !== y.score ? y.score - x.score : (isEnglishLabel(x.label) !== isEnglishLabel(y.label) ? (isEnglishLabel(x.label) ? -1 : 1) : x.label.localeCompare(y.label))));
      found.forEach((f, i) => this.engine.addSub(server.subUrl(f.driveId), f.label, i === 0));      // pehli (best) apne aap on
      if (this.opts.count) this.opts.count('subtitleUse');
      if (this.opts.setting) this.opts.setting('subtitle', 'on');
    } catch (e) { /* offline / koi subtitle nahi */ }
  }
}

module.exports = { Session };
