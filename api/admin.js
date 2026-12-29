'use strict';
// The admin API (/api/admin/v1) that Ghost-Admin's Services and Users pages call, and that the gallery's own admin page calls too:
// one function per action, so both behave the same. Who may call it:
//  - Ghost-Admin: X-Session-Token = a Ghost-Hub admin's session, validated with &service=gallery (cached at most 60 s);
//  - the admin page: this device's own sign-in, a Ghost-Hub account that the view says is an admin (at most 60 s old).
// JSON in and out; errors are {"error": "<a sentence for Eli>"}. Bodies are never logged; each action is one log line.
const crypto = require('node:crypto');
const C = require('./config');
const db = require('./db');
const hub = require('./hub');
const A = require('./accounts');
const mail = require('./mailer');
const { HttpError } = require('./errors');

const MSG = {
  hubRow: 'This is a Ghost-Hub account: manage it on the Users page.',
  serviceRow: `This is a ${C.NAME} account, not a Ghost-Hub one.`,
  noDirectLink: 'Linking needs the person\'s own yes. Send them a link request instead.',
  confirm: 'Type the username exactly to confirm.',
  noEmail: 'This account has no email address. Add one first.',
  emailTaken: 'That email address is on another account.',
  noKey: `${C.NAME} can't send email yet: it needs a Ghost-Mailer key.`,
  forAdmins: 'This page is for admins.',
};

// --- who is calling ----------------------------------------------------------------------------------------------------------------
const tokenCache = new Map();
async function adminFromToken(req, token) {
  const k = crypto.createHash('sha256').update(token).digest('hex');
  const c = tokenCache.get(k);
  if (c && Date.now() - c.at < C.HUB_REVALIDATE_MS) return c.who;
  let v;
  try { v = await hub.validate(token, req); } catch (e) { if (e instanceof hub.HubDown) throw new HttpError(503, A.MSG.hubDown); throw e; }
  if (v.status !== 'valid') throw new HttpError(v.status === 'blocked' ? 403 : 401, v.status === 'blocked' ? MSG.forAdmins : 'That Ghost-Hub session is not valid.');
  if (!v.user.is_admin) throw new HttpError(403, MSG.forAdmins);
  const who = { username: v.user.username, hub_user_id: v.user.id };
  tokenCache.set(k, { who, at: Date.now() });
  return who;
}
async function adminFromSignIn(req) {
  const s = await A.authenticate(req);
  if (!s) throw new HttpError(401, 'Log in first.', { account: 'none' });
  const a = s.account;
  if (a.hub_user_id == null) throw new HttpError(403, MSG.forAdmins);
  let row = await A.hubRow(a.hub_user_id);
  if (row === undefined) throw new HttpError(503, 'The admin page needs deploy/sql/gallery-hub.sql to be run as MySQL root first.');
  if (!row || !row.is_admin) row = await A.hubRow(a.hub_user_id, true);   // never refuse on a cached answer
  if (!row || !row.is_admin) throw new HttpError(403, MSG.forAdmins);
  return { username: a.name, hub_user_id: Number(a.hub_user_id) };
}
async function whoIsAdmin(req) {
  const t = req.headers['x-session-token'];
  if (t !== undefined) {
    if (!hub.TOKEN_RE.test(String(t))) throw new HttpError(401, 'That Ghost-Hub session is not valid.');
    return adminFromToken(req, String(t));
  }
  return adminFromSignIn(req);
}

// --- the Account the portal sees -----------------------------------------------------------------------------------------------------
const iso = (d) => (d ? new Date(d).toISOString() : null);
async function summaryOf(a) {
  const n = Number((await db.q('SELECT COUNT(*) AS n FROM sign_ins WHERE account_id = ? AND ended IS NULL', [a.id]))[0].n);
  const parts = [a.settings ? 'settings saved' : 'nothing saved yet', `${n} device${n === 1 ? '' : 's'} logged in`];
  if (a.linked_from) parts.push(`took in the ${C.NAME} account ${a.linked_from}`);
  return parts.join(', ');
}
async function view(a) {
  let lr = null;
  if (a.hub_user_id == null) {
    const r = (await db.q('SELECT * FROM link_requests WHERE account_id = ?', [a.id]))[0];
    if (r) lr = { hub_user_id: String(r.hub_user_id), hub_username: (await A.hubNameOf(r.hub_user_id)) || r.hub_name, status: r.state, at: iso(r.at) };
  }
  return {
    id: String(a.id), kind: A.kindOf(a), username: a.name, email: a.email || null, hub_user_id: a.hub_user_id != null ? String(a.hub_user_id) : null,
    linked_from: a.linked_from || null, link_request: lr, status: a.banned_at ? 'banned' : 'active', ban_reason: a.ban_reason || null,
    created_at: iso(a.created_at), last_seen: iso(a.last_seen), summary: await summaryOf(a),
  };
}
async function row(id) {
  if (!/^\d{1,19}$/.test(String(id))) throw new HttpError(404, 'No such account.');
  const a = await A.accountById(id);
  if (!a) throw new HttpError(404, 'No such account.');
  return a;
}
const serviceOnly = (a) => { if (a.hub_user_id != null) throw new HttpError(409, MSG.hubRow); };
const log = (who, what, a, more = '') => console.log(`admin ${who.username}: ${what} account ${a.id}${more ? ' ' + more : ''}`);

// --- the actions ---------------------------------------------------------------------------------------------------------------------
function info() {
  const features = ['accounts', 'hub_users', 'link_request', 'move_back'];
  if (mail.emailOn()) features.push('reset_email');
  return { service: 'ghost-' + (C.SERVICE_KEY || 'gallery'), name: C.NAME, version: C.VERSION, features };
}

async function list(url) {
  const qs = String(url.searchParams.get('q') || '').trim().slice(0, 100);
  const page = Math.max(1, Math.min(100000, Number(url.searchParams.get('page')) || 1));
  const per = Math.max(1, Math.min(200, Number(url.searchParams.get('per_page')) || 50));
  const like = '%' + qs.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const conds = [], args = [];
  if (qs) { conds.push('(name LIKE ? OR email LIKE ?)'); args.push(like, like); }
  // kind=service: only Ghost-Gallery's own accounts (the admin page's Users tab); Ghost-Admin asks for both kinds
  if (url.searchParams.get('kind') === 'service') conds.push('hub_user_id IS NULL');
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const total = Number((await db.q(`SELECT COUNT(*) AS n FROM accounts ${where}`, args))[0].n);
  const rows = await db.q(`SELECT * FROM accounts ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, [...args, per, (page - 1) * per]);
  const accounts = [];
  for (const a of rows) accounts.push(await view(a));
  return { accounts, total, page, per_page: per };
}

async function create(who, body) {
  const { name, key } = A.cleanName(body.username);
  let generated = null;
  if (body.password == null || body.password === '') generated = A.randomPassword(); else A.checkNewPassword(body.password);
  const email = body.email == null ? '' : String(body.email).trim();
  if (email) mail.checkEmailShape(email);
  if (await A.nameTaken(name, key)) throw new HttpError(409, A.MSG.taken);
  if (email && (await db.q('SELECT 1 FROM accounts WHERE email = ?', [email])).length) throw new HttpError(409, MSG.emailTaken);
  let id;
  try {
    id = (await db.q('INSERT INTO accounts (name, name_key, pass_hash, email, created_at) VALUES (?,?,?,?,?)',
      [name, key, await A.hashPassword(generated || body.password), email || null, new Date()])).insertId;
  } catch (e) { if (e.code === 'ER_DUP_ENTRY') throw new HttpError(409, A.MSG.taken); throw e; }
  await db.q('DELETE FROM linked_names WHERE name_key = ?', [key]);
  const a = await A.accountById(id);
  log(who, 'created', a);
  return { status: 201, body: { account: await view(a), ...(generated ? { generated_password: generated } : {}) } };
}

async function edit(who, a, body) {
  serviceOnly(a);
  if (body.username != null && String(body.username).trim() !== a.name) {
    const { name, key } = A.cleanName(body.username);
    if (key !== a.name_key && await A.nameTaken(name, key)) throw new HttpError(409, A.MSG.taken);
    try { await db.q('UPDATE accounts SET name = ?, name_key = ? WHERE id = ?', [name, key, a.id]); }
    catch (e) { if (e.code === 'ER_DUP_ENTRY') throw new HttpError(409, A.MSG.taken); throw e; }
    log(who, 'renamed', a);
  }
  if (body.email !== undefined) {
    const email = body.email == null ? '' : String(body.email).trim();
    if (email) mail.checkEmailShape(email);
    if ((email || null) !== (a.email || null)) {
      if (email && (await db.q('SELECT 1 FROM accounts WHERE email = ? AND id <> ?', [email, a.id])).length) throw new HttpError(409, MSG.emailTaken);
      try { await db.q('UPDATE accounts SET email = ?, email_pending = NULL, email_vt = NULL WHERE id = ?', [email || null, a.id]); }
      catch (e) { if (e.code === 'ER_DUP_ENTRY') throw new HttpError(409, MSG.emailTaken); throw e; }
      await mail.cancel(a.email_vt);
      await mail.hooks.emailChanged(a, email || null, who.username);       // an account notice naming the admin
      log(who, email ? 'changed the email address of' : 'removed the email address of', a);
    }
  }
  return { status: 200, body: { account: await view(await A.accountById(a.id)) } };
}

async function setPassword(who, a, body) {
  serviceOnly(a);
  let generated = null;
  if (body.password == null || body.password === '') generated = A.randomPassword(); else A.checkNewPassword(body.password);
  await db.q('UPDATE accounts SET pass_hash = ?, reset_vt = NULL WHERE id = ?', [await A.hashPassword(generated || body.password), a.id]);
  await A.endSignIns(a.id, 'password');                     // its devices are logged out, and told why
  log(who, 'set the password of', a);
  return { status: 200, body: { ok: true, ...(generated ? { generated_password: generated } : {}) } };
}

async function resetEmail(who, a) {
  serviceOnly(a);
  if (!a.email) throw new HttpError(409, MSG.noEmail);
  if (!mail.emailOn()) throw new HttpError(503, MSG.noKey);
  try { await mail.sendReset(a); } catch (e) { if (e instanceof mail.MailerDown || e instanceof mail.MailerOff) throw new HttpError(503, mail.MSG.resetsDown); throw e; }
  log(who, 'emailed a reset link to', a);
  return { status: 200, body: { ok: true, sent_to: mail.mask(a.email) } };
}

async function ban(who, a, body) {
  const banned = body.banned === true;
  const reason = banned && body.reason ? String(body.reason).trim().slice(0, 200) : null;
  await db.q('UPDATE accounts SET banned_at = ?, ban_reason = ? WHERE id = ?', [banned ? new Date() : null, reason, a.id]);
  if (banned) await A.endSignIns(a.id, 'banned');           // its devices are logged out (and stay so after an unban); nothing is deleted
  log(who, banned ? 'banned' : 'unbanned', a);
  return { status: 200, body: { account: await view(await A.accountById(a.id)) } };
}

async function counts(a) {
  const n = Number((await db.q('SELECT COUNT(*) AS n FROM sign_ins WHERE account_id = ? AND ended IS NULL', [a.id]))[0].n);
  return { account: 1, sign_ins: n, settings: a.settings ? 1 : 0 };
}
async function del(who, a, body) {
  serviceOnly(a);
  if (body.confirm !== a.name) throw new HttpError(400, MSG.confirm);
  const deleted = await counts(a);
  await db.q('DELETE FROM accounts WHERE id = ?', [a.id]);
  await A.hooks.accountGone(a);
  log(who, 'deleted', a);
  return { status: 200, body: { ok: true, deleted } };
}

/** "Delete data" for a Ghost-Hub row: everything held for it goes; the Ghost-Hub account is untouched and may link again. */
async function unlink(who, a, body) {
  if (a.hub_user_id == null) throw new HttpError(409, MSG.serviceRow);
  if (body.confirm_irreversible !== true) throw new HttpError(400, 'Confirm that this can\'t be undone.');
  const deleted = await counts(a);
  await db.tx(async (c) => {
    await c.query('DELETE FROM accounts WHERE id = ?', [a.id]);
    await c.query('DELETE FROM linked_names WHERE hub_user_id = ?', [a.hub_user_id]);
  });
  await A.hooks.accountGone(a);
  log(who, 'deleted the data of', a);
  return { status: 200, body: { ok: true, deleted } };
}

async function linkRequest(who, a, body) {
  serviceOnly(a);
  if (a.banned_at) throw new HttpError(409, 'This account is banned: unban it before asking.');
  let hubId = Number(body.hub_user_id);
  if (body.hub_user_id == null && typeof body.hub_username === 'string') {           // the gallery's admin page names it instead
    const byName = await db.hubByName(body.hub_username.trim());
    if (byName === undefined) throw new HttpError(503, 'Looking up Ghost-Hub accounts by name needs deploy/sql/gallery-hub.sql.');
    if (!byName) throw new HttpError(404, 'No Ghost-Hub account has that username.');
    hubId = byName.id;
  }
  if (!Number.isInteger(hubId) || hubId < 1) throw new HttpError(400, 'Say which Ghost-Hub account (hub_user_id).');
  const h = await db.hubById(hubId);
  let name;
  if (h === undefined) {                                         // no view: the row here, if the account has been in the gallery
    const r = (await db.q('SELECT name FROM accounts WHERE hub_user_id = ?', [hubId]))[0];
    if (!r) throw new HttpError(404, 'No such Ghost-Hub account (or it has never used the gallery, and the view isn\'t set up).');
    name = r.name;
  } else {
    if (!h) throw new HttpError(404, 'No such Ghost-Hub account.');
    if (h.guest) throw new HttpError(409, 'The Ghost-Hub guest can\'t take in an account.');
    if (h.disabled) throw new HttpError(409, 'That Ghost-Hub account is disabled.');
    if (h.blocked) throw new HttpError(409, `That Ghost-Hub account is switched off for ${C.NAME}.`);
    name = h.username;
  }
  const there = (await db.q('SELECT linked_from, banned_at FROM accounts WHERE hub_user_id = ?', [hubId]))[0];
  if (there && there.banned_at) throw new HttpError(409, `That Ghost-Hub account is banned from ${C.NAME}.`);
  if (there && there.linked_from) throw new HttpError(409, `That Ghost-Hub account has already taken in a ${C.NAME} account.`);
  const old = (await db.q('SELECT * FROM link_requests WHERE account_id = ?', [a.id]))[0];
  await db.q(`INSERT INTO link_requests (account_id, hub_user_id, hub_name, asked_by, state, at) VALUES (?,?,?,?, 'waiting', ?)
              ON DUPLICATE KEY UPDATE hub_user_id = VALUES(hub_user_id), hub_name = VALUES(hub_name), asked_by = VALUES(asked_by), state = 'waiting', at = VALUES(at)`,
  [a.id, hubId, name, who.username.slice(0, 64), new Date()]);
  if (old) await A.hooks.requestGone(old, 'replaced');
  const lr = (await db.q('SELECT * FROM link_requests WHERE account_id = ?', [a.id]))[0];
  await A.hooks.requestMade(lr, a);
  log(who, `asked to link (to hub ${hubId})`, a);
  return { status: 200, body: { ok: true, account: await view(await A.accountById(a.id)) } };
}
async function cancelRequest(who, a) {
  serviceOnly(a);
  const lr = (await db.q('SELECT * FROM link_requests WHERE account_id = ?', [a.id]))[0];
  if (lr) { await db.q('DELETE FROM link_requests WHERE id = ?', [lr.id]); await A.hooks.requestGone(lr, 'cancelled'); log(who, 'took back the link request for', a); }
  return { status: 200, body: { ok: true, account: await view(await A.accountById(a.id)) } };
}

/** Move back: a Ghost-Hub row becomes one of the gallery's own accounts again. Nothing is deleted. */
async function moveBack(who, a, body) {
  if (a.hub_user_id == null) throw new HttpError(409, MSG.serviceRow);
  if (body.confirm !== a.name) throw new HttpError(400, MSG.confirm);
  const { name, key } = A.cleanName(body.username);
  let generated = null;
  if (body.password == null || body.password === '') generated = A.randomPassword(); else A.checkNewPassword(body.password);
  if (await A.nameTaken(name, key)) throw new HttpError(409, A.MSG.taken);
  const hash = await A.hashPassword(generated || body.password);
  try {
    await db.tx(async (c) => {
      const r = (await c.query('SELECT hub_user_id FROM accounts WHERE id = ? FOR UPDATE', [a.id]))[0];
      if (!r || r.hub_user_id == null) throw new HttpError(409, 'That account changed a moment ago. Try again.');
      await c.query('UPDATE accounts SET hub_user_id = NULL, name = ?, name_key = ?, pass_hash = ?, linked_from = NULL WHERE id = ?', [name, key, hash, a.id]);
      await c.query('DELETE FROM linked_names WHERE hub_user_id = ?', [a.hub_user_id]);
      await c.query('DELETE FROM sign_ins WHERE account_id = ?', [a.id]);
    });
  } catch (e) { if (e.code === 'ER_DUP_ENTRY') throw new HttpError(409, A.MSG.taken); throw e; }
  log(who, `moved back (from hub ${a.hub_user_id})`, a);
  return { status: 200, body: { ok: true, account: await view(await A.accountById(a.id)), ...(generated ? { generated_password: generated } : {}) } };
}

async function hubUser(hubId) {
  if (!/^\d{1,19}$/.test(String(hubId))) throw new HttpError(404, 'No such Ghost-Hub account.');
  const a = (await db.q('SELECT * FROM accounts WHERE hub_user_id = ?', [hubId]))[0];
  return { status: 200, body: { account: a ? await view(a) : null } };
}

// --- routing: /api/admin/v1/... ----------------------------------------------------------------------------------------------------
async function handle(req, url, rest, readJson) {
  const who = await whoIsAdmin(req);
  const m = req.method;
  const ok = (body) => ({ status: 200, body });
  if (rest === '/info' && m === 'GET') return ok(info());
  if (rest === '/accounts' && m === 'GET') return ok(await list(url));
  if (rest === '/accounts' && m === 'POST') return create(who, await readJson(req));
  let p;
  if ((p = rest.match(/^\/hub-users\/([^/]+)$/)) && m === 'GET') return hubUser(p[1]);
  if (!(p = rest.match(/^\/accounts\/([^/]+)(\/[a-z-]+(?:\/cancel)?)?$/))) throw new HttpError(404, 'Not found.');
  const action = p[2] || '';
  if (action === '/link' && m === 'POST') throw new HttpError(403, MSG.noDirectLink);           // never, for any account
  const a = await row(p[1]);
  if (!action && m === 'GET') return ok({ account: await view(a) });
  if (m !== 'POST') throw new HttpError(405, 'Use POST.');
  const body = await readJson(req);
  switch (action) {
    case '': return edit(who, a, body);
    case '/password': return setPassword(who, a, body);
    case '/reset-email': return resetEmail(who, a);
    case '/ban': return ban(who, a, body);
    case '/delete': return del(who, a, body);
    case '/unlink': return unlink(who, a, body);
    case '/link-request': return linkRequest(who, a, body);
    case '/link-request/cancel': return cancelRequest(who, a);
    case '/move-back': return moveBack(who, a, body);
    default: throw new HttpError(404, 'Not found.');
  }
}

module.exports = { handle, info, whoIsAdmin, view, MSG };
