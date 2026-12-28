// Talking to the Ghost-Gallery API (relative URLs: the app lives under /gallery/ on ghost-server.nz).
// Accounts follow the account standard: the page never sees a password again after sending it, nor any token: the API keeps the
// device's sign-in in an HttpOnly cookie. A 401 that says why (closed, password, linked) is passed to whoever listens (main.js).
const API = './api';

export class ApiError extends Error {
  constructor(status, body) { super((body && body.error) || (status ? 'HTTP ' + status : "Couldn't reach the server. Check your connection and try again.")); this.status = status; this.body = body || {}; }
}
const listeners = new Set();
/** fn({account:'closed'|'password'|'linked', to?, error}) when the server says this device was logged out from elsewhere */
export const onSignedOut = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

async function call(method, path, body) {
  let r;
  try {
    r = await fetch(API + path, { method, credentials: 'same-origin', cache: 'no-store',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch (e) { throw new ApiError(0, null); }
  let data = null;
  try { data = await r.json(); } catch (e) { /* not JSON */ }
  if (!r.ok) {
    const err = new ApiError(r.status, data);
    if (r.status === 401 && data && ['closed', 'password', 'linked'].includes(data.account)) for (const fn of listeners) fn(data);
    throw err;
  }
  return data;
}

export const account = {
  health: () => call('GET', '/health'),
  who: () => call('GET', '/account'),
  hub: () => call('GET', '/hub'),
  hubSession: (b = {}) => call('POST', '/hub/session', b),
  login: (username, password) => call('POST', '/login', { username, password }),
  create: (b) => call('POST', '/accounts', b),
  logout: () => call('POST', '/logout', {}),
  changePassword: (current, password) => call('POST', '/account/password', { current, password }),
  setEmail: (email, password) => call('POST', '/account/email', { email, password }),
  link: (username, password) => call('POST', '/account/link', { username, password }),
  answer: (id, accept, password) => call('POST', '/account/link-request', { id, accept, password }),
  deleteData: (password) => call('POST', '/account/delete', { password }),
  forgot: (login) => call('POST', '/forgot-password', { login }),
  reset: (verification, password) => call('POST', '/reset-password', { verification, password }),
  confirmEmail: (verification) => call('POST', '/email/confirm', { verification }),
};

/** the admin API (admin.html): the same server code Ghost-Admin's Services page calls */
export const adminApi = (method, path, body) => call(method, '/admin/v1' + path, body);

/** where Ghost-Hub's own pages are, seen from here: ghost-server.nz outside, http://ghost.hub at home */
export const hubBase = () => (location.hostname === 'ghost-server.nz' || location.hostname.endsWith('.ghost-server.nz') ? 'https://ghost-server.nz' : 'http://ghost.hub');

async function json(r) {
  if (!r.ok) {
    let msg = 'HTTP ' + r.status;
    try { msg = (await r.json()).error || msg; } catch (e) { /* not JSON */ }
    const err = new Error(msg); err.status = r.status; throw err;
  }
  return r.json();
}

export const getSettings = () => call('GET', '/settings');
export const putSettings = (settings) => call('PUT', '/settings', { settings });

const qp = (p) => encodeURIComponent(p || '');
const post = (op, body) => fetch(`${API}/vault/${op}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(json);

export const vault = {
  /** Calls onFile({p, s, m}) for every media file below path, streaming. */
  async walk(path, onFile, signal) {
    const r = await fetch(`${API}/vault/walk?path=${qp(path)}`, { credentials: 'same-origin', cache: 'no-store', signal });
    if (!r.ok) await json(r);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line) onFile(JSON.parse(line));
      }
    }
    if (buf.trim()) onFile(JSON.parse(buf));
  },
  list: (path) => fetch(`${API}/vault/list?path=${qp(path)}`, { credentials: 'same-origin', cache: 'no-store' }).then(json),
  stat: (path) => fetch(`${API}/vault/stat?path=${qp(path)}`, { credentials: 'same-origin', cache: 'no-store' }).then(json),
  async file(path, { start, end } = {}) {
    const headers = start != null ? { Range: `bytes=${start}-${end != null ? end - 1 : ''}` } : {};
    const r = await fetch(`${API}/vault/file?path=${qp(path)}`, { credentials: 'same-origin', headers });
    if (!r.ok) await json(r);
    return r;
  },
  async put(path, blob, { overwrite = false, ifFp = null } = {}) {
    const headers = { 'X-Ghost-Gallery': '1', 'Content-Type': 'application/octet-stream' };
    if (ifFp) headers['X-If-Fp'] = ifFp;
    const r = await fetch(`${API}/vault/file?path=${qp(path)}&overwrite=${overwrite ? 1 : 0}`, { method: 'PUT', credentials: 'same-origin', headers, body: blob });
    return json(r);
  },
  mkdir: (path) => post('mkdir', { path }),
  move: (from, to, overwrite = false) => post('move', { from, to, overwrite }),
  trash: (path) => post('trash', { path }),
  purge: (path) => post('purge', { path }),
};
