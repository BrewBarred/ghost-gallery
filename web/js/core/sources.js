// Sources = places photos live: folders on this device (File System Access API), a folder picked read-only (browsers without
// that API), or the person's Ghost Vault folder (through our API). Every source offers the same small set of file operations,
// with paths relative to the source's root and '/' as separator.
import { get as idbGet, getAll, put, del } from './idb.js';
import { vault } from './api.js';
import { IMAGE_EXT, VIDEO_EXT, extOf } from '../formats/metadata.js';
import { uid, fingerprint, joinPath, splitPath } from './util.js';

export const MEDIA_EXT = new Set([...IMAGE_EXT, ...VIDEO_EXT]);
const SKIP_DIRS = new Set(['.ghost-gallery', '@eaDir', '$RECYCLE.BIN', 'System Volume Information', '.thumbnails', '.trashed', 'node_modules']);
export const APP_DIR = '.ghost-gallery';
export const hasFsAccess = () => typeof window !== 'undefined' && 'showDirectoryPicker' in window;

export class SourceError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

function stamp() { return new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-'); }

// --- folders on this device ---------------------------------------------------------------------------------------------
export class LocalSource {
  constructor(rec) { Object.assign(this, rec); this.kind = rec.kind || 'local'; this.readOnly = false; }

  async permission(interactive = false) {
    const h = this.handle;
    if (!h) return 'missing';
    if (!h.queryPermission) return 'granted';
    let p = await h.queryPermission({ mode: 'readwrite' });
    if (p === 'granted' || !interactive) return p;
    p = await h.requestPermission({ mode: 'readwrite' });
    return p;
  }

  async dir(path, create = false) {
    let d = this.handle;
    for (const part of (path || '').split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create });
    return d;
  }

  async fileHandle(path, create = false) {
    const [dir, name] = splitPath(path);
    return (await this.dir(dir, create)).getFileHandle(name, { create });
  }

  async *walk(signal) {
    const stack = [['', this.handle]];
    while (stack.length) {
      if (signal && signal.aborted) return;
      const [path, dir] = stack.pop();
      let entries;
      try { entries = dir.entries(); } catch (e) { continue; }
      try {
        for await (const [name, h] of entries) {
          if (h.kind === 'directory') {
            if (!name.startsWith('.') && !SKIP_DIRS.has(name)) stack.push([joinPath(path, name), h]);
            continue;
          }
          if (name.startsWith('.') || !MEDIA_EXT.has(extOf(name))) continue;
          try {
            const f = await h.getFile();
            yield { path: joinPath(path, name), size: f.size, mtime: f.lastModified };
          } catch (e) { /* unreadable file: skip */ }
        }
      } catch (e) { /* folder vanished or no longer readable */ }
    }
  }

  async getFile(path) {
    try { return await (await this.fileHandle(path)).getFile(); } catch (e) { throw new SourceError(`Can't read ${path}: ${e.message}`, e.name === 'NotFoundError' ? 'missing' : 'read'); }
  }

  async reader(path) {
    const f = await this.getFile(path);
    return { size: f.size, file: f, read: async (s, e) => new Uint8Array(await f.slice(Math.max(0, s), Math.min(f.size, e)).arrayBuffer()) };
  }

  async exists(path) { try { await this.fileHandle(path); return true; } catch (e) { return false; } }

  /** Write a whole file. Chrome writes to a temporary file and swaps it in on close(), so readers never see half a file. */
  async writeFile(path, blob, { overwrite = false, ifFp = null } = {}) {
    let h = null;
    try { h = await this.fileHandle(path); } catch (e) { /* new file */ }
    if (h && !overwrite) throw new SourceError(`${path} already exists`, 'exists');
    if (h && ifFp) { const cur = await h.getFile(); if (fingerprint(cur) !== ifFp) throw new SourceError(`${path} changed on disk since the gallery last read it`, 'conflict'); }
    if (!h) h = await this.fileHandle(path, true);
    const w = await h.createWritable({ keepExistingData: false });
    try { await w.write(blob); await w.close(); } catch (e) { try { await w.abort(); } catch (_) { /* ignore */ } throw new SourceError(`Couldn't write ${path}: ${e.message}`, 'write'); }
    const f = await h.getFile();
    return { size: f.size, mtime: f.lastModified, fp: fingerprint(f) };
  }

  async mkdir(path) { await this.dir(path, true); }

  async remove(path) {
    const [dir, name] = splitPath(path);
    await (await this.dir(dir)).removeEntry(name, { recursive: true });
  }

  async move(from, to, { overwrite = false } = {}) {
    if (from === to) return;
    if (!overwrite && (await this.exists(to))) throw new SourceError(`${to} already exists`, 'exists');
    const h = await this.fileHandle(from);
    const [toDir, toName] = splitPath(to);
    if (typeof h.move === 'function') {
      try {
        await h.move(await this.dir(toDir, true), toName);
        return;
      } catch (e) { if (e.name !== 'NotSupportedError' && e.name !== 'TypeError' && e.name !== 'InvalidModificationError') throw e; }
    }
    // no native move here: copy, check the size, then remove the original
    const f = await h.getFile();
    const res = await this.writeFile(to, f, { overwrite });
    if (res.size !== f.size) throw new SourceError(`Copy of ${from} is incomplete`, 'write');
    await this.remove(from);
  }

  async trash(path) {
    const dest = joinPath(APP_DIR, 'trash', stamp(), path);
    await this.move(path, dest, { overwrite: true });
    return dest;
  }

  async purge(path) {
    if (!path.startsWith(APP_DIR + '/')) throw new SourceError('only files inside .ghost-gallery can be deleted permanently', 'denied');
    try { await this.remove(path); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
  }

  async listDirs(path) {
    const out = [];
    for await (const [name, h] of (await this.dir(path)).entries()) if (h.kind === 'directory' && !name.startsWith('.') && !SKIP_DIRS.has(name)) out.push(name);
    return out.sort((a, b) => a.localeCompare(b));
  }
}

// --- read-only folder picked with <input webkitdirectory> -----------------------------------------------------------------
export class PickedSource {
  constructor(rec, files) {
    Object.assign(this, rec);
    this.kind = 'picked'; this.readOnly = true;
    this.files = new Map();
    for (const f of files || []) {
      const rel = (f.webkitRelativePath || f.name).split('/').slice(1).join('/') || f.name;
      if (MEDIA_EXT.has(extOf(f.name))) this.files.set(rel, f);
    }
  }
  async permission() { return this.files.size ? 'granted' : 'prompt'; }
  async *walk() { for (const [path, f] of this.files) yield { path, size: f.size, mtime: f.lastModified }; }
  async getFile(path) { const f = this.files.get(path); if (!f) throw new SourceError('pick the folder again to see this photo', 'missing'); return f; }
  async reader(path) { const f = await this.getFile(path); return { size: f.size, file: f, read: async (s, e) => new Uint8Array(await f.slice(s, e).arrayBuffer()) }; }
  async exists(path) { return this.files.has(path); }
  async listDirs(path) {
    const pre = path ? path + '/' : '';
    const set = new Set();
    for (const p of this.files.keys()) if (p.startsWith(pre)) { const rest = p.slice(pre.length).split('/'); if (rest.length > 1) set.add(rest[0]); }
    return [...set].sort();
  }
}
for (const m of ['writeFile', 'mkdir', 'remove', 'move', 'trash', 'purge']) {
  PickedSource.prototype[m] = async () => { throw new SourceError('This folder was opened read-only. Use Chrome, Edge or Brave (with its setting on) to save changes.', 'readonly'); };
}

// --- Ghost Vault --------------------------------------------------------------------------------------------------------
export class VaultSource {
  constructor(rec) { Object.assign(this, rec); this.kind = 'vault'; this.readOnly = false; }
  async permission() { return 'granted'; }
  async *walk(signal) {
    const queue = [];
    let done = false, err = null, wake = null;
    vault.walk('', (f) => { queue.push(f); if (wake) { wake(); wake = null; } }, signal)
      .then(() => { done = true; if (wake) wake(); }, (e) => { err = e; done = true; if (wake) wake(); });
    for (;;) {
      while (queue.length) { const f = queue.shift(); yield { path: f.p, size: f.s, mtime: f.m }; }
      if (done) { if (err) throw err; return; }
      await new Promise((r) => { wake = r; });
    }
  }
  async getFile(path) {
    const r = await vault.file(path);
    const blob = await r.blob();
    const fp = r.headers.get('X-Fp') || '';
    const mtime = Number(fp.split(':')[1]) || Date.parse(r.headers.get('Last-Modified')) || Date.now();
    return new File([blob], splitPath(path)[1], { type: blob.type, lastModified: mtime });
  }
  async reader(path) {
    const st = await vault.stat(path);
    return {
      size: st.size,
      read: async (s, e) => {
        if (e <= s) return new Uint8Array(0);
        const r = await vault.file(path, { start: s, end: Math.min(e, st.size) });
        return new Uint8Array(await r.arrayBuffer());
      },
    };
  }
  async exists(path) { try { await vault.stat(path); return true; } catch (e) { return false; } }
  async writeFile(path, blob, opts = {}) {
    try { return await vault.put(path, blob, opts); } catch (e) { throw new SourceError(e.message, e.status === 409 ? (/changed/.test(e.message) ? 'conflict' : 'exists') : 'write'); }
  }
  async mkdir(path) { await vault.mkdir(path); }
  async remove(path) { await vault.trash(path); }
  async move(from, to, { overwrite = false } = {}) { await vault.move(from, to, overwrite); }
  async trash(path) { return (await vault.trash(path)).trashPath; }
  async purge(path) { try { await vault.purge(path); } catch (e) { if (e.status !== 404) throw e; } }
  async listDirs(path) { return (await vault.list(path)).entries.filter((e) => e.dir).map((e) => e.name); }
}

// --- registry -------------------------------------------------------------------------------------------------------------
const live = new Map();   // id -> source object (with handles / file lists)

function wrap(rec, files) {
  if (rec.kind === 'vault') return new VaultSource(rec);
  if (rec.kind === 'picked') return new PickedSource(rec, files);
  return new LocalSource(rec);
}

export async function loadSources() {
  live.clear();
  for (const rec of await getAll('sources')) live.set(rec.id, wrap(rec));
  return [...live.values()];
}

export const sourceList = () => [...live.values()].sort((a, b) => (a.order ?? a.added) - (b.order ?? b.added));
export const sourceById = (id) => live.get(id) || null;

function record(src) {
  const { files, ...rest } = src;   // never store picked File objects
  const rec = { ...rest };
  delete rec.readOnly;
  return rec;
}
let persistHandles = true;
/** With "forget folder access when I close the gallery" on, folder handles live only in memory for this visit. */
export function setPersistHandles(v) { persistHandles = v; }
export async function saveSource(src) {
  if (src.kind !== 'picked') { const rec = record(src); if (!persistHandles && rec.kind === 'local' && !rec.test) { rec.handle = null; rec.forgotten = true; } await put('sources', rec); }
  live.set(src.id, src);
}

/** Ask for a folder. Returns the new source, or the existing one if that folder is already linked. */
export async function addLocalFolder() {
  const handle = await window.showDirectoryPicker({ id: 'ghost-gallery', mode: 'readwrite', startIn: 'pictures' });
  for (const s of live.values()) {
    if (s.kind === 'local' && s.handle && (await s.handle.isSameEntry(handle).catch(() => false))) return { source: s, existed: true };
  }
  // overlapping folders (one inside another) would show photos twice: tell the caller
  let overlap = null;
  for (const s of live.values()) {
    if (s.kind !== 'local' || !s.handle) continue;
    const inside = await s.handle.resolve(handle).catch(() => null);
    if (inside && inside.length) { overlap = { parent: s, path: inside.join('/') }; break; }
    const contains = await handle.resolve(s.handle).catch(() => null);
    if (contains && contains.length) { overlap = { child: s, path: contains.join('/') }; break; }
  }
  const src = new LocalSource({ id: uid(), kind: 'local', name: handle.name, handle, added: Date.now(), hidden: false });
  await saveSource(src);
  return { source: src, existed: false, overlap };
}

export async function addOpfsFolder(name) {   // used by the automated tests: OPFS folders behave like picked folders
  const root = await navigator.storage.getDirectory();
  const handle = await root.getDirectoryHandle(name, { create: true });
  const src = new LocalSource({ id: uid(), kind: 'local', name, handle, added: Date.now(), hidden: false, test: true });
  await saveSource(src);
  return src;
}

export function addPickedFiles(files) {
  const first = files[0];
  const name = first && first.webkitRelativePath ? first.webkitRelativePath.split('/')[0] : 'Opened files';
  const src = new PickedSource({ id: 'picked-' + uid(), name, added: Date.now(), hidden: false }, files);
  live.set(src.id, src);
  return src;
}

export async function ensureVaultSource(name) {
  for (const s of live.values()) if (s.kind === 'vault') { if (s.name !== 'Ghost Vault') { s.name = 'Ghost Vault'; await saveSource(s); } return s; }
  const src = new VaultSource({ id: 'vault', kind: 'vault', name: 'Ghost Vault', vaultFolder: name, added: Date.now(), hidden: false });
  await saveSource(src);
  return src;
}

export async function removeSource(id) { live.delete(id); await del('sources', id); }

/** Forget the stored folder handles (privacy setting "forget folder access when I close the gallery"). */
export async function forgetHandles() {
  for (const s of live.values()) if (s.kind === 'local') { const rec = await idbGet('sources', s.id); if (rec) { rec.handle = null; rec.forgotten = true; await put('sources', rec); } }
}
