'use strict';
/**
 * Ghost-Gallery API. Node 18+. The gallery runs in the browser and works on the person's own folders; this API keeps accounts
 * (the account standard: docs/ACCOUNTS.md), a few settings per person, and the Ghost-Vault file API.
 *
 *   GET  /api/health                     {ok, version, email, db}: email says whether the server can send email
 *   GET  /api/hub                        who this browser is signed in to Ghost-Hub as (the hub's cookie; ghost-server.nz only)
 *   POST /api/hub/session {token?, peek?} log in with a tile's hand-over or the hub's cookie (peek: who, without logging in)
 *   POST /api/login {username, password} one Log in for both kinds of account
 *   POST /api/accounts {username, password, email?}    make a Ghost-Gallery account
 *   GET  /api/account                    who this device is ({account:null} when logged out)
 *   POST /api/account/password | /account/email | /account/link | /account/link-request | /account/delete (or DELETE /api/account)
 *   POST /api/logout | /forgot-password | /reset-password | /email/confirm
 *   GET|PUT /api/settings                this account's settings
 *   /api/vault/...                       a Ghost-Hub account's linked Ghost-Vault folder (vault.js)
 *   /api/admin/v1/...                    the admin API for Ghost-Admin's Services page and the gallery's admin page (admin.js)
 * Writes are JSON only; nothing that can carry a token, password or body is ever logged.
 */
const http = require('node:http');
const C = require('./config');
const db = require('./db');
const hub = require('./hub');
const L = require('./limits');
const A = require('./accounts');
const linking = require('./linking');
const mail = require('./mailer');
const admin = require('./admin');
const vault = require('./vault');
const { HttpError } = require('./errors');
try { require('./notices'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }   // account notices, when built

const MAX_JSON = 300 * 1024;
const isJson = (req) => /^application\/json\b/i.test(String(req.headers['content-type'] || ''));
function readJson(req, max = MAX_JSON) {
  return new Promise((resolve, reject) => {
    if (!isJson(req)) return reject(new HttpError(415, 'Send application/json.'));   // a cross-site <form> can't, so it can't write for someone
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > max) { reject(new HttpError(413, 'Too large.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {}); } catch (e) { reject(new HttpError(400, 'That wasn\'t valid JSON.')); } });
    req.on('error', reject);
  });
}

const BASE_HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };

async function vaultFor(account) {
  if (!account || account.hub_user_id == null) return { linked: false, name: null };
  const link = await vault.linkFor({ id: Number(account.hub_user_id) }).catch((e) => { console.error('vault link lookup failed:', e.code || e.message); return null; });
  return { linked: !!link, name: link ? link.name : null };
}
async function whoBody(account) { return { ...(await A.signedInBody(account)), vault: await vaultFor(account), version: C.VERSION }; }

async function route(req, url) {
  const p = url.pathname;
  const m = req.method;
  const body = () => readJson(req);
  const ok = (b) => ({ status: 200, body: b });

  if (p === '/api/health' && (m === 'GET' || m === 'HEAD')) return ok({ ok: true, version: C.VERSION, email: mail.emailOn(), db: db.ready() });
  if (p === '/api/hub' && m === 'GET') return ok(await A.hubStatus(req));
  if ((p === '/api/hub/session' || p === '/api/session') && m === 'POST') return withVault(await A.hubSession(req, await body()));
  if (p === '/api/login' && m === 'POST') return withVault(await A.login(req, await body()));
  if (p === '/api/logout' && m === 'POST') { await body(); return A.logout(req); }
  if (p === '/api/accounts' && m === 'POST') return withVault(await A.createAccount(req, await body()));
  if (p === '/api/forgot-password' && m === 'POST') return mail.forgotPassword(req, await body());
  if (p === '/api/reset-password' && m === 'POST') return mail.resetPassword(req, await body());
  if (p === '/api/email/confirm' && m === 'POST') return mail.confirmEmail(req, await body());

  if ((p === '/api/account' || p === '/api/me') && m === 'GET') {
    const s = await A.authenticate(req);
    return ok(s ? await whoBody(s.account) : { account: null, version: C.VERSION });
  }
  if (p.startsWith('/api/admin/v1/')) return admin.handle(req, url, p.slice('/api/admin/v1'.length), readJson);

  // everything below is for a logged-in device only
  if (p === '/api/account' && m === 'DELETE') return A.deleteMyData(req, await A.requireAccount(req), await body());
  if (p === '/api/account/delete' && m === 'POST') return A.deleteMyData(req, await A.requireAccount(req), await body());
  if (p === '/api/account/password' && m === 'POST') return A.changePassword(req, await A.requireAccount(req), await body());
  if (p === '/api/account/email' && m === 'POST') return mail.setEmail(req, await A.requireAccount(req), await body());
  if (p === '/api/account/link' && m === 'POST') return withVault(await linking.linkByPerson(req, await A.requireAccount(req), await body()));
  if (p === '/api/account/link-request' && m === 'POST') return linking.answerRequest(req, await A.requireAccount(req), await body());
  if (p === '/api/settings' && m === 'GET') return A.getSettings(await A.requireAccount(req));
  if (p === '/api/settings' && m === 'PUT') return A.putSettings(await A.requireAccount(req), await body());
  return null;
}
/** A sign-in's answer also says whether that account has a Ghost-Vault folder, and the version. */
async function withVault(r) {
  if (r && r.row && r.body && r.body.account) Object.assign(r.body, { vault: await vaultFor(r.row), version: C.VERSION });
  return r;
}

const server = http.createServer(async (req, res) => {
  const send = (code, obj, extra = {}) => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...BASE_HEADERS, ...extra });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(obj));
  };
  try {
    req.visitorIp = L.clientIp(req);
    const url = new URL(req.url, 'http://placeholder');   // never log req.url: it can carry a token
    if (url.pathname.startsWith('/api/vault/')) {
      const s = await A.requireAccount(req);
      if (s.account.hub_user_id == null) throw new HttpError(404, 'Ghost-Vault comes with a Ghost-Hub account.');
      return await vault.handle(req, res, { id: Number(s.account.hub_user_id) }, url, { send, readJson });
    }
    const r = await route(req, url);
    if (!r) throw new HttpError(404, 'Not found.');
    return send(r.status || 200, r.body, r.cookie ? { 'Set-Cookie': r.cookie } : {});
  } catch (e) {
    if (e instanceof A.SignedOut) return send(401, { error: e.message, ...e.extra }, { 'Set-Cookie': A.clearCookie(req) });
    if (e instanceof HttpError) return send(e.code, { error: e.message, ...(e.extra || {}) });
    if (e instanceof L.Limited) return send(429, { error: e.message });
    if (e instanceof db.DbDown) { console.error('database not answering:', e.message); return send(503, { error: `${C.NAME}'s database isn't answering. Try again shortly.` }); }
    if (e instanceof hub.HubDown) return send(503, { error: A.MSG.hubDown });
    if (e instanceof mail.MailerDown || e instanceof mail.MailerOff) return send(503, { error: mail.MSG.mailerDown });
    console.error('error:', e && e.code, e && e.message);
    return send(500, { error: 'Something went wrong on the server. Try again.' });
  }
});
server.requestTimeout = 0;            // vault uploads/downloads can be large; nginx enforces its own timeouts
server.headersTimeout = 30000;
db.ensureSchema();
server.listen(C.PORT, () => console.log(`${C.NAME} API ${C.VERSION} listening on ${C.PORT}`));
// forget old sign-ins: unused for TOKEN_TTL_DAYS, or ended (and told) 30 days ago
const sweep = () => { if (db.ready()) A.sweepSignIns().catch((e) => console.error('sign-in sweep failed:', e.code || e.message)); };
setTimeout(sweep, Math.min(60e3, C.SIGNIN_SWEEP_MS)).unref();
setInterval(sweep, C.SIGNIN_SWEEP_MS).unref();
// node is PID 1 in the container: on SIGTERM stop taking requests, drop idle keep-alive connections, and exit within 3 s at most
process.on('SIGTERM', () => {
  setTimeout(() => process.exit(0), 3000).unref();
  server.close(() => db.close().finally(() => process.exit(0)));
  if (server.closeIdleConnections) server.closeIdleConnections();
});
module.exports = server;
