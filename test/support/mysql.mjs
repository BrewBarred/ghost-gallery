// A throwaway MySQL 8 for the tests: its own data folder and port, never the server's database.
// The first run initialises a template data folder in test/.out/mysql-template (about 15 s); later runs copy it (about 1 s).
// Then it builds a small ghost_hub (users, hub_services, service_access: the columns the gallery relies on) and runs the same SQL
// files Eli runs on the server (deploy/mysql-setup.sql, deploy/sql/gallery-hub.sql), so those files are tested too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'api', 'package.json'));
const mysql = require('mysql2/promise');
const MYSQLD = ['/usr/sbin/mysqld', '/usr/local/mysql/bin/mysqld', '/usr/bin/mysqld'].find((p) => fs.existsSync(p));
export const DB_PASSWORD = 'test-password-for-the-throwaway-db';

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const asRoot = process.getuid && process.getuid() === 0;

function template() {
  const dir = path.join(ROOT, 'test', '.out', 'mysql-template');
  if (fs.existsSync(path.join(dir, 'mysql.ibd')) || fs.existsSync(path.join(dir, 'ibdata1'))) return dir;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const r = spawnSync(MYSQLD, ['--no-defaults', '--initialize-insecure', '--datadir=' + dir, ...(asRoot ? ['--user=root'] : [])], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('mysqld --initialize failed: ' + (r.stderr || r.stdout));
  return dir;
}

export async function startMysql() {
  if (!MYSQLD) throw new Error('MySQL is not installed here (apt-get install mysql-server-8.0)');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-mysql-'));
  const data = path.join(tmp, 'data');
  fs.cpSync(template(), data, { recursive: true });
  const port = await freePort();
  const sock = path.join(tmp, 'mysql.sock');
  const proc = spawn(MYSQLD, ['--no-defaults', '--datadir=' + data, '--port=' + port, '--bind-address=127.0.0.1', '--socket=' + sock,
    '--mysqlx=OFF', '--skip-log-bin', '--innodb-buffer-pool-size=32M', '--innodb-log-buffer-size=4M', '--performance-schema=OFF',
    '--pid-file=' + path.join(tmp, 'mysqld.pid'), '--log-error=' + path.join(tmp, 'error.log'), '--secure-file-priv=', ...(asRoot ? ['--user=root'] : [])],
  { stdio: 'ignore' });
  let root = null;
  for (let i = 0; i < 300 && !root; i++) {
    try { root = await mysql.createConnection({ socketPath: sock, user: 'root', multipleStatements: true }); } catch (e) { await new Promise((r) => setTimeout(r, 100)); }
  }
  if (!root) { proc.kill('SIGKILL'); throw new Error('the test MySQL did not start: ' + fs.readFileSync(path.join(tmp, 'error.log'), 'utf8').slice(-2000)); }

  // the parts of ghost_hub the gallery reads (column types as on the server: users.id INT)
  await root.query(`
    CREATE DATABASE ghost_hub CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
    CREATE TABLE ghost_hub.users (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, username VARCHAR(50) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL DEFAULT '', first_name VARCHAR(50) NULL, is_admin TINYINT(1) NOT NULL DEFAULT 0, email VARCHAR(255) NULL);
    CREATE TABLE ghost_hub.hub_services (svc_key VARCHAR(40) NOT NULL PRIMARY KEY, name VARCHAR(60) NOT NULL);
    CREATE TABLE ghost_hub.service_access (user_id INT NOT NULL, svc_key VARCHAR(40) NOT NULL, blocked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      blocked_by VARCHAR(50) NULL, PRIMARY KEY (user_id, svc_key),
      CONSTRAINT service_access_user FOREIGN KEY (user_id) REFERENCES ghost_hub.users (id) ON DELETE CASCADE,
      CONSTRAINT service_access_svc FOREIGN KEY (svc_key) REFERENCES ghost_hub.hub_services (svc_key) ON DELETE CASCADE ON UPDATE CASCADE);
    INSERT INTO ghost_hub.hub_services VALUES ('gallery', 'Ghost-Gallery');
  `);
  // Eli's files, as he runs them (the password in place of CHANGE_ME)
  const setup = fs.readFileSync(path.join(ROOT, 'deploy', 'mysql-setup.sql'), 'utf8').replaceAll('CHANGE_ME', DB_PASSWORD);
  await root.query(setup);
  await root.query(fs.readFileSync(path.join(ROOT, 'deploy', 'sql', 'gallery-hub.sql'), 'utf8'));

  return {
    port, socket: sock, root, tmp, user: 'ghost_gallery', password: DB_PASSWORD,
    query: async (sql, args) => (await root.query(sql, args))[0],
    async stop() {
      try { await root.end(); } catch (e) { /* gone */ }
      proc.kill('SIGTERM');
      await new Promise((r) => { const t = setTimeout(() => { proc.kill('SIGKILL'); r(); }, 8000); proc.on('exit', () => { clearTimeout(t); r(); }); });
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}
