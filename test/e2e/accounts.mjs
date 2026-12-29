// End-to-end tests for accounts (the account standard), each in a browser context of its own: the Log in page, Create an account,
// the account drop-down (keyboard, phone), guests, signing out (edits saved first; the library leaves the browser, the photos never
// do), being logged out from elsewhere, linking, link requests, "Switch to X?", the hub's cookie, email addresses, the reset page,
// and the admin page. Run by run.mjs, which passes in its server, browser and helpers.
import fs from 'node:fs';
import path from 'node:path';

export async function accountSteps({ step: runStep, browser, server, TOKENS, PASSWORDS, assert, FIX, OUT }) {
  // on a failure: a picture of every page this step opened, and the API's error lines, to see why
  let opened = [];
  const step = (name, fn) => runStep(name, async () => {
    opened = [];
    const logFrom = server.apiLog.length;
    try { await fn(); }
    catch (e) {
      const slug = name.replace(/[^a-z0-9]+/gi, '-').slice(0, 40);
      for (const [i, p] of opened.entries()) await p.screenshot({ path: path.join(OUT, `FAIL-${slug}-${i}.png`) }).catch(() => {});
      const errs = server.apiLog.slice(logFrom).join('').split('\n').filter((l) => /error|fail|denied/i.test(l));
      if (errs.length) console.log('     API: ' + errs.slice(-8).join('\n     API: '));
      throw e;
    }
  });
  const IGNORE = /favicon|Failed to load resource: the server responded with a status of (401|403|404|409|422|429)/;
  const b64 = (f) => fs.readFileSync(path.join(FIX, f)).toString('base64');
  const contexts = [];
  let lenaPage = null;

  async function open({ url = server.url, phone = false } = {}) {
    const ctx = await browser.newContext(phone ? { viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 860 } });
    contexts.push(ctx);
    await ctx.addInitScript(() => { localStorage.setItem('ghostTest', '1'); });
    const p = await ctx.newPage();
    opened.push(p);
    p.errors = [];
    p.on('pageerror', (e) => p.errors.push('pageerror: ' + e.message));
    p.on('console', (m) => { if (m.type() === 'error' && !IGNORE.test(m.text())) p.errors.push(m.text()); });
    p.on('dialog', (d) => { p.errors.push('a browser dialog opened: ' + d.type() + ' ' + d.message()); d.dismiss().catch(() => {}); });
    if (url) await p.goto(url);
    return p;
  }
  const topModal = (p) => p.locator('.modal').last().textContent();      // the dialog on top
  const shot = (p, name) => p.screenshot({ path: path.join(OUT, name + '.png') });
  const noErrors = (p) => assert(p.errors.length === 0, 'console errors: ' + p.errors.join(' | '));
  async function waitFor(p, fn, arg, { timeout = 20000, msg = 'condition' } = {}) {
    const t = Date.now();
    for (;;) {
      const v = await p.evaluate(fn, arg).catch(() => null);
      if (v) return v;
      if (Date.now() - t > timeout) throw new Error('timed out waiting for ' + msg);
      await p.waitForTimeout(150);
    }
  }
  /** a folder of photos in the browser's private file system (it stands in for a folder on the person's device), added and scanned */
  async function addFolder(p, name, files) {
    await p.evaluate(async ({ name, files }) => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(name, { create: true });
      for (const f of files) {
        const h = await dir.getFileHandle(f.name, { create: true });
        const w = await h.createWritable();
        const bin = atob(f.b64); const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        await w.write(u8); await w.close();
      }
      const s = await window.__ghost.addOpfsFolder(name);
      await window.__ghost.rescan(s.id);
    }, { name, files: files.map((f) => ({ name: f, b64: b64(f) })) });
    await waitFor(p, (n) => window.__ghost && [...window.__ghost.library.items.values()].filter((i) => i.src !== 'vault').length >= n, files.length, { msg: files.length + ' photos' });
  }
  const folders = (p) => p.evaluate(() => (window.__ghost ? window.__ghost.sourceList().filter((s) => s.kind !== 'vault').map((s) => s.name).sort() : null));
  const photos = (p) => p.evaluate(() => (window.__ghost ? [...window.__ghost.library.items.values()].filter((i) => i.src !== 'vault').length : -1));
  const inGallery = (p, name) => p.waitForSelector(`.acct-btn .acct-name:text-is("${name}")`, { timeout: 15000 });
  const atDoor = (p) => p.waitForSelector('.door h1:text-is("Log in")', { timeout: 15000 });
  const fileExists = (p, folder, name) => p.evaluate(async ({ folder, name }) => {
    try { const r = await navigator.storage.getDirectory(); await (await r.getDirectoryHandle(folder)).getFileHandle(name); return true; } catch (e) { return false; }
  }, { folder, name });
  const orientation = (p, folder, name) => p.evaluate(async ({ folder, name }) => {
    const { readMeta } = await import('./js/formats/metadata.js');
    const r = await navigator.storage.getDirectory();
    const f = await (await (await r.getDirectoryHandle(folder)).getFileHandle(name)).getFile();
    return (await readMeta(f, name)).orientation || 1;
  }, { folder, name });
  const databases = (p) => p.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  const cacheFolders = (p) => p.evaluate(async () => {
    try { const r = await navigator.storage.getDirectory(); const out = []; for await (const [n] of (await r.getDirectoryHandle('ghost-gallery')).entries()) out.push(n); return out; } catch (e) { return []; }
  });

  async function logIn(p, username, password) {
    await atDoor(p);
    await p.fill('.door-form input[name=username]', username);
    await p.fill('.door-form input[name=password]', password);
    await p.click('.door-form button[type=submit]');
  }
  async function createFromDoor(p, username, password, { email = null } = {}) {
    await atDoor(p);
    await p.click('.door button:has-text("Create an account")');
    await fillCreate(p, username, password, { email });
  }
  async function fillCreate(p, username, password, { email = null, keep = null } = {}) {
    await p.waitForSelector('.modal[aria-label="Create an account"]');
    await p.fill('.modal input[name=username]', username);
    await p.fill('.modal input[name=new-password]', password);
    await p.fill('.modal input[name=repeat-password]', password);
    if (email) await p.fill('.modal input[name=email]', email);
    if (keep === false) await p.uncheck('.modal label.check input');
    await p.click('.modal-foot button:text-is("Create account")');
  }
  async function menu(p, label) {
    await p.click('.acct-btn');
    await p.click(`.acct-menu .acct-item:has-text("${label}")`);
  }
  async function settings(p) {
    await p.click('button[title="Settings"]');
    await p.waitForSelector('.modal .settings');
  }
  async function signOut(p, button = 'Sign out') {
    await menu(p, 'Sign out');
    await p.waitForSelector('.modal[aria-label="Sign out?"]');
    await p.click(`.modal-foot button:text-is("${button}")`);
    await atDoor(p);
  }

  try {
    await step('accounts: a switched-off Ghost-Hub account gets the Log in page with a note, not the gallery', async () => {
      const p = await open({ url: server.url + '?token=' + TOKENS.kim });
      await p.waitForSelector('.door-note:has-text("This account does not have access to Ghost-Gallery.")', { timeout: 15000 });
      assert(!p.url().includes('token='), 'token taken out of the address bar');
      assert(!(await p.$('.topbar')), 'no gallery');
      noErrors(p);
    });

    await step('accounts: the Log in page greets a browser that is not logged in; one message for a wrong password', async () => {
      const p = await open();
      await atDoor(p);
      assert(await p.isVisible('.door-line:has-text("Your settings are kept with your account")'), 'what logging in gives');
      assert(await p.getAttribute('.door-form input[name=username]', 'autocomplete') === 'username', 'username autocomplete');
      assert(await p.getAttribute('.door-form input[name=password]', 'autocomplete') === 'current-password', 'password autocomplete');
      assert(await p.isVisible('.door-form a.forgot:text-is("Forgot password?")'), 'Forgot password? under the button');
      assert(await p.isVisible('.door-guest button:text-is("Continue as a guest")'), 'Continue as a guest');
      assert(await p.isVisible('.door-guest p:has-text("Guests can")'), 'what guests miss');
      await shot(p, 'acct-01-login-page');
      await logIn(p, 'nobody-here', 'not-the-password');
      await p.waitForSelector('.door-card .form-err:text-is("Username or password is wrong")');
      await logIn(p, 'sam', 'not-sams-password');
      await p.waitForSelector('.door-card .form-err:text-is("Username or password is wrong")');
      await logIn(p, 'Ghost-Guest', 'anything-at-all');
      await p.waitForSelector('.door-card .form-err:has-text("guest can\'t log in here")');
      await logIn(p, 'sam', PASSWORDS.sam);           // a Ghost-Hub account on the same form
      await inGallery(p, 'sam');
      noErrors(p);
    });

    await step('accounts: Create an account, then the account drop-down by keyboard', async () => {
      const p = await open();
      await createFromDoor(p, 'amy', 'amy-password-1');
      await inGallery(p, 'amy');
      const focused = () => p.evaluate(() => document.activeElement && document.activeElement.textContent.trim());
      await p.focus('.acct-btn');
      assert(await p.getAttribute('.acct-btn', 'aria-haspopup') === 'menu', 'aria-haspopup');
      await p.keyboard.press('Enter');
      await p.waitForSelector('.acct-menu[role=menu]');
      assert(await p.getAttribute('.acct-btn', 'aria-expanded') === 'true', 'aria-expanded');
      assert(await p.getAttribute('.acct-btn', 'aria-controls') === await p.getAttribute('.acct-menu', 'id'), 'aria-controls');
      const head = await p.textContent('.acct-head');
      assert(/amy/.test(head) && /Ghost-Gallery account/.test(head), 'the head says who and what kind: ' + head);
      const items = await p.$$eval('.acct-menu [role=menuitem]', (els) => els.map((e) => e.textContent.trim()));
      assert(JSON.stringify(items) === JSON.stringify(['All photos', 'Settings', 'Sign out']), 'only pages and Sign out: ' + items);
      assert(await focused() === 'All photos', 'Enter opens on the first item');
      await p.keyboard.press('ArrowUp'); assert(await focused() === 'Sign out', '↑ wraps to the last');
      await p.keyboard.press('ArrowDown'); assert(await focused() === 'All photos', '↓ wraps to the first');
      await p.keyboard.press('End'); assert(await focused() === 'Sign out', 'End');
      await p.keyboard.press('Home'); assert(await focused() === 'All photos', 'Home');
      await p.keyboard.press('Escape');
      assert(!(await p.$('.acct-menu')), 'Escape closes it');
      assert(await p.evaluate(() => document.activeElement.classList.contains('acct-btn')), 'and returns focus to the button');
      assert(await p.getAttribute('.acct-btn', 'aria-expanded') === 'false', 'aria-expanded back to false');
      await p.keyboard.press(' ');
      await p.waitForSelector('.acct-menu');
      await p.keyboard.press('Tab');
      assert(!(await p.$('.acct-menu')), 'Tab closes it');
      await p.click('.acct-btn');
      await p.waitForSelector('.acct-menu');
      await p.mouse.click(600, 500);
      assert(!(await p.$('.acct-menu')), 'a click outside closes it');
      // Settings → Your account: a Ghost-Gallery account's card
      await settings(p);
      const card = await p.textContent('.acct-card');
      for (const t of ['Logged in as amy', 'Change password', 'Link to Ghost-Hub', 'Delete my Ghost-Gallery data', 'The account amy closes too.', 'Shared computer?'])
        assert(card.includes(t), 'card says ' + t);
      await shot(p, 'acct-02-settings-card');
      await p.keyboard.press('Escape');
      noErrors(p);
    });

    await step('accounts: on a phone the menu is full width under the header', async () => {
      const p = await open({ phone: true });
      await logIn(p, 'amy', 'amy-password-1');
      await inGallery(p, 'amy');
      await p.click('.acct-btn');
      await p.waitForSelector('.acct-menu');
      const box = await p.locator('.acct-menu').boundingBox();
      assert(box.x === 0 && Math.round(box.width) === 390, 'full width: ' + JSON.stringify(box));
      const name = await p.locator('.acct-btn .acct-name').boundingBox();
      assert(name.width <= 111, 'the name is cut short: ' + name.width);
      await shot(p, 'acct-03-phone-menu');
      noErrors(p);
    });

    await step('accounts: a guest keeps their folders by making an account with the details in this browser', async () => {
      const p = await open();
      await atDoor(p);
      await p.click('.door-guest button');
      await p.waitForSelector('.acct-login');                     // logged out: a small Log in button beside the account button
      assert(await p.textContent('.acct-btn .acct-name') === 'My photos', 'the button is named for the personal pages');
      await addFolder(p, 'GuestPhotos', ['IMG_1000.jpg', 'IMG_1001.jpg']);
      await settings(p);
      assert(!(await p.$('.acct-card')), 'no "Your account" card for a guest');
      assert(await p.isVisible('.acct-shared:has-text("Shared computer? Log in so your details go with you")'), 'the Shared computer? line');
      await p.keyboard.press('Escape');
      await menu(p, 'Create an account');
      assert(await p.isVisible('.modal label.check:has-text("Start with the details in this browser")'), 'offers the details in this browser');
      assert(await p.isChecked('.modal label.check input'), 'ticked');
      await fillCreate(p, 'lena', 'lena-password-1');
      await inGallery(p, 'lena');
      assert(JSON.stringify(await folders(p)) === '["GuestPhotos"]', 'the folder came along: ' + await folders(p));
      assert(await photos(p) === 2, 'with its photos');
      const map = await p.evaluate(() => ({ guest: localStorage.getItem('gg.store.guest') }));
      assert(map.guest && map.guest.startsWith('guest-'), 'guests start blank now: ' + JSON.stringify(map));
      noErrors(p);
      lenaPage = p;
    });

    await step('accounts: signing out saves edits first, warns, and takes the library off this browser but never the photos', async () => {
      const p = lenaPage;
      assert(p, 'needs the step before');
      await p.evaluate(() => window.__ghost.settings.set('applyMode', 'manual'));
      const before = await orientation(p, 'GuestPhotos', 'IMG_1000.jpg');
      const store = await p.evaluate(() => localStorage.getItem('gg.store.' + window.__ghost.state.user.id) || window.__ghost.state.user.id);
      await p.evaluate(async () => {
        const id = [...window.__ghost.library.items.values()].find((i) => i.name === 'IMG_1000.jpg').id;
        const { pushOp } = await import('./js/ui/edits.js');
        await pushOp(id, { t: 'rotate', deg: 90 });
      });
      await waitFor(p, () => window.__ghost.library.pendingIds().length === 1, null, { msg: 'one edit waiting' });
      await menu(p, 'Sign out');
      await p.waitForSelector('.modal[aria-label="Sign out?"]');
      const text = await topModal(p);
      for (const t of ["Signing out takes Ghost-Gallery's copy of your library off this browser: your folder list, thumbnails and edit history.",
        "Your photos and folders on this device aren't touched, and anything already saved to them stays saved.",
        "Next time you log in you'll pick your folders again, and thumbnails will take a while to come back.",
        "1 edit isn't saved to its photo yet."]) assert(text.includes(t), 'the warning says: ' + t);
      await shot(p, 'acct-04-sign-out-warning');
      await p.click('.modal-foot button:text-is("Save edits and sign out")');
      await atDoor(p);
      assert(await orientation(p, 'GuestPhotos', 'IMG_1000.jpg') !== before, 'the edit was saved to the photo before signing out');
      assert(await fileExists(p, 'GuestPhotos', 'IMG_1000.jpg') && await fileExists(p, 'GuestPhotos', 'IMG_1001.jpg'), 'the photos are all still there');
      assert(!(await databases(p)).includes('ghost-gallery-' + store), 'the library database left this browser');
      assert(!(await cacheFolders(p)).includes(store), 'and its thumbnails');
      noErrors(p);
    });

    await step('accounts: logged out from elsewhere: the library stays and Log in says why', async () => {
      const a = await open();
      await createFromDoor(a, 'nia', 'nia-password-1');
      await inGallery(a, 'nia');
      await addFolder(a, 'NiaPhotos', ['IMG_1002.jpg']);
      const b = await open();
      await logIn(b, 'nia', 'nia-password-1');
      await inGallery(b, 'nia');
      await settings(b);
      await b.click('.acct-card button:has-text("Change password")');
      await b.fill('.modal[aria-label="Change password"] input[name=current-password]', 'nia-password-1');
      await b.fill('.modal[aria-label="Change password"] input[name=new-password]', 'nia-password-2');
      await b.fill('.modal[aria-label="Change password"] input[name=repeat-password]', 'nia-password-2');
      await b.click('.modal[aria-label="Change password"] .modal-foot button.primary');
      await b.waitForSelector('.toast:has-text("Password changed")');
      // the first device finds out on its next request (here: a setting saved to the account)
      await a.evaluate(() => window.__ghost.settings.set('groupByMonth', false));
      await a.waitForSelector('.modal[aria-label="Logged out"]', { timeout: 10000 });
      assert((await topModal(a)).includes('The password for this account was changed'), 'says why');
      await a.click('.modal-foot button:text-is("Log in")');
      await a.waitForSelector('.door-note:has-text("The password for this account was changed")');
      await logIn(a, 'nia', 'nia-password-2');
      await inGallery(a, 'nia');
      assert(JSON.stringify(await folders(a)) === '["NiaPhotos"]', 'the library is still in this browser');
      noErrors(a); noErrors(b);
    });

    await step('accounts: linking from Settings moves the account into Ghost-Hub, and the library goes with it', async () => {
      await server.hub.addUser('nora', 'nora-hub-password');
      const p = await open();
      await createFromDoor(p, 'lisa', 'lisa-password-1');
      await inGallery(p, 'lisa');
      await addFolder(p, 'LisaPhotos', ['IMG_1003.jpg', 'IMG_1004.jpg']);
      await p.evaluate(() => window.__ghost.settings.set('tileSize', 180));
      await p.waitForTimeout(1800);                                   // the setting reaches the account
      const lisaOwn = await server.hub.addUser('lisa', 'lisa-hub-password');   // Ghost-Hub gets its own, separate "lisa"
      await settings(p);
      await p.click('.acct-card button:has-text("Link to Ghost-Hub")');
      await p.waitForSelector('.modal[aria-label="Link to Ghost-Hub"]');
      const warn = await p.textContent('.modal[aria-label="Link to Ghost-Hub"]');
      for (const t of ['everything here moves across', 'is deleted for good', 'anyone can sign up with that name', 'only with your Ghost-Hub username and password'])
        assert(warn.includes(t), 'the warning says: ' + t);
      assert((await p.$$('.modal input[type=password]')).length === 1, 'only the Ghost-Hub password is asked for');
      await p.fill('.modal input[name=hub-username]', 'nora');
      await p.fill('.modal input[name=hub-password]', 'wrong-password-1');
      await p.click('.modal-foot button:text-is("Link and move everything")');
      await p.waitForSelector('.modal .form-err:text-is("Username or password is wrong")');
      await p.fill('.modal input[name=hub-password]', 'nora-hub-password');
      await p.click('.modal-foot button:text-is("Link and move everything")');
      await p.waitForSelector('.modal[aria-label="Accounts linked"]', { timeout: 15000 });
      const done = await topModal(p);
      assert(done.includes('Everything from the Ghost-Gallery account lisa is with your Ghost-Hub account nora now'), done);
      assert(done.includes("Ghost-Hub's own lisa account is a separate account"), 'says the other lisa is separate');
      await shot(p, 'acct-05-accounts-linked');
      await p.keyboard.press('Escape');
      await inGallery(p, 'nora');
      assert(JSON.stringify(await folders(p)) === '["LisaPhotos"]', 'the library came along: ' + await folders(p));
      assert(await p.evaluate(() => window.__ghost.settings.get('tileSize')) === 180, 'and the settings');
      await settings(p);
      const card = await p.textContent('.acct-card');
      assert(card.includes('Your Ghost-Gallery account lisa was linked to it.') && !card.includes('Link to Ghost-Hub'), 'a Ghost-Hub account never sees linking');
      await p.keyboard.press('Escape');
      // Ghost-Hub's own lisa: "This is a separate account"
      const q = await open();
      await logIn(q, 'lisa', 'lisa-hub-password');
      await q.waitForSelector('.modal[aria-label="This is a separate account"]', { timeout: 15000 });
      assert((await topModal(q)).includes('was linked to the Ghost-Hub account nora'), 'says where it went');
      await q.keyboard.press('Escape');                              // closing = Log in as nora instead
      await q.waitForSelector('.door-note:has-text("Log in as nora")');
      assert(await q.inputValue('.door-form input[name=username]') === 'nora', 'nora filled in');
      assert(lisaOwn, 'the hub has its own lisa');
      noErrors(p); noErrors(q);
    });

    await step('accounts: a link request opens by itself; declining changes nothing; accepting moves everything', async () => {
      await server.hub.addUser('omar', 'omar-hub-password');
      const admin = (pth, body) => fetch(server.api + '/api/admin/v1' + pth, { method: body ? 'POST' : 'GET', headers: { 'X-Session-Token': TOKENS.eli, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
      const p = await open();
      await createFromDoor(p, 'tia', 'tia-password-1');
      await inGallery(p, 'tia');
      await addFolder(p, 'TiaPhotos', ['IMG_1005.jpg']);
      const tia = (await admin('/accounts?kind=service&q=tia')).accounts.find((x) => x.username === 'tia');
      await admin(`/accounts/${tia.id}/link-request`, { hub_username: 'omar' });
      await p.reload();
      await p.waitForSelector('.modal[aria-label="Link your account to Ghost-Hub?"]', { timeout: 15000 });
      const ask = await topModal(p);
      for (const t of ['The admin eli has asked to link your Ghost-Gallery account tia to the Ghost-Hub account omar', 'nothing changes unless you accept', 'Only accept if omar is your own Ghost-Hub account', 'private things too'])
        assert(ask.includes(t), 'the request says: ' + t);
      await shot(p, 'acct-06-link-request');
      await p.click('.modal-foot button:text-is("Decline")');
      await p.waitForSelector('.toast:has-text("Declined. Nothing was changed.")');
      assert((await admin('/accounts/' + tia.id)).account.link_request.status === 'declined', 'the admin sees it was declined');
      await inGallery(p, 'tia');
      // asked again: accepting needs tia's own password
      await admin(`/accounts/${tia.id}/link-request`, { hub_username: 'omar' });
      await p.reload();
      await p.waitForSelector('.modal[aria-label="Link your account to Ghost-Hub?"]', { timeout: 15000 });
      await p.fill('.modal input[name=password]', 'omar-hub-password');
      await p.click('.modal-foot button:text-is("Accept and move everything")');
      await p.waitForSelector('.modal .form-err:has-text("That password is wrong")');
      await p.fill('.modal input[name=password]', 'tia-password-1');
      await p.click('.modal-foot button:text-is("Accept and move everything")');
      await p.waitForSelector('.door-note:has-text("Everything from tia is with the Ghost-Hub account omar now")', { timeout: 15000 });
      assert(await p.inputValue('.door-form input[name=username]') === 'omar', 'omar filled in');
      await logIn(p, 'omar', 'omar-hub-password');
      await inGallery(p, 'omar');
      assert(JSON.stringify(await folders(p)) === '["TiaPhotos"]', 'the library came along: ' + await folders(p));
      const list = await admin('/accounts?kind=service&q=tia');
      assert(!list.accounts.some((x) => x.username === 'tia'), 'tia left the admin list');
      noErrors(p);
    });

    await step('accounts: "Switch to X?" when a tile hands over someone else', async () => {
      const p = await open();
      await logIn(p, 'amy', 'amy-password-1');
      await inGallery(p, 'amy');
      await p.goto(server.url + '?token=' + server.hub.session(server.users.sam));
      await p.waitForSelector('.modal[aria-label="Switch to sam?"]', { timeout: 15000 });
      await p.click('.modal-foot button:text-is("Stay as amy")');
      await inGallery(p, 'amy');
      assert(!p.url().includes('token='), 'token out of the address bar');
      await p.goto(server.url + '?token=' + server.hub.session(server.users.sam));
      await p.waitForSelector('.modal[aria-label="Switch to sam?"]', { timeout: 15000 });
      await p.click('.modal-foot button:text-is("Switch to sam")');
      await inGallery(p, 'sam');
      noErrors(p);
    });

    await step('accounts: the hub cookie logs a Ghost-Hub account in, but not straight back in after signing out', async () => {
      const p = await open({ url: null });
      await p.context().addCookies([{ name: 'gh_session', value: server.hub.session(server.users.sam), domain: 'localhost', path: '/', httpOnly: true, sameSite: 'Lax' }]);
      await p.goto(server.url);
      await inGallery(p, 'sam');                                      // no Log in page: the hub's cookie was enough
      await signOut(p);
      await p.waitForSelector('.door-hub:has-text("Signed in to Ghost-Hub as sam")');
      await p.reload();
      await atDoor(p);                                                 // still not logged straight back in
      await p.click('.door-hub button:has-text("Continue as sam")');
      await inGallery(p, 'sam');
      noErrors(p);
    });

    await step('accounts: an email address is confirmed by its link; forgot password and the reset page', async () => {
      const p = await open();
      await createFromDoor(p, 'rosa', 'rosa-password-1', { email: 'rosa@example.com' });
      await p.waitForSelector('.modal[aria-label="Check your email"]');
      assert((await topModal(p)).includes("We've emailed rosa@example.com a link to confirm it's yours."), 'check your email');
      await p.keyboard.press('Escape');
      await inGallery(p, 'rosa');
      // the confirmation link, opened (Ghost-Mailer confirms, then sends the person back with ?gm_verification=…#email)
      let m = server.mailer.last('rosa@example.com');
      server.mailer.confirm(m.verification_id);
      let u = new URL(m.redirect_url); u.searchParams.set('gm_verification', m.verification_id);
      await p.goto(u.toString());
      await p.waitForSelector('.modal[aria-label="Email address confirmed"]', { timeout: 15000 });
      assert((await topModal(p)).includes('The address rosa@example.com is on your account rosa now.'), 'confirmed');
      assert(!p.url().includes('gm_verification') && !p.url().includes('#email'), 'the link leaves the address bar');
      await p.keyboard.press('Escape');
      await inGallery(p, 'rosa');
      await signOut(p);
      // forgot password: the same answer for anyone
      await p.click('.door-form a.forgot');
      await p.waitForSelector('.door h1:text-is("Reset your password")');
      await p.fill('#reset-login', 'nobody-at-all');
      await p.click('.door-card button[type=submit]');
      const same = await p.textContent('.door-card [role=status]');
      assert(same.includes('If that account has an email address, a reset link is on its way.'), same);
      await p.goto(server.url + 'reset');
      await p.fill('#reset-login', 'rosa');
      await p.click('.door-card button[type=submit]');
      assert((await p.textContent('.door-card [role=status]')) === same, 'the same answer whether or not the account exists');
      m = server.mailer.last('rosa@example.com');
      assert(m.template === 'password-reset', 'a reset email was sent: ' + m.template);
      server.mailer.confirm(m.verification_id);
      u = new URL(m.redirect_url); u.searchParams.set('gm_verification', m.verification_id);
      await p.goto(u.toString());
      await p.waitForSelector('.door h1:text-is("Choose a new password")', { timeout: 15000 });
      assert(!p.url().includes('gm_verification'), 'the link leaves the address bar');
      await p.fill('input[name=new-password]', 'rosa-password-2');
      await p.fill('input[name=repeat-password]', 'rosa-password-3');
      await p.click('.door-card button[type=submit]');
      await p.waitForSelector('.form-err:text-is("The two passwords are different.")');
      await p.fill('input[name=repeat-password]', 'rosa-password-2');
      await p.click('.door-card button[type=submit]');
      await p.waitForSelector('.door-card:has-text("Password saved for rosa")');
      await p.click('.door-card a:text-is("Log in")');
      await atDoor(p);
      assert(await p.inputValue('.door-form input[name=username]') === 'rosa', 'rosa filled in');
      await logIn(p, 'rosa', 'rosa-password-2');
      await inGallery(p, 'rosa');
      // the same link twice: back to asking, with a note
      await p.goto(u.toString());
      await p.waitForSelector('.door h1:text-is("Choose a new password")');
      await p.fill('input[name=new-password]', 'rosa-password-4');
      await p.fill('input[name=repeat-password]', 'rosa-password-4');
      await p.click('.door-card button[type=submit]');
      await p.waitForSelector('.door-note:has-text("That reset link has expired or was already used")');
      noErrors(p);
    });

    await step("accounts: an admin changing someone's email address is shown to them once in each browser", async () => {
      const api = (pth, body) => fetch(server.api + '/api/admin/v1' + pth, { method: body ? 'POST' : 'GET', headers: { 'X-Session-Token': TOKENS.eli, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
      const box = '.modal[aria-label="Your email address was changed"]';
      const p = await open();
      await logIn(p, 'rosa', 'rosa-password-2');
      await inGallery(p, 'rosa');
      const rosa = (await api('/accounts?kind=service&q=rosa')).accounts.find((x) => x.username === 'rosa');
      await api(`/accounts/${rosa.id}`, { email: 'rosa.new@example.com' });
      await p.reload();
      await p.waitForSelector(box, { timeout: 15000 });
      const text = await topModal(p);
      for (const t of ['The admin eli changed the email address on your Ghost-Gallery account rosa to r…@example.com on ',
        'If you forget your password, the link to reset it goes there.',
        'Not expecting this? Put your own address back in Settings, and email us at ghost.server.nz@gmail.com.']) assert(text.includes(t), 'the box says: ' + t);
      await shot(p, 'acct-08-email-notice');
      await p.click('.modal-foot button:text-is("OK")');
      await p.reload();
      await inGallery(p, 'rosa');
      await p.waitForTimeout(800);
      assert(!(await p.$(box)), 'once in this browser');
      const q = await open();                                         // another browser: told there too
      await logIn(q, 'rosa', 'rosa-password-2');
      await q.waitForSelector(box, { timeout: 15000 });
      await q.click('.modal-foot button:text-is("Open Settings")');
      await q.waitForSelector('.modal .settings .acct-card');
      noErrors(p); noErrors(q);
    });

    await step('admin page: tokens, non-admins, and the Users tab', async () => {
      const api = (pth, body) => fetch(server.api + '/api/admin/v1' + pth, { method: body ? 'POST' : 'GET', headers: { 'X-Session-Token': TOKENS.eli, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
      // not logged in, no token: the normal Log in, without the guest button
      const n = await open({ url: server.url + 'admin.html' });
      await atDoor(n);
      assert(!(await n.$('.door-guest')), 'no guest button on the admin page');
      // a bad token, a non-admin's token
      const bad = await open({ url: server.url + 'admin.html?token=' + 'f'.repeat(64) });
      await bad.waitForSelector('.door-note:has-text("That Ghost-Hub sign-in has ended")', { timeout: 15000 });
      assert(!bad.url().includes('token='), 'address clean');
      const sam = await open({ url: server.url + 'admin.html?token=' + server.hub.session(server.users.sam) });
      await sam.waitForSelector('.boot p:text-is("This page is for admins.")', { timeout: 15000 });
      assert(await sam.isVisible('.boot a:text-is("Open Ghost-Gallery")'), 'a link back to the main page');
      // hub down
      server.state.hubDown = true;
      try {
        const down = await open({ url: server.url + 'admin.html?token=' + server.hub.session(server.users.eli) });
        await down.waitForSelector('.boot p:has-text("Ghost-Hub isn\'t answering")', { timeout: 15000 });
      } finally { server.state.hubDown = false; }
      // an admin's token: lands signed in, address clean, only Ghost-Gallery's own accounts listed
      const p = await open({ url: server.url + 'admin.html?token=' + server.hub.session(server.users.eli) });
      await p.waitForSelector('.adm-row', { timeout: 15000 });
      assert(!p.url().includes('token='), 'address clean');
      const names = await p.$$eval('.adm-row .adm-name strong', (els) => els.map((e) => e.textContent));
      assert(names.includes('amy') && !names.includes('sam') && !names.includes('nora') && !names.includes('tia'), 'only service accounts, tia gone: ' + names);
      // create from the tab and through the API: the same result
      await p.click('.adm-tools button:has-text("Create account")');
      const inputs = await p.$$('.modal input');
      await inputs[0].fill('pia'); await inputs[1].fill('pia-password-1');
      await p.click('.modal-foot button:text-is("Create account")');
      await p.waitForSelector('.adm-row .adm-name strong:text-is("pia")');
      const viaApi = await api('/accounts', { username: 'quin', password: 'quin-password-1' });
      const pia = (await api('/accounts?kind=service&q=pia')).body.accounts[0];
      assert(viaApi.status === 201 && JSON.stringify(Object.keys(pia).sort()) === JSON.stringify(Object.keys(viaApi.body.account).sort()), 'same shape both ways');
      assert(pia.kind === 'service' && pia.status === 'active' && viaApi.body.account.status === 'active', 'same result both ways');
      // ban from the tab, then through the API: the same
      await p.locator('.adm-row', { hasText: 'pia' }).getByRole('button', { name: 'Ban…' }).click();
      await p.click('.modal-foot button:text-is("Ban")');
      await p.waitForSelector('.adm-row:has-text("pia") .badge.danger');
      await api(`/accounts/${viaApi.body.account.id}/ban`, { banned: true });
      const both = (await api('/accounts?kind=service')).body.accounts.filter((x) => ['pia', 'quin'].includes(x.username)).map((x) => x.status);
      assert(JSON.stringify(both) === '["banned","banned"]', 'banned both ways: ' + both);
      // a link request from the tab says nothing changes unless they accept
      await p.locator('.adm-row', { hasText: 'amy' }).getByRole('button', { name: 'Send a link request…' }).click();
      assert((await topModal(p)).includes('amy gets the request the next time they open Ghost-Gallery. Nothing changes unless they accept it with their own password.'), 'the request dialog says so');
      await p.fill('.modal input', 'sam');
      await p.click('.modal-foot button:text-is("Send the request")');
      await p.waitForSelector('.adm-row:has-text("amy") .adm-lr:has-text("waiting")');
      await p.locator('.adm-row', { hasText: 'amy' }).getByRole('button', { name: 'Take back the link request' }).click();
      await p.waitForSelector('.adm-row:has-text("amy") button:has-text("Send a link request…")');
      // delete needs the name typed exactly
      await p.locator('.adm-row', { hasText: 'quin' }).getByRole('button', { name: 'Delete…' }).click();
      await p.fill('.modal input', 'Quin');
      await p.click('.modal-foot button:text-is("Delete for good")');
      await p.waitForSelector('.modal .form-err:has-text("exactly")');
      await p.fill('.modal input', 'quin');
      await p.click('.modal-foot button:text-is("Delete for good")');
      await p.waitForSelector('.adm-row .adm-name strong:text-is("quin")', { state: 'detached' });
      // a moved-back account is in the list again
      const nora = (await api('/accounts?q=nora')).body.accounts.find((x) => x.username === 'nora');
      const back = await api(`/accounts/${nora.id}/move-back`, { confirm: 'nora', username: 'lisa2' });
      assert(back.status === 200, 'moved back: ' + JSON.stringify(back.body));
      await p.reload();
      await p.waitForSelector('.adm-row .adm-name strong:text-is("lisa2")', { timeout: 15000 });
      await shot(p, 'acct-07-admin-users');
      for (const q of [n, bad, sam, p]) noErrors(q);
    });
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
  }
}
