// The account standard, against stand-ins only (a throwaway MySQL, a mock Ghost-Hub and Ghost-Mailer): one Log in for both kinds of
// account, making accounts, staying logged in, the hub's hand-over and cookie, signing out, deleting, settings, limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, makeAccount, TOKENS, PASSWORDS } from './helpers.mjs';

const t = await setup(8821);
const { s, device, sql, wait } = t;
test.after(() => s.stop());
const WRONG = 'Username or password is wrong';

test('one Log in: a Ghost-Gallery account and a Ghost-Hub account both log in; the cookie is HttpOnly and lasts a year', async () => {
  const { password } = await makeAccount(t, 'Amy');
  const d = device();
  let r = await d.post('/login', { username: 'amy', password });                 // any case
  assert.equal(r.status, 200);
  assert.equal(r.body.account.kind, 'service');
  assert.equal(r.body.account.username, 'Amy');
  assert.match(r.setCookie, /^ghost_gallery=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Lax$/);
  const h = device();
  r = await h.post('/login', { username: 'ELI', password: PASSWORDS.eli });
  assert.equal(r.status, 200);
  assert.equal(r.body.account.kind, 'hub');
  assert.equal(r.body.account.username, 'eli');
  assert.equal(r.body.vault.linked, true, 'Ghost-Vault comes with the Ghost-Hub account');
  assert.equal((await h.get('/account')).body.account.kind, 'hub');
  // the relay left no hub session behind: validate, then logout at once
  const calls = s.hub.state.calls.slice(-3).map((c) => c.action);
  assert.deepEqual(calls, ['login', 'validate', 'logout']);
  assert.equal(s.hub.state.calls.at(-2).service, 'gallery', 'validate asks with &service=gallery');
  assert.equal(s.hub.state.calls.at(-3).xff, h.ip, "the hub's records show the visitor's address");
  assert.match(s.hub.state.calls.at(-3).ua, /^Ghost-Gallery; /);
});

test('a wrong password says the same thing for both kinds, and nobody learns which kind or whether it exists', async () => {
  const d = device();
  for (const [u, p] of [['Amy', 'nope-nope-1'], ['eli', 'nope-nope-1'], ['nobody-here', 'nope-nope-1']]) {
    const r = await d.post('/login', { username: u, password: p });
    assert.equal(r.status, 401, u);
    assert.equal(r.body.error, WRONG, u);
  }
  // a name Ghost-Hub doesn't have is never sent to its login
  const before = s.hub.state.calls.filter((c) => c.action === 'login').length;
  await d.post('/login', { username: 'nobody-at-all', password: 'whatever-1' });
  assert.equal(s.hub.state.calls.filter((c) => c.action === 'login').length, before);
});

test('the Ghost-Hub guest is refused, by name and by hand-over', async () => {
  const d = device();
  let r = await d.post('/login', { username: 'Ghost-Guest', password: 'anything' });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /guest can't log in here/);
  r = await d.post('/hub/session', { token: TOKENS.guest });
  assert.equal(r.status, 403);
  assert.equal(d.cookie, '');
});

test('switched off for the gallery: told only after the right password; a wrong one is the usual 401', async () => {
  const d = device();
  let r = await d.post('/login', { username: 'kim', password: 'wrong-wrong-1' });
  assert.equal(r.status, 401);
  assert.equal(r.body.error, WRONG);
  r = await d.post('/login', { username: 'kim', password: PASSWORDS.kim });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'This account does not have access to Ghost-Gallery.');
  r = await d.post('/hub/session', { token: TOKENS.kim });
  assert.equal(r.status, 403);
  assert.equal(d.cookie, '');
});

test('making an account: a Ghost-Hub username or a taken one is refused with the same words; the rules', async () => {
  const d = device();
  for (const u of ['eli', 'ELI', 'Amy', 'amy', ' amy ', 'Ghost-Guest']) {
    const r = await d.post('/accounts', { username: u, password: 'long-enough-1' });
    assert.equal(r.status, 409, u);
    assert.equal(r.body.error, 'That username is taken. Pick another.', u);
  }
  assert.equal((await d.post('/accounts', { username: 'x', password: 'long-enough-1' })).status, 422);
  assert.equal((await d.post('/accounts', { username: 'a<b', password: 'long-enough-1' })).status, 422);
  assert.equal((await d.post('/accounts', { username: 'shortpw', password: 'short' })).status, 422);
  assert.equal((await d.post('/accounts', { username: 'longpw', password: 'x'.repeat(73) })).status, 422);
  const r = await d.post('/accounts', { username: 'Bea', password: 'long-enough-1' });
  assert.equal(r.status, 201);
  assert.equal(r.body.account.kind, 'service');
  const row = (await sql('SELECT pass_hash, name_key FROM ghost_gallery.accounts WHERE name_key = ?', ['bea']))[0];
  assert.match(row.pass_hash, /^\$2[aby]\$12\$/, 'bcrypt cost 12');
});

test('only accounts actually made count towards the 20-an-hour limit from one address', async () => {
  const d = device('203.0.113.77');
  for (let i = 0; i < 25; i++) assert.equal((await d.post('/accounts', { username: 'eli', password: 'long-enough-1' })).status, 409);
  for (let i = 0; i < 20; i++) assert.equal((await d.post('/accounts', { username: 'many' + i, password: 'long-enough-1' })).status, 201, 'made ' + i);
  assert.equal((await d.post('/accounts', { username: 'many-more', password: 'long-enough-1' })).status, 429);
  assert.equal((await device('203.0.113.78').post('/accounts', { username: 'elsewhere', password: 'long-enough-1' })).status, 201, 'another address is fine');
});

test('wrong passwords: 10 per name and 50 per address in 15 minutes; getting it right never uses the allowance', async () => {
  const { password } = await makeAccount(t, 'Cleo');
  const d = device('203.0.113.90');
  for (let i = 0; i < 9; i++) assert.equal((await d.post('/login', { username: 'cleo', password: 'wrong-' + i + '-xx' })).status, 401);
  for (let i = 0; i < 5; i++) assert.equal((await d.post('/login', { username: 'cleo', password })).status, 200, 'the right one still works');
  assert.equal((await d.post('/login', { username: 'cleo', password: 'wrong-x-xx' })).status, 401);
  assert.equal((await d.post('/login', { username: 'cleo', password })).status, 429, 'the 11th check after 10 failures');
  assert.equal((await device('203.0.113.91').post('/login', { username: 'cleo', password })).status, 429, 'per name, from anywhere');
});

test('staying in: across a restart of the API; unused for a year → logged out', async () => {
  const { d } = await makeAccount(t, 'Dora');
  await s.restartApi();
  assert.equal((await d.get('/account')).body.account.username, 'Dora');
  await sql("UPDATE ghost_gallery.sign_ins s JOIN ghost_gallery.accounts a ON a.id = s.account_id SET s.last_used = s.last_used - INTERVAL 366 DAY, s.created_at = s.created_at - INTERVAL 366 DAY WHERE a.name = 'Dora'");
  const r = await d.get('/account');
  assert.equal(r.status, 200);
  assert.equal(r.body.account, null, 'a year unused');
});

test('a Ghost-Hub account is re-checked: deleted, disabled, switched off, or a new password logs its devices out, saying why', async () => {
  const hubUser = async (name) => { const id = await s.hub.addUser(name, 'hub-pw-' + name); const d = device(); const r = await d.post('/login', { username: name, password: 'hub-pw-' + name }); assert.equal(r.status, 200); return { id, d }; };
  const a = await hubUser('hubgone'); const b = await hubUser('hubdisabled'); const c = await hubUser('huboff'); const e = await hubUser('hubpw');
  for (const x of [a, b, c, e]) assert.equal((await x.d.get('/account')).status, 200);   // checked, so the answer is cached
  await s.hub.remove(a.id); await s.hub.disable(b.id); await s.hub.switchOff(c.id); await s.hub.setPassword(e.id, 'a-new-password-1');
  await wait(1100);                                       // the re-check is at most 1 s old here (60 s on the server)
  // deleted: the foreign key (ON DELETE CASCADE) takes the row and its sign-ins at once, so the device is simply logged out
  let r = await a.d.get('/account'); assert.equal(r.body.account, null);
  assert.equal((await sql('SELECT COUNT(*) n FROM ghost_gallery.accounts WHERE hub_user_id = ?', [a.id]))[0].n, 0);
  r = await b.d.get('/account'); assert.equal(r.status, 401); assert.equal(r.body.account, 'closed');
  r = await c.d.get('/account'); assert.equal(r.status, 401); assert.equal(r.body.account, 'closed'); assert.match(r.body.error, /does not have access/);
  r = await e.d.get('/account'); assert.equal(r.status, 401); assert.equal(r.body.account, 'password');
  for (const x of [b, c, e]) assert.equal((await x.d.get('/account')).body.account, null, 'told once, then just logged out');
  // and logging in again with the new password works
  assert.equal((await device().post('/login', { username: 'hubpw', password: 'a-new-password-1' })).status, 200);
});

test("a tile's hand-over logs in; it's used once and never kept; Switch to X? asks first (peek)", async () => {
  const d = device();
  let r = await d.post('/hub/session', { token: TOKENS.sam });
  assert.equal(r.status, 200);
  assert.equal(r.body.account.username, 'sam');
  assert.ok(!(await sql('SELECT * FROM ghost_gallery.sign_ins')).some((x) => Object.values(x).includes(TOKENS.sam)), 'the hub token is not stored');
  r = await d.post('/hub/session', { token: TOKENS.eli, peek: true });
  assert.equal(r.body.who.username, 'eli');
  assert.equal((await d.get('/account')).body.account.username, 'sam', 'peek changes nothing');
  r = await d.post('/hub/session', { token: TOKENS.eli });
  assert.equal(r.body.account.username, 'eli', 'switched');
  r = await d.post('/hub/session', { token: '9'.repeat(64) });
  assert.equal(r.status, 401);
});

test("the hub's own cookie logs in on ghost-server.nz (POST /hub/session {}), and GET /hub says who it is", async () => {
  const d = device();
  d.cookie = 'gh_session=' + TOKENS.sam;
  assert.equal((await d.get('/hub')).body.hub.username, 'sam');
  const r = await d.post('/hub/session', {});
  assert.equal(r.status, 200);
  assert.equal(r.body.account.username, 'sam');
  const none = device();
  assert.equal((await none.get('/hub')).body.hub, null);
});

test('the hub down: a hand-over and a Ghost-Hub log in are 503 and let nobody in; Ghost-Gallery accounts and existing sign-ins keep working', async () => {
  const { password } = await makeAccount(t, 'Edie');
  const signedIn = device(); await signedIn.post('/hub/session', { token: TOKENS.sam });
  s.state.hubDown = true;
  try {
    const d = device();
    let r = await d.post('/hub/session', { token: TOKENS.eli });
    assert.equal(r.status, 503); assert.equal(d.cookie, '');
    r = await d.post('/login', { username: 'eli', password: PASSWORDS.eli });
    assert.equal(r.status, 503); assert.match(r.body.error, /Ghost-Hub isn't answering/);
    r = await d.post('/login', { username: 'edie', password });
    assert.equal(r.status, 200, 'own accounts need no hub');
    await wait(1100);
    assert.equal((await signedIn.get('/account')).body.account.username, 'sam', 'checked through the view, not the hub');
  } finally { s.state.hubDown = false; }
});

test('signing out: the sign-in is deleted; an empty Ghost-Hub space leaves no row; one with settings stays', async () => {
  const id = await s.hub.addUser('emptyone', 'hub-pw-emptyone');
  const d = device();
  await d.post('/login', { username: 'emptyone', password: 'hub-pw-emptyone' });
  assert.equal((await sql('SELECT COUNT(*) n FROM ghost_gallery.accounts WHERE hub_user_id = ?', [id]))[0].n, 1);
  let r = await d.post('/logout');
  assert.equal(r.status, 200);
  assert.match(r.setCookie, /Max-Age=0/);
  assert.equal((await sql('SELECT COUNT(*) n FROM ghost_gallery.accounts WHERE hub_user_id = ?', [id]))[0].n, 0, 'no row left');
  await d.post('/login', { username: 'emptyone', password: 'hub-pw-emptyone' });
  await d.req('PUT', '/settings', { settings: { theme: 'dark' } });
  await d.post('/logout');
  assert.equal((await sql('SELECT COUNT(*) n FROM ghost_gallery.accounts WHERE hub_user_id = ?', [id]))[0].n, 1, 'kept: it has settings');
  assert.equal((await d.get('/account')).body.account, null);
});

test('settings are kept per account; a device that is logged out gets none; JSON only', async () => {
  const { d } = await makeAccount(t, 'Faye');
  let r = await d.req('PUT', '/settings', { settings: { theme: 'light', tileSize: 220 } });
  assert.equal(r.status, 200);
  assert.equal((await d.get('/settings')).body.settings.tileSize, 220);
  const other = device();
  assert.equal((await other.get('/settings')).status, 401);
  assert.equal((await other.req('PUT', '/settings', { settings: { theme: 'dark' } })).status, 401, 'guests keep settings in their browser only');
  const notJson = await fetch(t.API + '/settings', { method: 'PUT', headers: { Cookie: d.cookie, 'Content-Type': 'text/plain' }, body: '{"settings":{}}' });
  assert.equal(notJson.status, 415, 'a cross-site form (no JSON) is refused');
});

test("the old gallery's settings file comes across the first time that Ghost-Hub account comes", async () => {
  const id = await s.hub.addUser('oldtimer', 'hub-pw-oldtimer');
  fs.mkdirSync(path.join(s.dataDir, 'settings'), { recursive: true });
  fs.writeFileSync(path.join(s.dataDir, 'settings', id + '.json'), JSON.stringify({ settings: { theme: 'dark', sortKey: 'name' }, updated: '2026-12-20T01:02:03.000Z' }));
  const d = device();
  await d.post('/login', { username: 'oldtimer', password: 'hub-pw-oldtimer' });
  const r = await d.get('/settings');
  assert.equal(r.body.settings.sortKey, 'name');
  assert.equal(r.body.updated, '2026-12-20T01:02:03.000Z');
  assert.ok(fs.existsSync(path.join(s.dataDir, 'settings', id + '.json.imported')));
});

test('changing a password: needs the current one, logs out every other device; a Ghost-Hub account is told where', async () => {
  const { d, password } = await makeAccount(t, 'Gina');
  const other = device(); await other.post('/login', { username: 'gina', password });
  assert.equal((await d.post('/account/password', { current: 'wrong-wrong-1', password: 'brand-new-pass-1' })).status, 401);
  assert.equal((await d.post('/account/password', { current: password, password: 'brand-new-pass-1' })).status, 200);
  assert.equal((await d.get('/account')).body.account.username, 'Gina', 'this device stays');
  let o = await other.get('/account');
  assert.equal(o.status, 401, 'the other one is logged out…'); assert.equal(o.body.account, 'password', '…and told why');
  assert.match(o.body.error, /password for this account was changed/);
  assert.equal((await other.get('/account')).body.account, null, 'told once, then simply not logged in');
  assert.equal((await device().post('/login', { username: 'gina', password: 'brand-new-pass-1' })).status, 200);
  const h = device(); await h.post('/hub/session', { token: TOKENS.sam });
  const r = await h.post('/account/password', { current: 'x', password: 'brand-new-pass-1' });
  assert.equal(r.status, 409); assert.match(r.body.error, /changed in Ghost-Hub/);
});

test('deleting my data: asks for the password; never touches the Ghost-Hub account, which can come back empty', async () => {
  const { d, password } = await makeAccount(t, 'Hana');
  assert.equal((await d.post('/account/delete', { password: 'wrong-wrong-1' })).status, 401);
  assert.equal((await d.post('/account/delete', { password })).status, 200);
  assert.equal((await sql("SELECT COUNT(*) n FROM ghost_gallery.accounts WHERE name_key = 'hana'"))[0].n, 0);
  assert.equal((await device().post('/login', { username: 'hana', password })).status, 401, 'gone for good');
  const id = await s.hub.addUser('hubdel', 'hub-pw-hubdel');
  const h = device(); await h.post('/login', { username: 'hubdel', password: 'hub-pw-hubdel' });
  await h.req('PUT', '/settings', { settings: { theme: 'dark' } });
  assert.equal((await h.req('DELETE', '/account', { password: 'hub-pw-hubdel' })).status, 200);
  assert.equal((await sql('SELECT COUNT(*) n FROM ghost_gallery.accounts WHERE hub_user_id = ?', [id]))[0].n, 0);
  const again = device();
  const r = await again.post('/login', { username: 'hubdel', password: 'hub-pw-hubdel' });
  assert.equal(r.status, 200, 'the Ghost-Hub account still works');
  assert.equal(r.body.account.fresh, true, 'and starts empty');
});

test('banned: told only after the right password; its devices are signed out', async () => {
  const { d, password, r: made } = await makeAccount(t, 'Ivy');
  const id = (await sql("SELECT id FROM ghost_gallery.accounts WHERE name_key = 'ivy'"))[0].id;
  assert.equal((await t.admin().post(`/accounts/${id}/ban`, { banned: true, reason: 'spam' })).status, 200);
  const told = await d.get('/account');
  assert.equal(told.status, 401); assert.equal(told.body.account, 'closed'); assert.equal(told.body.error, 'This account has been banned from Ghost-Gallery.');
  assert.equal((await d.get('/account')).body.account, null);
  let r = await device().post('/login', { username: 'ivy', password: 'wrong-wrong-1' });
  assert.equal(r.status, 401); assert.equal(r.body.error, WRONG);
  r = await device().post('/login', { username: 'ivy', password });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'This account has been banned from Ghost-Gallery.');
  assert.ok(made);
});

test('answers carry no-store, nosniff and no-referrer; the API never logs tokens or passwords', async () => {
  const r = await fetch(t.API + '/health');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  const log = s.apiLog.join('');
  for (const secret of [TOKENS.eli, TOKENS.sam, PASSWORDS.eli, PASSWORDS.kim, 'pw-Amy-123']) assert.ok(!log.includes(secret), 'not in the log: ' + secret.slice(0, 6));
});
