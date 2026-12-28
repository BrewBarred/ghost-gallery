// The first script in <head>: take a tile's ?token= (and a Ghost-Mailer link's ?gm_verification=) out of the address before
// anything else runs, and keep them in memory only. A file, so the page's script-src 'self' allows it.
(function () { try {
  var q = new URLSearchParams(location.search), t = q.get('token'), v = q.get('gm_verification');
  if (t === null && v === null && q.get('gm_status') === null) return;
  q.delete('token'); q.delete('gm_verification'); q.delete('gm_status');
  var rest = q.toString();
  history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
  if (t && /^[0-9a-f]{64}$/.test(t)) window.GHOST_HUB_HANDOVER = t;          // → POST ./api/hub/session {token}, once
  if (v && /^vt_[A-Za-z0-9_-]{6,100}$/.test(v)) window.GM_VERIFICATION = v;  // a reset or email link (Ghost-Mailer)
} catch (e) {} })();
