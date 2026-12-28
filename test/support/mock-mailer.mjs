// A stand-in for Ghost-Mailer's API (/api/v1): send, a verification's look, consume and cancel, with switches to press, expire or
// break a link and to answer 429, 500 or nothing. Templates come back with their purpose (password-reset → password_reset, …).
import http from 'node:http';
import crypto from 'node:crypto';

export async function startMockMailer({ key = 'mailer-key-for-tests' } = {}) {
  const state = { key, mode: 'ok', sent: [], verifications: new Map() };      // mode: ok | 429 | 500 | down | hang
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString() || '{}')); } catch (e) { resolve(null); } }); });
  const server = http.createServer(async (req, res) => {
    if (state.mode === 'hang') return;
    if (state.mode === 'down') { req.socket.destroy(); return; }
    if (req.headers.authorization !== 'Bearer ' + state.key) return json(res, 401, { ok: false, error: { code: 'unauthorized', message: 'bad key' } });
    const url = new URL(req.url, 'http://mock');
    if (url.pathname === '/api/v1/send' && req.method === 'POST') {
      if (state.mode === '429') return json(res, 429, { ok: false, error: { code: 'rate_limited', message: 'slow down' } });
      if (state.mode === '500') return json(res, 500, { ok: false, error: { code: 'internal', message: 'oops' } });
      const b = await body(req);
      const id = 'msg_' + crypto.randomBytes(6).toString('hex');
      const out = { ok: true, id };
      if (b.template) {
        const vt = 'vt_' + crypto.randomBytes(12).toString('base64url');
        state.verifications.set(vt, { purpose: b.template.replace(/-/g, '_'), status: 'pending', email: b.to && b.to.email, metadata: b.metadata || {}, redirect_url: b.redirect_url, hours: b.expires_in_hours });
        out.verification_id = vt;
      }
      state.sent.push({ ...b, id, verification_id: out.verification_id || null });
      return json(res, 202, out);
    }
    const m = url.pathname.match(/^\/api\/v1\/verifications\/(vt_[A-Za-z0-9_-]+)(\/consume|\/cancel)?$/);
    if (m) {
      const v = state.verifications.get(m[1]);
      if (!v) return json(res, 404, { ok: false, error: { code: 'not_found', message: 'no such link' } });
      const look = () => ({ purpose: v.purpose, status: v.status, email: v.email, metadata: v.metadata });
      if (!m[2] && req.method === 'GET') return json(res, 200, { ok: true, verification: look() });
      if (m[2] === '/consume' && req.method === 'POST') {
        if (v.status !== 'confirmed') return json(res, 409, { ok: false, error: { code: 'not_confirmed', message: 'not confirmed' } });
        v.status = 'consumed';
        return json(res, 200, { ok: true, verification: look() });
      }
      if (m[2] === '/cancel' && req.method === 'POST') { if (v.status === 'pending' || v.status === 'confirmed') v.status = 'cancelled'; return json(res, 200, { ok: true }); }
    }
    json(res, 404, { ok: false, error: { code: 'not_found', message: 'no such endpoint' } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port, state, url: `http://127.0.0.1:${port}`,
    /** the newest email to an address */
    last: (email) => [...state.sent].reverse().find((s) => s.to && s.to.email === email) || null,
    /** someone pressed the email's button */
    confirm(vt) { const v = state.verifications.get(vt); if (v && v.status === 'pending') v.status = 'confirmed'; return v; },
    expire(vt) { const v = state.verifications.get(vt); if (v) v.status = 'expired'; },
    status: (vt) => (state.verifications.get(vt) || {}).status,
    stop: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  };
}
