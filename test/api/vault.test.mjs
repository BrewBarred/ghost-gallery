// The Ghost-Vault file API's safety checks (a Ghost-Hub account's linked folder), against stand-ins only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, makeAccount, TOKENS } from './helpers.mjs';

const t = await setup(8871);
const { s } = t;
const API = t.API;
const hand = async (token) => { const d = t.device(); const r = await d.post('/hub/session', { token }); if (r.status !== 200) throw new Error('hand-over failed ' + r.status); return d; };
const eli = await hand(TOKENS.eli);
const sam = await hand(TOKENS.sam);
const get = (p, who, headers = {}) => fetch(API + p, { headers: { Cookie: who.cookie, ...headers } });
const post = (p, who, body, headers = {}) => fetch(API + p, { method: 'POST', headers: { Cookie: who.cookie, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
fs.mkdirSync(path.join(s.vaultRoot, 'eli', 'Camera'), { recursive: true });
fs.writeFileSync(path.join(s.vaultRoot, 'eli', 'Camera', 'a.jpg'), Buffer.from('0123456789abcdefghij'));
fs.writeFileSync(path.join(s.vaultRoot, 'eli', 'notes.txt'), 'not media');
fs.mkdirSync(path.join(s.vaultRoot, 'other'), { recursive: true });
fs.writeFileSync(path.join(s.vaultRoot, 'other', 'private.jpg'), 'someone else');
fs.symlinkSync(path.join(s.vaultRoot, 'other'), path.join(s.vaultRoot, 'eli', 'escape'));

test.after(() => s.stop());

test('vault: only a Ghost-Hub account with a link has one; a Ghost-Gallery account and a logged-out device get none', async () => {
  assert.equal((await (await get('/account', eli)).json()).vault.linked, true);
  assert.equal((await (await get('/account', sam)).json()).vault.linked, false);
  const { d } = await makeAccount(t, 'Vee');
  assert.equal((await d.get('/account')).body.vault.linked, false);
  assert.equal((await d.get('/vault/walk?path=')).status, 404);
  assert.equal((await t.device().get('/vault/walk?path=')).status, 401);
});

test('vault: walk lists only media inside the linked folder', async () => {
  const text = await (await get('/vault/walk?path=', eli)).text();
  const files = text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).p).sort();
  assert.ok(files.includes('Camera/a.jpg'));
  assert.ok(!files.some((f) => f.includes('notes.txt')), 'non-media skipped');
  assert.equal((await get('/vault/walk?path=', sam)).status, 404, 'no link, no vault');
});

test('vault: path tricks are refused', async () => {
  for (const p of ['../other/private.jpg', '/etc/passwd', 'Camera/../../other/private.jpg', 'escape/private.jpg', '..']) {
    const r = await get('/vault/file?path=' + encodeURIComponent(p), eli);
    assert.ok([400, 403, 404].includes(r.status), `${p} -> ${r.status}`);
    if (r.status === 200) assert.fail('served ' + p);
  }
  const listEscape = await get('/vault/list?path=escape', eli);
  assert.equal(listEscape.status, 403, 'symlink out of the folder');
});

test('vault: deny-listed folders are never served even when linked', async () => {
  fs.writeFileSync(path.join(s.tmp, 'links.json'), JSON.stringify({ [s.users.eli]: 'eli', [s.users.sam]: 'public' }));
  await new Promise((r) => setTimeout(r, 1100));
  // sam's link points at "public", which contains the deny-listed databases folder
  const wr = await get('/vault/walk?path=', sam);
  assert.equal(wr.status, 200, 'sam now has a link');
  const walk = await wr.text();
  assert.ok(!walk.includes('databases'), 'databases never listed');
  const list = await (await get('/vault/list?path=', sam)).json();
  assert.ok(!list.entries.some((e) => e.name === 'databases'), 'databases folder hidden');
  const r = await get('/vault/file?path=databases/mysql/secret.jpg', sam);
  assert.equal(r.status, 403);
});

test('vault: range requests', async () => {
  const r = await get('/vault/file?path=Camera/a.jpg', eli, { Range: 'bytes=2-5' });
  assert.equal(r.status, 206);
  assert.equal(await r.text(), '2345');
  assert.equal(r.headers.get('content-range'), 'bytes 2-5/20');
  const tail = await get('/vault/file?path=Camera/a.jpg', eli, { Range: 'bytes=-4' });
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
  let r = await post('/vault/trash', eli, { path: 'Camera/b.jpg' });
  assert.equal(r.status, 200);
  const { trashPath } = await r.json();
  assert.ok(trashPath.startsWith('.ghost-gallery/trash/'));
  assert.ok(fs.existsSync(path.join(s.vaultRoot, 'eli', trashPath)));
  r = await post('/vault/purge', eli, { path: 'Camera/a.jpg' });
  assert.equal(r.status, 403, 'purge only inside .ghost-gallery');
  r = await post('/vault/purge', eli, { path: trashPath });
  assert.equal(r.status, 200);
  assert.ok(!fs.existsSync(path.join(s.vaultRoot, 'eli', trashPath)));
  r = await post('/vault/trash', eli, { path: '' });
  assert.equal(r.status, 400, 'cannot trash the whole folder');
});

test('vault: move within the folder only', async () => {
  let r = await post('/vault/move', eli, { from: 'Camera/a.jpg', to: 'Moved/a.jpg' });
  assert.equal(r.status, 200);
  assert.ok(fs.existsSync(path.join(s.vaultRoot, 'eli', 'Moved', 'a.jpg')));
  r = await post('/vault/move', eli, { from: 'Moved/a.jpg', to: '../other/a.jpg' });
  assert.ok([400, 403].includes(r.status), 'escape refused');
  r = await post('/vault/move', eli, { from: 'Moved/a.jpg', to: 'escape/a.jpg' });
  assert.equal(r.status, 403, 'escape through a symlink refused');
  assert.ok(!fs.existsSync(path.join(s.vaultRoot, 'other', 'a.jpg')));
});

