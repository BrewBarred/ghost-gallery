// A stand-in for Ghost-Hub's API (ghost_hub_api.php), answering as link-service.md's reference says: validate (with &service=,
// is_admin and the switched-off list), login, logout, forgot_password, svc_notify and svc_notify_remove. Accounts are the rows in the
// test MySQL's ghost_hub.users (bcrypt hashes; '' = the guest, a leading '!' = disabled), so the view the API reads agrees with it.
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bcrypt = createRequire(path.join(ROOT, 'api', 'package.json'))('bcryptjs');

export async function startMockHub({ db, hubKey = 'hub-key-for-tests' }) {
  const sessions = new Map();          // token -> user id
  const state = { down: false, hang: false, calls: [], notices: new Map(), forgot: new Map(), hubKey };
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString() || '{}')); } catch (e) { resolve({}); } }); });
  const userById = async (id) => (await db.query('SELECT * FROM ghost_hub.users WHERE id = ?', [id]))[0] || null;
  const blocked = async (id, svc) => !!(await db.query('SELECT 1 FROM ghost_hub.service_access WHERE user_id = ? AND svc_key = ?', [id, svc])).length;
  const asHub = (u) => ({ id: String(u.id), username: u.username, first_name: u.first_name, is_admin: u.is_admin ? '1' : '0', picture: '/ghost-icon.svg', picture_border: null });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    if (state.hang) return;                                       // never answers: the API's timeout must kick in
    if (state.down) { res.writeHead(502); res.end('Bad Gateway'); return; }
    if (url.pathname !== '/php/ghost-hub/ghost_hub_api.php') { res.writeHead(404); res.end(); return; }
    const action = url.searchParams.get('action');
    state.calls.push({ action, service: url.searchParams.get('service'), xff: req.headers['x-forwarded-for'] || null, ua: req.headers['user-agent'] || null });
    try {
      if (action === 'validate') {
        const id = sessions.get(req.headers['x-session-token']);
        const u = id ? await userById(id) : null;
        if (!u || u.password_hash.startsWith('!')) return json(res, 200, { valid: false });
        const svc = url.searchParams.get('service');
        if (svc && await blocked(u.id, svc)) return json(res, 200, { valid: false, reason: 'blocked' });
        return json(res, 200, { valid: true, user: { ...asHub(u), is_guest: u.password_hash === '' } });
      }
      if (action === 'login' && req.method === 'POST') {
        const b = await body(req);
        const u = (await db.query('SELECT * FROM ghost_hub.users WHERE username = ?', [String(b.username || '')]))[0];
        const ok = u && !u.password_hash.startsWith('!') && (u.password_hash === '' ? b.password === '' : bcrypt.compareSync(String(b.password || ''), u.password_hash));
        if (!ok) return json(res, 401, { success: false, error: 'Invalid username or password' });
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, u.id);
        return json(res, 200, { success: true, token, username: u.username, first_name: u.first_name, last_name: null, is_admin: !!u.is_admin, is_guest: u.password_hash === '' });
      }
      if (action === 'logout') { sessions.delete(req.headers['x-session-token']); return json(res, 200, { success: true }); }
      if (action === 'forgot_password' && req.method === 'POST') {
        const b = await body(req);
        const ip = req.headers['x-forwarded-for'] || '?';
        const n = (state.forgot.get(ip) || 0) + 1; state.forgot.set(ip, n);
        state.calls[state.calls.length - 1].login = b.login;
        if (n > 5) return json(res, 429, { success: false, error: 'Too many reset requests' });
        return json(res, 200, { success: true });
      }
      if (action === 'svc_notify' || action === 'svc_notify_remove') {
        if (req.headers['x-service-key'] !== state.hubKey) return json(res, 401, { error: 'bad key' });
        const b = await body(req);
        state.calls[state.calls.length - 1].body = b;
        if (action === 'svc_notify') { for (const to of [].concat(b.to)) state.notices.set(b.ref + ':' + to, { to, text: b.text, path: b.path, ref: b.ref }); return json(res, 200, { sent: [].concat(b.to), skipped: [] }); }
        let removed = 0;
        for (const k of [...state.notices.keys()]) if (k.startsWith(b.ref + ':') && (b.to == null || k === b.ref + ':' + b.to)) { state.notices.delete(k); removed++; }
        return json(res, 200, { removed });
      }
      json(res, 404, { error: 'unknown action' });
    } catch (e) { json(res, 500, { error: e.message }); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port, state, url: `http://127.0.0.1:${port}/php/ghost-hub/ghost_hub_api.php`,
    /** a hub session for a user, like a tile's hand-over or the hub's own cookie (a fixed token, if given) */
    session(userId, token = crypto.randomBytes(32).toString('hex')) { sessions.set(token, userId); return token; },
    endSession(token) { sessions.delete(token); },
    /** add a Ghost-Hub account; password '' makes a guest */
    async addUser(username, password, { admin = false, first = null } = {}) {
      const hash = password === '' ? '' : bcrypt.hashSync(password, 4);
      const r = await db.query('INSERT INTO ghost_hub.users (username, password_hash, first_name, is_admin) VALUES (?,?,?,?)', [username, hash, first, admin ? 1 : 0]);
      return r.insertId;
    },
    async setPassword(id, password) { await db.query('UPDATE ghost_hub.users SET password_hash = ? WHERE id = ?', [bcrypt.hashSync(password, 4), id]); },
    async disable(id) { await db.query("UPDATE ghost_hub.users SET password_hash = CONCAT('!', password_hash) WHERE id = ?", [id]); },
    async switchOff(id, on = true) {
      if (on) await db.query("INSERT IGNORE INTO ghost_hub.service_access (user_id, svc_key, blocked_by) VALUES (?, 'gallery', 'Ghost')", [id]);
      else await db.query("DELETE FROM ghost_hub.service_access WHERE user_id = ? AND svc_key = 'gallery'", [id]);
    },
    async remove(id) { await db.query('DELETE FROM ghost_hub.users WHERE id = ?', [id]); },
    stop: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  };
}
