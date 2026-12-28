'use strict';
// Email through Ghost-Mailer, from the server only: password resets and email addresses for Ghost-Gallery accounts.
// Ghost-Hub accounts are the hub's: "Forgot password" passes the same login on to the hub, which emails its own one-hour link.
// The key file is read on every call; missing or empty means email is off (the page then offers no email boxes).
const crypto = require('node:crypto');
const fs = require('node:fs');
const C = require('./config');
const db = require('./db');
const hub = require('./hub');
const L = require('./limits');
const A = require('./accounts');
const { HttpError } = require('./errors');

const SAME_FORGOT = 'If that account has an email address, a reset link is on its way. The link will expire after 1 hour.';
const MSG = {
  off: "Email isn't switched on for this server yet.",
  resetsDown: 'Password resets are not available right now. Try again later.',
  tooManyForgot: 'Too many reset requests. Try again in an hour.',
  typeLogin: 'Type your username or email address.',
  badLink: 'That reset link is not valid. Ask for a new one.',
  usedLink: 'That reset link has expired or was already used. Ask for a new one.',
  hubEmail: "A Ghost-Hub account's email address is changed in Ghost-Hub.",
  badEmail: "That doesn't look like an email address.",
  tooManyEmail: 'Too many email changes. Try again in an hour.',
  mailerDown: "Couldn't send email just now. Try again later.",
  mailerBusy: 'Too many emails are going out just now. Try again later.',
};
const VT_RE = /^vt_[A-Za-z0-9_-]{6,100}$/;
const EMAIL_RE = /^[^\s@<>]{1,64}@[^\s@<>]+\.[^\s@<>]{2,}$/;

class MailerDown extends Error {}
class MailerOff extends Error {}

function key() { try { return C.MAILER_KEY_FILE ? fs.readFileSync(C.MAILER_KEY_FILE, 'utf8').trim() : ''; } catch (e) { return ''; } }
const emailOn = () => !!key();

/** → {status, body}; no body = GET. Throws MailerOff without a key, MailerDown with no answer. */
async function mailer(path, body) {
  const k = key();
  if (!k) throw new MailerOff('email is off');
  let res;
  try {
    res = await fetch(`${C.MAILER_URL}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(10000), redirect: 'manual',
      headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) { throw new MailerDown('no answer'); }
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
async function lookAt(vt) {
  const r = await mailer('/verifications/' + encodeURIComponent(vt));
  if (r.status === 404) return null;
  if (r.status !== 200 || !r.body || !r.body.verification) throw new MailerDown('verification answered ' + r.status);
  return r.body.verification;
}
const cancel = async (vt) => { if (!vt) return; try { await mailer('/verifications/' + encodeURIComponent(vt) + '/cancel', {}); } catch (e) { /* it expires anyway */ } };
const mask = (email) => { const [u, d] = String(email).split('@'); return (u ? u[0] : '') + '***@' + (d || ''); };

/** Send a template; → vt id. Throws MailerOff / MailerDown / HttpError(429) when Ghost-Mailer says it's over a limit. */
async function sendTemplate(template, to, { redirect, hours, metadata }) {
  const r = await mailer('/send', { template, to: { email: to.email, name: to.name }, data: { app_name: C.NAME }, redirect_url: redirect, expires_in_hours: hours, metadata });
  if (r.status === 429) throw new HttpError(429, MSG.mailerBusy);
  if (r.status !== 202 && r.status !== 200) throw new MailerDown('send answered ' + r.status);
  if (!r.body || !VT_RE.test(String(r.body.verification_id || ''))) throw new MailerDown('send gave no link id');
  return r.body.verification_id;
}

/** The one-hour reset link for a Ghost-Gallery account with an address (Forgot password, and the admin API's reset-email). */
async function sendReset(a) {
  const vt = await sendTemplate('password-reset', { email: a.email, name: a.name }, { redirect: C.PUBLIC_URL + '/reset', hours: 1, metadata: { account: String(a.id), sig: A.passSig(a.pass_hash) } });
  const before = a.reset_vt;
  await db.q('UPDATE accounts SET reset_vt = ? WHERE id = ?', [vt, a.id]);
  await cancel(before);                                       // only the newest link works
  return vt;
}

// --- POST /api/forgot-password {login}: the same answer for everyone -----------------------------------------------------------------
async function forgotPassword(req, body) {
  const login = typeof body.login === 'string' ? body.login.trim() : '';
  if (!login || login.length > 254) throw new HttpError(400, MSG.typeLogin);
  if (L.limits.forgotIp.hit(req.visitorIp) > C.FORGOT_PER_IP) throw new HttpError(429, MSG.tooManyForgot);   // every ask counts
  let mailerProblem = null;
  // 1. a Ghost-Gallery account whose username or email address is the login (any case): exactly one match, or nothing is sent
  const rows = await db.q('SELECT * FROM accounts WHERE hub_user_id IS NULL AND (name_key = ? OR email = ?) LIMIT 2', [login.toLowerCase(), login]);
  if (rows.length === 1 && rows[0].email && !rows[0].banned_at && emailOn()) {
    const a = rows[0];
    if (L.limits.resetAccount.hit('a' + a.id) <= C.RESETS_PER_ACCOUNT) {
      try { await sendReset(a); console.log(`reset link sent for account ${a.id}`); }
      catch (e) { if (e instanceof MailerDown) mailerProblem = 'down'; else if (!(e instanceof HttpError && e.code === 429)) throw e; }
    }
  }
  // 2. always pass the same login on to the hub, with the visitor's address
  let hubAnswer;
  try { hubAnswer = await hub.forgotPassword(login, req); } catch (e) { if (e instanceof hub.HubDown) hubAnswer = 'down'; else throw e; }
  if (hubAnswer === 'limited') throw new HttpError(429, MSG.tooManyForgot);
  if (hubAnswer === 'down' || mailerProblem) throw new HttpError(503, MSG.resetsDown);
  return { status: 200, body: { ok: true, message: SAME_FORGOT } };
}

// --- POST /api/reset-password {verification, password} ------------------------------------------------------------------------------
async function resetPassword(req, body) {
  const vt = String(body.verification ?? '');
  if (!VT_RE.test(vt)) throw new HttpError(400, MSG.badLink);
  A.checkNewPassword(body.password);                          // neither check uses the link up
  let v;
  try { v = await lookAt(vt); } catch (e) { if (e instanceof MailerOff || e instanceof MailerDown) throw new HttpError(503, MSG.resetsDown); throw e; }
  const id = v && v.metadata && /^\d+$/.test(String(v.metadata.account)) ? v.metadata.account : null;
  const a = id ? await A.accountById(id) : null;
  if (!v || v.purpose !== 'password_reset' || v.status !== 'confirmed' || !a || a.hub_user_id != null || a.reset_vt !== vt
      || !a.email || String(v.email).toLowerCase() !== String(a.email).toLowerCase() || v.metadata.sig !== A.passSig(a.pass_hash)) {
    throw new HttpError(409, MSG.usedLink);
  }
  let r;
  try { r = await mailer('/verifications/' + encodeURIComponent(vt) + '/consume', {}); } catch (e) { throw new HttpError(503, MSG.resetsDown); }
  if (r.status === 409 || r.status === 404) throw new HttpError(409, MSG.usedLink);
  if (r.status !== 200) throw new HttpError(503, MSG.resetsDown);
  await db.q('UPDATE accounts SET pass_hash = ?, reset_vt = NULL WHERE id = ?', [await A.hashPassword(body.password), a.id]);
  await A.endSignIns(a.id, 'password');                             // logged out everywhere, and told why
  console.log(`password reset for account ${a.id}`);
  return { status: 200, body: { ok: true, username: a.name } };
}

// --- email addresses on Ghost-Gallery accounts ----------------------------------------------------------------------------------------
function checkEmailShape(email) {
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(422, MSG.badEmail);
}
/** Start confirming an address: a verify-email link to it (or, if another account has it, a note instead and the same answer). */
async function startEmail(a, email) {
  if (L.limits.emailAccount.hit('a' + a.id) > C.EMAIL_PER_ACCOUNT) throw new HttpError(429, MSG.tooManyEmail);
  const message = `Check ${email} for a link to confirm it's yours. The link will expire after 24 hours.`;
  const other = (await db.q('SELECT id FROM accounts WHERE email = ? AND id <> ?', [email, a.id]))[0];
  if (other) {
    const r = await mailer('/send', { to: { email, name: email }, subject: `Your email address is already on a ${C.NAME} account`,
      message: `Someone asked to add this email address to the ${C.NAME} account **${a.name}**, but it's already on another ${C.NAME} account, so nothing was changed.\n\nIf that was you and you've forgotten which account it's on, use "Forgot password?" on the ${C.NAME} Log in page.` });
    if (r.status === 429) throw new HttpError(429, MSG.mailerBusy);
    if (r.status !== 202 && r.status !== 200) throw new MailerDown('send answered ' + r.status);
    return { message, emailPending: a.email_pending || null };
  }
  const vt = await sendTemplate('verify-email', { email, name: a.name }, { redirect: C.PUBLIC_URL + '/#email', hours: 24, metadata: { account: String(a.id), sig: A.passSig(a.pass_hash) } });
  const before = a.email_vt;
  await db.q('UPDATE accounts SET email_pending = ?, email_vt = ? WHERE id = ?', [email, vt, a.id]);
  if (before && before !== vt) await cancel(before);
  return { message, emailPending: email };
}

async function emailAtSignUp(req, a, email) {
  if (!emailOn()) return { emailError: MSG.off };
  try { await startEmail(a, email); return { emailSent: email }; }
  catch (e) {
    if (e instanceof MailerDown || e instanceof MailerOff) return { emailError: MSG.mailerDown };
    if (e instanceof HttpError) return { emailError: e.message };
    throw e;
  }
}

/** POST /api/account/email {email, password}: add, change or ("") take off a Ghost-Gallery account's address. */
async function setEmail(req, s, body) {
  const a = s.account;
  if (a.hub_user_id != null) throw new HttpError(409, MSG.hubEmail);
  const email = String(body.email ?? '').trim();
  if (email) checkEmailShape(email);
  await A.checkOwnPassword(req, a, body.password);
  if (!email) {
    const had = a.email;
    await db.q('UPDATE accounts SET email = NULL, email_pending = NULL, email_vt = NULL WHERE id = ?', [a.id]);
    await cancel(a.email_vt);
    const notice = had ? await module.exports.hooks.emailChanged(a, null, null) : null;
    return { status: 200, body: { ok: true, email: null, emailPending: null, notice } };
  }
  if (!emailOn()) throw new HttpError(503, MSG.off);
  try {
    const r = await startEmail(a, email);
    return { status: 200, body: { ok: true, email: a.email || null, emailPending: r.emailPending, message: r.message } };
  } catch (e) { if (e instanceof MailerDown || e instanceof MailerOff) throw new HttpError(503, MSG.mailerDown); throw e; }
}

/** POST /api/email/confirm {verification}: the emailed link came back (logged in or not). Look first, then consume. */
async function confirmEmail(req, body) {
  const vt = String(body.verification ?? '');
  const fail = (why) => new HttpError(409, "That link didn't work: " + why);
  if (!VT_RE.test(vt)) throw fail('it isn’t a link we sent.');
  let v;
  try { v = await lookAt(vt); } catch (e) { throw new HttpError(503, MSG.mailerDown); }
  if (!v || v.purpose !== 'verify_email') throw fail('it isn’t a link we sent.');
  if (v.status !== 'confirmed') throw fail(v.status === 'expired' ? 'it has expired. Add the address again in Settings.' : 'it was already used, or a newer one was sent.');
  const id = v.metadata && /^\d+$/.test(String(v.metadata.account)) ? v.metadata.account : null;
  const a = id ? await A.accountById(id) : null;
  if (!a || a.hub_user_id != null || a.email_vt !== vt || String(a.email_pending || '').toLowerCase() !== String(v.email || '').toLowerCase() || v.metadata.sig !== A.passSig(a.pass_hash)) {
    throw fail('a newer link was sent, or the account changed since.');
  }
  if ((await db.q('SELECT 1 FROM accounts WHERE email = ? AND id <> ?', [a.email_pending, a.id])).length) throw fail('that address is on another account now.');
  let r;
  try { r = await mailer('/verifications/' + encodeURIComponent(vt) + '/consume', {}); } catch (e) { throw new HttpError(503, MSG.mailerDown); }
  if (r.status !== 200) throw fail('it was already used.');
  const had = a.email;
  try { await db.q('UPDATE accounts SET email = email_pending, email_pending = NULL, email_vt = NULL WHERE id = ? AND email_vt = ?', [a.id, vt]); }
  catch (e) { if (e.code === 'ER_DUP_ENTRY') throw fail('that address is on another account now.'); throw e; }
  const notice = had ? await module.exports.hooks.emailChanged(a, a.email_pending, null) : null;
  console.log(`email confirmed for account ${a.id}`);
  return { status: 200, body: { ok: true, email: a.email_pending, username: a.name, notice } };
}

// hook into accounts: sign-up's optional address, and the email box's shape check
A.hooks.emailAtSignUp = emailAtSignUp;
A.hooks.checkEmailShape = checkEmailShape;

module.exports = { emailOn, mailer, sendReset, forgotPassword, resetPassword, setEmail, confirmEmail, startEmail, checkEmailShape, mask, cancel, MailerDown, MailerOff, MSG, SAME_FORGOT,
  hooks: { emailChanged: async () => null } };
