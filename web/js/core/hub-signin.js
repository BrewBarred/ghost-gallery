/**
 * Browser side of Ghost Hub sign-in, for a static page + API service. Copy into your page's JS.
 * Contract and background: docs/AUTH-AND-TOKENS.md.   Server side: exchange() / currentUser() in hub_auth.js (or the python/php twin).
 *
 * The hub opens your page as  <page>?token=<hub token>  (when the tile has "token": true). Static files can't read that, so:
 *   1. take the token out of the address bar immediately (history, bookmarks, screenshots, Referer),
 *   2. hand it to YOUR API once: POST <apiBase>/session {"token":...}  -> the API validates it with the hub and sets your cookie,
 *   3. ask your API who is signed in: GET <apiBase>/me  -> {"user":{id,username,first_name,is_admin,is_guest}} or 401.
 *
 * apiBase is RELATIVE ("./api") on purpose. On https://ghost-server.nz your service lives under /<name>/ and the hub strips that
 * prefix before the request reaches you; on http://ghost.<name> there is no prefix. Only a relative URL works in both places.
 */
async function hubSignIn(apiBase = './api') {
  const q = new URLSearchParams(location.search);
  const token = q.get('token');
  if (token) {
    q.delete('token');
    const rest = q.toString();
    history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);   // keeps your other params and #hash
    try {
      await fetch(apiBase + '/session', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },   // required by the API: a cross-site <form> can't send it
        body: JSON.stringify({ token }),
      });
    } catch (e) { /* API unreachable: fall through, /me below will fail the same way and the caller shows an error */ }
  }
  const r = await fetch(apiBase + '/me', { credentials: 'same-origin', cache: 'no-store' });
  if (r.status === 401) return null;                       // not signed in (no cookie, or the hub session has ended)
  if (!r.ok) throw new Error('sign-in check failed: HTTP ' + r.status);   // 503 = the hub is unreachable: show an error, don't bounce to login
  return (await r.json()).user;
}

/** The hub's sign-in page, public or home address to match how this page was reached. */
function hubLoginUrl() {
  const h = location.hostname;
  return (h === 'ghost-server.nz' || h.endsWith('.ghost-server.nz') ? 'https://ghost-server.nz' : 'http://ghost.hub') + '/login';
}

/* Usage, once at start-up:
 *   let user;
 *   try { user = await hubSignIn(); } catch (e) { showError('Ghost Hub is unreachable, try again shortly.'); return; }
 *   if (!user) { location.href = hubLoginUrl(); return; }
 *   // key your own data by user.id, never by username
 */
