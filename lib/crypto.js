'use strict';
// Encryption layer.
//  - Master key: random 32 byte, PORTABLE (PC / Windows user se bandhi nahi) - data folder har PC par khulta hai.
//  - Chhoti files (token, history...): AES-256-GCM (authenticated).
//  - Badi files (video downloads, stream cache): AES-256-CTR (seekable, Range support).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const paths = require('./paths');

const MAGIC_STORE = Buffer.from('DFS1');
const MAGIC_FILE = Buffer.from('DFLX1\0\0\0'); // 8 bytes
const FILE_HEADER = 8 + 16 + 8;                 // magic + iv + plainSize(uint64)

// PORTABLE KEY (v6): master key PC / Windows user se NAHI bandhi - data folder kisi bhi PC / user par khulta hai.
// Master key random 32 byte; data\store\master.key me AES-256-GCM se wrap (wrapping key app ke andar se, scrypt).
const WRAP_SECRET = 'D-FLIX|portable-data-key|2026|c7f1e0a9-5b0e-4a37-9d1c-3be8f6a4d2b1';
const KEY_MODE_PORTABLE = 3;
let master = null;
const subkeys = {};
let lastInitNote = '';

function machineSeed() {   // sirf purane v5 (mode 2) data ko migrate karne ke liye
  let guid = '';
  try {
    const out = require('child_process').execFileSync('reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { windowsHide: true, timeout: 5000 }).toString();
    const m = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(out);
    if (m) guid = m[1];
  } catch (e) { /* non-windows / blocked */ }
  let user = ''; try { user = os.userInfo().username; } catch (e) { /* ignore */ }
  return [guid, os.hostname(), user].join('|');
}
function wrapKey(salt) { return crypto.scryptSync(WRAP_SECRET, salt, 32); }
function wrapMaster(m) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', wrapKey(salt), iv);
  const ct = Buffer.concat([c.update(m), c.final()]);
  return Buffer.concat([Buffer.from([KEY_MODE_PORTABLE]), salt, iv, c.getAuthTag(), ct]);
}
function unwrapMaster(raw) {
  const salt = raw.subarray(1, 17), iv = raw.subarray(17, 29), tag = raw.subarray(29, 45), ct = raw.subarray(45);
  const d = crypto.createDecipheriv('aes-256-gcm', wrapKey(salt), iv);
  d.setAuthTag(tag);
  const m = Buffer.concat([d.update(ct), d.final()]);
  if (m.length !== 32) throw new Error('bad key length');
  return m;
}
function writeKeyFiles(keyFile, blob) {
  const tmp = keyFile + '.tmp';
  fs.writeFileSync(tmp, blob); fs.renameSync(tmp, keyFile);
  try { fs.writeFileSync(keyFile + '.bak', blob); } catch (e) { /* backup optional */ }
}
function readMaster(raw, safeStorage) {
  const mode = raw[0], body = raw.subarray(1);
  if (mode === KEY_MODE_PORTABLE) return { m: unwrapMaster(raw), legacy: false };
  if (mode === 1 && safeStorage) return { m: Buffer.from(safeStorage.decryptString(body), 'base64'), legacy: true };
  if (mode === 2) return { m: crypto.scryptSync(machineSeed(), body.subarray(0, 16), 32), legacy: true };
  throw new Error('unknown key format');
}
/** safeStorage sirf purane v5 (DPAPI) data ko ek baar migrate karne ke liye. KABHI throw nahi karta:
 *  key kharab / dusre PC ki ho to .bak se wapas, warna naya key (purana unreadable data side me / hata diya). */
function init(safeStorage) {
  const keyFile = paths.p('store', 'master.key');
  let m = null, migrate = false;
  for (const f of [keyFile, keyFile + '.bak']) {
    if (m || !fs.existsSync(f)) continue;
    try { const r = readMaster(fs.readFileSync(f), safeStorage); m = r.m; migrate = r.legacy || f !== keyFile; } catch (e) { lastInitNote = 'key padh nahi paye: ' + e.message; }
  }
  if (m) {
    master = m;
    if (migrate) { try { writeKeyFiles(keyFile, wrapMaster(master)); } catch (e) { /* next start par */ } }
    return;
  }
  if (fs.existsSync(keyFile)) {
    try {
      const old = paths.p('store', '_unreadable-' + Date.now());
      fs.mkdirSync(old, { recursive: true });
      for (const f of fs.readdirSync(paths.p('store'))) {
        if (f.startsWith('_unreadable-')) continue;
        try { fs.renameSync(paths.p('store', f), path.join(old, f)); } catch (e) { /* skip */ }
      }
      for (const d of ['downloads', 'posters', path.join('cache', 'img')]) {
        try { for (const f of fs.readdirSync(paths.p(d))) { try { fs.unlinkSync(paths.p(d, f)); } catch (e) { /* skip */ } } } catch (e) { /* skip */ }
      }
    } catch (e) { /* ignore */ }
    lastInitNote = (lastInitNote || '') + ' -> naya key bana (purana data hata diya).';
  }
  master = crypto.randomBytes(32);
  writeKeyFiles(keyFile, wrapMaster(master));
}
function initNote() { return lastInitNote; }

function sub(name) {
  if (!master) throw new Error('crypto.init() pehle call karein');
  if (!subkeys[name]) {
    // HKDF-SHA256 (salt khali, 1 block = 32 byte) - purane Node par bhi chalta hai
    const prk = crypto.createHmac('sha256', Buffer.alloc(32)).update(master).digest();
    subkeys[name] = crypto.createHmac('sha256', prk).update(Buffer.concat([Buffer.from('dflix:' + name), Buffer.from([1])])).digest();
  }
  return subkeys[name];
}

// ---------- chhote blobs (GCM) ----------
function sealBlob(buf, purpose) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sub(purpose || 'store'), iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC_STORE, iv, c.getAuthTag(), ct]);
}
function openBlob(buf, purpose) {
  if (buf.length < 4 + 12 + 16 || !buf.subarray(0, 4).equals(MAGIC_STORE)) throw new Error('bad blob');
  const iv = buf.subarray(4, 16), tag = buf.subarray(16, 32), ct = buf.subarray(32);
  const d = crypto.createDecipheriv('aes-256-gcm', sub(purpose || 'store'), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}
function writeAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
function writeSealed(file, buf, purpose) { writeAtomic(file, sealBlob(buf, purpose)); }
function readSealed(file, purpose) { return openBlob(fs.readFileSync(file), purpose); }

// ---------- badi files (CTR, seekable) ----------
function ctrIv(baseIv, blockIndex) {
  let n = BigInt('0x' + baseIv.toString('hex')) + BigInt(blockIndex);
  n &= (1n << 128n) - 1n;
  return Buffer.from(n.toString(16).padStart(32, '0'), 'hex');
}
/** Cipher/decipher jo plaintext offset `offset` par khada hai. (CTR me encrypt==decrypt) */
function ctrAt(key, baseIv, offset) {
  const c = crypto.createCipheriv('aes-256-ctr', key, ctrIv(baseIv, Math.floor(offset / 16)));
  const skip = offset % 16;
  if (skip) c.update(Buffer.alloc(skip));
  return c;
}
function fileKey() { return sub('files'); }

function newFileHeader(plainSize) {
  const iv = crypto.randomBytes(16);
  const h = Buffer.alloc(FILE_HEADER);
  MAGIC_FILE.copy(h, 0); iv.copy(h, 8);
  h.writeBigUInt64BE(BigInt(plainSize || 0), 24);
  return { header: h, iv };
}
function parseFileHeader(buf) {
  if (buf.length < FILE_HEADER || !buf.subarray(0, 8).equals(MAGIC_FILE)) throw new Error('not a dflix file');
  return { iv: Buffer.from(buf.subarray(8, 24)), size: Number(buf.readBigUInt64BE(24)) };
}

/** Encrypted .dflx file ko plaintext byte range [start..end] me decrypt karke out me likhta hai. */
function readEncryptedRange(file, start, end, out, onChunk) {
  return new Promise((resolve, reject) => {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const hb = Buffer.alloc(FILE_HEADER);
      fs.readSync(fd, hb, 0, FILE_HEADER, 0);
      const { iv } = parseFileHeader(hb);
      const dec = ctrAt(fileKey(), iv, start);
      let pos = start;
      const buf = Buffer.alloc(256 * 1024);
      const step = () => {
        try {
          if (pos > end) { fs.closeSync(fd); return resolve(); }
          const want = Math.min(buf.length, end - pos + 1);
          const n = fs.readSync(fd, buf, 0, want, FILE_HEADER + pos);
          if (n <= 0) { fs.closeSync(fd); return resolve(); }
          const plain = dec.update(buf.subarray(0, n));
          pos += n;
          const ok = out.write(plain);
          if (onChunk && onChunk() === false) { fs.closeSync(fd); return resolve(); }
          if (ok) setImmediate(step); else out.once('drain', step);
        } catch (e) { try { fs.closeSync(fd); } catch (x) {} reject(e); }
      };
      out.once('close', () => { pos = end + 1; });
      step();
    } catch (e) { try { if (fd !== undefined) fs.closeSync(fd); } catch (x) {} reject(e); }
  });
}

module.exports = {
  init, initNote, sub, sealBlob, openBlob, writeSealed, readSealed, writeAtomic,
  ctrIv, ctrAt, fileKey, newFileHeader, parseFileHeader, readEncryptedRange, FILE_HEADER,
};
