// The index: every photo/video the gallery knows about, kept in memory while the page is open and in IndexedDB between visits.
// Item: { id, src, path, dir, name, ext, kind:'image'|'video', size, mtime,
//         meta: 0 not read | 1 read | 2 failed, fmt, taken, w, h, orient, gps, cam, motion: 0|1|2 (none|supported|unknown),
//         color, thumb: 0|1|2, tags:[] }
import { getAll, batch, put, del } from './idb.js';
import { Emitter, splitPath, uid } from './util.js';
import { extOf, VIDEO_EXT } from '../formats/metadata.js';

export const itemId = (src, path) => src + '|' + path;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function newItem(src, f) {
  const [dir, name] = splitPath(f.path);
  const ext = extOf(name);
  return { id: itemId(src, f.path), src, path: f.path, dir, name, ext, kind: VIDEO_EXT.includes(ext) ? 'video' : 'image', size: f.size, mtime: f.mtime, meta: 0, thumb: 0, tags: [] };
}

class Library extends Emitter {
  constructor() {
    super();
    this.items = new Map();
    this.recipes = new Map();
    this.collections = new Map();
    this.version = 0;   // bumps on every change, so views know when to recompute
  }

  async load() {
    this.items.clear(); this.recipes.clear(); this.collections.clear();
    for (const it of await getAll('items')) this.items.set(it.id, it);
    for (const r of await getAll('recipes')) this.recipes.set(r.id, r);
    for (const c of await getAll('collections')) this.collections.set(c.id, c);
    this.version++;
    this.emit('change', { reset: true });
  }

  get(id) { return this.items.get(id) || null; }

  /** Insert or update items (objects are stored as given). */
  async upsert(list, { silent = false } = {}) {
    if (!list.length) return;
    for (const it of list) this.items.set(it.id, it);
    await batch('items', list.map((it) => ['put', it]));
    this.version++;
    if (!silent) this.emit('change', { upsert: list.map((x) => x.id) });
  }

  /** Change fields of one item (in memory + stored). */
  async patch(id, fields, { silent = false } = {}) {
    const it = this.items.get(id);
    if (!it) return null;
    Object.assign(it, fields);
    await put('items', it);
    this.version++;
    if (!silent) this.emit('change', { upsert: [id] });
    return it;
  }

  async remove(ids, { silent = false } = {}) {
    if (!ids.length) return;
    for (const id of ids) { this.items.delete(id); }
    await batch('items', ids.map((id) => ['del', id]));
    const rec = ids.filter((id) => this.recipes.has(id));
    for (const id of rec) this.recipes.delete(id);
    await batch('recipes', rec.map((id) => ['del', id]));
    this.version++;
    if (!silent) this.emit('change', { remove: ids });
  }

  /** Move an item to a new path or source (keeps its recipe, tags and collections). */
  async rename(oldId, src, path, fields = {}) {
    const it = this.items.get(oldId);
    if (!it) return null;
    const [dir, name] = splitPath(path);
    const ext = extOf(name);
    const next = { ...it, ...fields, id: itemId(src, path), src, path, dir, name, ext };
    this.items.delete(oldId);
    this.items.set(next.id, next);
    await batch('items', [['del', oldId], ['put', next]]);
    const r = this.recipes.get(oldId);
    if (r) { this.recipes.delete(oldId); const nr = { ...r, id: next.id }; this.recipes.set(next.id, nr); await batch('recipes', [['del', oldId], ['put', nr]]); }
    for (const c of this.collections.values()) {
      const i = c.items.indexOf(oldId);
      if (i >= 0) { c.items[i] = next.id; await put('collections', c); }
    }
    this.version++;
    this.emit('change', { remove: [oldId], upsert: [next.id], renamed: { [oldId]: next.id } });
    return next;
  }

  bySource(src) { const out = []; for (const it of this.items.values()) if (it.src === src) out.push(it); return out; }

  // --- recipes (edits) ----------------------------------------------------------------------------------------------
  recipe(id) { return this.recipes.get(id) || null; }
  async saveRecipe(r) {
    if (!r.ops.length && !r.applied && !r.backup) { this.recipes.delete(r.id); await del('recipes', r.id); }
    else { r.updated = Date.now(); this.recipes.set(r.id, r); await put('recipes', r); }
    this.version++;
    this.emit('recipe', r.id);
  }
  pendingIds() { const out = []; for (const r of this.recipes.values()) if (r.state === 'pending' || r.state === 'error' || r.state === 'conflict') out.push(r.id); return out; }

  // --- collections ----------------------------------------------------------------------------------------------------
  async createCollection(name) {
    const c = { id: uid(), name, items: [], created: Date.now() };
    this.collections.set(c.id, c);
    await put('collections', c);
    this.emit('collections');
    return c;
  }
  async addToCollection(cid, ids) {
    const c = this.collections.get(cid);
    if (!c) return;
    const have = new Set(c.items);
    for (const id of ids) if (!have.has(id)) c.items.push(id);
    await put('collections', c);
    this.version++;
    this.emit('collections');
  }
  async removeFromCollection(cid, ids) {
    const c = this.collections.get(cid);
    if (!c) return;
    const drop = new Set(ids);
    c.items = c.items.filter((x) => !drop.has(x));
    await put('collections', c);
    this.version++;
    this.emit('collections');
  }
  async replaceInCollections(oldId, newId) {
    for (const c of this.collections.values()) {
      const i = c.items.indexOf(oldId);
      if (i >= 0) { c.items[i] = newId; await put('collections', c); }
    }
    this.emit('collections');
  }
  async renameCollection(cid, name) { const c = this.collections.get(cid); if (c) { c.name = name; await put('collections', c); this.emit('collections'); } }
  async deleteCollection(cid) { this.collections.delete(cid); await del('collections', cid); this.version++; this.emit('collections'); }

  // --- views ----------------------------------------------------------------------------------------------------------
  /**
   * spec: { mode: 'all'|'source'|'folder'|'collection'|'smart', src, folder, recursive, collection, smart,
   *         search, hidden: Set of hidden source ids, sortKey, sortDir, showVideos }
   * Returns item objects in display order.
   */
  view(spec) {
    let list;
    if (spec.mode === 'collection') {
      const c = this.collections.get(spec.collection);
      list = c ? c.items.map((id) => this.items.get(id)).filter(Boolean) : [];
    } else {
      list = [];
      for (const it of this.items.values()) {
        if (spec.mode === 'source' && it.src !== spec.src) continue;
        if (spec.mode === 'folder') {
          if (it.src !== spec.src) continue;
          if (spec.recursive ? !(it.dir === spec.folder || (spec.folder === '' || it.dir.startsWith(spec.folder + '/'))) : it.dir !== spec.folder) continue;
        }
        if ((spec.mode === 'all' || spec.mode === 'smart') && spec.hidden && spec.hidden.has(it.src)) continue;
        list.push(it);
      }
    }
    if (!spec.showVideos) list = list.filter((it) => it.kind !== 'video');
    if (spec.mode === 'smart') list = smartFilter(this, list, spec.smart);
    if (spec.search && spec.search.trim()) list = searchFilter(list, spec.search);
    const dir = spec.sortDir === 'asc' ? 1 : -1;
    const key = spec.mode === 'smart' && spec.smart === 'largest' ? 'size' : spec.sortKey;
    const kdir = spec.mode === 'smart' && spec.smart === 'largest' ? -1 : dir;
    const cmpName = (a, b) => collator.compare(a.name, b.name);
    const cmp = {
      taken: (a, b) => ((a.taken || a.mtime) - (b.taken || b.mtime)) || cmpName(a, b),
      modified: (a, b) => (a.mtime - b.mtime) || cmpName(a, b),
      name: (a, b) => cmpName(a, b) || collator.compare(a.dir, b.dir),
      size: (a, b) => (a.size - b.size) || cmpName(a, b),
      type: (a, b) => collator.compare(a.ext, b.ext) || cmpName(a, b),
      folder: (a, b) => collator.compare(a.dir, b.dir) || cmpName(a, b),
    }[key] || ((a, b) => 0);
    list.sort((a, b) => kdir * cmp(a, b));
    return list;
  }

  /** Folder tree of a source: Map(dir -> {count, bytes, children:Set}) */
  folders(src) {
    const map = new Map([['', { count: 0, bytes: 0, children: new Set() }]]);
    for (const it of this.items.values()) {
      if (it.src !== src) continue;
      let d = it.dir;
      const leaf = map.get(d) || { count: 0, bytes: 0, children: new Set() };
      leaf.count++; leaf.bytes += it.size;
      map.set(d, leaf);
      while (d) {
        const [parent] = splitPath(d);
        const p = map.get(parent) || { count: 0, bytes: 0, children: new Set() };
        p.children.add(d);
        map.set(parent, p);
        d = parent;
      }
    }
    return map;
  }

  stats(filterFn = () => true) {
    let count = 0, bytes = 0;
    for (const it of this.items.values()) if (filterFn(it)) { count++; bytes += it.size; }
    return { count, bytes };
  }
}

function smartFilter(lib, list, smart) {
  const DAY = 86400000;
  switch (smart) {
    case 'recent': { const since = Date.now() - 30 * DAY; return list.filter((it) => (it.taken || it.mtime) >= since); }
    case 'largest': return list.filter((it) => it.size >= 5 * 2 ** 20);
    case 'videos': return list.filter((it) => it.kind === 'video');
    case 'motion': return list.filter((it) => it.motion);
    case 'heic': return list.filter((it) => it.fmt === 'heic' || it.ext === 'heic' || it.ext === 'heif');
    case 'location': return list.filter((it) => it.gps);
    case 'nodate': return list.filter((it) => it.meta === 1 && !it.taken);
    case 'screenshots': return list.filter((it) => /screenshot|screen shot|capture d.écran|bildschirmfoto/i.test(it.name) || /screenshots?$/i.test(it.dir));
    case 'pending': { const ids = new Set(lib.pendingIds()); return list.filter((it) => ids.has(it.id)); }
    default: return list;
  }
}

const UNITS = { b: 1, kb: 1024, k: 1024, mb: 1024 ** 2, m: 1024 ** 2, gb: 1024 ** 3, g: 1024 ** 3 };
/** Search: words match name or folder; also size>5mb, size<200kb, type:heic, ext:png, year:2024, tag:beach, camera:samsung */
export function searchFilter(list, q) {
  const tests = [];
  for (const tok of q.toLowerCase().match(/("[^"]+"|\S+)/g) || []) {
    const t = tok.replace(/^"|"$/g, '');
    let m;
    if ((m = /^size([<>]=?)(\d+(?:\.\d+)?)(b|kb|k|mb|m|gb|g)?$/.exec(t))) {
      const n = Number(m[2]) * (UNITS[m[3] || 'mb']);
      const op = m[1];
      tests.push((it) => (op === '>' ? it.size > n : op === '>=' ? it.size >= n : op === '<' ? it.size < n : it.size <= n));
    } else if ((m = /^(type|ext):(\w+)$/.exec(t))) { const v = m[2] === 'jpg' ? 'jpeg' : m[2]; tests.push((it) => it.ext === m[2] || it.fmt === v || it.kind === v); }
    else if ((m = /^year:(\d{4})$/.exec(t))) { const y = Number(m[1]); tests.push((it) => new Date(it.taken || it.mtime).getFullYear() === y); }
    else if ((m = /^tag:(.+)$/.exec(t))) { const v = m[1]; tests.push((it) => (it.tags || []).some((x) => x.toLowerCase().includes(v))); }
    else if ((m = /^camera:(.+)$/.exec(t))) { const v = m[1]; tests.push((it) => (it.cam || '').toLowerCase().includes(v)); }
    else tests.push((it) => it.path.toLowerCase().includes(t) || (it.tags || []).some((x) => x.toLowerCase() === t));
  }
  return list.filter((it) => tests.every((f) => f(it)));
}

export const library = new Library();
