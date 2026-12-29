// Shared bits for the API tests: a "device" with its own cookie jar and visitor address (the API trusts X-Forwarded-For from
// loopback in the tests, as it trusts ghost-net's proxies on the server).
import { start, TOKENS, PASSWORDS } from '../dev-server.mjs';
export { TOKENS, PASSWORDS };

let n = 0;
export async function setup(port, opts = {}) {
  const s = await start({ port, ...opts });
  const API = s.api + '/api';
  const device = (ip = `198.51.100.${(++n % 250) + 1}`) => {
    let jar = '';
    const req = async (method, path, body, headers = {}) => {
      const r = await fetch(API + path, {
        method, redirect: 'manual',
        headers: { 'X-Forwarded-For': ip, ...(jar ? { Cookie: jar } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const sc = r.headers.get('set-cookie');
      if (sc) { const v = sc.split(';')[0]; jar = /=$/.test(v) ? '' : v; }
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
      return { status: r.status, body: json, text, headers: r.headers, setCookie: sc };
    };
    return {
      ip, req,
      get: (p, h) => req('GET', p, undefined, h),
      post: (p, b = {}, h) => req('POST', p, b, h),
      get cookie() { return jar; }, set cookie(v) { jar = v; },
    };
  };
  const admin = (token = TOKENS.eli) => ({
    get: (p) => fetch(API + '/admin/v1' + p, { headers: { 'X-Session-Token': token, 'X-Ghost-Admin': 'eli' } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) })),
    post: (p, b = {}) => fetch(API + '/admin/v1' + p, { method: 'POST', headers: { 'X-Session-Token': token, 'X-Ghost-Admin': 'eli', 'Content-Type': 'application/json' }, body: JSON.stringify(b) })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) })),
  });
  const sql = (q, a) => s.db.query(q, a);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return { s, API, device, admin, sql, wait };
}

/** a Ghost-Gallery account and a device logged in with it */
export async function makeAccount(t, name, password = 'pw-' + name + '-123', extra = {}) {
  const d = t.device();
  const r = await d.post('/accounts', { username: name, password, ...extra });
  if (r.status !== 201) throw new Error(`could not make ${name}: ${r.status} ${r.text}`);
  return { d, r, password };
}
