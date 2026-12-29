// Local stand-in for the production setup, for development and the automated tests: a throwaway MySQL (test/support/mysql.mjs),
// stand-ins for Ghost-Hub and Ghost-Mailer, the real API (api/server.js), and a static server that mimics the nginx front + /gallery/.
// usage: node test/dev-server.mjs [port]      then open http://localhost:<port>/gallery/?token=1111...1111 (64 ones)
// The static server sends the same Content-Security-Policy as deploy/nginx.conf, so CSP problems show up here too.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMysql } from './support/mysql.mjs';
import { startMockHub } from './support/mock-hub.mjs';
import { startMockMailer } from './support/mock-mailer.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');

// Fixed hub sessions (what a tile hands over as ?token=): the browser tests open the gallery with these.
export const TOKENS = {
  eli: '1'.repeat(64),     // eli: an admin, with a Ghost-Vault link
  guest: '2'.repeat(64),   // Ghost-Guest
  sam: '4'.repeat(64),     // sam: no vault
  kim: '5'.repeat(64),     // kim: switched off for the gallery (portal → Users)
};
export const PASSWORDS = { eli: 'eli-hub-password', sam: 'sam-hub-password', kim: 'kim-hub-password' };

const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; manifest-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'";
// The codec worker's own policy: the HEIC codec (Emscripten/embind) builds small functions at start-up, which needs 'unsafe-eval'.
// It is allowed only inside that worker (no page, no DOM), where nothing but our own files is loaded.
const WORKER_CSP = "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'";
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.wasm': 'application/wasm' };

export async function start({ port = 8765, vaultFixtures = null, hubDown = false, email = true, hubKey = true, view = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-gallery-'));
  const dataDir = path.join(tmp, 'data');
  const vaultRoot = path.join(tmp, 'vault');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(vaultRoot, 'eli', 'Camera'), { recursive: true });
  fs.mkdirSync(path.join(vaultRoot, 'public', 'databases', 'mysql'), { recursive: true });
  fs.writeFileSync(path.join(vaultRoot, 'public', 'databases', 'mysql', 'secret.jpg'), 'not for you');
  if (vaultFixtures) for (const f of vaultFixtures) fs.copyFileSync(f, path.join(vaultRoot, 'eli', 'Camera', path.basename(f)));

  // a throwaway MySQL with a small ghost_hub, the stand-ins for Ghost-Hub and Ghost-Mailer
  const db = await startMysql();
  if (!view) await db.query('DROP VIEW ghost_hub.ghost_gallery_users');
  const hub = await startMockHub({ db });
  const mailer = await startMockMailer();
  const users = {
    eli: await hub.addUser('eli', PASSWORDS.eli, { admin: true, first: 'Eli' }),
    sam: await hub.addUser('sam', PASSWORDS.sam),
    kim: await hub.addUser('kim', PASSWORDS.kim, { first: 'Kim' }),
    guest: await hub.addUser('Ghost-Guest', ''),
  };
  await hub.switchOff(users.kim);
  for (const k of Object.keys(TOKENS)) hub.session(users[k], TOKENS[k]);
  hub.state.down = hubDown;
  const secrets = path.join(tmp, 'secrets');
  fs.mkdirSync(secrets);
  fs.writeFileSync(path.join(secrets, 'db'), db.password);
  fs.writeFileSync(path.join(secrets, 'mailer'), email ? mailer.state.key : '');
  fs.writeFileSync(path.join(secrets, 'hub'), hubKey ? hub.state.hubKey : '');
  const links = path.join(tmp, 'links.json');
  fs.writeFileSync(links, JSON.stringify({ [users.eli]: 'eli' }));

  // the real API
  const apiPort = port + 1;
  const env = {
    ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, SERVICE_COOKIE: 'ghost_gallery', HUB_SERVICE_KEY: 'gallery',
    DB_HOST: '127.0.0.1', DB_PORT: String(db.port), DB_USER: db.user, DB_NAME: 'ghost_gallery', DB_PASSWORD_FILE: path.join(secrets, 'db'),
    HUB_API_URL: hub.url, HUB_REVALIDATE_SECONDS: '1', HUB_KEY_FILE: path.join(secrets, 'hub'),
    MAILER_URL: mailer.url, MAILER_KEY_FILE: path.join(secrets, 'mailer'), PUBLIC_URL: `http://localhost:${port}/gallery`,
    TRUST_PROXY: 'loopback', SIGNIN_SWEEP_MS: '500', VAULT_ROOT: vaultRoot, VAULT_LINKS: 'file:' + links, VAULT_DENY: 'public/databases', VAULT_LINK_TTL_MS: '1000',
  };
  delete env.HUB_VALIDATE_URL;
  const apiLog = [];
  let api = null;
  const startApi = async () => {
    api = spawn(process.execPath, [path.join(ROOT, 'api', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    api.stdout.on('data', (d) => apiLog.push(String(d)));
    api.stderr.on('data', (d) => apiLog.push(String(d)));
    const mine = api;
    await new Promise((resolve, reject) => {
      const t = Date.now();
      const poll = () => mine.exitCode !== null ? reject(new Error('API exited: ' + apiLog.join(''))) : http.get(`http://127.0.0.1:${apiPort}/api/health`, (r) => {
        let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => { try { if (JSON.parse(b).db) return resolve(); } catch (e) { /* not yet */ } again(); });
      }).on('error', again);
      const again = () => (Date.now() - t > 20000 ? reject(new Error('API did not start: ' + apiLog.join(''))) : setTimeout(poll, 100));
      poll();
    });
  };
  const stopApi = async () => {
    if (!api || api.exitCode !== null) return;
    const gone = new Promise((r) => api.once('exit', r));
    api.kill('SIGTERM');
    const t = setTimeout(() => api.kill('SIGKILL'), 5000);
    await gone; clearTimeout(t);
  };
  await startApi();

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
    if (p.endsWith('/') || p === '/reset') p = p === '/reset' ? '/index.html' : p + 'index.html';   // deploy/nginx.conf serves ./reset the same way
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
    url: `http://localhost:${port}/gallery/`, api: `http://127.0.0.1:${apiPort}`, tmp, vaultRoot, dataDir, apiLog, db, hub, mailer, users, secretsDir: secrets,
    state: { get hubDown() { return hub.state.down; }, set hubDown(v) { hub.state.down = v; } },
    async restartApi() { await stopApi(); await startApi(); },
    async stop() { front.closeAllConnections && front.closeAllConnections(); front.close(); await stopApi(); await hub.stop(); await mailer.stop(); await db.stop(); fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 8765);
  const fixtures = path.join(ROOT, 'test', 'fixtures', 'generated');
  const vault = fs.existsSync(fixtures) ? fs.readdirSync(fixtures).filter((f) => /^IMG_10(0|1)\d\.jpg$/.test(f)).map((f) => path.join(fixtures, f)) : [];
  const s = await start({ port, vaultFixtures: vault });
  console.log(`Ghost-Gallery dev server: ${s.url}  (eli's hand-over: ${s.url}?token=${TOKENS.eli}; logins: eli / ${PASSWORDS.eli})`);
  process.on('SIGINT', async () => { await s.stop(); process.exit(0); });
}
