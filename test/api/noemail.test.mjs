// Without a Ghost-Mailer key, email is off: no email boxes on the page, and nothing tries to send. Without the view, everything
// else still works (Ghost-Hub accounts are checked at log in only). Stand-ins only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeAccount, PASSWORDS } from './helpers.mjs';

const t = await setup(8851, { email: false, view: false });
const { s, device, admin } = t;
test.after(() => s.stop());

test('no key: health says email:false, reset_email is not a feature, adding an address is 503, forgot gives the same answer', async () => {
  assert.equal((await device().get('/health')).body.email, false);
  assert.ok(!(await admin().get('/info')).body.features.includes('reset_email'));
  const { d, password, r } = await makeAccount(t, 'Quiet', undefined, { email: 'quiet@example.com' });
  assert.equal(r.status, 201, 'the account is made either way');
  assert.match(r.body.emailError, /isn't switched on/);
  assert.equal((await d.post('/account/email', { email: 'quiet@example.com', password })).status, 503);
  const f = await device().post('/forgot-password', { login: 'quiet' });
  assert.equal(f.status, 200);
  assert.equal(s.mailer.state.sent.length, 0, 'nothing sent');
});

test('no view: Ghost-Hub accounts still log in (the hub is asked), and making an account still works', async () => {
  const r = await device().post('/login', { username: 'eli', password: PASSWORDS.eli });
  assert.equal(r.status, 200);
  assert.equal(r.body.account.kind, 'hub');
  assert.equal((await device().post('/login', { username: 'kim', password: PASSWORDS.kim })).status, 403, 'blocked people are checked at log in');
  assert.ok(s.apiLog.join('').includes("isn't there"), 'said once in the log');
  assert.equal((await device().post('/accounts', { username: 'Roo', password: 'long-enough-1' })).status, 201);
});
