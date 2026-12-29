'use strict';
// Linking always moves a Ghost-Gallery account INTO a Ghost-Hub account, and only the Ghost-Gallery account's own person can say yes:
//  1. from that account's Settings, with the Ghost-Hub username and password (POST /api/account/link), or
//  2. by accepting an admin's link request with the Ghost-Gallery account's own password (POST /api/account/link-request).
// An admin can never link two accounts directly. Nothing is deleted until everything is proven to have moved: one transaction,
// both rows locked, and a check that every row pointing at the Ghost-Gallery account is on the Ghost-Hub account afterwards.
const db = require('./db');
const hub = require('./hub');
const L = require('./limits');
const A = require('./accounts');
const C = require('./config');
const { HttpError } = require('./errors');

const MSG = {
  alreadyHub: "You're using your Ghost-Hub account already, so there's nothing to link.",
  linkedOnce: `That Ghost-Hub account is already linked to a ${C.NAME} account. A Ghost-Hub account can only be linked to one ${C.NAME} account.`,
  notAll: 'Not everything moved across, so nothing was changed. Both accounts are as they were.',
  raced: 'One of the accounts changed a moment ago. Try again.',
  notWaiting: "That request isn't waiting any more.",
  cantNow: `That Ghost-Hub account can't take in a ${C.NAME} account at the moment, so nothing was changed.`,
};

// Every table that points at accounts and moves with a link: { name, ids(conn, accountId) → [keys], move(conn, from, to) }.
// A new table that points at accounts must join this list (the proof checks each one).
const children = [
  { name: 'sign_ins',
    ids: async (c, id) => (await c.query('SELECT token_hash AS k FROM sign_ins WHERE account_id = ?', [id])).map((r) => r.k),
    move: (c, from, to) => c.query('UPDATE sign_ins SET account_id = ? WHERE account_id = ?', [to, from]) },
];

/**
 * Move the Ghost-Gallery account `serviceId` into the Ghost-Hub account `hubUser` ({id, username}). Returns {rowId, from, to}.
 * With no row for the Ghost-Hub account yet, the Ghost-Gallery row becomes its row (nothing moves, nothing is deleted).
 * With both, the Ghost-Gallery account's details win unless it has none, its rows move, the proof runs, and only then is it deleted.
 */
async function merge(serviceId, hubUser) {
  try {
    return await db.tx(async (c) => {
      const svc = (await c.query('SELECT * FROM accounts WHERE id = ? FOR UPDATE', [serviceId]))[0];
      if (!svc || svc.hub_user_id != null) throw new HttpError(409, MSG.raced);
      const target = (await c.query('SELECT * FROM accounts WHERE hub_user_id = ? FOR UPDATE', [hubUser.id]))[0];
      if (target && target.linked_from) throw new HttpError(409, MSG.linkedOnce);          // checked again under the lock
      if (target && target.banned_at) throw new HttpError(409, MSG.cantNow);
      let rowId;
      if (!target) {
        await c.query(`UPDATE accounts SET hub_user_id = ?, name = ?, name_key = ?, pass_hash = ?, linked_from = ?,
                       email = NULL, email_pending = NULL, email_vt = NULL, reset_vt = NULL WHERE id = ?`,
        [hubUser.id, hubUser.username, A.hubKeyOf(hubUser.id), A.unusableHash(), svc.name, svc.id]);
        rowId = svc.id;
      } else {
        // what the Ghost-Gallery row holds, before moving anything
        const before = {};
        for (const t of children) before[t.name] = await t.ids(c, svc.id);
        for (const t of module.exports.extraChildren) before[t.name] = await t.ids(c, svc.id);
        // details: the Ghost-Gallery account's win unless it has none
        if (svc.settings != null) await c.query('UPDATE accounts SET settings = ?, settings_at = ? WHERE id = ?', [svc.settings, svc.settings_at, target.id]);
        for (const t of [...children, ...module.exports.extraChildren]) await t.move(c, svc.id, target.id);
        // the proof: everything listed is on the Ghost-Hub row now, and the details are the ones that should have won
        const after = (await c.query('SELECT settings FROM accounts WHERE id = ?', [target.id]))[0];
        let missing = svc.settings != null && (!after || after.settings !== svc.settings) ? ['settings'] : [];
        for (const t of [...children, ...module.exports.extraChildren]) {
          const on = new Set(await t.ids(c, target.id));
          const left = await t.ids(c, svc.id);
          if (left.length || before[t.name].some((k) => !on.has(k))) missing.push(t.name);
        }
        if (missing.length) { console.error(`link ${svc.id} → hub ${hubUser.id}: not everything moved (${missing.join(', ')}); rolled back`); throw new HttpError(500, MSG.notAll); }
        await c.query('DELETE FROM accounts WHERE id = ?', [svc.id]);
        await c.query('UPDATE accounts SET linked_from = ? WHERE id = ?', [svc.name, target.id]);
        rowId = target.id;
      }
      await c.query('REPLACE INTO linked_names (name_key, hub_user_id, linked_at) VALUES (?,?,?)', [svc.name_key, hubUser.id, new Date()]);
      await c.query('DELETE FROM link_requests WHERE account_id = ?', [rowId]);
      return { rowId, from: svc.name, to: hubUser.username, accountId: svc.id };
    });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (e && (e.code === 'ER_LOCK_DEADLOCK' || e.code === 'ER_LOCK_WAIT_TIMEOUT' || e.code === 'ER_DUP_ENTRY')) throw new HttpError(409, MSG.raced);
    if (e instanceof db.DbDown) throw e;
    console.error('link failed, rolled back:', e.code || '', e.message);
    throw new HttpError(500, MSG.notAll);
  }
}

/** POST /api/account/link {username, password}: a Ghost-Gallery account moves itself into a Ghost-Hub account. */
async function linkByPerson(req, s, body) {
  const a = s.account;
  if (a.hub_user_id != null) throw new HttpError(409, MSG.alreadyHub);
  const username = String(body.username ?? '').trim();
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password) throw new HttpError(400, 'Type the Ghost-Hub username and password.');
  const key = 'hub:' + username.toLowerCase();
  L.beforePasswordCheck(req.visitorIp, key);
  const v = await db.hubByName(username);
  if (v && v.guest) throw new HttpError(403, A.MSG.guest);
  let user = null;
  if (v !== null && !(v && v.disabled)) {
    let r;
    try { r = await hub.checkLogin(v ? v.username : username, password, req); } catch (e) { if (e instanceof hub.HubDown) throw new HttpError(503, A.MSG.hubDownLogin); throw e; }
    if (r.status === 'guest') throw new HttpError(403, A.MSG.guest);
    if (r.status === 'blocked') throw new HttpError(403, A.MSG.blocked);
    if (r.status === 'ok') user = r.user;
  }
  if (!user) { L.failedPassword(req.visitorIp, key); throw new HttpError(401, A.MSG.wrong); }
  const done = await merge(a.id, user);                    // "linked once" is refused only now, after the password proved right
  await module.exports.hooks.linked(done, 'person');
  const row = await A.accountById(done.rowId);
  const sig = (await db.hubById(user.id) || {}).pw_sig || null;
  const token = await A.issueSignIn(A.asConn, row, sig);   // this device: the Ghost-Hub account now; other devices are told once
  console.log(`linked by its person: account ${done.accountId} → hub ${user.id}`);
  // "Ghost-Hub's own X account is a separate account": Ghost-Hub has an account with the old name that isn't the one linked to
  const same = done.from ? await db.hubByName(done.from).catch(() => null) : null;
  const separate = !!(same && Number(same.id) !== Number(user.id));
  return { status: 200, body: { linked: true, from: done.from, separate, ...(await A.signedInBody(row)) }, cookie: A.setCookie(req, token), row };
}

/** POST /api/account/link-request {id, accept, password?}: the Ghost-Gallery account's person answers an admin's request. */
async function answerRequest(req, s, body) {
  const a = s.account;
  if (a.hub_user_id != null) throw new HttpError(409, MSG.notWaiting);
  const lr = await A.waitingRequest(a.id);
  if (!lr || String(lr.id) !== String(body.id)) throw new HttpError(409, MSG.notWaiting);
  if (body.accept !== true) {
    await db.q("UPDATE link_requests SET state = 'declined' WHERE id = ? AND state = 'waiting'", [lr.id]);
    await module.exports.hooks.requestAnswered(lr, a, false);
    console.log(`link request ${lr.id} declined by account ${a.id}`);
    return { status: 200, body: { linked: false } };
  }
  await A.checkOwnPassword(req, a, body.password);            // the Ghost-Gallery account's OWN password, counted like any other
  // everything the request was checked for, again
  const h = await db.hubById(lr.hub_user_id);
  if (h === null || (h && (h.disabled || h.guest || h.blocked))) throw new HttpError(409, MSG.cantNow);
  const name = h ? h.username : lr.hub_name;
  const done = await merge(a.id, { id: Number(lr.hub_user_id), username: name });
  await module.exports.hooks.linked(done, 'request', lr);
  // this device is logged OUT: logging in to the Ghost-Hub account takes its own password
  await db.q('DELETE FROM sign_ins WHERE token_hash = ?', [s.tokenHash]);
  console.log(`link request ${lr.id} accepted: account ${done.accountId} → hub ${lr.hub_user_id}`);
  return { status: 200, body: { linked: true, from: done.from, to: name }, cookie: A.clearCookie(req) };
}

module.exports = { merge, linkByPerson, answerRequest, children, extraChildren: [], MSG, hooks: { linked: async () => {}, requestAnswered: async () => {} } };
