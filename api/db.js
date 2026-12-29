'use strict';
// The gallery's own database (ghost_gallery) and the read-only view of Ghost-Hub accounts (ghost_hub.ghost_gallery_users).
// The API makes and upgrades its tables when it starts. Times are written from JavaScript as UTC (never NOW() in SQL), so the
// database's own time zone doesn't matter.
const fs = require('node:fs');
const C = require('./config');

let pool = null;
let schemaReady = false;
let schemaError = null;

class DbDown extends Error {}

function getPool() {
  if (!pool) {
    const mysql = require('mysql2/promise');
    let password = '';
    try { password = C.DB.passwordFile ? fs.readFileSync(C.DB.passwordFile, 'utf8').trim() : ''; } catch (e) { console.error('cannot read DB_PASSWORD_FILE:', e.code); }
    pool = mysql.createPool({
      host: C.DB.host, port: C.DB.port, socketPath: C.DB.socketPath, user: C.DB.user, password, database: C.DB.database,
      connectionLimit: 8, connectTimeout: 5000, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: false,
      allowPublicKeyRetrieval: true,   // ghost-mysql's normal login (caching_sha2_password) without TLS needs the server's key
      charset: 'utf8mb4_unicode_ci',
    });
  }
  return pool;
}

const DOWN_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'PROTOCOL_CONNECTION_LOST', 'ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR', 'POOL_CLOSED']);
const isDown = (e) => e && (DOWN_CODES.has(e.code) || e.fatal === true);

async function q(sql, args = []) {
  if (!schemaReady) throw new DbDown(schemaError || 'the database is not ready yet');
  try { const [rows] = await getPool().query(sql, args); return rows; } catch (e) { if (isDown(e)) throw new DbDown(e.code); throw e; }
}

/** One transaction: fn(conn) gets a connection whose query() returns rows; anything thrown rolls everything back. */
async function tx(fn) {
  if (!schemaReady) throw new DbDown(schemaError || 'the database is not ready yet');
  let c;
  try { c = await getPool().getConnection(); } catch (e) { throw isDown(e) ? new DbDown(e.code) : e; }
  const conn = { query: async (sql, args = []) => (await c.query(sql, args))[0] };
  try {
    await c.beginTransaction();
    const r = await fn(conn);
    await c.commit();
    return r;
  } catch (e) {
    try { await c.rollback(); } catch (e2) { /* the connection is gone: MySQL rolls back by itself */ }
    throw e;
  } finally { c.release(); }
}

// --- the view of Ghost-Hub accounts ---------------------------------------------------------------------------------------------
// Without it everything still works: say so once in the log, check blocked people at log in only, and look again every 5 minutes.
let viewOk = null, viewCheckedAt = 0;
const VIEW_GONE = new Set(['ER_NO_SUCH_TABLE', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR', 'ER_VIEW_INVALID', 'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_BAD_FIELD_ERROR']);
const COLS = 'id, username, disabled, guest, pw_sig, is_admin, blocked';
const asHubRow = (r) => r && ({ id: Number(r.id), username: r.username, disabled: !!Number(r.disabled), guest: !!Number(r.guest), pw_sig: r.pw_sig, is_admin: !!Number(r.is_admin), blocked: !!Number(r.blocked) });

async function view(where, args) {
  if (viewOk === false && Date.now() - viewCheckedAt < 5 * 60 * 1000) return undefined;
  try {
    const rows = await q(`SELECT ${COLS} FROM ${C.HUB_VIEW} WHERE ${where}`, args);
    if (viewOk === false) console.log(`the view ${C.HUB_VIEW} works now`);
    viewOk = true;
    return rows.map(asHubRow);
  } catch (e) {
    if (!VIEW_GONE.has(e.code)) throw e;
    if (viewOk !== false) console.warn(`the view ${C.HUB_VIEW} isn't there (${e.code}): run deploy/sql/gallery-hub.sql as MySQL root. Until then Ghost-Hub accounts are checked at log in only.`);
    viewOk = false; viewCheckedAt = Date.now();
    return undefined;
  }
}
/** Ghost-Hub account by id: a row, null (no such account), or undefined (no view). */
async function hubById(id) { const r = await view('id = ?', [id]); return r === undefined ? undefined : r[0] || null; }
/** Ghost-Hub account by username (any case): a row, null, or undefined (no view). */
async function hubByName(name) { const r = await view('username = ?', [name]); return r === undefined ? undefined : r[0] || null; }
const viewWorks = () => viewOk === true;

// --- tables ------------------------------------------------------------------------------------------------------------------
async function hubIdType(c) {
  const [rows] = await c.query("SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'id'", [C.HUB_DB_NAME]);
  const t = rows[0] && String(rows[0].t).toUpperCase();
  return t && /^(TINY|SMALL|MEDIUM|BIG)?INT( UNSIGNED)?$/.test(t.replace(/\(\d+\)/, '')) ? t.replace(/\(\d+\)/, '') : 'INT';
}

function tables(T, H) {
  const tail = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
  return [
    `CREATE TABLE IF NOT EXISTS accounts (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(64) NOT NULL,
      name_key VARCHAR(80) NOT NULL,
      pass_hash VARCHAR(100) NOT NULL,
      hub_user_id ${T} NULL,
      linked_from VARCHAR(64) NULL,
      settings MEDIUMTEXT NULL,
      settings_at DATETIME(3) NULL,
      email VARCHAR(254) NULL,
      email_pending VARCHAR(254) NULL,
      email_vt VARCHAR(120) NULL,
      reset_vt VARCHAR(120) NULL,
      banned_at DATETIME(3) NULL,
      ban_reason VARCHAR(200) NULL,
      created_at DATETIME(3) NOT NULL,
      last_seen DATETIME(3) NULL,
      UNIQUE KEY name_key (name_key),
      UNIQUE KEY hub_user_id (hub_user_id),
      UNIQUE KEY email (email),
      CONSTRAINT accounts_hub_user FOREIGN KEY (hub_user_id) REFERENCES ${H}.users (id) ON DELETE CASCADE
    ) ${tail}`,
    `CREATE TABLE IF NOT EXISTS sign_ins (
      token_hash CHAR(64) NOT NULL PRIMARY KEY,
      account_id BIGINT UNSIGNED NOT NULL,
      hub_user_id ${T} NULL,
      hub_pw_sig CHAR(64) NULL,
      created_at DATETIME(3) NOT NULL,
      last_used DATETIME(3) NOT NULL,
      ended VARCHAR(16) NULL,
      KEY account_id (account_id),
      CONSTRAINT sign_ins_account FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE
    ) ${tail}`,
    `CREATE TABLE IF NOT EXISTS linked_names (
      name_key VARCHAR(80) NOT NULL PRIMARY KEY,
      hub_user_id ${T} NOT NULL,
      linked_at DATETIME(3) NOT NULL,
      KEY hub_user_id (hub_user_id),
      CONSTRAINT linked_names_hub_user FOREIGN KEY (hub_user_id) REFERENCES ${H}.users (id) ON DELETE CASCADE
    ) ${tail}`,
    `CREATE TABLE IF NOT EXISTS link_requests (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      account_id BIGINT UNSIGNED NOT NULL,
      hub_user_id ${T} NOT NULL,
      hub_name VARCHAR(64) NOT NULL,
      asked_by VARCHAR(64) NOT NULL,
      state ENUM('waiting','declined') NOT NULL DEFAULT 'waiting',
      at DATETIME(3) NOT NULL,
      UNIQUE KEY account_id (account_id),
      CONSTRAINT link_requests_account FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE,
      CONSTRAINT link_requests_hub_user FOREIGN KEY (hub_user_id) REFERENCES ${H}.users (id) ON DELETE CASCADE
    ) ${tail}`,
  ];
}

/** Make the tables; until it works every call answers 503, and it tries again every 10 s. */
async function ensureSchema() {
  try {
    const c = await getPool().getConnection();
    try {
      const T = await hubIdType(c);
      for (const ddl of tables(T, C.HUB_DB_NAME)) await c.query(ddl);
      for (const extra of module.exports.extraTables) await c.query(extra(T, C.HUB_DB_NAME));
    } finally { c.release(); }
    schemaReady = true; schemaError = null;
    console.log('database ready');
    return true;
  } catch (e) {
    const hint = /CREATE command denied|REFERENCES command denied|ER_TABLEACCESS_DENIED|ER_COLUMNACCESS_DENIED|denied/i.test(e.message)
      ? ': give the API its rights first (run deploy/sql/gallery-hub.sql as MySQL root)' : '';
    if (schemaError !== e.message) console.error('the database is not ready (' + (e.code || '') + ' ' + e.message + ')' + hint + '; trying again every 10 s');
    schemaError = e.message;
    setTimeout(ensureSchema, 10000).unref();
    return false;
  }
}

async function close() { if (pool) { const p = pool; pool = null; schemaReady = false; await p.end().catch(() => {}); } }

module.exports = { q, tx, hubById, hubByName, viewWorks, ensureSchema, close, DbDown, ready: () => schemaReady, extraTables: [] };
