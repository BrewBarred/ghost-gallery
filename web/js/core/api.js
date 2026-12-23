// Talking to the Ghost Gallery API (relative URLs: the app lives under /gallery/ on ghost-server.nz).
// Sign-in follows the ghost-hub SPA contract (hub-sso/spa-snippet.js): take ?token= out of the address bar, hand it to our API once,
// then ask /api/me. The token is never stored by the page itself; the API keeps it in an HttpOnly cookie.
const API = './api';

export class HubDown extends Error {}
export class Blocked extends Error {}   // signed in at the hub, but switched off for the gallery on the admin portal's Users page

// a 403 from the API that says the person is switched off for the gallery, as an error to show; null for any other 403
async function blockedFrom(r) {
  try { const b = await r.json(); return b.blocked ? new Blocked(b.error || 'Ghost-Gallery is switched off for your account.') : null; }
  catch (e) { return null; }
}

export async function signIn() {
  const q = new URLSearchParams(location.search);
  const token = q.get('token');
  if (token) {
    q.delete('token');
    const rest = q.toString();
    history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
    let s = null;
    try {
      s = await fetch(API + '/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    } catch (e) { /* /me below reports it */ }
    if (s && s.status === 403) { const b = await blockedFrom(s); if (b) throw b; }   // not an older cookie's account instead
  }
  let r;
  try { r = await fetch(API + '/me', { credentials: 'same-origin', cache: 'no-store' }); } catch (e) { throw new HubDown('The gallery server is unreachable.'); }
  if (r.status === 401) return null;
  if (r.status === 403) { const b = await blockedFrom(r); if (b) throw b; }
  if (r.status === 503) throw new HubDown('Ghost-Hub is unreachable, try again shortly.');
  if (!r.ok) throw new HubDown('Sign-in check failed (HTTP ' + r.status + ').');
  return r.json();   // { user, vault: {linked, name}, version }
}

export function hubLoginUrl() {
  const h = location.hostname;
  return (h === 'ghost-server.nz' || h.endsWith('.ghost-server.nz') ? 'https://ghost-server.nz' : 'http://ghost.hub') + '/login';
}

export async function logout() {
  await fetch(API + '/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
}

async function json(r) {
  if (!r.ok) {
    let msg = 'HTTP ' + r.status;
    try { msg = (await r.json()).error || msg; } catch (e) { /* not JSON */ }
    const err = new Error(msg); err.status = r.status; throw err;
  }
  return r.json();
}

export const getSettings = () => fetch(API + '/settings', { credentials: 'same-origin', cache: 'no-store' }).then(json);
export const putSettings = (settings) => fetch(API + '/settings', { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings }) }).then(json);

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
