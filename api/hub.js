'use strict';
// Ghost-Hub's API, from the server over ghost-net only. A hub token is used once (a tile's hand-over, the hub's cookie, or our
// own relay of a login) and never kept, logged or passed on. No answer, not 200, or not JSON means the hub is down: never let anyone in.
const fs = require('node:fs');
const C = require('./config');

class HubDown extends Error {}

const TOKEN_RE = /^[0-9a-f]{64}$/;
const asUser = (u) => ({ id: Number(u.id), username: String(u.username || ''), first_name: u.first_name || null, is_admin: u.is_admin === true || u.is_admin === 1 || u.is_admin === '1' || u.is_admin === 'true', is_guest: u.is_guest === true || u.is_guest === 1 || u.is_guest === '1' });

function headers(req, extra = {}) {
  const h = { Accept: 'application/json', ...extra };
  if (req) {
    h['X-Forwarded-For'] = req.visitorIp || '';
    h['User-Agent'] = (C.NAME + '; ' + String(req.headers['user-agent'] || '')).slice(0, 300);
  }
  return h;
}

async function call(action, { query = {}, method = 'GET', body, req, token, timeout = 3000, key } = {}) {
  const url = `${C.HUB_API_URL}?${new URLSearchParams({ action, ...query })}`;
  const h = headers(req, token ? { 'X-Session-Token': token } : {});
  if (key) h['X-Service-Key'] = key;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  let res;
  try { res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout), redirect: 'manual' }); }
  catch (e) { throw new HubDown('no answer'); }
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  return { status: res.status, data };
}

/** validate a hub token for this service → {status:'valid', user} | {status:'invalid'} | {status:'blocked'}; throws HubDown */
async function validate(token, req) {
  if (!TOKEN_RE.test(String(token || ''))) return { status: 'invalid' };
  const { status, data } = await call('validate', { query: C.SERVICE_KEY ? { service: C.SERVICE_KEY } : {}, token, req });
  if (status !== 200 || !data || typeof data !== 'object') throw new HubDown('validate answered ' + status);
  if (data.valid === true && data.user) {
    const user = asUser(data.user);
    if (!Number.isInteger(user.id) || user.id < 1) throw new HubDown('bad user id');
    return { status: 'valid', user };
  }
  return { status: data.reason === 'blocked' ? 'blocked' : 'invalid' };
}

async function logout(token, req) { try { await call('logout', { token, req }); } catch (e) { /* the session ends by itself in 72 h */ } }

/**
 * Check a Ghost-Hub username and password by relaying them to the hub's login, then validate the token it gave (for the id and
 * whether this person is switched off here), then log that session out at once, so no hub session is left behind.
 * → {status:'ok', user} | {status:'wrong'} | {status:'guest'} | {status:'blocked', user}; throws HubDown.
 */
async function checkLogin(username, password, req) {
  const r = await call('login', { method: 'POST', body: { username, password }, req, timeout: 8000 });
  // 401: wrong. 403: a disabled account (waiting for approval, or a name to choose). To us both are a wrong password: we never say which.
  if (r.status === 401 || r.status === 403 || r.status === 400 || (r.status === 200 && r.data && r.data.success === false)) return { status: 'wrong' };
  if (r.status !== 200 || !r.data || !r.data.success || !TOKEN_RE.test(String(r.data.token || ''))) throw new HubDown('login answered ' + r.status);
  const token = r.data.token;
  try {
    if (r.data.is_guest === true || r.data.is_guest === 1 || r.data.is_guest === '1') return { status: 'guest' };
    const v = await validate(token, req);           // for the id, and whether this person is switched off here
    if (v.status === 'valid') return v.user.is_guest ? { status: 'guest' } : { status: 'ok', user: v.user };
    if (v.status === 'blocked') return { status: 'blocked' };   // the password was right: only now may we say so
    return { status: 'wrong' };
  } finally { await logout(token, req); }
}

/** pass a "forgot password" on to the hub (it sends nothing unless a hub account matches) → 'ok' | 'limited'; throws HubDown */
async function forgotPassword(login, req) {
  const r = await call('forgot_password', { method: 'POST', body: { login }, req, timeout: 8000 });
  if (r.status === 200) return 'ok';
  if (r.status === 429) return 'limited';
  throw new HubDown('forgot_password answered ' + r.status);
}

// --- the hub key: notifications in the hub's bell (account notices). Never fails the person's action. ----------------------------
function hubKey() { try { return C.HUB_KEY_FILE ? fs.readFileSync(C.HUB_KEY_FILE, 'utf8').trim() : ''; } catch (e) { return ''; } }
async function notify(body) {
  const key = hubKey();
  if (!key) { console.log('no hub key: skipped a Ghost-Hub notification (' + (body.ref || '') + ')'); return false; }
  try { const r = await call('svc_notify', { method: 'POST', body, key, timeout: 5000 }); if (r.status !== 200) console.log('svc_notify answered ' + r.status); return r.status === 200; }
  catch (e) { console.log('svc_notify: Ghost-Hub not answering'); return false; }
}
async function notifyRemove(body) {
  const key = hubKey();
  if (!key) return false;
  try { const r = await call('svc_notify_remove', { method: 'POST', body, key, timeout: 5000 }); return r.status === 200; }
  catch (e) { console.log('svc_notify_remove: Ghost-Hub not answering'); return false; }
}

module.exports = { HubDown, validate, logout, checkLogin, forgotPassword, notify, notifyRemove, hubKey, TOKEN_RE };
