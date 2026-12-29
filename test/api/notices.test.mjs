// Account notices: a changed or removed email address on a Ghost-Gallery account is listed for its person (for 90 days; the browser
// keeps count), never emailed to the old address, and goes along with a link (the proof counts it). An admin's link request goes to
// Ghost-Hub's bell for the Ghost-Hub account it's for, and leaves it when it's answered, taken back, replaced, too old, or the account
// goes; accepted, the line says so. No hub key: the request works all the same. Stand-ins only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setup, makeAccount } from './helpers.mjs';

const t = await setup(8851);
const { s, device, admin, sql } = t;
test.after(() => s.stop());
const mailer = s.mailer;
const notices = async (d) => (await d.get('/account')).body.account.notices;
const idOf = async (nameKey) => (await sql('SELECT id FROM ghost_gallery.accounts WHERE name_key = ?', [nameKey]))[0]?.id;
const hubUser = async (name) => ({ id: await s.hub.addUser(name, 'hub-pw-' + name), password: 'hub-pw-' + name });
const bell = (accountId) => [...s.hub.state.notices.values()].filter((n) => n.ref === 'link-' + accountId);
async function confirmLink(email) {
  const m = mailer.last(email);
  mailer.confirm(m.verification_id);
  const r = await device().post('/email/confirm', { verification: m.verification_id });
  assert.equal(r.status, 200, r.text);
  return r.body;
}

test('adding your first address yourself is no notice; changing it is, once confirmed, and the answer carries its id', async () => {
  const { d, password } = await makeAccount(t, 'Nell', undefined, { email: 'nell@example.com' });
  const first = await confirmLink('nell@example.com');
  assert.equal(first.notice, null, 'no notice for adding a first address');
  assert.deepEqual(await notices(d), []);
  const firstLink = mailer.last('nell@example.com').verification_id;
  assert.equal((await d.post('/account/email', { email: 'nell.new@example.com', password })).status, 200);
  assert.deepEqual(await notices(d), [], 'nothing changes until the new address is confirmed');
  const changed = await confirmLink('nell.new@example.com');
  assert.equal(typeof changed.notice, 'number', 'the answer carries the new notice\'s id');
  const list = await notices(d);
  assert.equal(list.length, 1);
  assert.deepEqual({ ...list[0], at: undefined }, { id: changed.notice, kind: 'email', account: 'Nell', email: 'n…@example.com', by: null, at: undefined });
  assert.ok(Date.now() - new Date(list[0].at).getTime() < 60e3, 'with when');
  assert.equal(mailer.last('nell@example.com').verification_id, firstLink, 'nothing was emailed to the old address');
});

test('removing it yourself is a notice; an admin adding, changing or removing it is one too, naming the admin', async () => {
  const { d, password } = await makeAccount(t, 'Otto', undefined, { email: 'otto@example.com' });
  await confirmLink('otto@example.com');
  const gone = await d.post('/account/email', { email: '', password });
  assert.equal(gone.status, 200, gone.text);
  assert.equal(typeof gone.body.notice, 'number');
  const id = await idOf('otto');
  assert.equal((await admin().post(`/accounts/${id}`, { email: 'otto.admin@example.com' })).status, 200);
  assert.equal((await admin().post(`/accounts/${id}`, { email: 'otto.again@example.com' })).status, 200);
  assert.equal((await admin().post(`/accounts/${id}`, { email: null })).status, 200);
  assert.equal((await admin().post(`/accounts/${id}`, { email: null })).status, 200, 'no change, no notice');
  const list = (await notices(d)).map((n) => [n.email, n.by]);
  assert.deepEqual(list, [[null, null], ['o…@example.com', 'eli'], ['o…@example.com', 'eli'], [null, 'eli']]);
});

test('notices are listed for 90 days', async () => {
  const { d } = await makeAccount(t, 'Pell');
  const id = await idOf('pell');
  const at = (days) => new Date(Date.now() - days * 86400e3);
  await sql("INSERT INTO ghost_gallery.notices (account_id, kind, account_name, email_masked, by_admin, at) VALUES (?, 'email', 'Pell', NULL, 'eli', ?), (?, 'email', 'Pell', 'p…@example.com', 'eli', ?)",
    [id, at(91), id, at(89)]);
  const list = await notices(d);
  assert.deepEqual(list.map((n) => n.email), ['p…@example.com'], 'the 91-day-old one is gone');
});

test('linking takes the notices along (both ways), and a notice left behind undoes the link', async () => {
  // no row for the Ghost-Hub account yet: the row changes hands, notices and all
  const a = await makeAccount(t, 'Quill', undefined, { email: 'quill@example.com' });
  await confirmLink('quill@example.com');
  await admin().post(`/accounts/${await idOf('quill')}`, { email: null });
  const h1 = await hubUser('quill.hub');
  const r1 = await a.d.post('/account/link', { username: 'quill.hub', password: h1.password });
  assert.equal(r1.status, 200, r1.text);
  assert.deepEqual(r1.body.account.notices.map((n) => [n.account, n.by]), [['Quill', 'eli']]);
  // a row for the Ghost-Hub account already: the notices move, and the proof checks them
  const b = await makeAccount(t, 'Rook', undefined, { email: 'rook@example.com' });
  await confirmLink('rook@example.com');
  await admin().post(`/accounts/${await idOf('rook')}`, { email: 'rook.two@example.com' });
  const h2 = await hubUser('rook.hub');
  const hd = device(); assert.equal((await hd.post('/login', { username: 'rook.hub', password: h2.password })).status, 200);
  assert.equal((await hd.req('PUT', '/settings', { settings: { theme: 'dark' } })).status, 200);
  await t.s.db.root.query('CREATE TRIGGER ghost_gallery.gg_n BEFORE UPDATE ON ghost_gallery.notices FOR EACH ROW SET NEW.account_id = OLD.account_id');
  try {
    const r = await b.d.post('/account/link', { username: 'rook.hub', password: h2.password });
    assert.equal(r.status, 500, r.text);
    assert.equal(r.body.error, 'Not everything moved across, so nothing was changed. Both accounts are as they were.');
    assert.equal((await b.d.get('/account')).body.account.username, 'Rook', 'still the Ghost-Gallery account');
  } finally { await t.s.db.root.query('DROP TRIGGER IF EXISTS ghost_gallery.gg_n'); }
  const r2 = await b.d.post('/account/link', { username: 'rook.hub', password: h2.password });
  assert.equal(r2.status, 200, r2.text);
  assert.deepEqual(r2.body.account.notices.map((n) => [n.account, n.email]), [['Rook', 'r…@example.com']]);
});

test('a link request goes to the bell of the Ghost-Hub account it is for, and leaves it when declined, taken back, replaced or too old', async () => {
  const h = await hubUser('sven');
  const { d } = await makeAccount(t, 'Tove');
  const id = await idOf('tove');
  const ask = async (hubName) => assert.equal((await admin().post(`/accounts/${id}/link-request`, { hub_username: hubName })).status, 200);
  await ask('sven');
  assert.deepEqual(bell(id).map((n) => [n.to, n.text]),
    [[h.id, 'An admin asked to link the Ghost-Gallery account Tove to your Ghost-Hub account. To answer, log in to Ghost-Gallery with that account.']]);
  const lr = (await d.get('/account')).body.account.linkRequest;
  assert.equal((await d.post('/account/link-request', { id: lr.id, accept: false })).status, 200);
  assert.deepEqual(bell(id), [], 'declined: gone from the bell');
  await ask('sven');
  assert.equal(bell(id).length, 1);
  assert.equal((await admin().post(`/accounts/${id}/link-request/cancel`, {})).status, 200);
  assert.deepEqual(bell(id), [], 'taken back: gone');
  const other = await hubUser('stig');
  await ask('sven');
  await ask('stig');
  assert.deepEqual(bell(id).map((n) => n.to), [other.id], 'replaced: only the new one');
  await sql('UPDATE ghost_gallery.link_requests SET at = ? WHERE account_id = ?', [new Date(Date.now() - 31 * 86400e3), id]);
  assert.equal((await d.get('/account')).body.account.linkRequest, null, 'too old');
  assert.deepEqual(bell(id), [], 'too old: gone');
});

test('the bell line goes when the account is deleted or links itself, and says so when the request is accepted', async () => {
  const h = await hubUser('ulla');
  const one = await makeAccount(t, 'Vale');
  const vale = await idOf('vale');
  await admin().post(`/accounts/${vale}/link-request`, { hub_username: 'ulla' });
  assert.equal((await admin().post(`/accounts/${vale}/delete`, { confirm: 'Vale' })).status, 200);
  assert.deepEqual(bell(vale), [], 'deleted: gone');
  assert.equal((await one.d.get('/account')).body.account, null, 'and its device is logged out');

  const two = await makeAccount(t, 'Wren');
  const wren = await idOf('wren');
  await admin().post(`/accounts/${wren}/link-request`, { hub_username: 'ulla' });
  const own = await hubUser('wren.own');
  assert.equal((await two.d.post('/account/link', { username: 'wren.own', password: own.password })).status, 200);
  assert.deepEqual(bell(wren), [], 'linked by its person: the request is gone, and so is its line');

  const three = await makeAccount(t, 'Xena', 'xena-password-1');
  const xena = await idOf('xena');
  await admin().post(`/accounts/${xena}/link-request`, { hub_username: 'ulla' });
  const lr = (await three.d.get('/account')).body.account.linkRequest;
  const r = await three.d.post('/account/link-request', { id: lr.id, accept: true, password: 'xena-password-1' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(bell(xena).map((n) => [n.to, n.text]),
    [[h.id, 'The Ghost-Gallery account Xena is linked to your Ghost-Hub account now, with everything it had.']]);
});

test('without a hub key, or with the hub not answering, link requests work all the same', async () => {
  const keyFile = s.secretsDir + '/hub';
  const key = fs.readFileSync(keyFile, 'utf8');
  await hubUser('yuri');
  const { d } = await makeAccount(t, 'Yara', 'yara-password-1');
  const id = await idOf('yara');
  fs.writeFileSync(keyFile, '');
  try {
    assert.equal((await admin().post(`/accounts/${id}/link-request`, { hub_username: 'yuri' })).status, 200);
    assert.deepEqual(bell(id), [], 'no key: nothing sent');
    assert.ok((await d.get('/account')).body.account.linkRequest, 'but the request is there');
  } finally { fs.writeFileSync(keyFile, key); }
  s.hub.state.down = true;
  try {
    assert.equal((await admin().post(`/accounts/${id}/link-request/cancel`, {})).status, 200, 'the hub down doesn\'t stop taking it back');
  } finally { s.hub.state.down = false; }
});
