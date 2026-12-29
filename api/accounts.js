'use strict';
// The account standard (docs/ACCOUNTS.md): two kinds of account, one Log in.
//  - A Ghost-Hub account works with no sign-up: its row here has hub_user_id and a name_key nobody can type ("\u0001hub:<id>").
//  - A Ghost-Gallery account lives only here: name_key = its name trimmed and lower-cased, bcrypt (cost 12).
// Each device gets its own lasting sign-in: 32 random bytes in the HttpOnly cookie, only their SHA-256 stored, valid a year unused.
// Ghost-Hub accounts are re-checked through the read-only view at least every 60 s (gone, disabled, switched off, new password).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const C = require('./config');
const db = require('./db');
const hub = require('./hub');
const L = require('./limits');
const { HttpError } = require('./errors');

const MSG = {
  wrong: 'Username or password is wrong',
  wrongOwn: 'That password is wrong.',
  guest: "The Ghost-Hub guest can't log in here. Log in with your own account, or make one.",
  hubDownLogin: "Couldn't check that password just now: Ghost-Hub isn't answering. Try again shortly.",
  hubDown: "Ghost-Hub isn't answering. Try again shortly.",
  banned: `This account has been banned from ${C.NAME}.`,
  blocked: `This account does not have access to ${C.NAME}.`,
  taken: 'That username is taken. Pick another.',
  linkedHint: (x) => `${x} was linked to a Ghost-Hub account. Log in with that account's username and password.`,
  closed: `This account can't be used here any more, so this browser was logged out.`,
  password: 'The password for this account was changed, so this browser was logged out. Log in with the new password.',
  loggedOut: 'This browser was logged out. Log in again.',
  linkedAway: (x, y) => `${x} was linked to the Ghost-Hub account ${y}, so this browser was logged out. Log in as ${y} with your Ghost-Hub password.`,
  hubOnlyPassword: "A Ghost-Hub account's password is changed in Ghost-Hub.",
  handoverEnded: 'That Ghost-Hub sign-in has ended. Log in again.',
};

const RESERVED = new Set(['ghost-guest']);
const DAY = 86400e3;
const now = () => new Date();
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const passSig = (hash) => crypto.createHash('sha256').update(String(hash)).digest('hex').slice(0, 16);   // a reset link's fingerprint
const hubKeyOf = (id) => '\u0001hub:' + id;
let DUMMY = null;                                                     // compared against when there's no such account: same timing
const dummy = () => DUMMY || (DUMMY = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 12));

// --- small checks --------------------------------------------------------------------------------------------------------------
function cleanName(raw) {
  const name = String(raw ?? '').trim();
  if (name.length < 2) throw new HttpError(422, 'Use at least 2 characters for your username.');
  if (name.length > 64) throw new HttpError(422, 'Use at most 64 characters for your username.');
  if (/[\u0000-\u001f\u007f<>]/.test(name)) throw new HttpError(422, "A username can't have < or > in it.");
  return { name, key: name.toLowerCase() };
}
function checkNewPassword(pw) {
  if (typeof pw !== 'string' || Buffer.byteLength(pw) < 8) throw new HttpError(422, 'Use at least 8 characters.');
  if (Buffer.byteLength(pw) > 72) throw new HttpError(422, 'Use at most 72 characters.');
}
const hashPassword = (pw) => bcrypt.hash(pw, 12);
const randomPassword = () => { const A = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (const b of crypto.randomBytes(16)) s += A[b % A.length]; return s; };
const unusableHash = () => bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 4);

// --- cookies ---------------------------------------------------------------------------------------------------------------------
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
function cookie(req, value, maxAge) {
  const secure = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  return `${C.COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}
const setCookie = (req, token) => cookie(req, token, Math.round(C.TOKEN_TTL_DAYS * 86400));
const clearCookie = (req) => cookie(req, '', 0);

// --- rows -------------------------------------------------------------------------------------------------------------------------
const accountById = async (id) => (await db.q('SELECT * FROM accounts WHERE id = ?', [id]))[0] || null;
const kindOf = (a) => (a.hub_user_id != null ? 'hub' : 'service');

async function issueSignIn(conn, account, pwSig) {
  const token = crypto.randomBytes(32).toString('base64url');
  const t = now();
  await conn.query('INSERT INTO sign_ins (token_hash, account_id, hub_user_id, hub_pw_sig, created_at, last_used) VALUES (?,?,?,?,?,?)',
    [tokenHash(token), account.id, account.hub_user_id ?? null, pwSig || null, t, t]);
  await conn.query('UPDATE accounts SET last_seen = ? WHERE id = ?', [t, account.id]);
  return token;
}
const q = (sql, args) => db.q(sql, args);
const asConn = { query: q };

// The old Ghost-Hub-only gallery kept settings in /data/settings/<hub id>.json: bring them across the first time that account comes.
function oldSettings(hubId) {
  const file = path.join(C.DATA_DIR, 'settings', Number(hubId) + '.json');
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { file, settings: j && j.settings && typeof j.settings === 'object' ? JSON.stringify(j.settings) : null, at: j && j.updated ? new Date(j.updated) : now() };
  } catch (e) { return null; }
}

/** A Ghost-Hub account's row here, made (empty) the first time it comes; its name follows the hub's. */
async function hubAccountRow(hubUser) {
  let row = (await q('SELECT * FROM accounts WHERE hub_user_id = ?', [hubUser.id]))[0];
  if (!row) {
    const old = oldSettings(hubUser.id);
    try {
      await q('INSERT INTO accounts (name, name_key, pass_hash, hub_user_id, settings, settings_at, created_at) VALUES (?,?,?,?,?,?,?)',
        [hubUser.username, hubKeyOf(hubUser.id), unusableHash(), hubUser.id, old ? old.settings : null, old && old.settings ? old.at : null, now()]);
      if (old) { try { fs.renameSync(old.file, old.file + '.imported'); } catch (e) { /* read-only: it is only read once anyway */ } }
    } catch (e) { if (e.code !== 'ER_DUP_ENTRY') throw e; }   // two first visits at once: the other one made it
    row = (await q('SELECT * FROM accounts WHERE hub_user_id = ?', [hubUser.id]))[0];
  } else if (hubUser.username && row.name !== hubUser.username) {
    await q('UPDATE accounts SET name = ? WHERE id = ?', [hubUser.username, row.id]);
    row.name = hubUser.username;
  }
  return row;
}

// --- re-checking Ghost-Hub accounts (at most 60 s old; never log anyone out on a cached answer) ----------------------------------
const hubCache = new Map();
async function hubRow(id, fresh = false) {
  const c = hubCache.get(Number(id));
  if (!fresh && c && Date.now() - c.at < C.HUB_REVALIDATE_MS) return c.row;
  const row = await db.hubById(id);
  hubCache.set(Number(id), { row, at: Date.now() });
  return row;
}
function hubProblem(row, sig) {
  if (row === undefined) return null;                       // no view: carry on
  if (!row || row.disabled || row.guest) return 'closed';
  if (row.blocked) return 'blocked';
  if (sig && row.pw_sig !== sig) return 'password';
  return null;
}

class SignedOut extends HttpError {}
function signedOut(kind, message, extra = {}) { return new SignedOut(401, message, { account: kind, ...extra }); }

/** Log an account's devices out from elsewhere ('password' or 'banned'): each is told why on its next request, then forgotten. */
async function endSignIns(accountId, reason, exceptHash = null, conn = null) {
  const sql = 'UPDATE sign_ins SET ended = ?, last_used = ? WHERE account_id = ? AND ended IS NULL' + (exceptHash ? ' AND token_hash <> ?' : '');
  const args = [reason, now(), accountId, ...(exceptHash ? [exceptHash] : [])];
  return conn ? conn.query(sql, args) : q(sql, args);
}
/** Forget sign-ins nobody has used for TOKEN_TTL_DAYS, and ended ones after 30 days. Runs hourly. */
async function sweepSignIns() {
  const t = Date.now();
  await q('DELETE FROM sign_ins WHERE last_used < ? OR (ended IS NOT NULL AND last_used < ?)', [new Date(t - C.TOKEN_TTL_DAYS * DAY), new Date(t - 30 * DAY)]);
}

/** Who this device is: {account, tokenHash} or null. Throws SignedOut (401 {account:"closed"|"password"|"linked"}) once, then forgets. */
async function authenticate(req) {
  const token = readCookie(req, C.COOKIE);
  if (!token || token.length > 100) return null;
  const th = tokenHash(token);
  const r = (await q(`SELECT s.hub_user_id AS s_hub, s.hub_pw_sig AS s_sig, s.created_at AS s_created, s.last_used AS s_used, s.ended AS s_ended, a.*
                      FROM sign_ins s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ?`, [th]))[0];
  if (!r) return null;
  const drop = () => q('DELETE FROM sign_ins WHERE token_hash = ?', [th]);
  // ended from elsewhere (a new password, a ban): say why, once
  if (r.s_ended) { await drop(); throw r.s_ended === 'password' ? signedOut('password', MSG.password) : signedOut('closed', r.banned_at ? MSG.banned : MSG.loggedOut); }
  if (Date.now() - new Date(r.s_used || r.s_created).getTime() > C.TOKEN_TTL_DAYS * DAY) { await drop(); return null; }
  // the kind rule: a sign-in only works for its own kind of row (this is what stops a linked account's old sign-ins working)
  const fits = (r.s_hub == null && r.hub_user_id == null) || (r.s_hub != null && r.hub_user_id != null && Number(r.s_hub) === Number(r.hub_user_id));
  if (!fits) {
    await drop();
    const from = (await q('SELECT name_key FROM linked_names WHERE hub_user_id = ? ORDER BY linked_at DESC LIMIT 1', [r.hub_user_id]))[0];
    throw signedOut('linked', MSG.linkedAway(r.linked_from || (from ? from.name_key : 'This account'), r.name), { to: r.name });
  }
  if (r.banned_at) { await drop(); throw signedOut('closed', MSG.banned); }
  if (r.hub_user_id != null) {
    let p = hubProblem(await hubRow(r.hub_user_id), r.s_sig);
    if (p) p = hubProblem(await hubRow(r.hub_user_id, true), r.s_sig);
    if (p) { await drop(); throw p === 'password' ? signedOut('password', MSG.password) : signedOut('closed', p === 'blocked' ? MSG.blocked : MSG.closed); }
    const v = hubCache.get(Number(r.hub_user_id));
    if (v && v.row && v.row.username && v.row.username !== r.name) { await q('UPDATE accounts SET name = ? WHERE id = ?', [v.row.username, r.id]); r.name = v.row.username; }
  }
  if (Date.now() - new Date(r.s_used).getTime() > 3600e3) {    // sliding, written at most hourly
    const t = now();
    await q('UPDATE sign_ins SET last_used = ? WHERE token_hash = ?', [t, th]);
    await q('UPDATE accounts SET last_seen = ? WHERE id = ?', [t, r.id]);
  }
  const account = { ...r }; delete account.s_hub; delete account.s_sig; delete account.s_created; delete account.s_used; delete account.s_ended;
  return { account, tokenHash: th };
}
async function requireAccount(req) {
  const s = await authenticate(req);
  if (!s) throw new HttpError(401, 'Log in first.', { account: 'none' });
  return s;
}

// --- what the page is told about the account --------------------------------------------------------------------------------------
async function hubNameOf(hubId) {
  const v = await db.hubById(hubId);
  if (v) return v.username;
  const r = (await q('SELECT name FROM accounts WHERE hub_user_id = ?', [hubId]))[0];
  return r ? r.name : null;
}
const LINK_REQUEST_DAYS = 30;
async function waitingRequest(accountId) {
  const lr = (await q("SELECT * FROM link_requests WHERE account_id = ? AND state = 'waiting'", [accountId]))[0];
  if (!lr) return null;
  if (Date.now() - new Date(lr.at).getTime() > LINK_REQUEST_DAYS * DAY) { await module.exports.hooks.requestGone(lr, 'expired'); await q('DELETE FROM link_requests WHERE id = ?', [lr.id]); return null; }
  return lr;
}
async function accountInfo(a) {
  const kind = kindOf(a);
  const info = { kind, username: a.name, fresh: false, offer: null, linkedTo: null, linkedFrom: a.linked_from || null, linkRequest: null, notices: [], email: null, emailPending: null,
    // which storage in the browser is this account's (core/profile.js): Ghost-Hub accounts keep the names the gallery always used
    localKey: kind === 'hub' ? 'u' + Number(a.hub_user_id) : 's' + Number(a.id) };
  if (kind === 'hub') {
    info.fresh = a.settings == null && !a.linked_from;
    if (info.fresh) {
      const ln = (await q('SELECT hub_user_id FROM linked_names WHERE name_key = ?', [String(a.name).toLowerCase()]))[0];
      if (ln && Number(ln.hub_user_id) !== Number(a.hub_user_id)) info.linkedTo = await hubNameOf(ln.hub_user_id);
    }
  } else {
    info.email = a.email || null;
    info.emailPending = a.email_pending || null;
    const h = await db.hubByName(a.name);
    if (h && !h.disabled && !h.guest && !h.blocked) {
      const there = (await q('SELECT linked_from, banned_at FROM accounts WHERE hub_user_id = ?', [h.id]))[0];
      if (!there || (!there.linked_from && !there.banned_at)) info.offer = { hub: h.username };
    }
    const lr = await waitingRequest(a.id);
    if (lr) {
      const h2 = await db.hubById(lr.hub_user_id);
      if (h2 !== null && !(h2 && (h2.disabled || h2.guest || h2.blocked))) info.linkRequest = { id: String(lr.id), to: h2 ? h2.username : lr.hub_name, by: lr.asked_by };
    }
  }
  info.notices = await module.exports.hooks.noticesFor(a);
  return info;
}
async function signedInBody(a) { return { name: a.name, account: await accountInfo(a), ...(await module.exports.hooks.personData(a)) }; }

// --- one Log in for both kinds ----------------------------------------------------------------------------------------------------
async function login(req, body) {
  const username = String(body.username ?? '').trim();
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password) throw new HttpError(400, 'Type your username and password.');
  if (username.length > 100 || Buffer.byteLength(password) > 200) throw new HttpError(401, MSG.wrong);
  const key = username.toLowerCase();
  L.beforePasswordCheck(req.visitorIp, key);
  // 1. a Ghost-Gallery account, tried first (if both kinds share a name and a password, it wins)
  const svc = (await q('SELECT * FROM accounts WHERE name_key = ? AND hub_user_id IS NULL', [key]))[0];
  const right = await bcrypt.compare(password, svc ? svc.pass_hash : dummy());
  if (svc && right) {
    if (svc.banned_at) throw new HttpError(403, MSG.banned);
    return finishLogin(req, svc, null);
  }
  // 2. a Ghost-Hub account: the view first (the guest refused, disabled or unknown names never sent to the hub), then the hub's login
  const v = await db.hubByName(username);
  if (v && v.guest) throw new HttpError(403, MSG.guest);
  if (v !== null && !(v && v.disabled)) {
    let r;
    try { r = await hub.checkLogin(v ? v.username : username, password, req); }
    catch (e) { if (e instanceof hub.HubDown) throw new HttpError(503, MSG.hubDownLogin); throw e; }
    if (r.status === 'guest') throw new HttpError(403, MSG.guest);
    if (r.status === 'blocked') throw new HttpError(403, MSG.blocked);
    if (r.status === 'ok') {
      const row = await hubAccountRow(r.user);
      if (row.banned_at) throw new HttpError(403, MSG.banned);
      const sig = v ? v.pw_sig : ((await db.hubById(r.user.id)) || {}).pw_sig || null;
      return finishLogin(req, row, sig);
    }
  }
  // 3. wrong for both
  L.failedPassword(req.visitorIp, key);
  if ((await q('SELECT 1 FROM linked_names WHERE name_key = ?', [key])).length) throw new HttpError(401, MSG.linkedHint(username), { linked: true });
  throw new HttpError(401, MSG.wrong);
}
async function finishLogin(req, row, sig) {
  const token = await issueSignIn(asConn, row, sig);
  const a = await accountById(row.id);
  return { status: 200, body: await signedInBody(a), cookie: setCookie(req, token), row: a };
}

// --- making a Ghost-Gallery account -----------------------------------------------------------------------------------------------
async function nameTaken(name, key, exceptHubId = null) {
  if (RESERVED.has(key)) return true;
  if ((await q('SELECT 1 FROM accounts WHERE name_key = ?', [key])).length) return true;
  if ((await q('SELECT 1 FROM accounts WHERE hub_user_id IS NOT NULL AND name = ? AND (? IS NULL OR hub_user_id <> ?)', [name, exceptHubId, exceptHubId])).length) return true;
  const h = await db.hubByName(name);
  return !!(h && (exceptHubId == null || Number(h.id) !== Number(exceptHubId)));
}
async function createAccount(req, body) {
  const { name, key } = cleanName(body.username);
  checkNewPassword(body.password);
  const email = body.email == null ? '' : String(body.email).trim();
  if (L.limits.createIp.count(req.visitorIp) >= C.CREATE_PER_IP) throw new HttpError(429, 'Too many new accounts from here. Try again in an hour.');
  if (await nameTaken(name, key)) throw new HttpError(409, MSG.taken);
  if (email) module.exports.hooks.checkEmailShape(email);
  const hash = await hashPassword(body.password);
  let id;
  try { id = (await q('INSERT INTO accounts (name, name_key, pass_hash, created_at) VALUES (?,?,?,?)', [name, key, hash, now()])).insertId; }
  catch (e) { if (e.code === 'ER_DUP_ENTRY') throw new HttpError(409, MSG.taken); throw e; }
  L.limits.createIp.hit(req.visitorIp);                           // only accounts actually made count
  await q('DELETE FROM linked_names WHERE name_key = ?', [key]);   // a linked-away name, taken again: freed for good
  const row = await accountById(id);
  const token = await issueSignIn(asConn, row, null);
  const out = await signedInBody(row);
  if (email) Object.assign(out, await module.exports.hooks.emailAtSignUp(req, row, email));
  const made = await accountById(id);
  out.account = await accountInfo(made);
  console.log(`account made: ${id}`);
  return { status: 201, body: out, cookie: setCookie(req, token), row: made };
}

// --- the hub's cookie and a tile's hand-over ----------------------------------------------------------------------------------------
async function hubToken(req, body) {
  if (body && body.token != null) return hub.TOKEN_RE.test(String(body.token)) ? String(body.token) : null;
  return readCookie(req, 'gh_session');
}
async function hubWho(req, token) {
  let v;
  try { v = await hub.validate(token, req); } catch (e) { if (e instanceof hub.HubDown) throw new HttpError(503, MSG.hubDown); throw e; }
  if (v.status === 'blocked') throw new HttpError(403, MSG.blocked);
  if (v.status !== 'valid') throw new HttpError(401, MSG.handoverEnded, { account: 'none' });
  if (v.user.is_guest) throw new HttpError(403, MSG.guest);
  return v.user;
}
/** GET /api/hub: who this browser is signed in to Ghost-Hub as (the hub's own cookie only reaches us on ghost-server.nz) */
async function hubStatus(req) {
  const token = readCookie(req, 'gh_session');
  if (!token || !hub.TOKEN_RE.test(token)) return { hub: null };
  try { const v = await hub.validate(token, req); return { hub: v.status === 'valid' && !v.user.is_guest ? { username: v.user.username } : null }; }
  catch (e) { return { hub: null, down: true }; }
}
/** POST /api/hub/session {token?, peek?}: log in with a tile's hand-over or the hub's cookie. peek says who it is without logging in. */
async function hubSession(req, body) {
  const token = await hubToken(req, body);
  if (!token) throw new HttpError(401, MSG.handoverEnded, { account: 'none' });
  const user = await hubWho(req, token);
  if (body && body.peek) return { status: 200, body: { who: { username: user.username, kind: 'hub' } } };
  const row = await hubAccountRow(user);
  if (row.banned_at) throw new HttpError(403, MSG.banned);
  // already logged in as this account on this device: keep that sign-in; anyone else here is signed out first ("Switch to X?")
  const current = await authenticate(req).catch(() => null);
  if (current && current.account.id === row.id) return { status: 200, body: await signedInBody(current.account), row: current.account };
  if (current) await q('DELETE FROM sign_ins WHERE token_hash = ?', [current.tokenHash]);
  const v = await db.hubById(user.id);
  const sig = v ? v.pw_sig : null;
  hubCache.set(Number(user.id), { row: v, at: Date.now() });
  return finishLogin(req, row, sig);
}

// --- signing out, passwords, deleting ---------------------------------------------------------------------------------------------
async function logout(req) {
  const s = await authenticate(req).catch(() => null);
  if (s) {
    await q('DELETE FROM sign_ins WHERE token_hash = ?', [s.tokenHash]);
    const a = s.account;
    if (a.hub_user_id != null && a.settings == null && !a.linked_from && !(await module.exports.hooks.holdsAnything(a))) {
      const others = (await q('SELECT COUNT(*) AS n FROM sign_ins WHERE account_id = ? AND ended IS NULL', [a.id]))[0].n;
      if (!Number(others)) await q('DELETE FROM accounts WHERE id = ? AND settings IS NULL AND linked_from IS NULL', [a.id]);   // an empty space leaves no row
    }
  }
  return { status: 200, body: { ok: true }, cookie: clearCookie(req) };
}

/** Check this account's own password (counted like any other); for a Ghost-Hub account, through the hub's login. */
async function checkOwnPassword(req, a, password) {
  if (typeof password !== 'string' || !password) throw new HttpError(400, 'Type your password.');
  L.beforePasswordCheck(req.visitorIp, String(a.name).toLowerCase());
  let ok = false;
  if (a.hub_user_id == null) ok = await bcrypt.compare(password, a.pass_hash);
  else {
    let r;
    try { r = await hub.checkLogin(a.name, password, req); } catch (e) { if (e instanceof hub.HubDown) throw new HttpError(503, MSG.hubDownLogin); throw e; }
    ok = (r.status === 'ok' && Number(r.user.id) === Number(a.hub_user_id)) || r.status === 'blocked';
  }
  if (!ok) { L.failedPassword(req.visitorIp, String(a.name).toLowerCase()); throw new HttpError(401, MSG.wrongOwn); }
}

async function changePassword(req, s, body) {
  const a = s.account;
  if (a.hub_user_id != null) throw new HttpError(409, MSG.hubOnlyPassword);
  checkNewPassword(body.password);
  await checkOwnPassword(req, a, body.current);
  await q('UPDATE accounts SET pass_hash = ? WHERE id = ?', [await hashPassword(body.password), a.id]);
  await endSignIns(a.id, 'password', s.tokenHash);                                               // every other device is logged out
  return { status: 200, body: { ok: true } };
}

async function deleteMyData(req, s, body) {
  const a = s.account;
  await checkOwnPassword(req, a, body.password);
  await db.tx(async (c) => {
    await c.query('DELETE FROM accounts WHERE id = ?', [a.id]);                                   // sign-ins and requests cascade
    if (a.hub_user_id != null) await c.query('DELETE FROM linked_names WHERE hub_user_id = ?', [a.hub_user_id]);
  });
  await module.exports.hooks.accountGone(a);
  console.log(`account data deleted by its person: ${a.id} (${kindOf(a)})`);
  return { status: 200, body: { ok: true }, cookie: clearCookie(req) };
}

// --- per-person data: settings ------------------------------------------------------------------------------------------------------
const MAX_SETTINGS = 256 * 1024;
async function getSettings(s) {
  const a = s.account;
  return { status: 200, body: { settings: a.settings ? JSON.parse(a.settings) : null, updated: a.settings_at ? new Date(a.settings_at).toISOString() : null } };
}
async function putSettings(s, body) {
  if (!body || typeof body.settings !== 'object' || Array.isArray(body.settings) || body.settings === null) throw new HttpError(400, 'settings must be an object');
  const text = JSON.stringify(body.settings);
  if (Buffer.byteLength(text) > MAX_SETTINGS) throw new HttpError(413, 'Those settings are too big.');
  const at = now();
  await q('UPDATE accounts SET settings = ?, settings_at = ? WHERE id = ?', [text, at, s.account.id]);
  return { status: 200, body: { ok: true, updated: at.toISOString() } };
}

module.exports = {
  MSG, cleanName, checkNewPassword, hashPassword, randomPassword, unusableHash, passSig, tokenHash, hubKeyOf, nameTaken,
  readCookie, setCookie, clearCookie, authenticate, requireAccount, accountInfo, signedInBody, accountById, kindOf,
  issueSignIn, hubAccountRow, hubRow, hubCache, waitingRequest, hubNameOf, checkOwnPassword,
  login, createAccount, hubStatus, hubSession, logout, changePassword, deleteMyData, getSettings, putSettings, SignedOut, asConn,
  endSignIns, sweepSignIns,
  // other modules plug in here (email, notices); the defaults do nothing
  hooks: {
    noticesFor: async () => [],
    personData: async () => ({}),
    holdsAnything: async () => false,
    accountGone: async () => {},
    requestGone: async () => {},
    requestMade: async () => {},
    checkEmailShape: () => {},
    emailAtSignUp: async () => ({}),
  },
};
