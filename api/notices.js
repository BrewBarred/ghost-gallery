// Account notices (ghost-hub's account standard, "Account notices"). Two things about an account matter too much to miss:
// - A Ghost-Gallery account's email address was changed or taken off, by an admin or from the account itself: the person is told
//   inside the gallery, once in each browser. The server only lists notices (for 90 days); the browser keeps count of the ones it has
//   shown, so someone who got into the account can't tick a notice away before its person sees it. Nothing is emailed to the old address.
// - An admin sent a link request: besides its own box in the gallery, the Ghost-Hub account it's for gets a line on Ghost-Hub's bell
//   (svc_notify with the hub key), taken off again when the request is declined, taken back, replaced or too old, or the account is
//   deleted or linked by its person. No hub key, or the hub not answering: logged, and the request carries on without it.
'use strict';
const db = require('./db');
const A = require('./accounts');
const L = require('./linking');
const mail = require('./mailer');
const hub = require('./hub');
const C = require('./config');

const KEEP_DAYS = 90;
const DAY = 86400e3;

db.extraTables.push((T, H, tail = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci') => `
  CREATE TABLE IF NOT EXISTS notices (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    account_id BIGINT UNSIGNED NOT NULL,
    kind VARCHAR(16) NOT NULL,
    account_name VARCHAR(64) NOT NULL,
    email_masked VARCHAR(120) NULL,
    by_admin VARCHAR(64) NULL,
    at DATETIME(3) NOT NULL,
    KEY account_at (account_id, at),
    CONSTRAINT notices_account FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE
  ) ${tail}`);

/** s…@example.com: enough for the person to recognise, not enough for anyone else */
function maskEmail(email) {
  const [u, d] = String(email).split('@');
  return (u ? u[0] : '') + '…@' + (d || '');
}

// An email address was changed, added by an admin, or removed. `email` is the new address (null = removed); `admin` the admin's
// username, or null when it was done from the account itself. Returns the notice's id: the answer to the change carries it, so the
// page that made the change doesn't tell the same person again.
mail.hooks.emailChanged = async (a, email, admin) => {
  const r = await db.q('INSERT INTO notices (account_id, kind, account_name, email_masked, by_admin, at) VALUES (?,?,?,?,?,?)',
    [a.id, 'email', a.name, email ? maskEmail(email) : null, admin || null, new Date()]);
  return Number(r.insertId);
};

// What the page shows (the ones this browser hasn't shown yet): newest last
A.hooks.noticesFor = async (a) => {
  const rows = await db.q('SELECT id, kind, account_name, email_masked, by_admin, at FROM notices WHERE account_id = ? AND at >= ? ORDER BY id',
    [a.id, new Date(Date.now() - KEEP_DAYS * DAY)]);
  return rows.map((n) => ({ id: Number(n.id), kind: n.kind, account: n.account_name, email: n.email_masked, by: n.by_admin, at: new Date(n.at).toISOString() }));
};

// Linking takes the notices along to the Ghost-Hub account, and the proof checks they all arrived
L.extraChildren.push({
  name: 'notices',
  ids: async (c, id) => (await c.query('SELECT id AS k FROM notices WHERE account_id = ?', [id])).map((r) => String(r.k)),
  move: (c, from, to) => c.query('UPDATE notices SET account_id = ? WHERE account_id = ?', [to, from]),
});

// --- link requests on Ghost-Hub's bell -------------------------------------------------------------------------------------------
const ref = (accountId) => 'link-' + accountId;
const quietly = (what, p) => p.catch((e) => console.log(`${what}: ${e.code || e.message}`));   // never fails the request itself

A.hooks.requestMade = async (lr, a) => {
  await quietly('svc_notify', hub.notify({ to: Number(lr.hub_user_id), ref: ref(a.id), path: '',
    text: `An admin asked to link the ${C.NAME} account ${a.name} to your Ghost-Hub account. To answer, log in to ${C.NAME} with that account.` }));
};
// declined, taken back, replaced, too old
A.hooks.requestGone = async (lr) => { await quietly('svc_notify_remove', hub.notifyRemove({ ref: ref(lr.account_id) })); };
L.hooks.requestAnswered = async (lr, a, accepted) => { if (!accepted) await quietly('svc_notify_remove', hub.notifyRemove({ ref: ref(lr.account_id) })); };
// linked: by accepting the request (the same line again, now saying so), or by its person (any request for it is gone)
L.hooks.linked = async (done, how, lr) => {
  if (how === 'request' && lr) {
    await quietly('svc_notify', hub.notify({ to: Number(lr.hub_user_id), ref: ref(lr.account_id), path: '',
      text: `The ${C.NAME} account ${done.from} is linked to your Ghost-Hub account now, with everything it had.` }));
  } else if (done && done.accountId != null) {
    await quietly('svc_notify_remove', hub.notifyRemove({ ref: ref(done.accountId) }));
  }
};
// the account was deleted (by its person or an admin), or unlinked: a waiting request for it can't be answered any more
A.hooks.accountGone = async (a) => { await quietly('svc_notify_remove', hub.notifyRemove({ ref: ref(a.id) })); };

// forget notices older than 90 days
const sweep = () => { if (db.ready()) db.q('DELETE FROM notices WHERE at < ?', [new Date(Date.now() - KEEP_DAYS * DAY)]).catch((e) => console.error('notice sweep failed:', e.code || e.message)); };
setInterval(sweep, Math.max(C.SIGNIN_SWEEP_MS, 60e3)).unref();

module.exports = { maskEmail, KEEP_DAYS };
