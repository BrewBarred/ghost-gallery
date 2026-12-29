// Forgot password, the reset link, and email addresses on Ghost-Gallery accounts, through a mock Ghost-Mailer. Stand-ins only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeAccount, TOKENS } from './helpers.mjs';

const t = await setup(8841);
const { s, device, admin, sql } = t;
test.after(() => s.stop());
const SAME = 'If that account has an email address, a reset link is on its way. The link will expire after 1 hour.';
const mailer = s.mailer;
const rowOf = async (key) => (await sql('SELECT * FROM ghost_gallery.accounts WHERE name_key = ?', [key]))[0];
const forgotCalls = () => s.hub.state.calls.filter((c) => c.action === 'forgot_password');
async function confirmedEmail(name, email) {
  const { d, password } = await makeAccount(t, name, undefined, { email });
  const m = mailer.last(email);
  mailer.confirm(m.verification_id);
  const r = await device().post('/email/confirm', { verification: m.verification_id });
  assert.equal(r.status, 200, r.text);
  return { d, password };
}

test('health says email is on; sign-up with an address sends a 24-hour verify-email link to PUBLIC_URL/#email', async () => {
  assert.equal((await device().get('/health')).body.email, true);
  const { r } = await makeAccount(t, 'Ann', undefined, { email: 'ann@example.com' });
  assert.equal(r.body.emailSent, 'ann@example.com');
  assert.equal(r.body.account.emailPending, 'ann@example.com');
  const m = mailer.last('ann@example.com');
  assert.equal(m.template, 'verify-email');
  assert.equal(m.expires_in_hours, 24);
  assert.equal(m.redirect_url, `http://localhost:8841/gallery/#email`);
  assert.equal(m.data.app_name, 'Ghost-Gallery');
  assert.equal((await rowOf('ann')).email, null, 'not kept until the link is opened');
});

test('signing up never needs an address, and a bad one is refused before anything is made', async () => {
  assert.equal((await device().post('/accounts', { username: 'NoMail', password: 'long-enough-1' })).status, 201);
  assert.equal((await device().post('/accounts', { username: 'BadMail', password: 'long-enough-1', email: 'not-an-address' })).status, 422);
  assert.equal(await rowOf('badmail'), undefined);
});

test('confirming: only a pressed, newest link works; then the address is the account\'s', async () => {
  const { d, password } = await makeAccount(t, 'Ben', undefined, { email: 'ben@example.com' });
  const first = mailer.last('ben@example.com').verification_id;
  let r = await device().post('/email/confirm', { verification: first });
  assert.equal(r.status, 409, 'not pressed yet');
  // a newer link replaces it
  await d.post('/account/email', { email: 'ben2@example.com', password });
  const newer = mailer.last('ben2@example.com').verification_id;
  assert.equal(mailer.status(first), 'cancelled');
  mailer.confirm(first);
  r = await device().post('/email/confirm', { verification: first });
  assert.equal(r.status, 409, 'an old link');
  mailer.confirm(newer);
  r = await device().post('/email/confirm', { verification: newer });
  assert.equal(r.status, 200, r.text);
  assert.equal((await rowOf('ben')).email, 'ben2@example.com');
  assert.equal((await device().post('/email/confirm', { verification: newer })).status, 409, 'it works once');
  assert.equal((await d.get('/account')).body.account.email, 'ben2@example.com');
});

test('an address another account has: a note goes to it instead, and the answer is the same', async () => {
  await confirmedEmail('Cal', 'cal@example.com');
  const { d, password } = await makeAccount(t, 'Cal2');
  const r = await d.post('/account/email', { email: 'cal@example.com', password });
  assert.equal(r.status, 200);
  assert.equal(r.body.message, "Check cal@example.com for a link to confirm it's yours. The link will expire after 24 hours.");
  const note = mailer.last('cal@example.com');
  assert.match(note.subject, /already on a Ghost-Gallery account/);
  assert.equal(note.verification_id, null, 'a note, not a link');
  assert.equal((await rowOf('cal2')).email_pending, null);
});

test('adding or taking off an address needs the password; a Ghost-Hub account has none here', async () => {
  const { d, password } = await confirmedEmail('Dee', 'dee@example.com');
  assert.equal((await d.post('/account/email', { email: 'dee2@example.com', password: 'wrong-wrong-1' })).status, 401);
  const r = await d.post('/account/email', { email: '', password });
  assert.equal(r.status, 200);
  assert.equal((await rowOf('dee')).email, null);
  const h = device(); await h.post('/hub/session', { token: TOKENS.sam });
  const hr = await h.post('/account/email', { email: 'sam@example.com', password: 'x' });
  assert.equal(hr.status, 409); assert.match(hr.body.error, /changed in Ghost-Hub/);
});

test('forgot password: the same answer for everyone; the login always goes on to the hub with the visitor\'s address', async () => {
  await confirmedEmail('Eve', 'eve@example.com');
  await makeAccount(t, 'EveNoMail');
  const d = device('192.0.2.10');
  for (const login of ['eve', 'EVE', 'eve@example.com', 'EVE@EXAMPLE.COM', 'evenomail']) {
    const before = forgotCalls().length;
    const r = await device('192.0.2.' + (20 + login.length)).post('/forgot-password', { login });
    assert.equal(r.status, 200, login);
    assert.equal(r.body.message, SAME, login);
    assert.equal(forgotCalls().length, before + 1, login + ': passed on to the hub');
  }
  const r = await d.post('/forgot-password', { login: 'sam' });
  assert.equal(r.body.message, SAME, 'a Ghost-Hub account');
  assert.equal(forgotCalls().at(-1).login, 'sam');
  assert.equal(forgotCalls().at(-1).xff, '192.0.2.10');
  assert.equal((await d.post('/forgot-password', { login: 'nobody-at-all' })).body.message, SAME, 'nobody');
  assert.equal((await d.post('/forgot-password', { login: '' })).status, 400);
});

test('forgot password: a one-hour link to PUBLIC_URL/reset with the account and a fingerprint; the one before is cancelled', async () => {
  await confirmedEmail('Fay', 'fay@example.com');
  await device('192.0.2.40').post('/forgot-password', { login: 'fay' });
  const first = mailer.last('fay@example.com');
  assert.equal(first.template, 'password-reset');
  assert.equal(first.expires_in_hours, 1);
  assert.equal(first.redirect_url, 'http://localhost:8841/gallery/reset');
  assert.equal(first.metadata.account, String((await rowOf('fay')).id));
  assert.match(first.metadata.sig, /^[0-9a-f]{16}$/);
  await device('192.0.2.41').post('/forgot-password', { login: 'fay@example.com' });
  assert.equal(mailer.status(first.verification_id), 'cancelled');
});

test('forgot password limits: 3 an hour per account (same answer), 5 asks an hour per address, the hub\'s 429 passed on', async () => {
  await confirmedEmail('Gus', 'gus@example.com');
  const sentBefore = mailer.state.sent.filter((m) => m.to.email === 'gus@example.com' && m.template === 'password-reset').length;
  for (let i = 0; i < 5; i++) assert.equal((await device('192.0.2.' + (60 + i)).post('/forgot-password', { login: 'gus' })).body.message, SAME);
  assert.equal(mailer.state.sent.filter((m) => m.to.email === 'gus@example.com' && m.template === 'password-reset').length - sentBefore, 3, '3 an hour per account');
  const d = device('192.0.2.99');
  for (let i = 0; i < 5; i++) assert.equal((await d.post('/forgot-password', { login: 'x' + i })).status, 200);
  const r = await d.post('/forgot-password', { login: 'x9' });
  assert.equal(r.status, 429); assert.equal(r.body.error, 'Too many reset requests. Try again in an hour.');
  // the hub's own limit (5 an hour per address, counted by the mock) comes back as the same 429
  s.hub.state.forgot.set('192.0.2.98', 5);
  const h = await device('192.0.2.98').post('/forgot-password', { login: 'someone' });
  assert.equal(h.status, 429);
});

test('forgot password: the hub or Ghost-Mailer not answering → 503', async () => {
  await confirmedEmail('Hal', 'hal@example.com');
  s.hub.state.down = true;
  try { assert.equal((await device('192.0.2.120').post('/forgot-password', { login: 'nobody' })).status, 503); }
  finally { s.hub.state.down = false; }
  mailer.state.mode = 'down';
  try {
    const r = await device('192.0.2.121').post('/forgot-password', { login: 'hal' });
    assert.equal(r.status, 503); assert.equal(r.body.error, 'Password resets are not available right now. Try again later.');
  } finally { mailer.state.mode = 'ok'; }
});

test('a reset link: checks first, then uses it once; a good one sets the password and signs every device out', async () => {
  const { d, password } = await confirmedEmail('Ida', 'ida@example.com');
  await device('192.0.2.130').post('/forgot-password', { login: 'ida' });
  const vt = mailer.last('ida@example.com').verification_id;
  const reset = (pw, v = vt) => device().post('/reset-password', { verification: v, password: pw });
  assert.equal((await reset('new-ida-password')).status, 409, 'not pressed yet');
  mailer.confirm(vt);
  assert.equal((await reset('short')).status, 422, 'too short');
  assert.equal((await reset('x'.repeat(73))).status, 422, 'too long');
  assert.equal(mailer.status(vt), 'confirmed', 'neither used it up');
  assert.equal((await reset('new-ida-password', 'not-a-link')).status, 400);
  const r = await reset('new-ida-password');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.username, 'Ida');
  assert.equal(mailer.status(vt), 'consumed');
  const told = await d.get('/account');
  assert.equal(told.status, 401, 'signed out everywhere…'); assert.equal(told.body.account, 'password', '…and told why');
  assert.equal((await d.get('/account')).body.account, null);
  assert.equal((await device().post('/login', { username: 'ida', password })).status, 401);
  assert.equal((await device().post('/login', { username: 'ida', password: 'new-ida-password' })).status, 200);
  assert.equal((await reset('another-password')).status, 409, 'used');
});

test('a reset link sent before the password changed, or for an address the account no longer has, is refused', async () => {
  const { d, password } = await confirmedEmail('Jo', 'jo@example.com');
  await device('192.0.2.140').post('/forgot-password', { login: 'jo' });
  const vt1 = mailer.last('jo@example.com').verification_id; mailer.confirm(vt1);
  await d.post('/account/password', { current: password, password: 'changed-password-1' });
  assert.equal((await device().post('/reset-password', { verification: vt1, password: 'whatever-pass-1' })).status, 409, 'the password changed since');
  await device('192.0.2.141').post('/forgot-password', { login: 'jo' });
  const vt2 = mailer.last('jo@example.com').verification_id; mailer.confirm(vt2);
  await d.post('/account/email', { email: '', password: 'changed-password-1' });
  assert.equal((await device().post('/reset-password', { verification: vt2, password: 'whatever-pass-1' })).status, 409, 'the address went');
  await device('192.0.2.142').post('/forgot-password', { login: 'jo' });
  const vt3 = mailer.last('jo@example.com').verification_id;
  mailer.expire(vt3);
  assert.equal((await device().post('/reset-password', { verification: vt3, password: 'whatever-pass-1' })).status, 409, 'expired');
});

test('the admin API\'s reset-email sends the same one-hour link; masked in the answer', async () => {
  await confirmedEmail('Kai', 'kai@example.com');
  const id = (await rowOf('kai')).id;
  const r = await admin().post(`/accounts/${id}/reset-email`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.sent_to, 'k***@example.com');
  assert.equal(mailer.last('kai@example.com').template, 'password-reset');
  const { r: noMail } = await makeAccount(t, 'KaiNoMail');
  const nid = (await rowOf('kainomail')).id;
  assert.equal((await admin().post(`/accounts/${nid}/reset-email`, {})).status, 409);
  assert.ok(noMail);
});

test('linking drops a Ghost-Gallery account\'s address', async () => {
  const { d } = await confirmedEmail('Lou', 'lou@example.com');
  const hid = await s.hub.addUser('lou.hub', 'hub-pw-lou');
  assert.equal((await d.post('/account/link', { username: 'lou.hub', password: 'hub-pw-lou' })).status, 200);
  const row = (await sql('SELECT email FROM ghost_gallery.accounts WHERE hub_user_id = ?', [hid]))[0];
  assert.equal(row.email, null);
  assert.equal((await d.get('/account')).body.account.email, null);
});
