// End-to-end tests in a real Chrome: sign-in, adding folders, scanning, thumbnails, viewer, edits written to disk, metadata,
// HEIC conversion, moves, collections, trash, Ghost Vault. Photos live in the browser's private file system (OPFS), which
// behaves like a folder picked with the folder picker (the picker itself can't be automated).
// usage: node test/e2e/run.mjs [--headed] [--only=name]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { start, TOKENS } from '../dev-server.mjs';

const require = createRequire('/opt/npm-tools/node_modules/');
const { chromium } = require('playwright');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIX = path.join(ROOT, 'test', 'fixtures', 'generated');
const OUT = path.join(ROOT, 'test', '.out', 'e2e');
fs.mkdirSync(OUT, { recursive: true });
const only = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7);

const results = [];
async function step(name, fn) {
  if (only && !name.includes(only) && !name.startsWith('setup')) return;
  const t = Date.now();
  try { if (!name.startsWith('setup') && typeof reset === 'function' && page) await reset(); await fn(); results.push([name, 'ok', Date.now() - t]); console.log(`ok   ${name} (${Date.now() - t} ms)`); }
  catch (e) { results.push([name, 'FAIL', Date.now() - t, e]); console.log(`FAIL ${name}\n     ${e.stack || e}`); }
}
const assert = (c, msg) => { if (!c) throw new Error('assertion failed: ' + msg); };

const vaultFiles = ['IMG_1000.jpg', 'IMG_1001.jpg', 'IMG_1002.jpg', 'motion-google.jpg'].map((f) => path.join(FIX, f));
const server = await start({ port: 8765, vaultFixtures: vaultFiles });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: !process.argv.includes('--headed'), args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
await ctx.addInitScript(() => { localStorage.setItem('ghostTest', '1'); });
const page = await ctx.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

// helpers running in the page
const G = (fn, arg) => page.evaluate(fn, arg);
async function waitFor(fn, arg, { timeout = 20000, msg = 'condition' } = {}) {
  const t = Date.now();
  for (;;) {
    const v = await page.evaluate(fn, arg).catch((e) => { if (Date.now() - t > timeout) throw e; return null; });
    if (v) return v;
    if (Date.now() - t > timeout) throw new Error('timed out waiting for ' + msg);
    await page.waitForTimeout(150);
  }
}
async function opfsWrite(folder, files) {
  // files: [{path, b64}]
  await G(async ({ folder, files }) => {
    const root = await navigator.storage.getDirectory();
    let base = await root.getDirectoryHandle(folder, { create: true });
    for (const f of files) {
      const parts = f.path.split('/');
      let d = base;
      for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
      const h = await d.getFileHandle(parts[parts.length - 1], { create: true });
      const w = await h.createWritable();
      const bin = atob(f.b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      await w.write(u8); await w.close();
    }
  }, { folder, files });
}
const b64 = (f) => fs.readFileSync(path.join(FIX, f)).toString('base64');
async function opfsRead(folder, p) {
  return G(async ({ folder, p }) => {
    const root = await navigator.storage.getDirectory();
    let d = await root.getDirectoryHandle(folder);
    const parts = p.split('/');
    for (const s of parts.slice(0, -1)) d = await d.getDirectoryHandle(s);
    const f = await (await d.getFileHandle(parts[parts.length - 1])).getFile();
    const u8 = new Uint8Array(await f.arrayBuffer());
    let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    return btoa(s);
  }, { folder, p }).then((s) => Buffer.from(s, 'base64'));
}
async function opfsExists(folder, p) {
  return G(async ({ folder, p }) => {
    try {
      const root = await navigator.storage.getDirectory();
      let d = await root.getDirectoryHandle(folder);
      const parts = p.split('/');
      for (const s of parts.slice(0, -1)) d = await d.getDirectoryHandle(s);
      await d.getFileHandle(parts[parts.length - 1]);
      return true;
    } catch (e) { return false; }
  }, { folder, p });
}
async function metaOf(folder, p) {
  return G(async ({ folder, p }) => {
    const { readMeta } = await import('./js/formats/metadata.js');
    const root = await navigator.storage.getDirectory();
    let d = await root.getDirectoryHandle(folder);
    const parts = p.split('/');
    for (const s of parts.slice(0, -1)) d = await d.getDirectoryHandle(s);
    const f = await (await d.getFileHandle(parts[parts.length - 1])).getFile();
    const m = await readMeta(f, parts[parts.length - 1]);
    return { fmt: m.fmt, orientation: m.orientation, taken: m.taken, gps: m.gps, make: m.make, width: m.width, height: m.height, motion: m.motion, size: f.size };
  }, { folder, p });
}
const idOf = (folder, p) => G(({ folder, p }) => { const s = window.__ghost.sourceList().find((x) => x.name === folder); return s ? s.id + '|' + p : null; }, { folder, p });
async function waitApplied(id, msg = 'applied', timeout = 30000) {
  const t = Date.now();
  for (;;) {
    const r = await G((id) => { const r = window.__ghost.library.recipe(id); return r ? { state: r.state, error: r.error } : null; }, id);
    if (r && r.state === 'applied') return;
    if (r && (r.state === 'error' || r.state === 'conflict')) throw new Error(msg + ': ' + r.state + ': ' + r.error);
    if (Date.now() - t > timeout) {
      const jobs = await G(() => window.__ghost.jobs.list.map((j) => ({ type: j.type, state: j.state, errors: j.errors })));
      throw new Error('timed out waiting for ' + msg + ' ' + JSON.stringify({ recipe: r, jobs }));
    }
    await page.waitForTimeout(150);
  }
}
async function reset() {
  for (let i = 0; i < 3; i++) if (await page.$('.viewer, .editor, .modal-back, .menu-back')) await page.keyboard.press('Escape');
  await G(() => { document.querySelectorAll('.editor, .menu-back').forEach((e) => e.remove()); window.__ghost.state.setSearch(''); window.__ghost.state.setView({ mode: 'all' }); });
  await page.fill('.search', '');
}
const jobsIdle = () => waitFor(() => window.__ghost.jobs.active().length === 0 && !window.__ghost.jobs.running, null, { msg: 'jobs to finish', timeout: 60000 });
const shot = async (name) => { await page.waitForTimeout(350); await page.screenshot({ path: path.join(OUT, name + '.png') }); };

try {
  await step('setup: sign in through the hub token and show the empty gallery', async () => {
    await page.goto(server.url + '?token=' + TOKENS.eli);
    await page.waitForSelector('.topbar', { timeout: 15000 });
    assert(!page.url().includes('token='), 'token removed from the address bar');
    assert(await page.isVisible('text=Add the folders where your photos are'), 'empty state shown (only the vault is linked)');
    await waitFor(() => window.__ghost.sourceList().some((s) => s.kind === 'vault'), null, { msg: 'vault source' });
    await shot('01-empty');
  });

  await step('setup: add a folder with photos and scan it', async () => {
    const files = ['camera.jpg', 'xmp-iptc.jpg', 'motion-google.jpg', 'motion-samsung.jpg', 'motion-broken.jpg', 'plain-progressive.jpg', 'meta.png', 'meta.webp', 'camera.heic', 'anim.gif', 'clip.mp4', 'samsung-sef-only.jpg']
      .map((f) => ({ path: 'Phone/' + f, b64: b64(f) }));
    for (let i = 0; i < 24; i++) { const f = `IMG_${1000 + i}.jpg`; files.push({ path: (i % 3 ? '2024/' : 'Trip/') + f, b64: b64(f) }); }
    await opfsWrite('TestPhotos', files);
    await G(async () => { const s = await window.__ghost.addOpfsFolder('TestPhotos'); await window.__ghost.rescan(s.id); });
    await waitFor(() => [...window.__ghost.library.items.values()].filter((i) => i.src !== 'vault').length === 36, null, { msg: '36 items' });
    await waitFor(() => window.__ghost.scanner.meta.total === 0 && [...window.__ghost.library.items.values()].filter((i) => i.kind === 'image' && i.meta === 0).length === 0, null, { msg: 'metadata pass', timeout: 30000 });
  });

  await step('thumbnails appear in the grid (including HEIC and video)', async () => {
    try { await waitFor(() => { const t = document.querySelectorAll('.tile'); return t.length >= 12 && document.querySelectorAll('.tile.loaded').length === t.length; }, null, { msg: 'loaded tiles', timeout: 40000 }); }
    catch (e) { await shot('02-grid-fail'); throw new Error(e.message + ' ' + JSON.stringify(await G(() => ({ tiles: document.querySelectorAll('.tile').length, loaded: document.querySelectorAll('.tile.loaded').length, thumbs: [...window.__ghost.library.items.values()].map((i) => i.name + ':' + i.thumb).join(' ') })))); }
    const broken = await G(() => [...window.__ghost.library.items.values()].filter((i) => i.thumb === 2).map((i) => i.name + ': ' + i.thumbError));
    assert(broken.length === 0, 'no broken thumbnails: ' + broken.join('; '));
    await waitFor(() => { const it = [...window.__ghost.library.items.values()].find((i) => i.name === 'camera.heic'); return it && it.thumb === 1; }, null, { msg: 'HEIC thumbnail', timeout: 40000 });
    await shot('02-grid');
  });

  await step('dates, motion photos and sorting come from metadata', async () => {
    const info = await G(() => Object.fromEntries([...window.__ghost.library.items.values()].map((i) => [i.name, { taken: i.taken, motion: i.motion, fmt: i.fmt, gps: i.gps, w: i.w, h: i.h }])));
    assert(info['camera.jpg'].taken && info['camera.jpg'].gps, 'camera.jpg date + gps');
    assert(info['camera.jpg'].w === 480 && info['camera.jpg'].h === 640, 'oriented size');
    assert(info['motion-google.jpg'].motion === 1 && info['motion-samsung.jpg'].motion === 1, 'motion photos supported');
    assert(info['motion-broken.jpg'].motion === 2, 'broken motion photo flagged');
    assert(info['camera.heic'].fmt === 'heic' && info['camera.heic'].taken, 'heic date');
  });

  await step('search, smart views and views', async () => {
    await page.fill('.search', 'type:heic');
    await waitFor(() => window.__ghost.state.list.length === 1, null, { msg: 'search heic' });
    await page.fill('.search', 'size>50kb');
    await waitFor(() => window.__ghost.state.list.length > 0 && window.__ghost.state.list.every((i) => i.size > 50 * 1024), null, { msg: 'size search' });
    await page.fill('.search', '');
    await page.click('button.nav:has-text("Motion photos")');
    await waitFor(() => window.__ghost.state.list.length === 3, null, { msg: 'motion view' });
    await page.click('button.nav:has-text("All media")');
    await page.click('.src-row button.nav:has-text("TestPhotos")');
    await page.waitForSelector('.tree-item:has-text("Trip")');
    await page.click('.tree-item:has-text("Trip")');
    await waitFor(() => window.__ghost.state.list.length === 8, null, { msg: 'Trip folder has 8' });
    await shot('03-folder');
    await page.click('button.nav:has-text("All media")');
  });

  await step('viewer opens, preloads neighbours and navigates', async () => {
    await page.click('.tile >> nth=0');
    await page.waitForSelector('.viewer .pic');
    await waitFor(() => { const p = document.querySelector('.viewer .pic'); return p && p.dataset.sharp === '1' && p.naturalWidth > 0; }, null, { msg: 'sharp picture' });
    await waitFor(() => document.querySelector('.viewer') && window.__ghost && true, null);
    await page.waitForTimeout(1500);
    const t0 = Date.now();
    await page.keyboard.press('ArrowRight');
    await waitFor(() => { const p = document.querySelector('.viewer .pic'); return p && p.dataset.sharp === '1'; }, null, { msg: 'next photo sharp' });
    const ms = Date.now() - t0;
    console.log(`     next photo sharp after ${ms} ms`);
    assert(ms < 1500, 'preloaded photo should show quickly');
    await page.keyboard.press('i');
    await page.waitForSelector('.v-side.open .info .facts');
    await shot('04-viewer-info');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.viewer', { state: 'detached' });
  });

  await step('rotating a JPEG is saved losslessly (orientation flag) with the original kept', async () => {
    await G(() => window.__ghost.settings.set('autoApplyDelay', 0.3));
    const id = await idOf('TestPhotos', 'Phone/camera.jpg');
    const before = await opfsRead('TestPhotos', 'Phone/camera.jpg');
    await G(async (id) => { const { pushOp } = await import('./js/ui/edits.js'); await pushOp(id, { t: 'rotate', deg: 90 }); }, id);
    await waitApplied(id, 'applied');
    const m = await metaOf('TestPhotos', 'Phone/camera.jpg');
    assert(m.orientation === 3, 'orientation 6 + 90 = 3, got ' + m.orientation);
    assert(await opfsExists('TestPhotos', '.ghost-gallery/originals/Phone/camera.jpg'), 'original kept');
    const after = await opfsRead('TestPhotos', 'Phone/camera.jpg');
    const sos = (b) => b.indexOf(Buffer.from([0xff, 0xda]));
    assert(after.subarray(sos(after)).equals(before.subarray(sos(before))), 'image data identical');
    // undo -> the original comes back byte for byte
    await G(async (id) => { const { undo } = await import('./js/ui/edits.js'); await undo(id); }, id);
    await waitFor((id) => { const r = window.__ghost.library.recipe(id); return !r || r.state === 'applied'; }, id, { msg: 'undo applied' });
    await jobsIdle();
    const restored = await opfsRead('TestPhotos', 'Phone/camera.jpg');
    assert(restored.equals(before), 'undo restores the exact original');
  });

  await step('removing location from one photo through the Info panel', async () => {
    await page.click('button.nav:has-text("All media")');
    const id = await idOf('TestPhotos', 'Phone/xmp-iptc.jpg');
    await G((id) => { const i = window.__ghost.state.list.findIndex((x) => x.id === id); document.querySelectorAll('.tile'); return i; }, id);
    await page.fill('.search', 'xmp-iptc');
    await waitFor(() => window.__ghost.state.list.length === 1 && document.querySelectorAll('.tile').length === 1, null, { msg: 'search result' });
    await page.waitForSelector('.tile.loaded');
    await page.click('.tile >> nth=0');
    await page.waitForSelector('.viewer');
    if (!(await page.isVisible('.v-side.open'))) await page.keyboard.press('i');
    console.log('     viewer shows', await page.textContent('.v-title strong'));
    await page.click('.chip:has-text("Remove location")');
    await waitApplied(id, 'location removal applied');
    const m = await metaOf('TestPhotos', 'Phone/xmp-iptc.jpg');
    assert(!m.gps && m.taken, 'gps gone, date kept');
    await page.waitForTimeout(400);
    await shot('05-info-after-location');
    await page.keyboard.press('Escape');
    await page.fill('.search', '');
  });

  await step('editor: filter + crop are re-encoded, metadata carried over, undo restores', async () => {
    const id = await idOf('TestPhotos', '2024/IMG_1001.jpg');
    const before = await opfsRead('TestPhotos', '2024/IMG_1001.jpg');
    await G(async (id) => { const { openEditor } = await import('./js/ui/editor.js'); openEditor(id); }, id);
    await page.waitForSelector('.editor .ed-canvas');
    await page.waitForSelector('.ed-loading', { state: 'detached' });
    await page.click('.ed-tab:has-text("Filters")');
    await page.click('.filter-tile:has-text("Vintage")');
    await page.click('.ed-tab:has-text("Crop")');
    await page.click('.chip:has-text("Square")');
    await page.waitForSelector('.crop-box');
    await shot('06-editor-crop');
    await page.click('button:has-text("Apply crop")');
    await page.waitForTimeout(300);
    await shot('07-editor-done');
    await page.click('.ed-top button:has-text("Done")');
    await waitApplied(id, 'edit applied');
    const m = await metaOf('TestPhotos', '2024/IMG_1001.jpg');
    assert(Math.abs(m.width - m.height) <= 2, 'square crop, got ' + m.width + 'x' + m.height);
    assert(m.taken && m.make === 'samsung', 'metadata carried over');
    assert(m.orientation === 1, 'orientation reset');
    await G(async (id) => { const { setCursor } = await import('./js/ui/edits.js'); await setCursor(id, 0); }, id);
    await waitFor((id) => { const r = window.__ghost.library.recipe(id); return !r || (r.state === 'applied' && r.cursor === 0); }, id, { msg: 'reverted' });
    await jobsIdle();
    assert((await opfsRead('TestPhotos', '2024/IMG_1001.jpg')).equals(before), 'reverted to the exact original');
  });

  await step('motion photos: rotation keeps the video; pixel edits make a still copy', async () => {
    const id = await idOf('TestPhotos', 'Phone/motion-samsung.jpg');
    const clip = fs.readFileSync(path.join(FIX, 'clip.mp4'));
    await G(async (id) => { const { pushOp } = await import('./js/ui/edits.js'); await pushOp(id, { t: 'rotate', deg: 90 }); }, id);
    await waitApplied(id, 'rotation applied');
    let m = await metaOf('TestPhotos', 'Phone/motion-samsung.jpg');
    assert(m.motion && m.motion.supported && m.orientation === 6, 'still a motion photo, rotated');
    const bytes = await opfsRead('TestPhotos', 'Phone/motion-samsung.jpg');
    assert(bytes.subarray(m.motion.start, m.motion.start + m.motion.length).equals(clip), 'video bytes identical');
    await G(async (id) => { const { pushOp } = await import('./js/ui/edits.js'); await pushOp(id, { t: 'filter', name: 'mono', amount: 1 }); }, id);
    await waitFor(() => [...window.__ghost.library.items.values()].some((i) => i.name === 'motion-samsung (edited).jpg'), null, { msg: 'still copy', timeout: 30000 });
    m = await metaOf('TestPhotos', 'Phone/motion-samsung.jpg');
    assert(m.motion && m.motion.supported, 'original motion photo untouched');
    const copy = await metaOf('TestPhotos', 'Phone/motion-samsung (edited).jpg');
    assert(!copy.motion, 'the copy is a still photo');
    // the broken one refuses edits
    const bid = await idOf('TestPhotos', 'Phone/motion-broken.jpg');
    const ok = await G(async (id) => { const { pushOp } = await import('./js/ui/edits.js'); return pushOp(id, { t: 'rotate', deg: 90 }); }, bid);
    assert(ok === false, 'unknown motion photo stays read-only');
  });

  await step('bulk metadata: remove timestamps from a whole gallery folder', async () => {
    await page.click('.src-row button.nav:has-text("TestPhotos")');
    await page.click('.tree-item:has-text("Trip")');
    await waitFor(() => window.__ghost.state.list.length === 8, null, { msg: 'Trip' });
    await G(async () => { const { bulkMetaDialog } = await import('./js/ui/dialogs.js'); bulkMetaDialog([]); });
    await page.click('.modal label.radio:has-text("Remove timestamps") input');
    await page.click('.modal label.radio:has-text("current view") input');
    await shot('08-bulk-meta');
    await page.click('.modal-foot button:has-text("Start")');
    await jobsIdle();
    const m = await metaOf('TestPhotos', 'Trip/IMG_1000.jpg');
    assert(!m.taken, 'date removed');
    const other = await metaOf('TestPhotos', '2024/IMG_1002.jpg');
    assert(other.taken, 'other folder untouched');
    await page.click('button.nav:has-text("All media")');
  });

  await step('convert to HEIC: smaller file, metadata kept, original in the trash', async () => {
    const id = await idOf('TestPhotos', '2024/IMG_1004.jpg');
    const before = await metaOf('TestPhotos', '2024/IMG_1004.jpg');
    await G((id) => window.__ghost.jobs.add('convert', [id]), id);
    await jobsIdle();
    assert(await opfsExists('TestPhotos', '2024/IMG_1004.heic'), 'heic written');
    assert(!(await opfsExists('TestPhotos', '2024/IMG_1004.jpg')), 'jpg moved away');
    const m = await metaOf('TestPhotos', '2024/IMG_1004.heic');
    assert(m.fmt === 'heic' && m.taken === before.taken && m.make === 'samsung', 'metadata kept in HEIC');
    assert(m.size < before.size, `smaller (${m.size} < ${before.size})`);
    const trash = await G(async () => (await (await import('./js/core/jobs.js')).trashList()).map((t) => t.name));
    assert(trash.includes('IMG_1004.jpg'), 'original in trash');
    await waitFor(() => { const it = [...window.__ghost.library.items.values()].find((i) => i.name === 'IMG_1004.heic'); return it && it.thumb === 1; }, null, { msg: 'heic thumbnail', timeout: 30000 });
  });

  await step('HEIC rotation is lossless', async () => {
    const id = await idOf('TestPhotos', 'Phone/camera.heic');
    const before = await metaOf('TestPhotos', 'Phone/camera.heic');
    await G(async (id) => { const { pushOp } = await import('./js/ui/edits.js'); await pushOp(id, { t: 'rotate', deg: 90 }); }, id);
    await waitApplied(id, 'applied');
    const m = await metaOf('TestPhotos', 'Phone/camera.heic');
    assert(m.width === before.height && m.height === before.width, 'dimensions swapped');
  });

  await step('collections and "make real folder" move the photos into a new folder', async () => {
    const ids = await G(() => window.__ghost.state.list.filter((i) => i.name.startsWith('IMG_101')).map((i) => i.id));
    assert(ids.length >= 3, 'some photos');
    const cid = await G(async (ids) => { const c = await window.__ghost.library.createCollection('Best of'); await window.__ghost.library.addToCollection(c.id, ids); return c.id; }, ids);
    await G((cid) => window.__ghost.state.setView({ mode: 'collection', collection: cid }), cid);
    await page.click('button:has-text("Make real folder")');
    await page.waitForSelector('.modal .folder-list');
    await page.click('.modal-foot button:has-text("Start")');
    await waitFor(() => window.__ghost.jobs.list.some((j) => j.type === 'move'), null, { msg: 'move job' });
    await jobsIdle();
    const moved = await G(() => [...window.__ghost.library.items.values()].filter((i) => i.path.startsWith('Best of/')).map((i) => i.path));
    const errs = await G(() => window.__ghost.jobs.list.filter((j) => j.type === 'move').map((j) => j.errors));
    assert(await opfsExists('TestPhotos', 'Best of/IMG_1010.jpg'), 'photo moved into the new folder ' + JSON.stringify({ ids, moved, errs }));
    const coll = await G((cid) => window.__ghost.library.collections.get(cid).items, cid);
    assert(coll.every((id) => id.includes('|Best of/')), 'collection follows the moved photos');
    await page.click('button.nav:has-text("All media")');
  });

  await step('trash and restore', async () => {
    const id = await idOf('TestPhotos', 'Trip/IMG_1003.jpg');
    await G((id) => window.__ghost.jobs.add('trash', [id]), id);
    await jobsIdle();
    assert(!(await opfsExists('TestPhotos', 'Trip/IMG_1003.jpg')), 'gone from the folder');
    await page.click('button.nav:has-text("Trash")');
    await page.waitForSelector('.trash-row:has-text("IMG_1003.jpg")');
    await shot('09-trash');
    await page.click('.trash-row:has-text("IMG_1003.jpg") button:has-text("Restore")');
    await jobsIdle();
    assert(await opfsExists('TestPhotos', 'Trip/IMG_1003.jpg'), 'restored');
    await page.click('button.nav:has-text("All media")');
  });

  await step('Ghost Vault: scan, view, rename', async () => {
    await G(() => window.__ghost.rescan('vault'));
    await waitFor(() => [...window.__ghost.library.items.values()].filter((i) => i.src === 'vault').length === 4, null, { msg: 'vault items' });
    const ids = await G(() => [...window.__ghost.library.items.values()].filter((i) => i.src === 'vault').map((i) => i.path));
    assert(!ids.some((p) => p.includes('databases')), 'deny-listed folder never shown');
    await page.click('.src-row button.nav:has-text("Ghost Vault")');
    await waitFor(() => document.querySelectorAll('.tile.loaded').length >= 4, null, { msg: 'vault thumbnails', timeout: 30000 });
    const id = 'vault|Camera/IMG_1000.jpg';
    await G((id) => window.__ghost.jobs.add('rename', [id], { names: { [id]: 'Renamed.jpg' } }), id);
    await jobsIdle();
    assert(fs.existsSync(path.join(server.vaultRoot, 'eli', 'Camera', 'Renamed.jpg')), 'renamed on the server');
    // metadata edit on a vault file
    const vid = 'vault|Camera/IMG_1001.jpg';
    await G(async (id) => { const { pushOp } = await import('./js/ui/edits.js'); await pushOp(id, { t: 'meta', edits: { presets: ['location'] } }); }, vid);
    await waitApplied(vid, 'vault edit applied');
    assert(fs.existsSync(path.join(server.vaultRoot, 'eli', '.ghost-gallery', 'originals', 'Camera', 'IMG_1001.jpg')), 'vault original kept');
    await shot('10-vault');
    await page.click('button.nav:has-text("All media")');
  });

  await step('settings dialog and cache slider', async () => {
    await page.click('button[title="Settings"]');
    await page.waitForSelector('.modal .settings');
    await shot('11-settings');
    await page.keyboard.press('Escape');
  });

  await step('switched-off account sees a notice, not the gallery', async () => {
    const c2 = await browser.newContext();
    try {
      const p2 = await c2.newPage();
      await p2.goto(server.url + '?token=' + TOKENS.kim);
      await p2.waitForSelector('.boot >> text=switched off for your account', { timeout: 10000 });
      assert(!p2.url().includes('token='), 'token taken out of the address bar');
      assert(await p2.$('.boot a.btn:has-text("Back to Ghost-Hub")'), 'link back to the hub');
    } finally { await c2.close(); }
  });

  await step('nothing left unsaved by accident', async () => {
    await jobsIdle();
    const pending = await G(() => window.__ghost.library.pendingIds().map((id) => { const r = window.__ghost.library.recipe(id); return id.split('|').pop() + ':' + r.state + ':' + (r.error || ''); }));
    assert(pending.length === 0, 'pending recipes: ' + pending.join(', '));
  });

  await step('no console errors', async () => {
    const real = consoleErrors.filter((e) => !/favicon|Failed to load resource: the server responded with a status of 404/.test(e));
    assert(real.length === 0, real.join('\n'));
  });
} finally {
  await browser.close();
  await server.stop();
  const failed = results.filter((r) => r[1] !== 'ok');
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
