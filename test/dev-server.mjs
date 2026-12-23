// Local stand-in for the production setup, for development and the automated tests:
//   mock Ghost Hub (validate API)  ->  the real API (api/server.js)  <-  a static server that mimics the nginx front + the hub's /gallery/ prefix.
// usage: node test/dev-server.mjs [port]      then open http://localhost:<port>/gallery/?token=1111...1111 (64 ones)
// The static server sends the same Content-Security-Policy as deploy/nginx.conf, so CSP problems show up here too.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');

export const TOKENS = {
  eli: '1'.repeat(64),     // user 7, admin, has a vault link
  guest: '2'.repeat(64),   // Ghost-Guest
  sam: '4'.repeat(64),     // user 9, no vault
  kim: '5'.repeat(64),     // user 11, switched off for the gallery (portal → Users)
};
const USERS = {
  [TOKENS.eli]: { id: '7', username: 'eli', first_name: 'Eli', is_admin: '1' },
  [TOKENS.guest]: { id: 3, username: 'Ghost-Guest', first_name: 'Guest', is_admin: 0 },
  [TOKENS.sam]: { id: '9', username: 'sam', first_name: null, is_admin: '0' },
  [TOKENS.kim]: { id: '11', username: 'kim', first_name: 'Kim', is_admin: '0' },
};
// people switched off per service key, like ghost_hub.service_access: validate&service=<key> answers {valid:false, reason:"blocked"}
const SWITCHED_OFF = { gallery: new Set([TOKENS.kim]) };

const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; manifest-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'";
// The codec worker's own policy: the HEIC codec (Emscripten/embind) builds small functions at start-up, which needs 'unsafe-eval'.
// It is allowed only inside that worker (no page, no DOM), where nothing but our own files is loaded.
const WORKER_CSP = "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'";
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.wasm': 'application/wasm' };

export async function start({ port = 8765, vaultFixtures = null, hubDown = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-gallery-'));
  const dataDir = path.join(tmp, 'data');
  const vaultRoot = path.join(tmp, 'vault');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(vaultRoot, 'eli', 'Camera'), { recursive: true });
  fs.mkdirSync(path.join(vaultRoot, 'public', 'databases', 'mysql'), { recursive: true });
  fs.writeFileSync(path.join(vaultRoot, 'public', 'databases', 'mysql', 'secret.jpg'), 'not for you');
  if (vaultFixtures) for (const f of vaultFixtures) fs.copyFileSync(f, path.join(vaultRoot, 'eli', 'Camera', path.basename(f)));
  const links = path.join(tmp, 'links.json');
  fs.writeFileSync(links, JSON.stringify({ 7: 'eli' }));

  // mock hub
  const state = { hubDown };
  const hub = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    if (state.hubDown) { res.writeHead(502); res.end('down'); return; }
    if (url.pathname === '/php/ghost-hub/ghost_hub_api.php' && url.searchParams.get('action') === 'validate') {
      const token = req.headers['x-session-token'];
      const user = USERS[token];
      const svc = url.searchParams.get('service');
      const off = !!(user && svc && SWITCHED_OFF[svc] && SWITCHED_OFF[svc].has(token));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(!user ? { valid: false } : off ? { valid: false, reason: 'blocked' } : { valid: true, user }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  const hubPort = hub.address().port;

  // the real API
  const apiPort = port + 1;
  const api = spawn(process.execPath, [path.join(ROOT, 'api', 'server.js')], {
    env: { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, SERVICE_COOKIE: 'ghost_gallery', HUB_VALIDATE_URL: `http://127.0.0.1:${hubPort}/php/ghost-hub/ghost_hub_api.php?action=validate`, HUB_REVALIDATE_SECONDS: '1', VAULT_ROOT: vaultRoot, VAULT_LINKS: 'file:' + links, VAULT_DENY: 'public/databases', VAULT_LINK_TTL_MS: '1000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const apiLog = [];
  api.stdout.on('data', (d) => apiLog.push(String(d)));
  api.stderr.on('data', (d) => apiLog.push(String(d)));
  await new Promise((resolve, reject) => {
    const t = Date.now();
    const poll = () => http.get(`http://127.0.0.1:${apiPort}/api/health`, (r) => { r.resume(); r.statusCode === 200 ? resolve() : setTimeout(poll, 100); }).on('error', () => (Date.now() - t > 8000 ? reject(new Error('API did not start: ' + apiLog.join(''))) : setTimeout(poll, 100)));
    poll();
  });

  // static front + /gallery/ prefix (what the hub's route and nginx do)
  const front = http.createServer((req, res) => {
    let url = new URL(req.url, 'http://x');
    let p = url.pathname;
    if (p === '/gallery') { res.writeHead(301, { Location: '/gallery/' + url.search }); res.end(); return; }
    if (!p.startsWith('/gallery/')) { res.writeHead(404); res.end('not found'); return; }
    p = p.slice('/gallery'.length);
    if (p.startsWith('/api/')) {
      const preq = http.request({ host: '127.0.0.1', port: apiPort, path: p + url.search, method: req.method, headers: { ...req.headers, 'x-forwarded-proto': 'http' } }, (pres) => { res.writeHead(pres.statusCode, pres.headers); pres.pipe(res); });
      preq.on('error', () => { res.writeHead(502); res.end(); });
      req.pipe(preq);
      return;
    }
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(WEB, path.normalize(p));
    if (!file.startsWith(WEB) || p.split('/').some((s) => s.startsWith('.') && s.length > 1)) { res.writeHead(404); res.end(); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Content-Security-Policy': p === '/js/workers/codec.worker.js' ? WORKER_CSP : CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  });
  await new Promise((r) => front.listen(port, '127.0.0.1', r));
  return {
    url: `http://localhost:${port}/gallery/`, tmp, vaultRoot, dataDir, apiLog, state,
    async stop() { front.close(); hub.close(); api.kill(); await new Promise((r) => setTimeout(r, 100)); fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 8765);
  const fixtures = path.join(ROOT, 'test', 'fixtures', 'generated');
  const vault = fs.existsSync(fixtures) ? fs.readdirSync(fixtures).filter((f) => /^IMG_10(0|1)\d\.jpg$/.test(f)).map((f) => path.join(fixtures, f)) : [];
  const s = await start({ port, vaultFixtures: vault });
  console.log(`Ghost Gallery dev server: ${s.url}?token=${TOKENS.eli}`);
  process.on('SIGINT', async () => { await s.stop(); process.exit(0); });
}
