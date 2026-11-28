'use strict';
// OAuth token store (encrypted) + auto refresh. Lifetime login: refresh token encrypted file me.
const store = require('./store');
const net = require('./http');

const CLIENT_ID = process.env.DFLIX_CLIENT_ID || '89188069759-chhqnlnbggmt0n6el64he8cm940dcg24.apps.googleusercontent.com';
const CLIENT_SECRET = process.env.DFLIX_CLIENT_SECRET || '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';
const PORT = 8765;
const REDIRECT_URI = 'http://127.0.0.1:' + PORT + '/oauth2callback';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const TOKEN_URL = process.env.DFLIX_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const S = 'auth';

let refreshing = null;

function isLoggedIn() { return !!getRefreshToken(); }
function getRefreshToken() { return store.getItem(S, 'refresh_token', null); }

function saveTokens(access, refresh, expiresIn) {
  store.setItem(S, 'access_token', access);
  store.setItem(S, 'expires_at', Date.now() + expiresIn * 1000 - 60000);
  if (refresh) {
    store.setItem(S, 'refresh_token', refresh);
    store.setItem(S, 'login_at', Date.now());              // ye token kab bana (admin panel)
    store.setItem(S, 'revoked', false);
    store.removeItem(S, 'last_err');
  }
}
function recordRefreshError(err, revoked) {
  store.setItem(S, 'last_err', err);
  store.setItem(S, 'last_err_at', Date.now());
  if (revoked) store.setItem(S, 'revoked', true);
}
function logout() { store.clear(S); }

function authUrl() {
  return 'https://accounts.google.com/o/oauth2/v2/auth?client_id=' + encodeURIComponent(CLIENT_ID)
    + '&redirect_uri=' + encodeURIComponent(REDIRECT_URI) + '&response_type=code&access_type=offline&prompt=consent'
    + '&scope=' + encodeURIComponent(SCOPE);
}

async function getValidAccessToken() {
  const at = store.getItem(S, 'access_token', null);
  if (at && Date.now() < store.getItem(S, 'expires_at', 0)) return at;
  const rt = getRefreshToken();
  if (!rt) return null;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const j = await net.postForm(TOKEN_URL, {
        client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: rt, grant_type: 'refresh_token',
      });
      if (j.error && !j.access_token) {
        // Google ne mana kiya: invalid_grant = access hata di / refresh token expire -> dobara login chahiye
        recordRefreshError(String(j.error), j.error === 'invalid_grant');
        return null;
      }
      if (!j.access_token) throw new Error('no access_token');
      saveTokens(j.access_token, null, j.expires_in || 3600);
      store.setItem(S, 'refresh_at', Date.now());
      store.setItem(S, 'refresh_count', (store.getItem(S, 'refresh_count', 0) || 0) + 1);
      store.setItem(S, 'revoked', false);
      store.removeItem(S, 'last_err');
      return j.access_token;
    } catch (e) {
      console.error('Token refresh failed:', e.message);
      // internet nahi / timeout: token kharab nahi maana jata
      recordRefreshError('network: ' + (e && e.code ? e.code : (e && e.message) || 'error'), false);
      return null;
    } finally { refreshing = null; }
  })();
  return refreshing;
}

async function exchangeCode(code) {
  try {
    const j = await net.postForm(TOKEN_URL, {
      code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code',
    });
    if (!j.access_token) throw new Error(j.error_description || j.error || 'no token');
    saveTokens(j.access_token, j.refresh_token || null, j.expires_in || 3600);
    return true;
  } catch (e) { console.error('Code exchange failed:', e.message); return false; }
}

/** Admin panel ke liye token ki sehat (Firebase /users/{id}/token). Token ki value KABHI nahi - sirf state + time. */
function statusJson() {
  const now = Date.now();
  const has = !!getRefreshToken();
  const revoked = !!store.getItem(S, 'revoked', false);
  const exp = store.getItem(S, 'expires_at', 0) || 0;
  const haveAccess = !!store.getItem(S, 'access_token', null);
  const o = {
    hasRefresh: has,
    valid: has && !revoked,
    expired: revoked || !has,
    revoked,
    accessValid: haveAccess && now < exp,
    expiresAt: exp > 0 ? exp + 60000 : 0,
    loginAt: store.getItem(S, 'login_at', 0) || 0,
    lastRefreshAt: store.getItem(S, 'refresh_at', 0) || 0,
    refreshCount: store.getItem(S, 'refresh_count', 0) || 0,
    scope: SCOPE.slice(SCOPE.lastIndexOf('/') + 1),
    checkedAt: now,
  };
  const err = store.getItem(S, 'last_err', '');
  if (err) { o.error = err; o.errorAt = store.getItem(S, 'last_err_at', 0) || 0; }
  return o;
}

module.exports = { statusJson, PORT, REDIRECT_URI, isLoggedIn, getRefreshToken, getValidAccessToken, exchangeCode, logout, authUrl };
