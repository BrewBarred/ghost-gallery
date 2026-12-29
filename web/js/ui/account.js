// Accounts in the page (the account standard, docs/ACCOUNTS.md): the Log in page that greets anyone not logged in, Create an
// account, the reset page, the account drop-down, the "Your account" card in Settings, linking, link requests, and signing out.
// People's text is always put on the page as text (never HTML). Every dialog keeps focus inside and shows its errors inside.
import { h, icon, btn, modal, replaceKids, toast } from './dom.js';
import { account, ApiError, hubBase } from '../core/api.js';
import { note } from '../core/profile.js';

export const NAME = 'Ghost-Gallery';
const CONTACT = 'ghost.server.nz@gmail.com';
const SAME_FORGOT = 'If that account has an email address, a reset link is on its way. The link will expire after 1 hour.';
const LOGIN_LINE = 'Your settings are kept with your account, ready on any computer or phone you log in on. Your photos stay in your own folders.';
const GUEST_LINE = "Guests can open and edit their own folders, but settings aren't kept with an account and Ghost-Vault isn't there.";

// a message carried across one reload (never a token or password)
export const flash = {
  set: (v) => { try { sessionStorage.setItem('gg.flash', JSON.stringify(v)); } catch (e) { /* none */ } },
  take: () => { try { const v = JSON.parse(sessionStorage.getItem('gg.flash')); sessionStorage.removeItem('gg.flash'); return v; } catch (e) { return null; } },
};
/** reload the page on purpose (after logging in or out, linking…): edits waiting to be saved live in the browser's database, so
 *  nothing is lost, and the browser's "Leave site?" question would only get in the way */
export const leaving = { now: false };
export function reload() { leaving.now = true; location.reload(); }
/** account notices this browser has shown (the browser keeps count, not the server: ghost-hub's account standard) */
export const seenNotices = {
  list: () => { const v = note.get('noticesSeen'); return Array.isArray(v) ? v : []; },
  has: (id) => seenNotices.list().includes(id),
  add: (id) => { if (id == null || seenNotices.has(id)) return; note.set('noticesSeen', [...seenNotices.list(), id].slice(-300)); },
};
const errText = (e) => (e instanceof ApiError ? e.message : "Couldn't reach the server. Check your connection and try again.");
const b = (t) => h('strong', t);                                         // bold, as text

// --- form bits ------------------------------------------------------------------------------------------------------------
function field(label, input, hint = null) {
  const id = 'f' + Math.random().toString(36).slice(2, 8);
  input.id = id;
  return h('div.field', h('label', { for: id }, label), input, hint ? h('div.hint', hint) : null);
}
const textInput = (name, ac, value = '') => h('input.input', { type: 'text', name, autocomplete: ac, autocapitalize: 'none', spellcheck: 'false', value, maxlength: 100 });
const passInput = (name, ac) => h('input.input', { type: 'password', name, autocomplete: ac, maxlength: 200 });
const errLine = () => h('div.form-err', { role: 'alert', hidden: true });
function showErr(el, msg) { el.textContent = msg || ''; el.hidden = !msg; }
function busy(button, on) { button.disabled = on; button.classList.toggle('busy', on); }

// --- the Log in page: the front door ------------------------------------------------------------------------------------------
/**
 * Renders into `root` and resolves with {me} (logged in) or {guest:true}. `hubName` = this browser is signed in to Ghost-Hub but
 * not here ("Continue as eli"). `sent` = why they were sent here ({text, username}).
 */
export function frontDoor(root, { hubName = null, sent = null, health = {}, guestOk = true, guestDetails = false } = {}) {
  return new Promise((resolve) => {
    const user = textInput('username', 'username', sent && sent.username ? sent.username : '');
    const pass = passInput('password', 'current-password');
    const err = errLine();
    const go = h('button.btn.primary.wide', { type: 'submit' }, 'Log in');
    const form = h('form.door-form', { novalidate: true, on: { submit: async (e) => {
      e.preventDefault();
      showErr(err, '');
      if (!user.value.trim() || !pass.value) return showErr(err, 'Type your username and password.');
      busy(go, true);
      try { const me = await account.login(user.value.trim(), pass.value); afterLogin(me); resolve({ me }); }
      catch (ex) { showErr(err, errText(ex)); pass.select(); }
      finally { busy(go, false); }
    } } },
    field('Username', user), field('Password', pass), err, go,
    h('a.forgot', { href: './reset', on: { click: () => rememberLogin(user.value) } }, 'Forgot password?'));
    const hubBox = hubName ? h('div.door-hub',
      h('p', 'Signed in to Ghost-Hub as ', b(hubName)),
      btn('Continue as ' + hubName, async (e) => {
        const button = e.currentTarget;                    // read before any await: it's only set while the click is handled
        busy(button, true);
        try { const me = await account.hubSession({}); note.set('hubOff', null); resolve({ me }); }
        catch (ex) { showErr(err, errText(ex)); busy(button, false); }
      })) : null;
    const create = h('div.door-side',
      h('p', 'No account yet?'),
      btn('Create an account', async () => { const me = await createDialog({ health, guestDetails }); if (me) resolve({ me }); }),
      guestOk ? h('div.door-guest',
        h('button.btn.ghost', { type: 'button', on: { click: () => { try { sessionStorage.setItem('gg.guest', '1'); } catch (e) { /* none */ } resolve({ guest: true }); } } }, 'Continue as a guest'),
        h('p.muted.small', GUEST_LINE)) : null);
    replaceKids(root,
      h('div.door', { role: 'main' },
        h('div.door-brand', h('div.logo', icon('image')), h('span', NAME)),
        sent && sent.text ? h('div.door-note', { role: 'status' }, sent.text) : null,
        h('h1', 'Log in'),
        h('p.door-line', LOGIN_LINE),
        h('div.door-cols', h('div.door-card', form), h('div.door-aside', hubBox, create))));
    root.classList.remove('booting'); root.classList.add('door-mode');
    if (!document.querySelector('.modal-back')) (user.value ? pass : user).focus();
  });
}
function rememberLogin(v) { try { sessionStorage.setItem('gg.resetLogin', String(v || '').trim()); } catch (e) { /* none */ } }
function afterLogin(me) { if (me && me.account && me.account.kind === 'hub') note.set('hubOff', null); }

// --- Log in, the dialog (the header's button, or when something sends the person here) --------------------------------------
export function loginDialog({ text = null, username = '', health = {} } = {}) {
  return new Promise((resolve) => {
    let done = null;
    const user = textInput('username', 'username', username);
    const pass = passInput('password', 'current-password');
    const err = errLine();
    const submit = async () => {
      showErr(err, '');
      if (!user.value.trim() || !pass.value) { showErr(err, 'Type your username and password.'); return false; }
      try { done = await account.login(user.value.trim(), pass.value); afterLogin(done); return true; }
      catch (ex) { showErr(err, errText(ex)); pass.select(); return false; }
    };
    const m = modal({
      title: 'Log in', className: 'acct-dialog', onClose: (why) => { if (why !== 'create') resolve(done); },
      body: h('form', { novalidate: true, on: { submit: async (e) => { e.preventDefault(); if (await submit()) m.close('ok'); } } },
        text ? h('div.door-note', text) : null,
        h('p.muted', LOGIN_LINE),
        field('Username', user), field('Password', pass), err,
        h('a.forgot', { href: './reset', on: { click: () => rememberLogin(user.value) } }, 'Forgot password?'),
        h('p.small', 'No account yet? ', h('a', { href: '#', on: { click: async (e) => { e.preventDefault(); m.close('create'); resolve(await createDialog({ health })); } } }, 'Create one')),
        h('button', { type: 'submit', hidden: true })),
      buttons: [{ label: 'Cancel' }, { label: 'Log in', kind: 'primary', onClick: submit }],
    });
    if (username) pass.focus();
  });
}

// --- Create an account ---------------------------------------------------------------------------------------------------
/** resolves with the sign-in answer (and keepGuest: whether to keep this browser's guest folders), or null */
export function createDialog({ health = {}, guestDetails = false } = {}) {
  return new Promise((resolve) => {
    let done = null;
    const user = textInput('username', 'username');
    const p1 = passInput('new-password', 'new-password');
    const p2 = passInput('repeat-password', 'new-password');
    const email = h('input.input', { type: 'email', name: 'email', autocomplete: 'email', maxlength: 254 });
    const keep = h('input', { type: 'checkbox', checked: true });
    const err = errLine();
    const submit = async () => {
      showErr(err, '');
      if (!user.value.trim()) return showErr(err, 'Pick a username.'), false;
      if (new TextEncoder().encode(p1.value).length < 8) return showErr(err, 'Use at least 8 characters.'), false;
      if (p1.value !== p2.value) return showErr(err, 'The two passwords are different.'), false;
      try {
        const r = await account.create({ username: user.value.trim(), password: p1.value, ...(email.value.trim() ? { email: email.value.trim() } : {}) });
        done = { ...r, guestDetails, keepGuest: guestDetails && keep.checked };
        if (r.emailSent) emailSentDialog(r.emailSent);
        else if (r.emailError) modal({ title: 'Your email address wasn\'t added', className: 'acct-dialog', body: h('div', h('p', r.emailError), h('p.muted', 'Your account is made. You can add an address later in Settings.')), buttons: [{ label: 'OK', kind: 'primary' }] });
        return true;
      } catch (ex) { showErr(err, errText(ex)); return false; }
    };
    const m = modal({
      title: 'Create an account', className: 'acct-dialog', onClose: (why) => { if (why !== 'login') resolve(done); },
      body: h('form', { novalidate: true, on: { submit: async (e) => { e.preventDefault(); if (await submit()) m.close('ok'); } } },
        field('Username', user, "What you'll log in with."),
        field('Password', p1, 'At least 8 characters.'),
        field('Repeat the password', p2),
        health.email ? field('Email address (optional)', email, "Only for resetting your password if you forget it. We'll email it a link to confirm it first.") : null,
        guestDetails ? h('label.check', keep, h('span', 'Start with the details in this browser', h('br'), h('small.muted', 'Untick to start blank, if they aren\'t yours.'))) : null,
        err,
        h('p.small', 'Already have an account? ', h('a', { href: '#', on: { click: async (e) => { e.preventDefault(); m.close('login'); resolve(await loginDialog({ health })); } } }, 'Log in')),
        h('button', { type: 'submit', hidden: true })),
      buttons: [{ label: 'Cancel' }, { label: 'Create account', kind: 'primary', onClick: submit }],
    });
  });
}
function emailSentDialog(addr) {
  modal({ title: 'Check your email', className: 'acct-dialog', body: h('p', "We've emailed ", b(addr), " a link to confirm it's yours. It's added to your account once you open it: the link works for 24 hours."), buttons: [{ label: 'OK', kind: 'primary' }] });
}

// --- ./reset: ask for a link, or (opened from the email) choose a new password ------------------------------------------------
export function resetPage(root, { vt = null } = {}) {
  const back = h('a.back-link', { href: './' }, '‹ Back to sign in');
  const shell = (...kids) => replaceKids(root, h('div.door.narrow', { role: 'main' }, h('div.door-brand', h('div.logo', icon('image')), h('span', NAME)), ...kids, back));
  root.classList.remove('booting'); root.classList.add('door-mode');
  const ask = (msg = null) => {
    let login = ''; try { login = sessionStorage.getItem('gg.resetLogin') || ''; } catch (e) { /* none */ }
    const input = textInput('login', 'username', login);
    const err = errLine();
    const send = h('button.btn.primary.wide', { type: 'submit' }, 'Send reset link');
    const box = h('div.door-card',
      h('form', { novalidate: true, on: { submit: async (e) => {
        e.preventDefault(); showErr(err, '');
        if (!input.value.trim()) return showErr(err, 'Type your username or email address.');
        busy(send, true);
        try { const r = await account.forgot(input.value.trim()); replaceKids(box, h('p', { role: 'status' }, r.message || SAME_FORGOT), contactLine()); }
        catch (ex) { showErr(err, errText(ex)); }
        finally { busy(send, false); }
      } } },
      h('p', 'Enter your username or email address to receive a password reset link.'),
      h('label.sr-only', { for: 'reset-login' }, 'Username or email address'),
      Object.assign(input, { id: 'reset-login', placeholder: 'Username or email address' }),
      err, send),
      contactLine());
    shell(h('h1', 'Reset your password'), msg ? h('div.door-note', msg) : null, box);
    input.focus();
  };
  const choose = () => {
    const p1 = passInput('new-password', 'new-password');
    const p2 = passInput('repeat-password', 'new-password');
    const err = errLine();
    const save = h('button.btn.primary.wide', { type: 'submit' }, 'Save password');
    shell(h('h1', 'Choose a new password'), h('p', `For your ${NAME} account.`),
      h('div.door-card', h('form', { novalidate: true, on: { submit: async (e) => {
        e.preventDefault(); showErr(err, '');
        if (new TextEncoder().encode(p1.value).length < 8) return showErr(err, 'Use at least 8 characters.');
        if (new TextEncoder().encode(p1.value).length > 72) return showErr(err, 'Use at most 72 characters.');
        if (p1.value !== p2.value) return showErr(err, 'The two passwords are different.');
        busy(save, true);
        try {
          const r = await account.reset(vt, p1.value);
          shell(h('h1', 'Password saved'), h('div.door-card', h('p', 'Password saved for ', b(r.username), '. Log in with it now.'),
            h('a.btn.primary', { href: './', on: { click: () => flash.set({ username: r.username }) } }, 'Log in')));
        } catch (ex) {
          if (ex.status === 409 || ex.status === 400) ask(ex.message);
          else showErr(err, errText(ex));
        } finally { busy(save, false); }
      } } },
      field('New password', p1), field('Repeat it', p2), err, save,
      h('p.muted.small', "You'll be logged out everywhere, then log in with the new password."))));
    p1.focus();
  };
  if (vt) choose(); else ask();
}
const contactLine = () => h('p.muted.small.contact', 'No email address on your account?', h('br'), 'Email us at ', h('a', { href: 'mailto:' + CONTACT }, CONTACT));

/** a confirm-email link came back (…/?gm_verification=vt_…#email) */
export async function confirmEmailLink(vt) {
  try { history.replaceState(history.state, '', location.pathname + location.search); } catch (e) { /* none */ }
  try {
    const r = await account.confirmEmail(vt);
    seenNotices.add(r.notice);                                  // this page made the change: no box about it here
    modal({ title: 'Email address confirmed', className: 'acct-dialog', body: h('p', 'The address ', b(r.email), ' is on your account ', b(r.username), ' now. If you forget your password, the link to reset it goes there.'), buttons: [{ label: 'OK', kind: 'primary' }] });
  } catch (e) {
    modal({ title: "That link didn't work", className: 'acct-dialog', body: h('p', errText(e)), buttons: [{ label: 'OK', kind: 'primary' }] });
  }
}

// --- the account drop-down -------------------------------------------------------------------------------------------------
/**
 * ctx: { me (sign-in answer or null), pages: [{label, icon, onClick}] (main first, Settings last), onLogin, onCreate, onSignOut }
 */
export function accountButton(ctx) {
  const me = ctx.me;
  const menuId = 'acct-menu';
  const name = me ? me.account.username : 'My photos';
  const button = h('button.acct-btn', { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': menuId, title: me ? name : 'Not logged in' },
    icon('user'), h('span.acct-name', name), icon('chevron-down', 'caret'));
  let open = null;
  const close = (focus = true) => {
    if (!open) return;
    open.remove(); open = null;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', outside, true);
    if (focus) button.focus();
  };
  const outside = (e) => { if (open && !open.contains(e.target) && !button.contains(e.target)) close(false); };
  const item = (label, fn, ic) => h('button.acct-item', { type: 'button', role: 'menuitem', tabindex: '-1', on: { click: () => { close(false); fn(); } } }, ic ? icon(ic) : null, h('span', label));
  const openMenu = (first = true) => {
    if (open) return;
    const kind = me ? (me.account.kind === 'hub' ? 'Ghost-Hub account' : `${NAME} account`) : 'Not logged in';
    const items = [
      ...ctx.pages.map((p) => item(p.label, p.onClick, p.icon)),
      h('div.acct-sep', { role: 'separator' }),
      ...(me ? [item('Sign out', ctx.onSignOut, 'logout')] : [item('Log in', ctx.onLogin, 'user'), item('Create an account', ctx.onCreate, 'plus')]),
    ];
    open = h('div.acct-menu', { id: menuId, role: 'menu', 'aria-label': 'Account' },
      h('div.acct-head', h('strong', me ? name : 'Guest'), h('div.muted.small', kind)),
      ...items);
    open.addEventListener('keydown', (e) => {
      const list = [...open.querySelectorAll('.acct-item')];
      const i = list.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length].focus(); }
      else if (e.key === 'Home') { e.preventDefault(); list[0].focus(); }
      else if (e.key === 'End') { e.preventDefault(); list[list.length - 1].focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
      else if (e.key === 'Tab') close(false);
    });
    document.body.appendChild(open);
    const r = button.getBoundingClientRect();
    if (window.innerWidth > 640) { open.style.top = r.bottom + 6 + 'px'; open.style.right = Math.max(8, window.innerWidth - r.right) + 'px'; }
    button.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', outside, true);
    const list = open.querySelectorAll('.acct-item');
    (first ? list[0] : list[list.length - 1]).focus();
  };
  button.addEventListener('click', () => (open ? close(false) : openMenu(true)));
  button.addEventListener('keydown', (e) => {
    if (['Enter', ' ', 'ArrowDown'].includes(e.key)) { e.preventDefault(); openMenu(true); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); openMenu(false); }
  });
  const wrap = h('div.acct', button, me ? null : h('button.btn.small.primary.acct-login', { type: 'button', on: { click: ctx.onLogin } }, 'Log in'));
  wrap.close = close;
  return wrap;
}

// --- Settings: "Your account" ------------------------------------------------------------------------------------------------
/** ctx: { me, health, onChanged(me|null) (reload), onSignOut, wipeAndReload(), linkDone(answer) } */
export function accountCard(ctx) {
  const me = ctx.me;
  if (!me) {
    return h('section.acct-shared',
      h('p.small', 'Shared computer? ', h('a', { href: '#', on: { click: (e) => { e.preventDefault(); ctx.onLogin(); } } }, 'Log in'), " so your details go with you, and sign out when you're done."));
  }
  const a = me.account;
  const hub = a.kind === 'hub';
  const left = h('div.acct-col',
    h('p', 'Logged in as ', b(a.username), '. ', hub ? 'This is your Ghost-Hub account: it works in every Ghost service. Its password is changed in Ghost-Hub.' : `This is a ${NAME} account: it works here only.`),
    hub && a.linkedFrom ? h('p', `Your ${NAME} account `, b(a.linkedFrom), ' was linked to it.') : null,
    h('div.row',
      ctx.saveNow ? btn('Save now', () => ctx.saveNow(), 'small') : null,
      hub ? h('a.btn.small', { href: hubBase() + '/hub#profile', target: '_blank', rel: 'noopener' }, 'Change password') : btn('Change password', () => passwordDialog(), 'small')),
    !hub && (ctx.health.email || a.email || a.emailPending) ? emailBlock(ctx) : null);
  const right = h('div.acct-col',
    !hub ? linkBlock(ctx) : null,
    h('div.danger-zone',
      h('h4', `Delete my ${NAME} data`),
      h('p.small', 'Your settings, folder list, thumbnails and edit history go from the server and this browser, for good. ', hub ? 'Your Ghost-Hub account itself isn\'t touched.' : ['The account ', b(a.username), ' closes too.'], ' Your photos and folders on your device are never touched.'),
      btn('Delete my data…', () => deleteDialog(ctx), 'small danger')));
  return h('section.acct-card', h('h3', 'Your account'), h('div.acct-cols', left, right),
    h('p.muted.small', 'Shared computer? ', h('a', { href: '#', on: { click: (e) => { e.preventDefault(); ctx.onSignOut(); } } }, 'Sign out'), " when you're done."));
}

function emailBlock(ctx) {
  const a = ctx.me.account;
  const line = a.emailPending ? h('p.small', 'Waiting for you to confirm ', b(a.emailPending), ': open the link we emailed to it.')
    : a.email ? h('p.small', 'Email address: ', b(a.email), '. If you forget your password, a link to reset it can be sent there.')
      : h('p.small', "No email address. Add one if you'd like a link to reset your password sent to you when you forget it.");
  return h('div.acct-email', line, h('div.row',
    ctx.health.email ? btn(a.email ? 'Change email address' : 'Add an email address', () => emailDialog(ctx, false), 'small') : null,
    a.email || a.emailPending ? btn('Remove it', () => emailDialog(ctx, true), 'small') : null));
}

function linkBlock(ctx) {
  const a = ctx.me.account;
  const req = a.linkRequest;
  return h('div.acct-link',
    h('h4', 'Link to Ghost-Hub'),
    req ? h('p.small', 'The admin ', b(req.by), ' has asked to link this account to the Ghost-Hub account ', b(req.to), '.') : null,
    req ? btn('Answer the request', () => linkRequestDialog(ctx), 'small primary') : null,
    a.offer ? h('p.small', "There's one called ", b(a.offer.hub), '. If it\'s yours, you can use it here instead of this one.')
      : h('p.small', 'Have a Ghost-Hub account? You can use it here instead of this one, and your details move across.'),
    btn('Link to Ghost-Hub…', () => linkDialog(ctx), 'small'));
}

function passwordDialog() {
  const cur = passInput('current-password', 'current-password');
  const p1 = passInput('new-password', 'new-password');
  const p2 = passInput('repeat-password', 'new-password');
  const err = errLine();
  const submit = async () => {
    showErr(err, '');
    if (new TextEncoder().encode(p1.value).length < 8) return showErr(err, 'Use at least 8 characters.'), false;
    if (p1.value !== p2.value) return showErr(err, 'The two passwords are different.'), false;
    try { await account.changePassword(cur.value, p1.value); toast('Password changed. Your other devices were logged out.', { kind: 'ok' }); return true; }
    catch (ex) { showErr(err, errText(ex)); return false; }
  };
  modal({ title: 'Change password', className: 'acct-dialog', body: h('div', field('Current password', cur), field('New password', p1, 'At least 8 characters.'), field('Repeat the new password', p2), err, h('p.muted.small', 'Every other device logged in with this account is logged out.')),
    buttons: [{ label: 'Cancel' }, { label: 'Change password', kind: 'primary', onClick: submit }] });
}

function emailDialog(ctx, remove) {
  const addr = h('input.input', { type: 'email', autocomplete: 'email', maxlength: 254, value: ctx.me.account.email || '' });
  const pass = passInput('password', 'current-password');
  const err = errLine();
  const submit = async () => {
    showErr(err, '');
    if (!remove && !addr.value.trim()) return showErr(err, 'Type the address.'), false;
    try {
      const r = await account.setEmail(remove ? '' : addr.value.trim(), pass.value);
      seenNotices.add(r.notice);
      if (!remove) modal({ title: 'Check your email', className: 'acct-dialog', body: h('p', r.message), buttons: [{ label: 'OK', kind: 'primary', onClick: () => ctx.onChanged() }] });
      else ctx.onChanged();
      return true;
    } catch (ex) { showErr(err, errText(ex)); return false; }
  };
  modal({ title: remove ? 'Remove the email address' : (ctx.me.account.email ? 'Change email address' : 'Add an email address'), className: 'acct-dialog',
    body: h('div', remove ? h('p', "Without an address, a forgotten password can't be reset by email.") : field('Email address', addr, "We'll email it a link to confirm it's yours."), field('Your password', pass), err),
    buttons: [{ label: 'Cancel' }, { label: remove ? 'Remove it' : 'Send the link', kind: remove ? 'danger' : 'primary', onClick: submit }] });
}

function deleteDialog(ctx) {
  const a = ctx.me.account;
  const pass = passInput('password', 'current-password');
  const err = errLine();
  modal({ title: `Delete my ${NAME} data`, className: 'acct-dialog',
    body: h('div',
      h('p', 'Your settings are deleted from the server, and your folder list, thumbnails and edit history from this browser, for good. Every device logged in with this account is logged out.'),
      h('p', a.kind === 'hub' ? 'Your Ghost-Hub account itself isn\'t touched.' : ['The account ', b(a.username), ' closes too.']),
      h('p.muted.small', 'Your photos and folders on your device are never touched.'),
      field(a.kind === 'hub' ? 'Your Ghost-Hub password' : 'Your password', pass), err),
    buttons: [{ label: 'Cancel' }, { label: 'Delete for good', kind: 'danger', onClick: async () => {
      showErr(err, '');
      try { await account.deleteData(pass.value); await ctx.wipeAndReload(); return true; } catch (ex) { showErr(err, errText(ex)); return false; }
    } }] });
}

// --- linking ------------------------------------------------------------------------------------------------------------------
export function linkDialog(ctx) {
  const a = ctx.me.account;
  const user = textInput('hub-username', 'off', a.offer ? a.offer.hub : '');
  const pass = passInput('hub-password', 'off');
  const err = errLine();
  modal({ title: 'Link to Ghost-Hub', className: 'acct-dialog',
    body: h('div',
      h('p', 'If you have a Ghost-Hub account, you can use it here instead of this one. Log in to it below, and everything here moves across.'),
      h('ul.small',
        h('li', 'Your settings move to the Ghost-Hub account, and this browser keeps your folders, thumbnails and edits for it.'),
        h('li', `Then the ${NAME} account `, b(a.username), ' is deleted for good, its other devices are logged out, and anyone can sign up with that name.'),
        h('li', 'From now on you log in ', b('only'), ' with your Ghost-Hub username and password.')),
      field('Ghost-Hub username', user), field('Ghost-Hub password', pass), err),
    buttons: [{ label: 'Cancel' }, { label: 'Link and move everything', kind: 'primary', onClick: async () => {
      showErr(err, '');
      if (!user.value.trim() || !pass.value) return showErr(err, 'Type the Ghost-Hub username and password.'), false;
      try { const r = await account.link(user.value.trim(), pass.value); await ctx.linkDone(r, a); return true; }
      catch (ex) { showErr(err, errText(ex)); return false; }
    } }] });
  (user.value ? pass : user).focus();
}

/** "Accounts linked", after the server confirms (shown once, after the reload) */
export function linkedDialog({ from, to, separate = false }) {
  modal({ title: 'Accounts linked', className: 'acct-dialog', body: h('div',
    h('p', `Everything from the ${NAME} account `, b(from), ' is with your Ghost-Hub account ', b(to), ` now, and the ${NAME} account has been deleted.`),
    h('p', 'From now on, log in as ', b(to), ' with your Ghost-Hub password.'),
    separate ? h('p', "Ghost-Hub's own ", b(from), ' account is a separate account: logging in as ', from, ' opens that one, without any of this.') : null),
  buttons: [{ label: 'OK', kind: 'primary' }] });
}

/** an admin's link request: opens by itself whenever the person comes, until it's answered */
export function linkRequestDialog(ctx) {
  const a = ctx.me.account;
  const req = a.linkRequest;
  if (!req) return;
  const pass = passInput('password', 'current-password');
  const err = errLine();
  let m;
  const answer = async (yes) => {
    showErr(err, '');
    if (yes && !pass.value) return showErr(err, `Type your ${NAME} password.`), false;
    try {
      const r = await account.answer(req.id, yes, yes ? pass.value : undefined);
      if (r.linked) {
        note.set('movedTo', { from: a.localKey, to: r.to });     // this browser's library goes with it once they log in as r.to
        flash.set({ username: r.to, text: `Everything from ${r.from} is with the Ghost-Hub account ${r.to} now, and the ${NAME} account has been deleted. Log in as ${r.to} with your Ghost-Hub password.` });
        reload();
      }
      else { a.linkRequest = null; toast('Declined. Nothing was changed.'); }   // the Settings card reads it from here
      return true;
    } catch (ex) { showErr(err, errText(ex)); return false; }
  };
  m = modal({ title: 'Link your account to Ghost-Hub?', className: 'acct-dialog',
    body: h('div',
      h('p', 'The admin ', b(req.by), ` has asked to link your ${NAME} account `, b(a.username), ' to the Ghost-Hub account ', b(req.to), '. It\'s up to you: nothing changes unless you accept.'),
      h('p', h('strong', 'Only accept if '), b(req.to), h('strong', ' is your own Ghost-Hub account.')),
      h('ul.small',
        h('li', 'Everything you have here moves to ', b(req.to), ', and whoever logs in as ', b(req.to), ' sees all of it, private things too.'),
        h('li', `Once it has all moved, the ${NAME} account `, b(a.username), ' is deleted for good, every device using it is logged out, and anyone can sign up with that name.'),
        h('li', 'From then on you log in ', b('only'), ' as ', b(req.to), ', with its Ghost-Hub password.')),
      field(`Your ${NAME} password`, pass), err),
    buttons: [{ label: 'Decide later' }, { label: 'Decline', onClick: () => answer(false) }, { label: 'Accept and move everything', kind: 'primary', onClick: () => answer(true) }] });
  return m;
}

/** "This is a separate account": logged in with Ghost-Hub's own X while the Ghost-Gallery X went to Y */
export function separateDialog(ctx) {
  const a = ctx.me.account;
  let carryOn = false;
  modal({ title: 'This is a separate account', className: 'acct-dialog',
    onClose: async () => { if (!carryOn) { note.set('hubOff', a.username); try { await account.logout(); } catch (e) { /* the page reloads anyway */ } flash.set({ username: a.linkedTo, text: `Log in as ${a.linkedTo} to find your ${NAME} details.` }); reload(); } },
    body: h('div', h('p', `The ${NAME} account `, b(a.username), ' was linked to the Ghost-Hub account ', b(a.linkedTo), ", and its details are there now. You've logged in with Ghost-Hub's own ", b(a.username), ` account. It's a separate account, with nothing in ${NAME} yet.`)),
    buttons: [{ label: 'Carry on as ' + a.username, onClick: () => { carryOn = true; note.set('separateSeen.' + a.localKey, true); } }, { label: 'Log in as ' + a.linkedTo + ' instead', kind: 'primary' }] });
}

/** "Switch to X?": a tile hands over X while Y is logged in here → 'switch' | 'stay' */
export function switchDialog(x, y) {
  return new Promise((resolve) => {
    let choice = 'stay';
    modal({ title: 'Switch to ' + x + '?', className: 'acct-dialog', onClose: () => resolve(choice),
      body: h('p', 'This browser is logged in to ', NAME, ' as ', b(y), '. Ghost-Hub just opened it for ', b(x), '.'),
      buttons: [{ label: 'Stay as ' + y }, { label: 'Switch to ' + x, kind: 'primary', onClick: () => { choice = 'switch'; } }] });
  });
}

/** Signing out: warn first (the browser's copy of the library goes; the person's folders don't), offer to save edits first. */
export function signOutDialog({ pendingEdits = 0, onSave = null }) {
  return new Promise((resolve) => {
    let choice = null;
    const buttons = [{ label: 'Cancel' }];
    if (pendingEdits) {
      buttons.push({ label: 'Sign out without saving', kind: 'danger', onClick: () => { choice = 'discard'; } });
      buttons.push({ label: 'Save edits and sign out', kind: 'primary', onClick: () => { choice = 'save'; } });
    } else buttons.push({ label: 'Sign out', kind: 'primary', onClick: () => { choice = 'out'; } });
    modal({ title: 'Sign out?', className: 'acct-dialog', onClose: () => resolve(choice),
      body: h('div',
        h('p', "Signing out takes Ghost-Gallery's copy of your library off this browser: your folder list, thumbnails and edit history."),
        h('p', h('strong', 'Your photos and folders on this device aren\'t touched'), ', and anything already saved to them stays saved.'),
        h('p.muted', "Next time you log in you'll pick your folders again, and thumbnails will take a while to come back."),
        pendingEdits ? h('div.door-note.warn', pendingEdits === 1 ? '1 edit isn\'t saved to its photo yet.' : `${pendingEdits} edits aren't saved to their photos yet.`, ' Save them first, or they\'re lost.') : null),
      buttons });
  });
}


// --- account notices: "Your email address was changed", once in each browser ------------------------------------------------------
function noticeDate(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString('en-NZ', { day: 'numeric', month: 'long', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}
function noticeBox(n, openSettings) {
  return new Promise((resolve) => {
    const when = noticeDate(n.at);
    const line = n.email
      ? (n.by ? ['The admin ', b(n.by), ` changed the email address on your ${NAME} account `, b(n.account), ' to ', b(n.email), ' on ', when, '.']
        : [`The email address on your ${NAME} account `, b(n.account), ' was changed to ', b(n.email), ' on ', when, '.'])
      : (n.by ? ['The admin ', b(n.by), ` removed the email address from your ${NAME} account `, b(n.account), ' on ', when, '.']
        : [`The email address on your ${NAME} account `, b(n.account), ' was removed on ', when, '.']);
    let go = false;
    modal({ title: n.email ? 'Your email address was changed' : 'Your email address was removed', className: 'acct-dialog',
      onClose: () => { seenNotices.add(n.id); resolve(); if (go) openSettings(); },
      body: h('div',
        h('p', ...line),
        n.email ? h('p', 'If you forget your password, the link to reset it goes there.') : null,
        h('p.muted', 'Not expecting this? Put your own address back in Settings, and email us at ', h('a', { href: 'mailto:' + CONTACT }, CONTACT), '.')),
      buttons: [{ label: 'Open Settings', onClick: () => { go = true; } }, { label: 'OK', kind: 'primary' }] });
  });
}
/** the notices this browser hasn't shown yet, one box at a time (oldest first) */
export async function showNotices(notices, { openSettings }) {
  for (const n of notices || []) if (n.kind === 'email' && !seenNotices.has(n.id)) await noticeBox(n, openSettings);
}

export { errText };
