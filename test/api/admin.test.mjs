// The admin API that Ghost-Admin's Services page calls (and the gallery's admin page, with an admin's own sign-in). Stand-ins only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setup, makeAccount, TOKENS, PASSWORDS } from './helpers.mjs';

const t = await setup(8861);
const { s, device, admin, sql } = t;
test.after(() => s.stop());
const raw = (p, headers = {}) => fetch(t.API + '/admin/v1' + p, { headers }).then((r) => r.status);

test('who may call it: no token 401, a bad token 401, a non-admin 403, the hub down 503; an admin gets the info', async () => {
  assert.equal(await raw('/info'), 401);
  assert.equal(await raw('/info', { 'X-Session-Token': 'nope' }), 401);
  assert.equal(await raw('/info', { 'X-Session-Token': '9'.repeat(64) }), 401);
  assert.equal(await raw('/info', { 'X-Session-Token': TOKENS.sam }), 403);
  const r = await admin().get('/info');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.features.sort(), ['accounts', 'hub_users', 'link_request', 'move_back', 'reset_email']);
  assert.equal(r.body.name, 'Ghost-Gallery');
  assert.equal(r.body.service, 'ghost-gallery');
  s.state.hubDown = true;
  try { assert.equal(await raw('/info', { 'X-Session-Token': '7'.repeat(64) }), 503); } finally { s.state.hubDown = false; }
});

test("the admin page: an admin's own sign-in works; anyone else is told it's for admins", async () => {
  const eli = device(); await eli.post('/hub/session', { token: TOKENS.eli });
  assert.equal((await eli.get('/admin/v1/info')).status, 200);
  const sam = device(); await sam.post('/hub/session', { token: TOKENS.sam });
  const r = await sam.get('/admin/v1/info');
  assert.equal(r.status, 403); assert.equal(r.body.error, 'This page is for admins.');
  const { d } = await makeAccount(t, 'NotAnAdmin');
  assert.equal((await d.get('/admin/v1/info')).status, 403);
  assert.equal((await device().get('/admin/v1/info')).status, 401);
  // writes from the page are JSON only (a cross-site form can't send it)
  const f = await fetch(t.API + '/admin/v1/accounts', { method: 'POST', headers: { Cookie: eli.cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=x' });
  assert.equal(f.status, 415);
});

test('accounts: create (a password generated when none is given), list both kinds newest first, search, get', async () => {
  let r = await admin().post('/accounts', { username: 'Made-By-Admin', email: 'mba@example.com' });
  assert.equal(r.status, 201);
  assert.equal(r.body.account.kind, 'service');
  assert.equal(r.body.account.email, 'mba@example.com', 'an admin\'s address is kept straight away');
  assert.equal(r.body.generated_password.length, 16);
  assert.equal((await device().post('/login', { username: 'made-by-admin', password: r.body.generated_password })).status, 200);
  assert.equal((await admin().post('/accounts', { username: 'eli' })).status, 409, 'a Ghost-Hub username');
  assert.equal((await admin().post('/accounts', { username: 'made-by-admin' })).status, 409, 'taken');
  assert.equal((await admin().post('/accounts', { username: 'Other', email: 'mba@example.com' })).status, 409, 'address taken');
  await device().post('/hub/session', { token: TOKENS.sam });
  r = await admin().get('/accounts');
  assert.equal(r.status, 200);
  assert.ok(r.body.accounts.some((a) => a.kind === 'hub' && a.username === 'sam'));
  assert.ok(r.body.accounts.some((a) => a.kind === 'service'));
  const ids = r.body.accounts.map((a) => Number(a.id));
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a), 'newest first');
  assert.equal(typeof r.body.accounts[0].id, 'string');
  assert.equal(typeof r.body.accounts[0].summary, 'string');
  r = await admin().get('/accounts?q=MBA%40');
  assert.deepEqual(r.body.accounts.map((a) => a.username), ['Made-By-Admin'], 'search by part of an address, any case');
  r = await admin().get('/accounts?q=%25');
  assert.equal(r.body.accounts.length, 0, '% is matched literally');
  r = await admin().get('/accounts?per_page=1&page=2');
  assert.equal(r.body.accounts.length, 1); assert.equal(r.body.page, 2); assert.ok(r.body.total >= 2);
  const one = r.body.accounts[0];
  assert.equal((await admin().get('/accounts/' + one.id)).body.account.id, one.id);
  assert.equal((await admin().get('/accounts/999999')).status, 404);
});

test('edit, password, ban: a Ghost-Gallery account changes; a Ghost-Hub row is managed in Ghost-Admin (409)', async () => {
  const { d, password } = await makeAccount(t, 'Wren');
  const id = (await sql("SELECT id FROM ghost_gallery.accounts WHERE name_key = 'wren'"))[0].id;
  let r = await admin().post('/accounts/' + id, { username: 'Wren2', email: 'wren@example.com' });
  assert.equal(r.status, 200); assert.equal(r.body.account.username, 'Wren2'); assert.equal(r.body.account.email, 'wren@example.com');
  assert.equal((await admin().post('/accounts/' + id, { username: 'eli' })).status, 409);
  assert.equal((await device().post('/login', { username: 'wren2', password })).status, 200);
  r = await admin().post(`/accounts/${id}/password`, {});
  assert.equal(r.status, 200); assert.equal(r.body.generated_password.length, 16);
  const told = await d.get('/account');
  assert.equal(told.status, 401, 'its devices are signed out…'); assert.equal(told.body.account, 'password', '…and told why');
  assert.equal((await d.get('/account')).body.account, null);
  r = await admin().post(`/accounts/${id}/password`, { password: 'set-by-admin-1' });
  assert.equal(r.body.generated_password, undefined);
  const before = device();
  assert.equal((await before.post('/login', { username: 'wren2', password: 'set-by-admin-1' })).status, 200);
  r = await admin().post(`/accounts/${id}/ban`, { banned: true, reason: 'testing' });
  assert.equal(r.body.account.status, 'banned'); assert.equal(r.body.account.ban_reason, 'testing');
  assert.match(r.body.account.summary, /0 devices logged in/, 'ended sign-ins are not counted');
  r = await admin().post(`/accounts/${id}/ban`, { banned: false });
  assert.equal(r.body.account.status, 'active');
  const after = await before.get('/account');
  assert.equal(after.status, 401, 'a device logged out by the ban stays logged out after the unban');
  assert.equal(after.body.account, 'closed'); assert.equal(after.body.error, 'This browser was logged out. Log in again.', 'and isn\'t told it is banned');
  assert.equal((await device().post('/login', { username: 'wren2', password: 'set-by-admin-1' })).status, 200, 'unbanned works again');
  const hub = (await sql('SELECT id FROM ghost_gallery.accounts WHERE hub_user_id IS NOT NULL LIMIT 1'))[0].id;
  for (const [p, b] of [['', { username: 'x-y-z' }], ['/password', {}], ['/reset-email', {}], ['/delete', { confirm: 'sam' }]]) {
    const x = await admin().post(`/accounts/${hub}${p}`, b);
    assert.equal(x.status, 409, 'hub row ' + p); assert.equal(x.body.error, 'This is a Ghost-Hub account: manage it on the Users page.');
  }
  // a ban on a Ghost-Hub row blocks that account in the gallery only
  const samRow = (await sql('SELECT id FROM ghost_gallery.accounts WHERE hub_user_id = ?', [s.users.sam]))[0].id;
  await admin().post(`/accounts/${samRow}/ban`, { banned: true });
  assert.equal((await device().post('/login', { username: 'sam', password: PASSWORDS.sam })).status, 403);
  await admin().post(`/accounts/${samRow}/ban`, { banned: false });
});

test('delete (a Ghost-Gallery account) and Delete data (a Ghost-Hub row) need their confirmations exactly', async () => {
  await makeAccount(t, 'Xan');
  const id = (await sql("SELECT id FROM ghost_gallery.accounts WHERE name_key = 'xan'"))[0].id;
  assert.equal((await admin().post(`/accounts/${id}/delete`, { confirm: 'xan' })).status, 400, 'exactly, case and all');
  let r = await admin().post(`/accounts/${id}/delete`, { confirm: 'Xan' });
  assert.equal(r.status, 200); assert.equal(r.body.deleted.account, 1);
  assert.equal((await admin().get('/accounts/' + id)).status, 404);
  assert.equal((await admin().post(`/accounts/${id}/unlink`, { confirm_irreversible: true })).status, 404);
  const hid = await s.hub.addUser('data.hub', 'hub-pw-data');
  const hd = device(); await hd.post('/login', { username: 'data.hub', password: 'hub-pw-data' });
  await hd.req('PUT', '/settings', { settings: { theme: 'dark' } });
  const row = (await sql('SELECT id FROM ghost_gallery.accounts WHERE hub_user_id = ?', [hid]))[0].id;
  assert.equal((await admin().post(`/accounts/${row}/unlink`, {})).status, 400);
  r = await admin().post(`/accounts/${row}/unlink`, { confirm_irreversible: true });
  assert.equal(r.status, 200); assert.equal(r.body.deleted.settings, 1);
  assert.equal((await hd.get('/account')).body.account, null);
  const back = await device().post('/login', { username: 'data.hub', password: 'hub-pw-data' });
  assert.equal(back.status, 200, 'the Ghost-Hub account is untouched'); assert.equal(back.body.account.fresh, true);
  const svc = (await sql('SELECT id FROM ghost_gallery.accounts WHERE hub_user_id IS NULL LIMIT 1'))[0].id;
  assert.equal((await admin().post(`/accounts/${svc}/unlink`, { confirm_irreversible: true })).status, 409, 'not for a Ghost-Gallery row');
});

test('hub-users: this Ghost-Hub person\'s row here, or null; linking directly is always 403', async () => {
  await device().post('/hub/session', { token: TOKENS.eli });
  let r = await admin().get('/hub-users/' + s.users.eli);
  assert.equal(r.body.account.kind, 'hub'); assert.equal(r.body.account.username, 'eli');
  r = await admin().get('/hub-users/' + s.users.kim);
  assert.equal(r.body.account, null);
  r = await admin().post('/accounts/1/link', { hub_user_id: s.users.eli });
  assert.equal(r.status, 403); assert.equal(r.body.error, "Linking needs the person's own yes. Send them a link request instead.");
});

test('each admin action is one log line, with no password or token in it', async () => {
  const log = s.apiLog.join('');
  assert.match(log, /admin eli: created account \d+/);
  assert.ok(!log.includes('set-by-admin-1'));
  assert.ok(!log.includes(TOKENS.eli));
});

test('old sign-ins are forgotten: unused for a year, or ended 30 days ago', async () => {
  const { d } = await makeAccount(t, 'Sweepy');
  const id = (await sql("SELECT id FROM ghost_gallery.accounts WHERE name_key = 'sweepy'"))[0].id;
  const extra = async (label, daysAgo, ended) => {
    const hash = createHash('sha256').update(label).digest('hex');
    const at = new Date(Date.now() - daysAgo * 86400e3);
    await sql('INSERT INTO ghost_gallery.sign_ins (token_hash, account_id, created_at, last_used, ended) VALUES (?,?,?,?,?)', [hash, id, at, at, ended]);
    return hash;
  };
  const old = await extra('old', 366, null), endedOld = await extra('ended-old', 31, 'password'), endedNew = await extra('ended-new', 2, 'password');
  await new Promise((r) => setTimeout(r, 1500));            // the API forgets old sign-ins every SIGNIN_SWEEP_MS (500 ms in tests)
  const left = (await sql('SELECT token_hash FROM ghost_gallery.sign_ins WHERE account_id = ?', [id])).map((r) => r.token_hash);
  assert.ok(!left.includes(old) && !left.includes(endedOld), 'the old ones are gone');
  assert.ok(left.includes(endedNew), 'a recent ended one waits to be told');
  assert.equal((await d.get('/account')).body.account.username, 'Sweepy', 'the live sign-in stays');
});
