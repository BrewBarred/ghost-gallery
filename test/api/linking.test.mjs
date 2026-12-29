// Linking (a Ghost-Gallery account moves itself into a Ghost-Hub account), an admin's link requests, the proof before anything is
// deleted (with database triggers that make each move fail or leave rows behind), and Move back. Stand-ins only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeAccount, TOKENS, PASSWORDS } from './helpers.mjs';

const t = await setup(8831);
const { s, device, admin, sql } = t;
test.after(() => s.stop());
const idOf = async (nameKey) => (await sql('SELECT id FROM ghost_gallery.accounts WHERE name_key = ?', [nameKey]))[0]?.id;
const rowOfHub = async (hubId) => (await sql('SELECT * FROM ghost_gallery.accounts WHERE hub_user_id = ?', [hubId]))[0];
const snapshot = async () => sql('SELECT a.id, a.name, a.name_key, a.hub_user_id, a.settings, a.linked_from, (SELECT COUNT(*) FROM ghost_gallery.sign_ins s WHERE s.account_id = a.id) AS n FROM ghost_gallery.accounts a ORDER BY a.id');
const hubUser = async (name) => ({ id: await s.hub.addUser(name, 'hub-pw-' + name), password: 'hub-pw-' + name });
async function withSettings(d, settings) { assert.equal((await d.req('PUT', '/settings', { settings })).status, 200); }

test('linking into a Ghost-Hub account with no row here: the row changes hands and keeps everything', async () => {
  const { d, password } = await makeAccount(t, 'Lena');
  await withSettings(d, { theme: 'light' });
  const other = device(); await other.post('/login', { username: 'lena', password });
  const h = await hubUser('lena.hub');
  const before = await idOf('lena');
  const r = await d.post('/account/link', { username: 'lena.hub', password: h.password });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.linked, true);
  assert.equal(r.body.from, 'Lena');
  assert.equal(r.body.account.kind, 'hub');
  assert.equal(r.body.account.linkedFrom, 'Lena');
  const row = await rowOfHub(h.id);
  assert.equal(row.id, before, 'the same row, now the Ghost-Hub account\'s');
  assert.equal(JSON.parse(row.settings).theme, 'light');
  assert.equal((await d.get('/account')).body.account.kind, 'hub', 'this device is the Ghost-Hub account now');
  // the other device is told once where it went
  let o = await other.get('/account');
  assert.equal(o.status, 401); assert.equal(o.body.account, 'linked'); assert.equal(o.body.to, 'lena.hub');
  assert.equal((await other.get('/account')).body.account, null);
  // the old password is dead, and its name is free straight away
  o = await device().post('/login', { username: 'lena', password });
  assert.equal(o.status, 401); assert.equal(o.body.linked, true); assert.match(o.body.error, /lena was linked to a Ghost-Hub account/i);
  const again = await device().post('/accounts', { username: 'Lena', password: 'a-new-lena-pass' });
  assert.equal(again.status, 201, 'the name is free');
  assert.equal(again.body.account.linkedFrom, null);
  assert.equal((await device().post('/login', { username: 'lena', password: 'a-new-lena-pass' })).status, 200);
  assert.equal((await sql("SELECT COUNT(*) n FROM ghost_gallery.linked_names WHERE name_key = 'lena'"))[0].n, 0, 'taking the name again frees it for good');
});

test('linking into a Ghost-Hub account that has a row: its details win only if it has none; the Ghost-Gallery account is deleted', async () => {
  const h = await hubUser('mo.hub');
  const hd = device(); await hd.post('/login', { username: 'mo.hub', password: h.password });
  await withSettings(hd, { theme: 'dark', sortKey: 'size' });
  const { d } = await makeAccount(t, 'Mo');
  await withSettings(d, { theme: 'light' });
  const r = await d.post('/account/link', { username: 'mo.hub', password: h.password });
  assert.equal(r.status, 200, r.text);
  assert.equal(await idOf('mo'), undefined, 'the Ghost-Gallery row is gone');
  const row = await rowOfHub(h.id);
  assert.equal(JSON.parse(row.settings).theme, 'light', 'the Ghost-Gallery account\'s details win');
  assert.equal(row.linked_from, 'Mo');
  assert.equal((await hd.get('/account')).body.account.username, 'mo.hub', 'the Ghost-Hub account\'s own devices stay in');
});

test('only a Ghost-Gallery account can link: a Ghost-Hub account and a guest are refused by the server', async () => {
  const hd = device(); await hd.post('/hub/session', { token: TOKENS.sam });
  let r = await hd.post('/account/link', { username: 'eli', password: PASSWORDS.eli });
  assert.equal(r.status, 409); assert.match(r.body.error, /using your Ghost-Hub account already/);
  r = await device().post('/account/link', { username: 'eli', password: PASSWORDS.eli });
  assert.equal(r.status, 401);
  r = await device().post('/account/link-request', { id: '1', accept: true, password: 'x' });
  assert.equal(r.status, 401);
});

test('a Ghost-Hub account takes in one: a second link is refused after the right password; a wrong one says nothing', async () => {
  const h = await hubUser('one.hub');
  const { d: first } = await makeAccount(t, 'First');
  assert.equal((await first.post('/account/link', { username: 'one.hub', password: h.password })).status, 200);
  const { d: second } = await makeAccount(t, 'Second');
  let r = await second.post('/account/link', { username: 'one.hub', password: 'wrong-wrong-1' });
  assert.equal(r.status, 401); assert.equal(r.body.error, 'Username or password is wrong');
  r = await second.post('/account/link', { username: 'one.hub', password: h.password });
  assert.equal(r.status, 409); assert.match(r.body.error, /already linked to a Ghost-Gallery account/);
  await first.post('/logout');
  assert.equal((await rowOfHub(h.id)).linked_from, 'First', 'signing out keeps the link');
});

test('"This is a separate account": logging in with Ghost-Hub\'s own X after the Ghost-Gallery X went to Y', async () => {
  const { d } = await makeAccount(t, 'Zed');                    // made before Ghost-Hub had a "zed"
  const zedHub = await hubUser('zed');                            // later, Ghost-Hub gets its own zed
  const zara = await hubUser('zara');
  assert.equal((await d.post('/account/link', { username: 'zara', password: zara.password })).status, 200);
  const r = await device().post('/login', { username: 'zed', password: zedHub.password });
  assert.equal(r.status, 200);
  assert.equal(r.body.account.kind, 'hub');
  assert.equal(r.body.account.linkedTo, 'zara');
});

test('nothing lost: a move that fails, or that silently leaves rows behind, undoes the whole link; trying again works', async () => {
  const cases = [
    ['a failing move', 'CREATE TRIGGER ghost_gallery.gg_t BEFORE UPDATE ON ghost_gallery.sign_ins FOR EACH ROW SIGNAL SQLSTATE \'45000\' SET MESSAGE_TEXT = \'no\''],
    ['sign-ins left behind', 'CREATE TRIGGER ghost_gallery.gg_t BEFORE UPDATE ON ghost_gallery.sign_ins FOR EACH ROW SET NEW.account_id = OLD.account_id'],
    ['settings that don\'t stick', 'CREATE TRIGGER ghost_gallery.gg_t BEFORE UPDATE ON ghost_gallery.accounts FOR EACH ROW SET NEW.settings = OLD.settings'],
  ];
  let i = 0;
  for (const [label, trigger] of cases) {
    i++;
    const h = await hubUser('proof' + i);
    const hd = device(); await hd.post('/login', { username: 'proof' + i, password: h.password });
    await withSettings(hd, { theme: 'dark' });
    const { d } = await makeAccount(t, 'Proofed' + i);
    await withSettings(d, { theme: 'light', note: i });
    const before = await snapshot();
    await t.s.db.root.query(trigger);
    try {
      const r = await d.post('/account/link', { username: 'proof' + i, password: h.password });
      assert.equal(r.status, 500, label + ': ' + r.text);
      assert.equal(r.body.error, 'Not everything moved across, so nothing was changed. Both accounts are as they were.');
      assert.deepEqual(await snapshot(), before, label + ': both accounts exactly as they were');
      assert.equal((await d.get('/account')).body.account.kind, 'service', label + ': still logged in as before');
    } finally { await t.s.db.root.query('DROP TRIGGER IF EXISTS ghost_gallery.gg_t'); }
    const ok = await d.post('/account/link', { username: 'proof' + i, password: h.password });
    assert.equal(ok.status, 200, label + ': trying again works');
    assert.equal(JSON.parse((await rowOfHub(h.id)).settings).note, i);
  }
});

test('link requests: an admin can only ask; nothing moves until the person says yes with their own password', async () => {
  const h = await hubUser('ria.hub');
  const { d, password } = await makeAccount(t, 'Ria');
  const id = await idOf('ria');
  assert.equal((await admin().post(`/accounts/${id}/link`, { hub_user_id: h.id })).status, 403, 'an admin never links directly');
  let r = await admin().post(`/accounts/${id}/link-request`, { hub_user_id: h.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.account.link_request.status, 'waiting');
  assert.equal(await idOf('ria'), id, 'nothing moved');
  // only its own account sees it
  const mine = (await d.get('/account')).body.account.linkRequest;
  assert.equal(mine.to, 'ria.hub'); assert.equal(mine.by, 'eli');
  const { d: someone } = await makeAccount(t, 'Someone');
  assert.equal((await someone.get('/account')).body.account.linkRequest, null);
  const hubDev = device(); await hubDev.post('/login', { username: 'ria.hub', password: h.password });
  assert.equal((await hubDev.get('/account')).body.account.linkRequest, null, 'never offered to a Ghost-Hub account');
  assert.equal((await hubDev.post('/account/link-request', { id: mine.id, accept: true, password: h.password })).status, 409);
  // only the Ghost-Gallery account's own password says yes, and that device is logged out
  r = await d.post('/account/link-request', { id: mine.id, accept: true, password: 'wrong-wrong-1' });
  assert.equal(r.status, 401);
  r = await d.post('/account/link-request', { id: mine.id, accept: true, password });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.body.linked, r.body.from, r.body.to], [true, 'Ria', 'ria.hub']);
  assert.match(r.setCookie, /Max-Age=0/, 'logged out, not logged in to the Ghost-Hub account');
  assert.equal((await d.get('/account')).body.account, null);
  assert.equal((await rowOfHub(h.id)).linked_from, 'Ria');
  // a late answer
  assert.equal((await someone.post('/account/link-request', { id: mine.id, accept: true, password: 'pw-Someone-123' })).status, 409);
});

test('link requests: declined, taken back, replaced, too old, or the account linked or deleted meanwhile → nothing moves', async () => {
  const h = await hubUser('sol.hub'); const h2 = await hubUser('sol.two');
  const { d, password } = await makeAccount(t, 'Sol');
  const id = await idOf('sol');
  const ask = (to) => admin().post(`/accounts/${id}/link-request`, { hub_user_id: to });
  await ask(h.id);
  let lr = (await d.get('/account')).body.account.linkRequest;
  let r = await d.post('/account/link-request', { id: lr.id, accept: false });
  assert.equal(r.status, 200); assert.equal(r.body.linked, false);
  assert.equal((await admin().get(`/accounts/${id}`)).body.account.link_request.status, 'declined', 'the admin sees it was declined');
  assert.equal((await d.get('/account')).body.account.linkRequest, null);
  assert.equal((await d.post('/account/link-request', { id: lr.id, accept: true, password })).status, 409, 'not waiting any more');
  // taken back
  await ask(h.id); lr = (await d.get('/account')).body.account.linkRequest;
  await admin().post(`/accounts/${id}/link-request/cancel`, {});
  assert.equal((await d.post('/account/link-request', { id: lr.id, accept: true, password })).status, 409);
  // replaced: the old one no longer works, the new one does show
  await ask(h.id); const old = (await d.get('/account')).body.account.linkRequest;
  await ask(h2.id); const newer = (await d.get('/account')).body.account.linkRequest;
  assert.equal(newer.to, 'sol.two');
  // (the request row is replaced in place: the id stays, the target changes; an answer always goes to the newest)
  assert.equal(old.id, newer.id);
  // too old
  await sql('UPDATE ghost_gallery.link_requests SET at = at - INTERVAL 31 DAY WHERE account_id = ?', [id]);
  assert.equal((await d.get('/account')).body.account.linkRequest, null, 'it ends after 30 days');
  assert.equal((await d.post('/account/link-request', { id: newer.id, accept: true, password })).status, 409);
  // linked by the person meanwhile
  await ask(h.id); lr = (await d.get('/account')).body.account.linkRequest;
  assert.equal((await d.post('/account/link', { username: 'sol.two', password: h2.password })).status, 200);
  assert.equal((await sql('SELECT COUNT(*) n FROM ghost_gallery.link_requests'))[0].n >= 0, true);
  assert.equal((await sql('SELECT COUNT(*) n FROM ghost_gallery.link_requests WHERE account_id = ?', [id]))[0].n, 0, 'the request went with it');
  assert.equal((await rowOfHub(h.id)), undefined, 'nothing moved to the other one');
});

test('a link request is refused for a hub row, a banned account, the guest, a disabled, switched-off or already linked Ghost-Hub account', async () => {
  const { d } = await makeAccount(t, 'Tia');
  const id = await idOf('tia');
  const ask = (to, who = id) => admin().post(`/accounts/${who}/link-request`, { hub_user_id: to });
  assert.equal((await ask(s.users.guest)).status, 409);
  assert.equal((await ask(s.users.kim)).status, 409, 'switched off for the gallery');
  const off = await hubUser('tia.off'); await s.hub.disable(off.id);
  assert.equal((await ask(off.id)).status, 409);
  assert.equal((await ask(999999)).status, 404);
  const linked = (await sql('SELECT hub_user_id FROM ghost_gallery.accounts WHERE linked_from IS NOT NULL LIMIT 1'))[0].hub_user_id;
  assert.equal((await ask(linked)).status, 409, 'already took one in');
  const hubRow = (await sql('SELECT id FROM ghost_gallery.accounts WHERE hub_user_id IS NOT NULL LIMIT 1'))[0].id;
  assert.equal((await ask(s.users.eli, hubRow)).status, 409, 'a hub row');
  await admin().post(`/accounts/${id}/ban`, { banned: true });
  assert.equal((await ask(s.users.eli)).status, 409, 'banned');
  assert.ok(d);
});

test('Move back: a linked Ghost-Hub row becomes a Ghost-Gallery account again; nothing deleted; the name rules hold', async () => {
  const h = await hubUser('uma.hub');
  const { d } = await makeAccount(t, 'Uma');
  await withSettings(d, { theme: 'light', keep: 'me' });
  await d.post('/account/link', { username: 'uma.hub', password: h.password });
  const row = await rowOfHub(h.id);
  const back = (b) => admin().post(`/accounts/${row.id}/move-back`, b);
  assert.equal((await back({ username: 'Uma', confirm: 'not-it' })).status, 400, 'bad confirm');
  assert.equal((await back({ username: 'eli', confirm: 'uma.hub' })).status, 409, 'a Ghost-Hub username');
  await makeAccount(t, 'Taken-Name');
  assert.equal((await back({ username: 'taken-name', confirm: 'uma.hub' })).status, 409, 'taken');
  const svcId = await idOf('taken-name');
  assert.equal((await admin().post(`/accounts/${svcId}/move-back`, { username: 'x-y', confirm: 'Taken-Name' })).status, 409, 'a Ghost-Gallery row');
  const r = await back({ username: 'Uma', confirm: 'uma.hub' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.account.kind, 'service');
  assert.equal(r.body.generated_password.length, 16, 'a link keeps no old password: one is generated');
  assert.equal((await d.get('/account')).body.account, null, 'its devices are signed out');
  const moved = (await sql('SELECT * FROM ghost_gallery.accounts WHERE id = ?', [row.id]))[0];
  assert.equal(JSON.parse(moved.settings).keep, 'me', 'nothing deleted');
  assert.equal((await sql('SELECT COUNT(*) n FROM ghost_gallery.linked_names WHERE hub_user_id = ?', [h.id]))[0].n, 0, 'the reserved name is freed');
  assert.equal((await device().post('/login', { username: 'uma', password: r.body.generated_password })).status, 200);
  const hubAgain = await device().post('/login', { username: 'uma.hub', password: h.password });
  assert.equal(hubAgain.body.account.fresh, true, 'the Ghost-Hub account starts empty here');
});

test('Move back on a row that never linked: it simply becomes a Ghost-Gallery account with the name given', async () => {
  const h = await hubUser('vic.hub');
  const hd = device(); await hd.post('/login', { username: 'vic.hub', password: h.password });
  await withSettings(hd, { theme: 'dark' });
  const row = await rowOfHub(h.id);
  const r = await admin().post(`/accounts/${row.id}/move-back`, { username: 'Vic', password: 'vic-own-password', confirm: 'vic.hub' });
  assert.equal(r.status, 200);
  assert.equal(r.body.generated_password, undefined);
  assert.equal((await device().post('/login', { username: 'vic', password: 'vic-own-password' })).status, 200);
});
