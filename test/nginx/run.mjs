// The production front for real: nginx with deploy/nginx.conf, set up the way the official nginx image does it (http block with
// mime.types and default_type application/octet-stream, the server block included from conf.d), behind a copy of the route the
// hub generates for /gallery/, with the real API (and the mock hub) from test/dev-server.mjs behind it.
// It checks what every file is served as, the headers, then boots the app in Chrome and decodes a HEIC through it.
// Skips (exit 0) when nginx isn't installed. Usage: node test/nginx/run.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { start, TOKENS } from '../dev-server.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const which = (n) => (spawnSync('sh', ['-c', 'command -v ' + n]).stdout + '').trim();
const NGINX = which('nginx') || ['/usr/sbin/nginx', '/usr/local/sbin/nginx'].find((p) => fs.existsSync(p));
const MIME = ['/etc/nginx/mime.types', '/usr/local/etc/nginx/mime.types', '/opt/homebrew/etc/nginx/mime.types'].find((p) => fs.existsSync(p));
if (!NGINX || !MIME) { console.log('nginx check skipped: nginx is not installed here'); process.exit(0); }

const FRONT = 8851, HUB = 8852, DEV = 8840;           // dev-server: its own front on 8840 (unused here), API on 8841
const results = [];
async function check(name, fn) {
  try { await fn(); results.push([name, true]); console.log('ok   ' + name); }
  catch (e) { results.push([name, false]); console.log('FAIL ' + name + '\n     ' + (e && e.message)); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

// --- a prefix that the nginx worker (an unprivileged user when run as root) can read, like the container's bind mount ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-nginx-'));
fs.chmodSync(tmp, 0o755);
for (const d of ['logs', 'body', 'proxy', 'fastcgi', 'uwsgi', 'scgi']) fs.mkdirSync(path.join(tmp, d));
const web = path.join(tmp, 'web');
fs.cpSync(path.join(ROOT, 'web'), web, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'test', 'fixtures', 'generated', 'camera.heic'), path.join(web, '_fixture.heic'));
spawnSync('chmod', ['-R', 'a+rX', web]);

// deploy/nginx.conf, changed only where the container differs from here (each change must apply exactly once)
let conf = fs.readFileSync(path.join(ROOT, 'deploy', 'nginx.conf'), 'utf8');
// (/dev/stdout works in Docker, but not for a process started from Node here: its stdout is a socket)
for (const [a, b] of [['listen 80;', `listen 127.0.0.1:${FRONT};`], ['root /srv/ghost-gallery;', `root ${web};`],
                      ['http://ghost-gallery-api:8080', `http://127.0.0.1:${DEV + 1}`],
                      ['access_log /dev/stdout ghost;', `access_log ${tmp}/logs/access.log ghost;`],
                      ['error_log  /dev/stderr warn;', `error_log ${tmp}/logs/error.log warn;`]]) {
  assert(conf.split(a).length === 2, 'deploy/nginx.conf changed shape: expected "' + a + '" once');
  conf = conf.replace(a, b);
}
fs.writeFileSync(path.join(tmp, 'gallery.conf'), conf);
// the hub: what ghost-admin's routes_lib.php gr_render() writes for {path:"/gallery/", match:"prefix", kind:"proxy",
// to:"http://ghost-gallery:80", send:"/", slash:true, ws:false}
fs.writeFileSync(path.join(tmp, 'hub.conf'), `server {
    listen 127.0.0.1:${HUB};
    location = /gallery { return 301 /gallery/$is_args$args; }
    location ^~ /gallery/ {
        set $gr_up http://127.0.0.1:${FRONT};
        rewrite ^/gallery/(.*)$ /$1 break;
        proxy_pass $gr_up;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
`);
// the official image's /etc/nginx/nginx.conf, with paths moved into the prefix
fs.writeFileSync(path.join(tmp, 'nginx.conf'), `daemon off;
worker_processes 1;
pid ${tmp}/nginx.pid;
events { worker_connections 64; }
http {
    include       ${MIME};
    default_type  application/octet-stream;
    sendfile      on;
    client_body_temp_path ${tmp}/body;
    proxy_temp_path       ${tmp}/proxy;
    fastcgi_temp_path     ${tmp}/fastcgi;
    uwsgi_temp_path       ${tmp}/uwsgi;
    scgi_temp_path        ${tmp}/scgi;
    include ${tmp}/gallery.conf;
    include ${tmp}/hub.conf;
}
`);

const args = ['-e', 'stderr', '-p', tmp + '/', '-c', path.join(tmp, 'nginx.conf')];
const get = (url, headers = {}) => new Promise((resolve, reject) => {
  http.get(url, { headers }, (r) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => resolve({ status: r.statusCode, h: r.headers, body: Buffer.concat(c).toString() })); }).on('error', reject);
});
const until = async (fn, ms = 8000) => { const t = Date.now(); for (;;) { try { return await fn(); } catch (e) { if (Date.now() - t > ms) throw e; await new Promise((r) => setTimeout(r, 100)); } } };

let server = null, ngx = null, browser = null;
const ngxLog = [];
try {
  await check('nginx -t accepts the config without warnings', async () => {
    const t = spawnSync(NGINX, [...args, '-t'], { encoding: 'utf8' });
    const out = (t.stderr || '') + (t.stdout || '');
    assert(t.status === 0, out.trim());
    const warn = out.split('\n').filter((l) => /\[(warn|emerg|crit|alert)\]/.test(l) && !/"user" directive makes sense only/.test(l));
    assert(!warn.length, warn.join('\n'));
  });

  server = await start({ port: DEV });
  ngx = spawn(NGINX, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  ngx.stdout.on('data', (d) => ngxLog.push(String(d)));
  ngx.stderr.on('data', (d) => ngxLog.push(String(d)));
  let up = false;
  await check('nginx starts', async () => {
    await until(() => get(`http://127.0.0.1:${HUB}/gallery/api/health`).then((r) => assert(r.status === 200, 'not up: ' + r.status)));
    up = true;
  });
  if (!up) throw new Error('nginx did not start');
  const G = `http://127.0.0.1:${HUB}/gallery`;

  await check('/gallery redirects to /gallery/ (the hub), keeping ?token=', async () => {
    const r = await get(G + '?token=abc');
    const to = r.h.location ? new URL(r.h.location, G) : null;
    assert(r.status === 301 && to && to.pathname + to.search === '/gallery/?token=abc', r.status + ' ' + r.h.location);
  });

  await check('the page is served as HTML with the page CSP (no unsafe-eval)', async () => {
    const r = await get(G + '/');
    assert(r.status === 200, 'status ' + r.status);
    assert(/^text\/html/.test(r.h['content-type']), 'Content-Type: ' + r.h['content-type']);
    assert(/<title>/.test(r.body), 'no <title> in the body');
    const csp = r.h['content-security-policy'] || '';
    assert(/script-src 'self' 'wasm-unsafe-eval'/.test(csp) && !csp.replace("'wasm-unsafe-eval'", '').includes("'unsafe-eval'"), 'CSP: ' + csp);
    assert(r.h['x-content-type-options'] === 'nosniff', 'no nosniff');
  });

  const want = { '.html': /^text\/html/, '.js': /javascript/, '.css': /^text\/css/, '.svg': /^image\/svg\+xml/, '.png': /^image\/png/,
                 '.webmanifest': /^application\/manifest\+json/, '.heic': /./ };
  await check('every file in web/ is served with the right type, not as a download', async () => {
    const bad = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    const files = []; walk(web);
    for (const f of files) {
      const rel = path.relative(web, f).split(path.sep).join('/');
      const ext = path.extname(f);
      if (!ext || rel.startsWith('_fixture')) continue;                          // LICENSE files have no type to check
      const r = await get(G + '/' + rel);
      const ct = r.h['content-type'] || '';
      if (r.status !== 200 || /octet-stream/.test(ct) || (want[ext] && !want[ext].test(ct))) bad.push(`${rel}: ${r.status} ${ct}`);
    }
    assert(!bad.length, bad.join('\n     '));
  });

  await check('the codec worker gets its own CSP with unsafe-eval, and keeps nosniff', async () => {
    const r = await get(G + '/js/workers/codec.worker.js');
    assert(r.status === 200 && /javascript/.test(r.h['content-type']), r.status + ' ' + r.h['content-type']);
    assert(/script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'/.test(r.h['content-security-policy'] || ''), 'CSP: ' + r.h['content-security-policy']);
    assert(r.h['x-content-type-options'] === 'nosniff', 'no nosniff');
  });

  await check('sw.js and the page are always revalidated', async () => {
    for (const p of ['/sw.js', '/']) { const r = await get(G + p); assert(/no-cache/.test(r.h['cache-control'] || ''), p + ' Cache-Control: ' + r.h['cache-control']); }
  });

  await check('./reset (where emailed reset links come back) serves the app page; admin.html gets the page CSP', async () => {
    for (const p of ['/reset', '/reset?gm_verification=vt_logcheck123', '/admin.html']) {
      const r = await get(G + p);
      assert(r.status === 200 && /^text\/html/.test(r.h['content-type'] || ''), p + ': ' + r.status + ' ' + r.h['content-type']);
      assert(/handover\.js/.test(r.body), p + ': the hand-over script is in the page');
      const csp = r.h['content-security-policy'] || '';
      assert(/script-src 'self' 'wasm-unsafe-eval'/.test(csp) && !csp.replace("'wasm-unsafe-eval'", '').includes("'unsafe-eval'"), p + ' CSP: ' + csp);
      assert(/no-cache/.test(r.h['cache-control'] || ''), p + ' Cache-Control: ' + r.h['cache-control']);
    }
    const h = await get(G + '/handover.js');
    assert(h.status === 200 && /javascript/.test(h.h['content-type'] || ''), 'handover.js: ' + h.status + ' ' + h.h['content-type']);
  });

  await check("query strings (a hand-over's token, an emailed link) never reach nginx's access log", async () => {
    await get(G + '/?token=' + 'c'.repeat(64));
    await get(G + '/api/health?token=' + 'd'.repeat(64));
    await new Promise((r) => setTimeout(r, 300));
    const log = fs.readFileSync(path.join(tmp, 'logs', 'access.log'), 'utf8');
    assert(log.includes('/admin.html') && log.includes('/api/health'), 'requests are logged: ' + JSON.stringify(log.split('\n').slice(-6)));
    for (const secret of ['vt_logcheck123', 'c'.repeat(64), 'd'.repeat(64), 'token=']) assert(!log.includes(secret), 'the log holds ' + secret);
  });

  await check('hidden and missing files are 404', async () => {
    for (const p of ['/.git/config', '/.ghost-gallery/x', '/nope.js']) { const r = await get(G + p); assert(r.status === 404, p + ' → ' + r.status); }
  });

  await check('the API answers through both proxies', async () => {
    const r = await get(G + '/api/health');
    assert(r.status === 200 && JSON.parse(r.body).ok === true, r.status + ' ' + r.body);
  });

  // --- the app in Chrome, through the hub and the front ----------------------------------------------------------------------
  const require = createRequire('/opt/npm-tools/node_modules/');
  let chromium = null;
  try { ({ chromium } = require('playwright')); } catch (e) { try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch (e2) { /* none */ } }
  const chrome = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
  if (!chromium || !chrome) console.log('skip the browser checks: Playwright or Chrome is missing');
  else {
    browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await check('the app boots in Chrome through nginx, signed in, token out of the address bar', async () => {
      await page.goto(G + '/?token=' + TOKENS.eli);
      await page.waitForSelector('.topbar', { timeout: 20000 });
      assert(!page.url().includes('token='), 'token still in ' + page.url());
      const title = await page.title();
      assert(/Ghost-Gallery/.test(title), 'title: ' + title);
    });

    await check('a HEIC photo decodes in the codec worker (worker CSP from nginx)', async () => {
      const size = await page.evaluate(async () => {
        const { codec } = await import('./js/core/codec.js');
        const blob = await (await fetch('./_fixture.heic')).blob();
        const r = await codec.run('decode', { blob, fmt: 'heic', maxSide: 256 }, 1);
        return [r.bitmap.width, r.bitmap.height];
      });
      assert(size[0] > 0 && size[1] > 0, 'decoded ' + size);
    });

    await check('the service worker registers', async () => {
      const ok = await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); return !!r; });
      assert(ok, 'no registration');
    });

    await check('no console errors', async () => {
      await new Promise((r) => setTimeout(r, 500));
      assert(!errors.length, errors.join('\n     '));
    });
  }
} catch (e) {
  if (e.message !== 'nginx did not start') { results.push(['harness', false]); console.log('FAIL harness: ' + e.message); }
} finally {
  try { ngxLog.push(fs.readFileSync(path.join(tmp, 'logs', 'error.log'), 'utf8')); } catch (e) { /* none */ }
  if (browser) await browser.close().catch(() => {});
  if (ngx) { ngx.kill('SIGQUIT'); await new Promise((r) => setTimeout(r, 300)); }
  if (server) await server.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
const failed = results.filter((r) => !r[1]).length;
console.log(`\nnginx: ${results.length - failed} passed, ${failed} failed`);
if (failed && ngxLog.length) console.log('nginx said:\n' + ngxLog.join('').split('\n').filter((l) => !/\] "GET /.test(l)).slice(-15).join('\n'));
process.exit(failed ? 1 : 0);
