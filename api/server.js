'use strict';
/**
 * Ghost-Gallery API. Node 18+. Sign-in is Ghost-Hub single sign-on (./hub_auth.js, a copy of ghost-hub's tested helper).
 *
 * The gallery itself runs in the browser and works on the person's own folders; this API only does what a browser can't:
 *   POST /api/session         the page hands over the ?token= it was opened with -> validated with the hub, our cookie is set
 *   GET  /api/me              who is signed in, plus whether they have a Ghost-Vault folder linked
 *   POST /api/logout          forget this service's cookie (the hub session stays)
 *   GET  /api/settings        this person's settings (JSON), PUT to save them (not for the guest)
 *   /api/vault/...            the person's linked Ghost-Vault folder (see vault.js)
 *   GET  /api/health          for the Docker healthcheck (no sign-in)
 * Rules kept from the ghost-hub service contract: JSON-only writes, data keyed by the hub's numeric user id,
 * 503 (never "allow") when the hub can't be reached, nothing that can carry a token is ever logged.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { currentUser, exchange, isJson, clearCookieHeader, HubUnreachable, HubBlocked } = require('./hub_auth');
const vault = require('./vault');
const { HttpError } = require('./errors');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || '/data';
const SETTINGS_DIR = path.join(DATA_DIR, 'settings');
const MAX_JSON = 256 * 1024;   // bytes; settings are small
const VERSION = '0.1.0';
fs.mkdirSync(SETTINGS_DIR, { recursive: true });

function readJson(req, max = MAX_JSON) {
  return new Promise((resolve, reject) => {
    if (!isJson(req)) return reject(new HttpError(415, 'send application/json'));   // a cross-site <form> can't, so it can't write for someone
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > max) { reject(new HttpError(413, 'too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(new HttpError(400, 'bad json')); } });
    req.on('error', reject);
  });
}

async function requireUser(req) {
  const user = await currentUser(req);
  if (!user) throw new HttpError(401, 'not signed in');
  if (!Number.isInteger(user.id) || user.id < 1) throw new HttpError(500, 'bad user id from the hub');
  return user;
}

// Per-person settings, keyed by the hub's integer user id (never the username: it can be renamed, and an int can't hold path tricks).
const settingsPath = (user) => path.join(SETTINGS_DIR, user.id + '.json');
function readSettings(user) {
  try { return JSON.parse(fs.readFileSync(settingsPath(user), 'utf8')); } catch (e) { return { settings: null, updated: null }; }
}
function writeSettings(user, settings) {
  const file = settingsPath(user), tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ settings, updated: new Date().toISOString() }));
  fs.renameSync(tmp, file);   // atomic: readers never see half a file
}

const BASE_HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };

const server = http.createServer(async (req, res) => {
  const send = (code, obj, extra = {}) => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(code, { 'Content-Type': 'application/json', ...BASE_HEADERS, ...extra });
    res.end(JSON.stringify(obj));
  };
  try {
    const url = new URL(req.url, 'http://placeholder');   // never log req.url: it can carry a token
    const { pathname } = url;
    const m = req.method;

    if (pathname === '/api/health' && m === 'GET') return send(200, { ok: true, version: VERSION });

    if (pathname === '/api/session' && m === 'POST') {
      const body = await readJson(req, 4096);
      const got = typeof body.token === 'string' ? await exchange(body.token, req) : null;
      if (!got) throw new HttpError(401, 'invalid token');
      return send(200, { user: got.user }, { 'Set-Cookie': got.setCookie });
    }
    if (pathname === '/api/me' && m === 'GET') {
      const user = await requireUser(req);
      const link = user.is_guest ? null : await vault.linkFor(user).catch((e) => { console.error('vault link lookup failed:', e.message); return null; });
      return send(200, { user, vault: { linked: !!link, name: link ? link.name : null }, version: VERSION });
    }
    if (pathname === '/api/logout' && m === 'POST') {
      await readJson(req, 1024);
      return send(200, { ok: true }, { 'Set-Cookie': clearCookieHeader(req) });
    }

    if (pathname === '/api/settings' && m === 'GET') return send(200, readSettings(await requireUser(req)));
    if (pathname === '/api/settings' && m === 'PUT') {
      const user = await requireUser(req);
      if (user.is_guest) throw new HttpError(403, 'the guest account is read-only');   // the passwordless account must not store data
      const body = await readJson(req);
      if (!body || typeof body.settings !== 'object' || Array.isArray(body.settings) || body.settings === null) throw new HttpError(400, 'settings must be an object');
      writeSettings(user, body.settings);
      return send(200, { ok: true });
    }

    if (pathname.startsWith('/api/vault/')) {
      const user = await requireUser(req);
      return await vault.handle(req, res, user, url, { send, readJson });
    }

    throw new HttpError(404, 'not found');
  } catch (e) {
    if (e instanceof HubUnreachable) return send(503, { error: 'Ghost-Hub is unreachable, try again shortly.' });   // fail closed
    // switched off for Ghost-Gallery on the portal's Users page; the cookie stays, so switching back on works without a new sign-in
    if (e instanceof HubBlocked) return send(403, { error: 'Ghost-Gallery is switched off for your account. Ask an admin if you need it.', blocked: true });
    if (e instanceof HttpError) return send(e.code, { error: e.message });
    console.error('error:', e && e.message);
    return send(500, { error: 'server error' });
  }
});
server.requestTimeout = 0;            // vault uploads/downloads can be large; nginx enforces its own timeouts
server.headersTimeout = 30000;
server.listen(PORT, () => console.log('Ghost-Gallery API listening on', PORT));
process.on('SIGTERM', () => server.close(() => process.exit(0)));   // node is PID 1 in the container: stop promptly
module.exports = server;
