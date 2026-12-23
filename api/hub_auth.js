'use strict';
/**
 * Ghost-Hub single sign-on for a service. Node 18+, no dependencies. Copy this file into your service.
 * Contract and background: docs/AUTH-AND-TOKENS.md.
 *
 * What it does:
 *   1. ?token=<hub token> in the URL (the hub puts it there when a tile has "token": true):
 *        validate with the hub -> set our own HttpOnly cookie holding that token -> 302 to the same URL without ?token=
 *        (server-rendered pages: authenticate()), or the page's JS posts it to the API (single-page apps: exchange()).
 *   2. else our cookie (SERVICE_COOKIE), else the hub's own cookie `gh_session` (only exists on https://ghost-server.nz):
 *        validate with the hub (cached for HUB_REVALIDATE_SECONDS, so logout / disable / expiry take effect within that time)
 *   3. else not signed in -> send the visitor to the hub's sign-in page.
 * The "session" is the hub token itself: nothing to store, survives restarts, and revocation at the hub is honoured.
 *
 * Ghost-Gallery addition (not in the ghost-hub template): validate asks for this service by its key (HUB_SERVICE_KEY), and a person
 * switched off for it on the admin portal's Users page makes validate() throw HubBlocked (ghost-hub docs/SERVICE-ADMIN.md §3).
 */

const HUB_VALIDATE_URL = process.env.HUB_VALIDATE_URL || 'http://ghost-hub/php/ghost-hub/ghost_hub_api.php?action=validate';
// The key on the portal's Services page. The hub answers {valid:false, reason:"blocked"} for someone switched off for it; a key the
// portal doesn't know yet changes nothing. HUB_SERVICE_KEY="" leaves it out.
const HUB_SERVICE_KEY = process.env.HUB_SERVICE_KEY ?? 'gallery';
const VALIDATE_URL = HUB_SERVICE_KEY && !/[?&]service=/.test(HUB_VALIDATE_URL)
  ? HUB_VALIDATE_URL + (HUB_VALIDATE_URL.includes('?') ? '&' : '?') + 'service=' + encodeURIComponent(HUB_SERVICE_KEY)
  : HUB_VALIDATE_URL;
const COOKIE_NAME = process.env.SERVICE_COOKIE || 'ghost_svc';                 // set to ghost_<yourservice>
const REVALIDATE_MS = Number(process.env.HUB_REVALIDATE_SECONDS || 60) * 1000;
const HUB_PUBLIC_URL = process.env.HUB_PUBLIC_URL || 'https://ghost-server.nz';
const HUB_LAN_URL = process.env.HUB_LAN_URL || 'http://ghost.hub';
const GUEST_NAME = 'Ghost-Guest';
const COOKIE_MAX_AGE = 72 * 3600;                                               // hub sessions last 72 h; the hub enforces it
const TOKEN_RE = /^[0-9a-f]{64}$/;                                              // what the hub issues

class HubUnreachable extends Error {}
class HubBlocked extends Error {}                                               // signed in at the hub, but switched off for this service

const cache = new Map();                                                        // token -> { user, at }

/** The hub's answer, tidied: ids/flags can arrive as numbers or strings depending on the PHP version. */
function normaliseUser(u) {
  return {
    id: Number(u.id),
    username: String(u.username),
    first_name: u.first_name == null ? null : String(u.first_name),
    is_admin: u.is_admin === true || Number(u.is_admin) === 1,
    is_guest: u.username === GUEST_NAME,                                        // the passwordless guest account
  };
}

/** user | null (token not valid). Throws HubUnreachable if the hub can't be asked (fail closed), HubBlocked if switched off here. */
async function validate(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const hit = cache.get(token);
  if (hit && Date.now() - hit.at < REVALIDATE_MS) return hit.user;
  let res;
  try {
    res = await fetch(VALIDATE_URL, { headers: { 'X-Session-Token': token }, signal: AbortSignal.timeout(3000) });
  } catch (e) {
    throw new HubUnreachable(e.message);
  }
  if (!res.ok) throw new HubUnreachable('hub answered HTTP ' + res.status);
  const body = await res.json().catch(() => null);
  if (!body) throw new HubUnreachable('hub reply was not JSON');
  if (!body.valid) {
    cache.delete(token);
    if (body.reason === 'blocked') throw new HubBlocked('switched off for ' + HUB_SERVICE_KEY);
    return null;
  }
  if (cache.size > 1000) cache.clear();                                         // keep memory bounded
  const user = normaliseUser(body.user);
  cache.set(token, { user, at: Date.now() });
  return user;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const isHttps = (req) => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';

function cookieHeader(value, req, maxAge) {
  return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${isHttps(req) ? '; Secure' : ''}`;
}
const clearCookieHeader = (req) => cookieHeader('', req, 0);

/**
 * A RELATIVE redirect target to the same page without ?token=. Never use an absolute path like "/page":
 * the hub strips your /<name>/ prefix, so "/page" would send the browser to the hub's root instead of your service.
 */
function cleanTarget(url) {
  const last = url.pathname.split('/').pop();
  return './' + last + url.search;
}

/** Cookie-only check (no ?token= handling, never redirects): use it for API calls. user | null. */
async function currentUser(req) {
  const cookies = parseCookies(req.headers.cookie);
  for (const name of [COOKIE_NAME, 'gh_session']) {
    if (cookies[name]) {
      const user = await validate(cookies[name]);
      if (user) return user;
    }
  }
  return null;
}

/**
 * For single-page apps (static page + API). The hub's ?token= lands on the STATIC page, so the page's JS posts it
 * to your API (see spa-snippet.js) and the API calls this. Returns { user, setCookie } or null if the token is no good.
 * Only call it for POST requests with Content-Type: application/json (see isJson): that blocks cross-site form posts.
 */
async function exchange(token, req) {
  const user = await validate(token);
  return user ? { user, setCookie: cookieHeader(token, req, COOKIE_MAX_AGE) } : null;
}

/** True for a request a plain cross-site <form> can't produce (they can't send application/json). Require it on POSTs. */
const isJson = (req) => /^application\/json\b/i.test(String(req.headers['content-type'] || ''));

/**
 * For server-rendered pages. Returns { user, redirect?, setCookie? }. If `redirect` is set, answer 302 with it
 * (and `setCookie`) and stop. `user` is null when nobody valid is signed in. Throws HubUnreachable if the hub is down.
 */
async function authenticate(req) {
  const url = new URL(req.url, 'http://placeholder');
  const handed = url.searchParams.get('token');
  if (handed) {
    const user = await validate(handed);
    if (user) {
      url.searchParams.delete('token');
      return { user, redirect: cleanTarget(url), setCookie: cookieHeader(handed, req, COOKIE_MAX_AGE) };
    }
  }
  return { user: await currentUser(req) };
}

/** Where to send someone who is not signed in: the hub's sign-in page, public or home address to match how they arrived. */
function hubLoginUrl(req) {
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  const outside = host === 'ghost-server.nz' || host.endsWith('.ghost-server.nz');
  return (outside ? HUB_PUBLIC_URL : HUB_LAN_URL) + '/login';
}

module.exports = { authenticate, currentUser, exchange, isJson, validate, hubLoginUrl, clearCookieHeader, HubUnreachable, HubBlocked, COOKIE_NAME };
