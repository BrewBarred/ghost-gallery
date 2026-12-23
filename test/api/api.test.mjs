// API tests: hub sign-in contract, settings, and the Ghost Vault file API's safety checks.
// Runs the real api/server.js against a mock hub (test/dev-server.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, TOKENS } from '../dev-server.mjs';

const s = await start({ port: 8811 });
const API = 'http://127.0.0.1:8812/api';
const login = async (token) => {
  const r = await fetch(API + '/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return { r, cookie };
};
const get = (p, cookie, headers = {}) => fetch(API + p, { headers: { Cookie: cookie, ...headers } });
const post = (p, cookie, body, headers = {}) => fetch(API + p, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

const eli = await login(TOKENS.eli);
const guest = await login(TOKENS.guest);
const sam = await login(TOKENS.sam);
fs.mkdirSync(path.join(s.vaultRoot, 'eli', 'Camera'), { recursive: true });
fs.writeFileSync(path.join(s.vaultRoot, 'eli', 'Camera', 'a.jpg'), Buffer.from('0123456789abcdefghij'));
fs.writeFileSync(path.join(s.vaultRoot, 'eli', 'notes.txt'), 'not media');
fs.mkdirSync(path.join(s.vaultRoot, 'other'), { recursive: true });
fs.writeFileSync(path.join(s.vaultRoot, 'other', 'private.jpg'), 'someone else');
fs.symlinkSync(path.join(s.vaultRoot, 'other'), path.join(s.vaultRoot, 'eli', 'escape'));

test.after(() => s.stop());

test('session: valid token sets an HttpOnly cookie, bad token is refused', async () => {
  assert.equal(eli.r.status, 200);
  assert.match(eli.cookie, /^ghost_gallery=1{64}$/);
  const bad = await login('3'.repeat(64));
  assert.equal(bad.r.status, 401);
  const notJson = await fetch(API + '/session', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ token: TOKENS.eli }) });
  assert.equal(notJson.status, 415, 'cross-site forms (no JSON content type) are refused');
});

test('me: user + vault link', async () => {
  const me = await (await get('/me', eli.cookie)).json();
  assert.equal(me.user.id, 7);
  assert.equal(me.vault.linked, true);
  const meSam = await (await get('/me', sam.cookie)).json();
  assert.equal(meSam.vault.linked, false);
  assert.equal((await get('/me', '')).status, 401);
});

test('access switch: someone switched off for the gallery is refused, everyone else is not', async () => {
  // the mock hub only says "blocked" when the API asks with &service=gallery, so this also checks the API asks for itself
  const kim = await login(TOKENS.kim);
  assert.equal(kim.r.status, 403, 'token hand-over refused');
  assert.equal((await kim.r.json()).blocked, true);
  assert.equal(kim.cookie, '', 'no cookie set');
  const old = await get('/me', 'ghost_gallery=' + TOKENS.kim);
  assert.equal(old.status, 403, 'an existing cookie stops working too');
  assert.equal((await get('/vault/walk?path=', 'ghost_gallery=' + TOKENS.kim)).status, 403);
  assert.equal((await get('/me', eli.cookie)).status, 200, 'others unaffected');
});

test('settings: stored per user id, guest is read-only', async () => {
  const r = await fetch(API + '/settings', { method: 'PUT', headers: { Cookie: eli.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { theme: 'dark' } }) });
  assert.equal(r.status, 200);
  assert.equal((await (await get('/settings', eli.cookie)).json()).settings.theme, 'dark');
  assert.ok(fs.existsSync(path.join(s.dataDir, 'settings', '7.json')));
  const g = await fetch(API + '/settings', { method: 'PUT', headers: { Cookie: guest.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { theme: 'dark' } }) });
  assert.equal(g.status, 403);
});

test('vault: walk lists only media inside the linked folder', async () => {
  const text = await (await get('/vault/walk?path=', eli.cookie)).text();
  const files = text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).p).sort();
  assert.ok(files.includes('Camera/a.jpg'));
  assert.ok(!files.some((f) => f.includes('notes.txt')), 'non-media skipped');
  assert.equal((await get('/vault/walk?path=', sam.cookie)).status, 404, 'no link, no vault');
});

test('vault: path tricks are refused', async () => {
  for (const p of ['../other/private.jpg', '/etc/passwd', 'Camera/../../other/private.jpg', 'escape/private.jpg', '..']) {
    const r = await get('/vault/file?path=' + encodeURIComponent(p), eli.cookie);
    assert.ok([400, 403, 404].includes(r.status), `${p} -> ${r.status}`);
    if (r.status === 200) assert.fail('served ' + p);
  }
  const listEscape = await get('/vault/list?path=escape', eli.cookie);
  assert.equal(listEscape.status, 403, 'symlink out of the folder');
});

test('vault: deny-listed folders are never served even when linked', async () => {
  fs.writeFileSync(path.join(s.tmp, 'links.json'), JSON.stringify({ 7: 'eli', 9: 'public' }));
  await new Promise((r) => setTimeout(r, 1100));
  // sam's link points at "public", which contains the deny-listed databases folder
  const wr = await get('/vault/walk?path=', sam.cookie);
  assert.equal(wr.status, 200, 'sam now has a link');
  const walk = await wr.text();
  assert.ok(!walk.includes('databases'), 'databases never listed');
  const list = await (await get('/vault/list?path=', sam.cookie)).json();
  assert.ok(!list.entries.some((e) => e.name === 'databases'), 'databases folder hidden');
  const r = await get('/vault/file?path=databases/mysql/secret.jpg', sam.cookie);
  assert.equal(r.status, 403);
});

test('vault: range requests', async () => {
  const r = await get('/vault/file?path=Camera/a.jpg', eli.cookie, { Range: 'bytes=2-5' });
  assert.equal(r.status, 206);
  assert.equal(await r.text(), '2345');
  assert.equal(r.headers.get('content-range'), 'bytes 2-5/20');
  const tail = await get('/vault/file?path=Camera/a.jpg', eli.cookie, { Range: 'bytes=-4' });
  assert.equal(await tail.text(), 'ghij');
});

test('vault: PUT is atomic, needs the header, honours overwrite and the fingerprint check', async () => {
  const put = (p, body, headers = {}, q = '') => fetch(API + '/vault/file?path=' + encodeURIComponent(p) + q, { method: 'PUT', headers: { Cookie: eli.cookie, ...headers }, body });
  assert.equal((await put('Camera/b.jpg', 'x')).status, 400, 'X-Ghost-Gallery header required');
  let r = await put('Camera/b.jpg', 'hello', { 'X-Ghost-Gallery': '1' });
  assert.equal(r.status, 200);
  const { fp } = await r.json();
  assert.equal(fs.readFileSync(path.join(s.vaultRoot, 'eli', 'Camera', 'b.jpg'), 'utf8'), 'hello');
  r = await put('Camera/b.jpg', 'again', { 'X-Ghost-Gallery': '1' });
  assert.equal(r.status, 409, 'no overwrite without asking');
  r = await put('Camera/b.jpg', 'again', { 'X-Ghost-Gallery': '1', 'X-If-Fp': '1:1' }, '&overwrite=1');
  assert.equal(r.status, 409, 'changed since -> conflict');
  r = await put('Camera/b.jpg', 'again', { 'X-Ghost-Gallery': '1', 'X-If-Fp': fp }, '&overwrite=1');
  assert.equal(r.status, 200);
  assert.equal(fs.readFileSync(path.join(s.vaultRoot, 'eli', 'Camera', 'b.jpg'), 'utf8'), 'again');
  assert.ok(!fs.readdirSync(path.join(s.vaultRoot, 'eli', 'Camera')).some((f) => f.startsWith('.ghost-gallery-upload')), 'no temp files left');
  assert.ok([400, 403].includes((await put('../other/x.jpg', 'x', { 'X-Ghost-Gallery': '1' })).status), 'escape refused');
});

test('vault: trash and purge rules', async () => {
  let r = await post('/vault/trash', eli.cookie, { path: 'Camera/b.jpg' });
  assert.equal(r.status, 200);
  const { trashPath } = await r.json();
  assert.ok(trashPath.startsWith('.ghost-gallery/trash/'));
  assert.ok(fs.existsSync(path.join(s.vaultRoot, 'eli', trashPath)));
  r = await post('/vault/purge', eli.cookie, { path: 'Camera/a.jpg' });
  assert.equal(r.status, 403, 'purge only inside .ghost-gallery');
  r = await post('/vault/purge', eli.cookie, { path: trashPath });
  assert.equal(r.status, 200);
  assert.ok(!fs.existsSync(path.join(s.vaultRoot, 'eli', trashPath)));
  r = await post('/vault/trash', eli.cookie, { path: '' });
  assert.equal(r.status, 400, 'cannot trash the whole folder');
});

test('vault: move within the folder only', async () => {
  let r = await post('/vault/move', eli.cookie, { from: 'Camera/a.jpg', to: 'Moved/a.jpg' });
  assert.equal(r.status, 200);
  assert.ok(fs.existsSync(path.join(s.vaultRoot, 'eli', 'Moved', 'a.jpg')));
  r = await post('/vault/move', eli.cookie, { from: 'Moved/a.jpg', to: '../other/a.jpg' });
  assert.ok([400, 403].includes(r.status), 'escape refused');
  r = await post('/vault/move', eli.cookie, { from: 'Moved/a.jpg', to: 'escape/a.jpg' });
  assert.equal(r.status, 403, 'escape through a symlink refused');
  assert.ok(!fs.existsSync(path.join(s.vaultRoot, 'other', 'a.jpg')));
});

test('hub down -> 503, never let anyone in', async () => {
  s.state.hubDown = true;
  await new Promise((r) => setTimeout(r, 1100));   // past the 1 s re-validation cache used in tests
  const r = await get('/me', eli.cookie);
  assert.equal(r.status, 503);
  s.state.hubDown = false;
});

test('API never logs the token', async () => {
  await fetch(API + '/me?token=' + TOKENS.eli, { headers: { Cookie: eli.cookie } });
  assert.ok(!s.apiLog.join('').includes(TOKENS.eli));
});
