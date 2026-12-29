// Ghost-Gallery: start-up and the main screen (sidebar, top bar, grid, selection bar, status bar).
import { h, icon, ibtn, btn, toast, modal, menu, confirmDialog, promptDialog, replaceKids } from './ui/dom.js';
import { account, onSignedOut, ApiError } from './core/api.js';
import { openDb, closeDb } from './core/idb.js';
import { storageFor, adopt, freshGuest, hasLibrary, wipe, note } from './core/profile.js';
import { frontDoor, loginDialog, createDialog, resetPage, confirmEmailLink, accountButton, accountCard, linkedDialog, linkRequestDialog, separateDialog, switchDialog, signOutDialog, flash, errText, reload, leaving, showNotices } from './ui/account.js';
import { settings } from './core/settings.js';
import { library } from './core/library.js';
import { loadSources, sourceList, sourceById, addLocalFolder, addPickedFiles, ensureVaultSource, removeSource, saveSource, hasFsAccess, addOpfsFolder, setPersistHandles } from './core/sources.js';
import { scanner } from './core/scanner.js';
import { cache } from './core/cache.js';
import { enricher } from './core/media.js';
import { jobs, retentionSweep, trashList } from './core/jobs.js';
import { state } from './ui/state.js';
import { Grid } from './ui/grid.js';
import { Viewer } from './ui/viewer.js';
import { openEditor } from './ui/editor.js';
import { bulkMetaDialog, convertDialog, moveCopyDialog, renameDialog, addToCollectionDialog, jobsDialog, settingsDialog, trashRow } from './ui/dialogs.js';
import { pushOpMany, applyNow, discard } from './ui/edits.js';
import { FILTERS } from './edit/render.js';
import { fmtBytes, fmtCount, debounce, throttle, downloadBlob, splitPath } from './core/util.js';
import { fileOf } from './core/media.js';

const app = document.getElementById('app');
const bootMsg = (msg, extra = null) => { app.classList.remove('door-mode'); app.classList.add('booting'); replaceKids(app, h('div.boot', h('div.logo', icon('image')), h('h1', 'Ghost-Gallery'), h('p', msg), extra)); };

// --------------------------------------------------------------------------------------------------------------------------------
// Start-up: the reset page, an emailed link, a tile's hand-over ("Switch to X?"), this device's own sign-in, the hub's cookie
// (ghost-server.nz only, unless this browser signed out of that account here), and otherwise the Log in page, which also offers
// "Continue as a guest". Then the library: each account (and guests) has its own storage in this browser (core/profile.js).
let me = null, health = { email: false };
// background writes that finish after the database was closed (signing out) have nowhere to go, and nothing to lose
window.addEventListener('unhandledrejection', (e) => { if (e.reason && e.reason.name === 'DbClosed') e.preventDefault(); });
async function boot() {
  applyTheme();
  if (!window.isSecureContext) {
    const q = location.search;   // keep ?token= so the hand-over still works after the switch
    bootMsg('Ghost-Gallery needs a secure (https) address to open your folders.', h('p', h('a.btn.primary', { href: 'https://ghost-server.nz/gallery/' + q }, 'Open https://ghost-server.nz/gallery/')));
    return;
  }
  const vt = window.GM_VERIFICATION || null, handover = window.GHOST_HUB_HANDOVER || null;
  delete window.GM_VERIFICATION; delete window.GHOST_HUB_HANDOVER;
  health = await account.health().catch(() => ({ email: false, db: false }));
  if (/\/reset$/.test(location.pathname)) { resetPage(app, { vt }); return; }
  if (vt && location.hash === '#email') confirmEmailLink(vt);   // works logged out too: the link may be opened on another device
  let sent = flash.take();
  bootMsg('Opening…');
  try {
    if (handover) me = await handOver(handover);
    if (!me) { const r = await account.who(); me = r.account ? r : null; }
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && e.body.account && e.body.account !== 'none') sent = loggedOutNote(e.body);
    else if (e instanceof ApiError && (e.status === 403 || e.status === 401)) sent = { text: e.message };
    else if (e instanceof ApiError && e.status !== 0 && e.status < 500) sent = { text: e.message };
    else { bootMsg(errText(e), h('p', h('button.btn.primary', { type: 'button', on: { click: () => reload() } }, 'Try again'))); return; }
  }
  let hubOffered = null;
  if (!me && !sent) {
    const hub = await account.hub().catch(() => ({ hub: null }));
    const hubName = hub.hub && hub.hub.username;
    if (hubName && note.get('hubOff') !== hubName) me = await account.hubSession({}).catch(() => null);
    if (!me && hubName) hubOffered = hubName;                 // signed out of it here: offer "Continue as eli" instead
  }
  let guest = false;
  try { guest = !me && !sent && sessionStorage.getItem('gg.guest') === '1'; } catch (e) { /* none */ }
  if (!me && !guest) {
    const guestDetails = await hasLibrary(storageFor('guest'));
    const r = await frontDoor(app, { hubName: hubOffered, sent, health, guestDetails });
    if (r.me) { me = r.me; keptGuestDetails(me); } else guest = true;
  }
  if (me) { try { sessionStorage.removeItem('gg.guest'); } catch (e) { /* none */ } }
  await openLibrary(sent);
}

/** a tile's hand-over: log in with it, asking first if someone else is logged in here */
async function handOver(token) {
  const cur = await account.who().catch(() => ({ account: null }));
  if (cur.account) {
    const peek = await account.hubSession({ token, peek: true });
    if (cur.account.kind === 'hub' && peek.who.username === cur.account.username) return cur;
    if (await switchDialog(peek.who.username, cur.account.username) !== 'switch') return cur;
  }
  const r = await account.hubSession({ token });
  note.set('hubOff', null);
  return r;
}

function loggedOutNote(body) {
  if (body.account === 'linked') {
    const last = note.get('last');
    if (last && /^s\d+$/.test(last.key)) note.set('movedTo', { from: last.key, to: body.to });   // the library this browser kept for it
    return { username: body.to, text: body.error };
  }
  return { text: body.error };
}
/** after Create an account: the guest's library goes with the new account if they kept "Start with the details in this browser" */
function keptGuestDetails(r) {
  if (!r || !r.guestDetails) return;
  if (r.keepGuest) { adopt(r.account.localKey, storageFor('guest')); freshGuest(); }
  else note.set('asked.' + r.account.localKey, true);                        // they chose to start blank: don't ask again
}

/** which storage in this browser is this account's, adopting a library that follows its person; then open everything */
async function openLibrary(sent) {
  const key = me ? me.account.localKey : 'guest';
  if (me) {
    let empty = !(await hasLibrary(storageFor(key)));
    // linked: the library this browser kept for the Ghost-Gallery account goes with the Ghost-Hub account it went to
    const moved = note.get('movedTo');
    if (moved && String(moved.to).toLowerCase() === me.account.username.toLowerCase()) {
      if (empty && moved.from !== key && await hasLibrary(storageFor(moved.from))) { adopt(key, storageFor(moved.from)); empty = false; }
      note.set('movedTo', null);
    }
    if (empty && note.get('asked.' + key) !== true && await hasLibrary(storageFor('guest'))) {
      note.set('asked.' + key, true);
      if (await useGuestDetails()) { adopt(key, storageFor('guest')); freshGuest(); }
    }
  }
  note.set('last', { key });
  const store = storageFor(key);
  state.user = me ? { id: me.account.localKey, username: me.account.username, first_name: me.account.username, kind: me.account.kind } : { id: 'guest', username: 'Guest', kind: 'guest' };
  state.vault = me ? me.vault : { linked: false };
  state.version = (me && me.version) || health.version || '';
  bootMsg('Opening your library…');
  await openDb('ghost-gallery-' + store);
  await settings.load({ sync: !!me });
  setPersistHandles(!settings.get('forgetFoldersOnClose'));
  await cache.init(store);
  await state.load();
  await library.load();
  await loadSources();
  if (state.vault && state.vault.linked) await ensureVaultSource(state.vault.name);
  else for (const s of sourceList()) if (s.kind === 'vault') await removeSource(s.id);
  await jobs.load();
  buildShell();
  if (localStorage.getItem('ghostTest') === '1') window.__ghost = { library, state, jobs, scanner, settings, sourceList, addOpfsFolder, cache, enricher, rescan: (id) => scanner.scan(id) };
  startupScans();
  setTimeout(() => retentionSweep().catch((e) => console.warn('retention sweep', e)), 5000);
  onSignedOut((body) => signedOutHere(body));
  window.addEventListener('ghost-db-gone', () => {
    if (signedOutHere.shown) return;
    signedOutHere.shown = true;
    modal({ title: 'Changed in another tab', className: 'acct-dialog', onClose: () => reload(),
      body: h('p', 'Ghost-Gallery was signed out or updated in another tab. Reload this one to carry on.'), buttons: [{ label: 'Reload', kind: 'primary' }] });
  });
  // things the account needs to hear about now, one box at a time: notices about it first (once in each browser), then linking
  if (me) await showNotices(me.account.notices, { openSettings: () => openSettings() });
  const done = sent && sent.linked;
  if (done) linkedDialog(done);
  else if (me && me.account.linkRequest) linkRequestDialog(acctCtx());
  else if (me && me.account.linkedTo && me.account.fresh && note.get('separateSeen.' + me.account.localKey) !== true) separateDialog(acctCtx());
}

function useGuestDetails() {
  return new Promise((resolve) => {
    let yes = false;
    modal({ title: 'Use the details in this browser?', className: 'acct-dialog', onClose: () => resolve(yes),
      body: h('div', h('p', 'This browser has folders, thumbnails and edits from using Ghost-Gallery without logging in. Use them for this account, or start blank?'),
        h('p.muted.small', "Starting blank sets them aside: they're back for whoever uses this browser without logging in once you sign out.")),
      buttons: [{ label: 'Start blank' }, { label: 'Use the details in this browser', kind: 'primary', onClick: () => { yes = true; } }] });
  });
}

// --- the account in the header, Settings, signing in and out ---------------------------------------------------------------------
function acctCtx() {
  return {
    me, health,
    onLogin: () => loginFromHere(),
    onCreate: () => createFromHere(),
    onSignOut: () => signOut(),
    onChanged: () => reload(),
    wipeAndReload: async () => { await takeOffThisBrowser(); reload(); },
    linkDone: async (r, from) => {
      // this browser's library goes with the account; the dialog comes after the reload
      if (!(await hasLibrary(storageFor(r.account.localKey)))) adopt(r.account.localKey, storageFor(from.localKey));
      flash.set({ linked: { from: r.from, to: r.account.username, separate: !!r.separate } });
      reload();
    },
  };
}
async function loginFromHere(opts = {}) {
  const r = await loginDialog({ ...opts, health });
  if (r) { keptGuestDetails(r); reload(); }     // (Log in → "Create one" comes back here too)
}
async function createFromHere() {
  const guestDetails = !me && sourceList().some((s) => s.kind !== 'vault');
  const r = await createDialog({ health, guestDetails });
  if (r) { keptGuestDetails(r); reload(); }
}
async function takeOffThisBrowser() {
  const store = storageFor(me ? me.account.localKey : 'guest');
  await closeDb();
  await wipe(store);
}
/** wait for background work that touches photos (saving, renaming, moving, the trash) to finish, or for the person to stop it */
function waitForJobs() {
  const left = () => jobs.list.filter((j) => j.type !== 'purge' && (j.state === 'running' || j.state === 'queued')).length;
  const idle = () => !left() && !(jobs.running && jobs.running.type !== 'purge');
  if (idle()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let stopping = false, finished = false;
    const line = h('p', { role: 'status' });
    const update = () => {
      if (idle()) { finished = true; m.close('done'); return; }
      const n = left();
      line.textContent = stopping ? 'Stopping after the photo it\'s on…' : n === 1 ? '1 job is still working on your photos.' : `${n} jobs are still working on your photos.`;
    };
    const m = modal({ title: 'Finishing background work', className: 'acct-dialog',
      onClose: () => { jobs.off('change', update); jobs.off('finished', update); resolve(finished); },
      body: h('div', line, h('p.muted.small', "You'll be signed out once it's done. Stopping it is safe: no photo is ever left half-written, and work already done stays done.")),
      buttons: [{ label: 'Cancel' }, { label: 'Stop it', kind: 'danger', onClick: () => { stopping = true; for (const j of jobs.active()) if (j.type !== 'purge') jobs.cancel(j.id); update(); return false; } }] });
    jobs.on('change', update); jobs.on('finished', update);
    update();
  });
}
async function signOut() {
  const pending = library.pendingIds().length;
  const choice = await signOutDialog({ pendingEdits: pending });
  if (!choice) return;
  if (choice === 'save') await applyNow(library.pendingIds());
  if (!(await waitForJobs())) return;
  if (me) await settings.pushRemote.flush();               // a setting changed in the last moment still reaches the account
  try { await account.logout(); }
  catch (e) { if (!(await confirmDialog('Sign out anyway?', "The server isn't answering, so this device may still be logged in there. Its copy of your library still goes from this browser.", 'Sign out anyway', 'danger'))) return; }
  if (me && me.account.kind === 'hub') note.set('hubOff', me.account.username);   // so the hub's cookie doesn't log straight back in
  await takeOffThisBrowser();
  try { sessionStorage.removeItem('gg.guest'); } catch (e) { /* none */ }
  reload();
}
/** the server says this device was logged out from elsewhere: the library stays in the browser; log in again with a note */
function signedOutHere(body) {
  if (signedOutHere.shown) return;
  signedOutHere.shown = true;
  const n = loggedOutNote(body);
  flash.set(n);
  modal({ title: 'Logged out', className: 'acct-dialog', onClose: () => reload(),
    body: h('div', h('p', body.error || 'This browser was logged out.'), h('p.muted.small', 'Your folders, thumbnails and edits are still in this browser.')),
    buttons: [{ label: 'Log in', kind: 'primary' }] });
}

function applyTheme() {
  const t = settings.get('theme');
  document.documentElement.dataset.theme = t === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : t;
}

async function startupScans() {
  for (const s of sourceList()) {
    const p = await s.permission(false).catch(() => 'prompt');
    if (p === 'granted') scanner.scan(s.id).catch((e) => toast(`Couldn't scan ${s.name}: ${e.message}`, { kind: 'warn' }));
  }
  scanner.metaPass();
  renderBanner();
}

// --------------------------------------------------------------------------------------------------------------------------------
let grid, viewer, ui = {};

function buildShell() {
  grid = new Grid({
    open: (id) => openViewer(id),
    select: (id, o) => state.select(id, o),
    isSelected: (id) => state.selection.has(id),
    selectMode: () => state.selectMode,
    enterSelectMode: () => { state.selectMode = true; renderSelbar(); },
    selectRange: (key) => { for (const id of grid.idsOfGroup(key)) state.selection.add(id); state.emit('selection'); },
    context: (id, e) => { if (!state.selection.has(id)) state.select(id); selectionMenu(e.target); },
  });
  viewer = new Viewer({
    edit: (id) => edit(id), trash: (ids) => trash(ids), rename: (id) => renameDialog([id]), bulkMeta: (ids) => bulkMetaDialog(ids),
    moveCopy: (ids) => moveCopyDialog(ids), addToCollection: (ids) => addToCollectionDialog(ids), convert: (ids) => convertDialog(ids),
    download: (ids) => download(ids), close: (id) => { if (id) grid.scrollToItem(id); grid.refresh(); },
  });

  ui.search = h('input.search', { type: 'search', placeholder: 'Search names, size>5mb, type:heic, year:2024…', value: state.search, 'aria-label': 'Search', on: { input: debounce((e) => state.setSearch(e.target.value), 200) } });
  ui.sort = h('select.input.sort', { 'aria-label': 'Sort by', on: { change: (e) => { settings.set('sortKey', e.target.value); state.recompute(true); renderList(false); } } },
    [['taken', 'Date taken'], ['modified', 'Date modified'], ['name', 'Name'], ['size', 'Size'], ['type', 'Type'], ['folder', 'Folder']].map(([v, l]) => h('option', { value: v, selected: settings.get('sortKey') === v }, l)));
  ui.sortDir = ibtn('sort', 'Reverse order', () => { settings.set('sortDir', settings.get('sortDir') === 'asc' ? 'desc' : 'asc'); state.recompute(true); renderList(false); }, 'sort-dir');
  ui.jobsBtn = h('button.jobs-btn', { type: 'button', title: 'Background work', on: { click: () => jobsDialog() } }, icon('refresh'), h('span', ''));
  ui.title = h('div.view-title');
  ui.viewActions = h('div.view-actions');
  ui.banner = h('div.banners');
  ui.rail = h('nav.rail', { 'aria-label': 'Library' });
  ui.selbar = h('div.selbar', { hidden: true });
  ui.status = h('footer.statusbar');
  ui.empty = h('div.empty', { hidden: true });
  ui.trash = h('div.trash-view', { hidden: true });
  const userBtn = accountButton({ ...acctCtx(), pages: [
    { label: 'All photos', icon: 'image', onClick: () => { document.body.classList.remove('rail-open'); state.setView({ mode: 'all' }); } },
    { label: 'Settings', icon: 'gear', onClick: () => openSettings() },
  ] });
  const top = h('header.topbar',
    ibtn('menu', 'Show or hide the sidebar', () => document.body.classList.toggle('rail-open'), 'rail-toggle'),
    h('div.brand', icon('image'), h('span', 'Ghost-Gallery')),
    h('div.searchbox', icon('search'), ui.search),
    h('div.top-actions', ui.sort, ui.sortDir,
      ibtn('select', 'Select', () => { state.selectMode = !state.selectMode; if (!state.selectMode) state.clearSelection(); renderSelbar(); }),
      ui.jobsBtn, ibtn('gear', 'Settings', () => openSettings()), userBtn));
  const main = h('main.content', ui.banner, h('div.view-head', ui.title, ui.viewActions), ui.empty, ui.trash, grid.el, ui.selbar);
  replaceKids(app, top, h('div.body', ui.rail, main), ui.status);
  app.classList.remove('booting', 'door-mode');

  state.on('view', () => { renderRail(); renderList(false); });
  state.on('list', () => renderList(false));
  state.on('sources', () => renderRail());
  state.on('selection', () => { grid.refresh(); renderSelbar(); });
  library.on('change', (e) => { if (state.listVersion !== library.version) { state.recompute(); scheduleList(); } if (e && e.upsert) grid.refresh(e.upsert); renderStatusSoon(); });
  library.on('recipe', (id) => { grid.refresh([id]); renderStatusSoon(); });
  library.on('collections', () => renderRail());
  scanner.on('progress', () => { renderStatusSoon(); renderRailSoon(); });
  scanner.on('done', () => { renderRail(); renderBanner(); });
  scanner.on('error', ({ name, error }) => toast(`Scanning ${name} stopped: ${error.message}`, { kind: 'warn' }));
  enricher.on('thumb', () => renderStatusSoon());
  jobs.on('change', () => renderStatusSoon());
  jobs.on('progress', () => renderStatusSoon());
  jobs.on('finished', (j) => {
    if (j.params && j.params.auto && !j.failed) return;
    if (j.total <= 1 && !j.failed) return;   // single quick actions already said what they did
    const what = `${j.label}: ${fmtCount(j.done)} done` + (j.failed ? `, ${fmtCount(j.failed)} failed` : '');
    toast(what, { kind: j.failed ? 'warn' : 'ok', action: j.failed ? { label: 'Details', fn: () => jobsDialog() } : null, ms: j.failed ? 8000 : 4000 });
    if (j.type === 'apply' && j.failed && j.errors.some((e) => e.code === 'conflict')) toast('A photo changed outside the gallery after you edited it. Open it to choose what to keep.', { kind: 'warn', ms: 9000 });
  });
  settings.on('change', (k) => {
    if (k === 'theme' || k === null) applyTheme();
    if (k === 'tileSize' || k === 'groupByMonth') grid.layout();
    if (k === 'showVideos') { state.recompute(true); renderList(false); }
    if (k === 'forgetFoldersOnClose') { setPersistHandles(!settings.get('forgetFoldersOnClose')); for (const s of sourceList()) if (s.kind === 'local') saveSource(s); }
    if (k === 'applyMode') renderStatus();
  });
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);
  window.addEventListener('beforeunload', (e) => {
    if (leaving.now) return;                                   // the page is reloading itself on purpose
    const unsaved = library.pendingIds().length && settings.get('applyMode') === 'manual';
    const busy = jobs.active().some((j) => j.type !== 'purge');
    if (unsaved || busy) { e.preventDefault(); e.returnValue = ''; }
  });
  document.addEventListener('keydown', globalKeys);
  state.recompute(true);
  renderRail(); renderList(false); renderStatus(); renderBanner();
  registerServiceWorker();
}

function globalKeys(e) {
  if (document.querySelector('.viewer, .editor, .modal-back, .menu-back, .acct-menu')) return;
  if (e.target.closest && e.target.closest('input, textarea, select')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); state.selectAll(); }
  else if (e.key === 'Escape') { state.selectMode = false; state.clearSelection(); renderSelbar(); }
  else if (e.key === 'Delete' && state.selection.size) trash([...state.selection]);
  else if (e.key === '/') { e.preventDefault(); ui.search.focus(); }
}

let listTimer = null;
function scheduleList() { if (!listTimer) listTimer = setTimeout(() => { listTimer = null; renderList(true); }, 250); }

// --- the list -------------------------------------------------------------------------------------------------------------------
function renderList(keepScroll = true) {
  const v = state.view;
  ui.trash.hidden = v.mode !== 'trash';
  grid.el.hidden = v.mode === 'trash';
  if (v.mode === 'trash') { renderTrash(); renderTitle(); return; }
  state.recompute();
  grid.setItems(state.list, { keepScroll });
  renderTitle();
  const empty = !state.list.length;
  ui.empty.hidden = !empty;
  if (empty) replaceKids(ui.empty, ...emptyContent());
}

function emptyContent() {
  if (!sourceList().some((x) => x.kind !== 'vault') && !library.items.size) return [icon('folder', 'big'), h('h2', 'Add the folders where your photos are'), h('p', 'Pick one or more folders on this device — your Pictures folder, a camera card, a backup drive. Photos stay where they are; the gallery only reads and edits them in place.'), addFolderButtons()];
  if (state.search) return [icon('search', 'big'), h('h2', 'Nothing matches'), h('p', 'Try fewer words, or search tips: size>5mb, type:heic, year:2024, camera:samsung, tag:beach.')];
  if ([...scanner.active.values()].length) return [icon('refresh', 'big'), h('h2', 'Looking for photos…')];
  return [icon('image', 'big'), h('h2', 'No photos here'), h('p', state.view.mode === 'all' && state.hidden.size ? 'Some galleries are hidden from this view (eye icons in the sidebar).' : 'Nothing in this view yet.')];
}

function addFolderButtons() {
  const kids = [];
  if (hasFsAccess()) kids.push(btn('Add a folder', () => addFolder(), 'primary', 'folderplus'));
  kids.push(btn(hasFsAccess() ? 'Open a folder read-only' : 'Open a folder (read-only in this browser)', () => pickReadOnly(), hasFsAccess() ? '' : 'primary', 'folder'));
  return h('div.row.center', kids);
}

function renderTitle() {
  const v = state.view;
  let title = 'All media', sub = '';
  const actions = [];
  if (v.mode === 'source' || v.mode === 'folder') {
    const s = sourceById(v.src);
    title = s ? s.name : '?';
    if (v.mode === 'folder' && v.folder) {
      const parts = v.folder.split('/');
      title = h('span.crumbs', h('button.link', { type: 'button', on: { click: () => state.setView({ mode: 'folder', src: v.src, folder: '', recursive: v.recursive }) } }, s ? s.name : '?'),
        ...parts.map((p, i) => [h('span', ' / '), h('button.link', { type: 'button', on: { click: () => state.setView({ ...v, folder: parts.slice(0, i + 1).join('/') }) } }, p)]));
    }
    if (v.mode === 'folder') actions.push(h('label.check', h('input', { type: 'checkbox', checked: !!v.recursive, on: { change: (e) => state.setView({ ...v, recursive: e.target.checked }) } }), h('span', 'Include subfolders')));
    if (s && !s.readOnly) actions.push(btn('New folder', () => newFolder(s, v.mode === 'folder' ? v.folder : ''), 'small', 'folderplus'));
    if (s) actions.push(btn('Rescan', () => scanner.scan(s.id), 'small', 'refresh'));
  } else if (v.mode === 'collection') {
    const c = library.collections.get(v.collection);
    title = c ? c.name : 'Collection';
    if (c) actions.push(btn('Make real folder…', () => moveCopyDialog(c.items, { title: `Put “${c.name}” in a real folder`, folderName: c.name, mode: 'move', collection: c.id }), 'small', 'folderplus'),
      btn('Rename', async () => { const n = await promptDialog('Rename collection', 'Name', c.name); if (n) library.renameCollection(c.id, n); renderTitle(); }, 'small'),
      btn('Delete', async () => { if (await confirmDialog('Delete collection?', 'The collection is removed; its photos stay where they are.', 'Delete', 'danger')) { await library.deleteCollection(c.id); state.setView({ mode: 'all' }); } }, 'small danger'));
  } else if (v.mode === 'smart') title = SMART[v.smart] ? SMART[v.smart][0] : 'Smart view';
  else if (v.mode === 'trash') title = 'Trash';
  if (v.mode !== 'trash') {
    const bytes = state.list.reduce((a, it) => a + it.size, 0);
    sub = `${fmtCount(state.list.length)} item${state.list.length === 1 ? '' : 's'} · ${fmtBytes(bytes)}`;
  }
  replaceKids(ui.title, h('h1', title), sub ? h('span.muted', sub) : null);
  replaceKids(ui.viewActions, ...actions);
}

// --- sidebar --------------------------------------------------------------------------------------------------------------------
const SMART = {
  recent: ['Last 30 days', 'clock'], largest: ['Largest (5 MB+)', 'shrink'], videos: ['Videos', 'play'], motion: ['Motion photos', 'motion'],
  heic: ['HEIC photos', 'image'], location: ['With location', 'pin'], nodate: ['No date taken', 'warn'], screenshots: ['Screenshots', 'phone'], pending: ['Edited, not saved', 'pencil'],
};
const renderRailSoon = throttle(() => renderRail(), 600);

function renderRail() {
  const v = state.view;
  const navBtn = (label, ic, view, count, active, extra = null) => h('button.nav', { type: 'button', class: active ? 'active' : '', on: { click: () => { state.setView(view); document.body.classList.remove('rail-open'); } } }, icon(ic), h('span.nl', label), count != null ? h('small', fmtCount(count)) : null, extra);
  const total = library.stats((it) => !state.hidden.has(it.src));
  const sources = sourceList();
  const srcRows = sources.map((s) => {
    const scanning = scanner.active.get(s.id);
    const n = library.stats((it) => it.src === s.id).count;
    const active = (v.mode === 'source' || v.mode === 'folder') && v.src === s.id;
    const row = h('div.src-row', { class: (active ? 'active ' : '') + (state.hidden.has(s.id) ? 'hidden-src' : '') },
      h('button.nav', { type: 'button', on: { click: () => state.setView({ mode: 'folder', src: s.id, folder: '', recursive: true }) } },
        icon(s.kind === 'vault' ? 'vault' : s.kind === 'picked' ? 'lock' : 'folder'), h('span.nl', s.name),
        h('small', scanning ? `scanning ${fmtCount(scanning.found)}…` : fmtCount(n))),
      ibtn(state.hidden.has(s.id) ? 'eyeoff' : 'eye', state.hidden.has(s.id) ? 'Show in All media' : 'Hide from All media', () => state.toggleHidden(s.id), 'small'),
      ibtn('more', 'Folder options', (e) => sourceMenu(s, e.currentTarget), 'small'));
    const out = [row];
    if (s.needsPermission || s.forgotten) out.push(h('button.link.src-fix', { type: 'button', on: { click: () => fixSource(s) } }, s.forgotten && !s.handle ? 'Reconnect this folder' : 'Allow access again'));
    if (active && v.mode === 'folder') out.push(folderTree(s));
    return out;
  });
  replaceKids(ui.rail, 
    h('div.rail-sec', navBtn('All media', 'grid', { mode: 'all' }, total.count, v.mode === 'all')),
    h('div.rail-sec', h('div.rail-head', h('span', 'Galleries'), hasFsAccess() ? ibtn('plus', 'Add a folder', () => addFolder(), 'small') : ibtn('plus', 'Open a folder read-only', () => pickReadOnly(), 'small')),
      ...srcRows, !sources.length ? h('p.muted.small.pad', 'No folders yet.') : null),
    h('div.rail-sec', h('div.rail-head', h('span', 'Collections'), ibtn('plus', 'New collection', async () => { const n = await promptDialog('New collection', 'Name'); if (n) { const c = await library.createCollection(n); if (state.selection.size) await library.addToCollection(c.id, [...state.selection]); state.setView({ mode: 'collection', collection: c.id }); } }, 'small')),
      ...[...library.collections.values()].sort((a, b) => a.name.localeCompare(b.name)).map((c) => navBtn(c.name, 'album', { mode: 'collection', collection: c.id }, c.items.length, v.mode === 'collection' && v.collection === c.id)),
      !library.collections.size ? h('p.muted.small.pad', 'Group photos without moving them.') : null),
    h('div.rail-sec', h('div.rail-head', h('span', 'Smart views')),
      ...Object.entries(SMART).map(([k, [label, ic]]) => navBtn(label, ic, { mode: 'smart', smart: k }, null, v.mode === 'smart' && v.smart === k))),
    h('div.rail-sec', navBtn('Trash', 'trash', { mode: 'trash' }, null, v.mode === 'trash')),
    h('div.rail-foot.muted.small', `${fmtCount(library.items.size)} items · ${fmtBytes(library.stats().bytes)}`, h('br'), `Cache ${fmtBytes(cache.usage().total)} of ${fmtBytes(settings.cacheBytes())}`));
}

function folderTree(s) {
  const map = library.folders(s.id);
  const v = state.view;
  const open = new Set(['', ...(v.folder ? v.folder.split('/').map((_, i, a) => a.slice(0, i + 1).join('/')) : [])]);
  const node = (dir, depth) => {
    const info = map.get(dir);
    if (!info) return null;
    const kids = [...info.children].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const active = v.folder === dir;
    return h('div.tree-node',
      dir !== '' ? h('button.tree-item', { type: 'button', class: active ? 'active' : '', style: { paddingLeft: 8 + depth * 14 + 'px' }, on: { click: () => state.setView({ ...v, mode: 'folder', src: s.id, folder: dir }) } },
        icon(kids.length ? (open.has(dir) ? 'down' : 'right') : 'folder'), h('span', splitPath(dir)[1]), h('small', fmtCount(info.count))) : null,
      open.has(dir) ? kids.map((k) => node(k, dir === '' ? 0 : depth + 1)) : null);
  };
  return h('div.tree', node('', 0));
}

function sourceMenu(s, anchor) {
  menu(anchor, [
    { label: 'Rescan for new photos', icon: 'refresh', onClick: () => scanner.scan(s.id) },
    s.kind !== 'vault' ? { label: 'Rename in the gallery', icon: 'pencil', onClick: async () => { const n = await promptDialog('Gallery name', 'Name', s.name); if (n) { s.name = n; await saveSource(s); renderRail(); } } } : null,
    { label: state.hidden.has(s.id) ? 'Show in All media' : 'Hide from All media', icon: 'eye', onClick: () => state.toggleHidden(s.id) },
    !s.readOnly ? { label: 'Convert this gallery to HEIC…', icon: 'shrink', onClick: () => convertDialog([]) } : null,
    !s.readOnly ? { label: 'Change metadata for this gallery…', icon: 'tag', onClick: () => bulkMetaDialog([]) } : null,
    s.kind !== 'vault' ? '-' : null,
    s.kind !== 'vault' ? { label: 'Remove from the gallery', icon: 'close', hint: 'files are not touched', onClick: async () => {
      if (!(await confirmDialog(`Remove “${s.name}”?`, 'The folder is unlinked and forgotten by the gallery (its photos, edits not yet saved and thumbnails here). Nothing on your disk is changed.', 'Remove', 'danger'))) return;
      const pend = library.bySource(s.id).filter((it) => { const r = library.recipe(it.id); return r && r.state === 'pending'; }).length;
      if (pend && !(await confirmDialog('Unsaved edits', `${pend} edited photos in this folder haven't been saved yet. Remove anyway and lose those edits?`, 'Remove anyway', 'danger'))) return;
      await library.remove(library.bySource(s.id).map((it) => it.id));
      await removeSource(s.id);
      if (state.view.src === s.id) state.setView({ mode: 'all' }); else renderRail();
    } } : null,
  ]);
}

async function fixSource(s) {
  try {
    if (!s.handle) {
      const picked = await window.showDirectoryPicker({ id: 'ghost-gallery', mode: 'readwrite' });
      s.handle = picked; s.forgotten = false;
      await saveSource(s);
    }
    const p = await s.permission(true);
    s.needsPermission = p !== 'granted';
    if (p === 'granted') scanner.scan(s.id);
  } catch (e) { if (e.name !== 'AbortError') toast(e.message, { kind: 'warn' }); }
  renderRail(); renderBanner();
}

async function addFolder() {
  try {
    const res = await addLocalFolder();
    if (res.existed) { toast(`“${res.source.name}” is already in the gallery.`); state.setView({ mode: 'folder', src: res.source.id, folder: '', recursive: true }); return; }
    if (res.overlap) toast(`Note: this folder overlaps “${(res.overlap.parent || res.overlap.child).name}”, so some photos will appear twice in All media.`, { kind: 'warn', ms: 9000 });
    renderRail();
    toast(`Added “${res.source.name}”. Looking for photos…`);
    await scanner.scan(res.source.id);
  } catch (e) {
    if (e.name === 'AbortError') return;
    if (e.name === 'SecurityError' || /system|blocked|not allowed/i.test(e.message)) toast('The browser doesn\'t allow that folder (system folders are protected). Pick a folder inside it, like Pictures.', { kind: 'warn', ms: 8000 });
    else toast('Could not add the folder: ' + e.message, { kind: 'warn' });
  }
}

function pickReadOnly() {
  const input = h('input', { type: 'file', multiple: true, webkitdirectory: true, hidden: true, on: { change: async () => {
    const files = [...input.files];
    input.remove();
    if (!files.length) return;
    const src = addPickedFiles(files);
    renderRail();
    await scanner.scan(src.id);
    toast(`Opened “${src.name}” read-only for this visit.`);
  } } });
  document.body.appendChild(input);
  input.click();
}

async function newFolder(s, parent) {
  const name = await promptDialog('New folder', `New folder in ${s.name}${parent ? ' / ' + parent : ''}`);
  if (!name) return;
  if (/[\\/:*?"<>|]/.test(name)) { toast('That name has characters folders can\'t use.', { kind: 'warn' }); return; }
  const path = parent ? parent + '/' + name : name;
  try {
    await s.mkdir(path);
    toast(`Created “${name}”. Select photos and use Move to put them in it.`);
    state.setView({ mode: 'folder', src: s.id, folder: path, recursive: false });
  } catch (e) { toast('Could not create the folder: ' + e.message, { kind: 'warn' }); }
}

// --- banners --------------------------------------------------------------------------------------------------------------------
async function renderBanner() {
  const kids = [];
  if (!hasFsAccess() && settings.get('warnUnsupported')) {
    const brave = !!(navigator.brave && (await navigator.brave.isBrave().catch(() => false)));
    const android = /Android/i.test(navigator.userAgent);   // Brave's flag is for computers; Chrome on Android has folder access
    kids.push(h('div.banner.warn', icon('warn'), h('div',
      brave && android ? [h('strong', 'Brave on Android keeps folder access switched off. '), 'Use Chrome on this phone to edit photos in place, or open a folder read-only here.']
      : brave ? [h('strong', 'Brave has folder access switched off. '), 'To edit photos in place, open ', h('code', 'brave://flags/#file-system-access-api'), ', set it to Enabled and restart Brave. ',
        h('button.link', { type: 'button', on: { click: () => navigator.clipboard.writeText('brave://flags/#file-system-access-api').then(() => toast('Copied. Paste it into the address bar.')) } }, 'Copy the address')]
        : [h('strong', 'This browser can only view. '), 'Firefox, Safari and iPhone/iPad browsers can\'t save changes to your folders. Use Chrome, Edge, Opera or Brave (with its setting on) to edit, or open a folder read-only here.']),
    ibtn('close', 'Hide this message', () => { settings.set('warnUnsupported', false); renderBanner(); }, 'small')));
  }
  const needs = [];
  for (const s of sourceList()) {
    if (s.kind !== 'local') continue;
    const p = await s.permission(false).catch(() => 'prompt');
    s.needsPermission = p !== 'granted';
    if (s.needsPermission) needs.push(s);
  }
  if (needs.length) kids.push(h('div.banner', icon('lock'), h('div', h('strong', `${needs.length} folder${needs.length > 1 ? 's need' : ' needs'} your OK again. `), 'Browsers ask once per visit unless you choose “Allow on every visit” (or install the gallery as an app).'),
    btn(needs.length > 1 ? 'Allow all' : 'Allow', async () => { for (const s of needs) await fixSource(s); }, 'primary small')));
  replaceKids(ui.banner, ...kids);
}

// --- selection bar ----------------------------------------------------------------------------------------------------------------
function renderSelbar() {
  const n = state.selection.size;
  document.body.classList.toggle('selecting', state.selectMode || n > 0);
  ui.selbar.hidden = n === 0 && !state.selectMode;
  if (ui.selbar.hidden) return;
  const items = state.selectedItems();
  const bytes = items.reduce((a, it) => a + it.size, 0);
  replaceKids(ui.selbar, 
    ibtn('close', 'Clear selection (Esc)', () => { state.selectMode = false; state.clearSelection(); renderSelbar(); }),
    h('span.sel-count', n ? `${fmtCount(n)} selected · ${fmtBytes(bytes)}` : 'Tap photos to select'),
    h('div.sel-actions',
      ibtn('rotl', 'Rotate left', () => batchOp({ t: 'rotate', deg: -90 })),
      ibtn('rotr', 'Rotate right', () => batchOp({ t: 'rotate', deg: 90 })),
      ibtn('fliph', 'Flip horizontally', () => batchOp({ t: 'flip', axis: 'h' })),
      ibtn('wand', 'Apply a filter', (e) => menu(e.currentTarget, Object.entries(FILTERS).map(([k, f]) => ({ label: f.label, onClick: () => batchOp({ t: 'filter', name: k, amount: 1 }) })))),
      ibtn('tag', 'Metadata (remove location, dates…)', () => bulkMetaDialog([...state.selection])),
      ibtn('album', 'Add to collection', () => addToCollectionDialog([...state.selection])),
      ibtn('move', 'Move or copy', () => moveCopyDialog([...state.selection])),
      ibtn('trash', 'Move to trash (Delete)', () => trash([...state.selection])),
      ibtn('more', 'More', (e) => selectionMenu(e.currentTarget))),
    h('button.link', { type: 'button', on: { click: () => state.selectAll() } }, `Select all ${fmtCount(state.list.length)}`));
}

function selectionMenu(anchor) {
  const ids = [...state.selection];
  if (!ids.length) return;
  menu(anchor, [
    { label: 'Open', icon: 'image', onClick: () => openViewer(ids[0]) },
    ids.length === 1 ? { label: 'Edit', icon: 'pencil', onClick: () => edit(ids[0]) } : null,
    { label: ids.length > 1 ? 'Rename with a pattern…' : 'Rename…', icon: 'pencil', onClick: () => renameDialog(ids) },
    { label: 'Convert to HEIC…', icon: 'shrink', onClick: () => convertDialog(ids) },
    { label: 'Flip vertically', icon: 'flipv', onClick: () => batchOp({ t: 'flip', axis: 'v' }) },
    { label: 'Download', icon: 'download', onClick: () => download(ids) },
    library.pendingIds().some((id) => state.selection.has(id)) ? { label: 'Save edits now', icon: 'save', onClick: () => applyNow(ids) } : null,
    library.pendingIds().some((id) => state.selection.has(id)) ? { label: 'Discard unsaved edits', icon: 'undo', onClick: async () => { for (const id of ids) await discard(id); } } : null,
    state.view.mode === 'collection' ? { label: 'Remove from this collection', icon: 'close', onClick: () => library.removeFromCollection(state.view.collection, ids) } : null,
  ]);
}

async function batchOp(op) {
  const n = await pushOpMany([...state.selection], op);
  if (n) toast(`${n} photo${n > 1 ? 's' : ''} ${settings.get('applyMode') === 'auto' ? 'will be saved in a moment' : 'edited — press Apply to save'}.`);
}

// --- status bar ---------------------------------------------------------------------------------------------------------------
const renderStatusSoon = throttle(() => renderStatus(), 400);
function renderStatus() {
  const bits = [];
  const sc = scanner.status();
  for (const s of sc.scanning) bits.push(h('span.st', icon('refresh', 'spin'), `Scanning ${s.name}: ${fmtCount(s.found)} found`));
  if (sc.meta.total) bits.push(h('span.st', `Reading dates ${fmtCount(sc.meta.done)} / ${fmtCount(sc.meta.total)}`));
  const left = enricher.remaining();
  if (left && library.items.size) bits.push(h('span.st', `Thumbnails: ${fmtCount(library.items.size - left)} / ${fmtCount(library.items.size)}`));
  const pending = library.pendingIds();
  const errs = pending.filter((id) => { const r = library.recipe(id); return r && (r.state === 'error' || r.state === 'conflict'); });
  if (pending.length) {
    bits.push(h('span.st.pending', icon('pencil'), `${fmtCount(pending.length)} change${pending.length > 1 ? 's' : ''} not saved` + (errs.length ? ` (${errs.length} with problems)` : ''),
      btn('Apply', () => applyNow(pending), 'small primary'),
      errs.length ? btn('Show', () => state.setView({ mode: 'smart', smart: 'pending' }), 'small') : null,
      settings.get('applyMode') === 'manual' ? btn('Discard', async () => { if (await confirmDialog('Discard unsaved changes?', `${pending.length} photos go back to how they are saved now.`, 'Discard', 'danger')) for (const id of pending) await discard(id); }, 'small') : null));
  }
  const act = jobs.active();
  const running = act.find((j) => j.state === 'running');
  ui.jobsBtn.classList.toggle('busy', !!running);
  ui.jobsBtn.querySelector('span').textContent = act.length ? String(act.length) : '';
  if (running) bits.push(h('button.st.link', { type: 'button', on: { click: () => jobsDialog() } }, `${running.label}: ${fmtCount(running.done + running.failed)} / ${fmtCount(running.total)}`));
  replaceKids(ui.status, ...(bits.length ? bits : [h('span.st.muted', `${fmtCount(library.items.size)} items · ${settings.get('applyMode') === 'auto' ? 'changes save automatically' : 'changes save when you press Apply'}`)]));
}

// --- actions --------------------------------------------------------------------------------------------------------------------
function openViewer(id) {
  const i = state.list.findIndex((x) => x.id === id);
  if (i < 0) return;
  viewer.open(state.list, i);
}

function edit(id) { openEditor(id, { onClose: (newId) => { grid.refresh([id]); if (newId) toast('The copy is next to the original.'); } }); }

async function trash(ids) {
  const items = ids.map((id) => library.get(id)).filter(Boolean);
  const ro = items.filter((it) => { const s = sourceById(it.src); return !s || s.readOnly; });
  if (ro.length === items.length) { toast('These are in a read-only folder.', { kind: 'warn' }); return; }
  const ok = items.length === 1 || (await confirmDialog(`Move ${items.length} items to the trash?`, `They stay in each folder's .ghost-gallery/trash for ${settings.get('retentionDays')} days, so you can restore them.`, 'Move to trash', 'danger'));
  if (!ok) return;
  await jobs.add('trash', items.filter((it) => !ro.includes(it)).map((it) => it.id));
  state.clearSelection();
  toast(`${items.length} item${items.length > 1 ? 's' : ''} moved to the trash.`, { action: { label: 'Open trash', fn: () => state.setView({ mode: 'trash' }) } });
}

async function download(ids) {
  const items = ids.map((id) => library.get(id)).filter(Boolean).slice(0, 50);
  if (ids.length > 50) toast('Downloading the first 50. For more, use Move or copy to another folder.', { kind: 'warn' });
  for (const it of items) { try { downloadBlob(await fileOf(it), it.name); } catch (e) { toast(`${it.name}: ${e.message}`, { kind: 'warn' }); } }
}

async function renderTrash() {
  const list = await trashList();
  const items = list.map((t) => trashRow(t, (x) => jobs.add('restore', [x.id]).then(() => setTimeout(renderTrash, 800)), async (x) => { if (await confirmDialog('Delete forever?', `${x.name} will be permanently deleted.`, 'Delete forever', 'danger')) { await jobs.add('purge', [x.id]); setTimeout(renderTrash, 800); } }));
  replaceKids(ui.trash, 
    h('p.muted', `Deleted files, originals kept for undo, and files replaced by conversions are kept for ${settings.get('retentionDays')} days in each folder's .ghost-gallery/trash, then removed.`),
    list.length ? h('div.row', btn('Restore all', () => jobs.add('restore', list.map((t) => t.id)).then(() => setTimeout(renderTrash, 1500)), 'small'), btn('Empty trash', async () => { if (await confirmDialog('Empty the trash?', `${list.length} files will be permanently deleted.`, 'Empty trash', 'danger')) { await jobs.add('purge', list.map((t) => t.id)); setTimeout(renderTrash, 1500); } }, 'small danger')) : null,
    ...(items.length ? items : [h('p.muted', 'The trash is empty.')]));
}

function openSettings() { settingsDialog({ onClearCache: () => grid.refresh(), accountCard: () => accountCard({ ...acctCtx(), saveNow }) }); }
/** Settings → Save now: edits waiting to be written go to their photos now, and settings to the account */
async function saveNow() {
  const pending = library.pendingIds();
  if (me) settings.pushRemote.flush();
  if (pending.length) { await applyNow(pending); toast(pending.length === 1 ? 'Saving 1 edit to its photo…' : `Saving ${pending.length} edits to their photos…`); }
  else toast('Everything is saved.', { kind: 'ok' });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && localStorage.getItem('ghostTest') !== '1') navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
}

boot().catch((e) => { console.error(e); bootMsg('The gallery could not start: ' + e.message, h('p', h('button.btn.primary', { type: 'button', on: { click: () => reload() } }, 'Reload'))); });
