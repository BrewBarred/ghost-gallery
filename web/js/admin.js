// Ghost-Gallery's admin page (admin.html). Ghost-Admin opens it as admin.html?token=<a fresh Ghost-Hub session of the admin who
// clicked>; handover.js takes the token out of the address, the page hands it to the server once (POST ./api/hub/session), and from
// then on the gallery's own sign-in is used. Every request is checked on the server again (the hub view's is_admin, ≤60 s old).
// Users tab: Ghost-Gallery's own accounts only, through the same server code as /api/admin/v1. An admin can never link two accounts:
// they can only send a link request, which the account's person accepts with their own password, or declines.
import { h, icon, btn, modal, replaceKids, toast } from './ui/dom.js';
import { account, adminApi, ApiError } from './core/api.js';
import { frontDoor, switchDialog, errText } from './ui/account.js';
import { note } from './core/profile.js';

const NAME = 'Ghost-Gallery';
const app = document.getElementById('app');
const PER_PAGE = 50;
let info = { features: [] };
let me = null;
const view = { q: '', page: 1 };

document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';

const msg = (text, ...extra) => {
  app.classList.remove('door-mode'); app.classList.add('booting');
  replaceKids(app, h('div.boot', h('div.logo', icon('image')), h('h1', NAME + ' admin'), h('p', text), ...extra));
};
const back = () => h('p', h('a.btn.primary', { href: './' }, 'Open ' + NAME));
const again = () => h('p', h('button.btn.primary', { type: 'button', on: { click: () => location.reload() } }, 'Try again'));

async function boot() {
  const token = window.GHOST_HUB_HANDOVER || null;
  delete window.GHOST_HUB_HANDOVER; delete window.GM_VERIFICATION;
  msg('Opening…');
  let sent = { text: 'Log in with your Ghost-Hub account to open the admin page.' };
  try {
    if (token) {
      try { await handOver(token); }
      catch (e) {
        if (e instanceof ApiError && e.status === 401) sent = { text: e.message };     // an old or wrong hand-over: log in instead
        else if (e instanceof ApiError && e.status === 403) return msg(e.message, back());
        else throw e;
      }
    }
    const who = await account.who();
    me = who.account ? who : null;
    if (!me) {
      const health = await account.health().catch(() => ({}));
      const r = await frontDoor(app, { health, guestOk: false, sent });
      me = r.me;
    }
    info = await adminApi('GET', '/info');
  } catch (e) {
    if (e instanceof ApiError && e.status === 403) return msg('This page is for admins.', back());
    if (e instanceof ApiError && e.status === 401) return msg(e.message || 'That sign-in has ended. Open the admin page from Ghost-Admin again.', back());
    return msg(errText(e), again());
  }
  shell();
  load();
}

/** a hand-over from Ghost-Admin: log in with it, asking first if someone else is logged in on this browser */
async function handOver(token) {
  const cur = await account.who().catch(() => ({ account: null }));
  if (cur.account) {
    const peek = await account.hubSession({ token, peek: true });
    if (cur.account.kind === 'hub' && peek.who.username === cur.account.username) return;
    if (await switchDialog(peek.who.username, cur.account.username) !== 'switch') return;
  }
  await account.hubSession({ token });
  note.set('hubOff', null);
}

// --- the page ---------------------------------------------------------------------------------------------------------------------
const ui = {};
function shell() {
  ui.search = h('input.input.adm-search', { type: 'search', placeholder: 'Search usernames and email addresses', 'aria-label': 'Search accounts', maxlength: 100,
    on: { input: debounce(() => { view.q = ui.search.value.trim(); view.page = 1; load(); }, 300) } });
  ui.list = h('div.adm-list', { 'aria-live': 'polite' });
  ui.pager = h('div.adm-pager');
  ui.count = h('span.muted.small');
  replaceKids(app,
    h('header.adm-top',
      h('div.brand', icon('image'), h('span', NAME + ' admin')),
      h('nav.adm-tabs', { 'aria-label': 'Admin pages' }, h('a.adm-tab.active', { href: '#users', 'aria-current': 'page' }, 'Users')),
      h('div.adm-me', h('span.muted.small', 'Logged in as '), h('strong', me.account.username), h('a.btn.small', { href: './' }, 'Open ' + NAME))),
    h('main.adm-main',
      h('h1', 'Users'),
      h('p.muted', `${NAME}'s own accounts. Ghost-Hub accounts are managed on Ghost-Admin's Users page.`),
      h('div.adm-tools', ui.search, btn('Create account', () => createDialog(), 'primary', 'plus'), ui.count),
      ui.list, ui.pager));
  app.classList.remove('booting', 'door-mode');
  app.classList.add('adm');
}

async function load() {
  const qs = new URLSearchParams({ kind: 'service', page: String(view.page), per_page: String(PER_PAGE) });
  if (view.q) qs.set('q', view.q);
  let r;
  try { r = await adminApi('GET', '/accounts?' + qs); }
  catch (e) { replaceKids(ui.list, h('div.adm-empty', h('p', errText(e)), btn('Try again', load, 'small'))); return; }
  const first = r.total ? (r.page - 1) * r.per_page + 1 : 0, last = Math.min(r.total, r.page * r.per_page);
  ui.count.textContent = r.total === 1 ? '1 account' : `${r.total} accounts`;
  replaceKids(ui.list, r.accounts.length ? r.accounts.map(rowOf) : h('div.adm-empty', h('p', view.q ? 'No account matches that.' : `No ${NAME} accounts yet.`)));
  replaceKids(ui.pager, r.total > r.per_page ? [
    btn('‹ Newer', () => { view.page--; load(); }, 'small' + (r.page > 1 ? '' : ' hidden')),
    h('span.muted.small', `${first}–${last} of ${r.total}`),
    btn('Older ›', () => { view.page++; load(); }, 'small' + (last < r.total ? '' : ' hidden')),
  ] : []);
}

const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');
const b = (t) => h('strong', t);

function rowOf(a) {
  const banned = a.status === 'banned';
  const lr = a.link_request;
  const has = (f) => info.features.includes(f);
  return h('div.adm-row', { 'data-id': a.id },
    h('div.adm-who',
      h('div.adm-name', h('strong', a.username), banned ? h('span.badge.danger', 'Banned') : null),
      h('div.muted.small', a.email ? a.email : 'No email address'),
      banned && a.ban_reason ? h('div.small', 'Reason: ', a.ban_reason) : null,
      lr ? h('div.small.adm-lr', lr.status === 'declined'
        ? ['Link request to ', b(lr.hub_username || 'a Ghost-Hub account'), ' was declined.']
        : ['Link request to ', b(lr.hub_username || 'a Ghost-Hub account'), ' is waiting for them to answer.']) : null,
      h('div.muted.small', `Made ${when(a.created_at)} · last seen ${when(a.last_seen)} · ${a.summary}`)),
    h('div.adm-actions',
      btn('Edit…', () => editDialog(a), 'small'),
      btn('Set password…', () => passwordDialog(a), 'small'),
      has('reset_email') && a.email ? btn('Email a reset link', () => resetEmail(a), 'small') : null,
      btn(banned ? 'Unban' : 'Ban…', () => banDialog(a), 'small'),
      lr && lr.status === 'waiting' ? btn('Take back the link request', () => cancelRequest(a), 'small') : btn('Send a link request…', () => linkRequestDialog(a), 'small'),
      btn('Delete…', () => deleteDialog(a), 'small danger')));
}

// --- dialogs: errors show inside them ---------------------------------------------------------------------------------------------
function field(label, input, hint = null) {
  const id = 'f' + Math.random().toString(36).slice(2, 8);
  input.id = id;
  return h('div.field', h('label', { for: id }, label), input, hint ? h('div.hint', hint) : null);
}
const errLine = () => h('div.form-err', { role: 'alert', hidden: true });
const showErr = (el, m) => { el.textContent = m || ''; el.hidden = !m; };
/** run an admin action from a dialog: false keeps the dialog open with the error inside it */
async function act(err, fn) {
  showErr(err, '');
  try { await fn(); load(); return true; } catch (e) { showErr(err, errText(e)); return false; }
}
function generatedDialog(name, pw) {
  const box = h('input.input.mono', { type: 'text', readonly: true, value: pw, 'aria-label': 'The new password' });
  modal({ title: 'New password for ' + name, className: 'acct-dialog',
    body: h('div', h('p', 'Give it to ', b(name), ". It's shown only this once."), box,
      h('div.row', btn('Copy', async () => { try { await navigator.clipboard.writeText(pw); toast('Copied.', { kind: 'ok' }); } catch (e) { box.select(); } }, 'small'))),
    buttons: [{ label: 'Done', kind: 'primary' }] });
  box.select();
}

function createDialog() {
  const user = h('input.input', { type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: 64 });
  const pass = h('input.input', { type: 'text', autocomplete: 'off', maxlength: 200 });
  const email = h('input.input', { type: 'email', autocomplete: 'off', maxlength: 254 });
  const err = errLine();
  modal({ title: 'Create account', className: 'acct-dialog',
    body: h('div', field('Username', user), field('Password', pass, 'Leave it empty to make one up, shown once.'),
      field('Email address (optional)', email, 'Only for resetting a forgotten password. Set here, it counts as confirmed.'), err),
    buttons: [{ label: 'Cancel' }, { label: 'Create account', kind: 'primary', onClick: () => act(err, async () => {
      const r = await adminApi('POST', '/accounts', { username: user.value.trim(), ...(pass.value ? { password: pass.value } : {}), ...(email.value.trim() ? { email: email.value.trim() } : {}) });
      toast(`Account ${r.account.username} made.`, { kind: 'ok' });
      if (r.generated_password) generatedDialog(r.account.username, r.generated_password);
    }) }] });
}

function editDialog(a) {
  const user = h('input.input', { type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: 64, value: a.username });
  const email = h('input.input', { type: 'email', autocomplete: 'off', maxlength: 254, value: a.email || '' });
  const err = errLine();
  modal({ title: 'Edit ' + a.username, className: 'acct-dialog',
    body: h('div', field('Username', user), field('Email address', email, 'Empty takes it off. Set here, it counts as confirmed.'), err),
    buttons: [{ label: 'Cancel' }, { label: 'Save', kind: 'primary', onClick: () => act(err, async () => {
      const body = {};
      if (user.value.trim() !== a.username) body.username = user.value.trim();
      if (email.value.trim() !== (a.email || '')) body.email = email.value.trim() || null;
      if (Object.keys(body).length) { await adminApi('POST', '/accounts/' + a.id, body); toast('Saved.', { kind: 'ok' }); }
    }) }] });
}

function passwordDialog(a) {
  const pass = h('input.input', { type: 'text', autocomplete: 'off', maxlength: 200 });
  const err = errLine();
  modal({ title: 'Set a password for ' + a.username, className: 'acct-dialog',
    body: h('div', field('New password', pass, 'At least 8 characters. Leave it empty to make one up, shown once.'),
      h('p.muted.small', 'Every device logged in as ', b(a.username), ' is logged out.'), err),
    buttons: [{ label: 'Cancel' }, { label: 'Set password', kind: 'primary', onClick: () => act(err, async () => {
      const r = await adminApi('POST', `/accounts/${a.id}/password`, pass.value ? { password: pass.value } : {});
      if (r.generated_password) generatedDialog(a.username, r.generated_password); else toast('Password set.', { kind: 'ok' });
    }) }] });
}

async function resetEmail(a) {
  try { const r = await adminApi('POST', `/accounts/${a.id}/reset-email`, {}); toast(`Reset link sent to ${r.sent_to}.`, { kind: 'ok' }); }
  catch (e) { modal({ title: "The reset link wasn't sent", className: 'acct-dialog', body: h('p', errText(e)), buttons: [{ label: 'OK', kind: 'primary' }] }); }
}

function banDialog(a) {
  const err = errLine();
  if (a.status === 'banned') {
    return modal({ title: 'Unban ' + a.username + '?', className: 'acct-dialog', body: h('div', h('p', b(a.username), ' can log in again.'), err),
      buttons: [{ label: 'Cancel' }, { label: 'Unban', kind: 'primary', onClick: () => act(err, () => adminApi('POST', `/accounts/${a.id}/ban`, { banned: false })) }] });
  }
  const reason = h('input.input', { type: 'text', maxlength: 200, autocomplete: 'off' });
  return modal({ title: 'Ban ' + a.username + '?', className: 'acct-dialog',
    body: h('div', h('p', b(a.username), ' is logged out everywhere and can\'t log in until unbanned. Nothing is deleted.'), field('Reason (optional, for admins)', reason), err),
    buttons: [{ label: 'Cancel' }, { label: 'Ban', kind: 'danger', onClick: () => act(err, () => adminApi('POST', `/accounts/${a.id}/ban`, { banned: true, ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) })) }] });
}

function deleteDialog(a) {
  const confirmBox = h('input.input', { type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const err = errLine();
  modal({ title: 'Delete ' + a.username + '?', className: 'acct-dialog',
    body: h('div', h('p', 'The account ', b(a.username), ' and everything kept with it (', a.summary, ') are deleted for good. Every device using it is logged out, and the name is free again.'),
      h('p.muted.small', 'Photos never leave people\'s own devices, so none are touched.'),
      field('Type ' + a.username + ' to confirm', confirmBox), err),
    buttons: [{ label: 'Cancel' }, { label: 'Delete for good', kind: 'danger', onClick: () => act(err, async () => {
      if (confirmBox.value !== a.username) throw new ApiError(400, { error: 'Type the username exactly to confirm.' });
      await adminApi('POST', `/accounts/${a.id}/delete`, { confirm: confirmBox.value });
      toast(`Account ${a.username} deleted.`, { kind: 'ok' });
    }) }] });
}

function linkRequestDialog(a) {
  const hubName = h('input.input', { type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: 64 });
  const err = errLine();
  modal({ title: 'Send a link request', className: 'acct-dialog',
    body: h('div',
      h('p', 'Ask ', b(a.username), ' to link their ', NAME, ' account to a Ghost-Hub account. Accounts can\'t be linked directly: only the account\'s own person can say yes.'),
      field('Ghost-Hub username', hubName),
      h('p', b(a.username), ' gets the request the next time they open ', NAME, '. Nothing changes unless they accept it with their own password.'),
      h('p.muted.small', 'Once they accept, their details belong to the Ghost-Hub account, this account is deleted and leaves this list: from then on they\'re managed on Ghost-Admin\'s Users page.'),
      err),
    buttons: [{ label: 'Cancel' }, { label: 'Send the request', kind: 'primary', onClick: () => act(err, async () => {
      if (!hubName.value.trim()) throw new ApiError(400, { error: 'Type the Ghost-Hub username.' });
      await adminApi('POST', `/accounts/${a.id}/link-request`, { hub_username: hubName.value.trim() });
      toast('Link request sent.', { kind: 'ok' });
    }) }] });
}

async function cancelRequest(a) {
  try { await adminApi('POST', `/accounts/${a.id}/link-request/cancel`, {}); toast('Link request taken back.'); load(); }
  catch (e) { modal({ title: "The request wasn't taken back", className: 'acct-dialog', body: h('p', errText(e)), buttons: [{ label: 'OK', kind: 'primary' }] }); }
}

function debounce(fn, ms) { let t = null; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

boot();
