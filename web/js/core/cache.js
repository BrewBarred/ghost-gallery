// Disk cache for thumbnails ('t') and screen-size previews ('p') in the Origin Private File System, with a size cap set by the
// Disk cache slider. Oldest-used previews are evicted first, then oldest thumbnails. Thumbnails are small (~20 KB) and precious;
// previews (~300-800 KB) are re-creatable.
import { getAll, batch, clear as idbClear } from './idb.js';
import { settings } from './settings.js';
import { Emitter, debounce } from './util.js';

class Cache extends Emitter {
  constructor() { super(); this.index = new Map(); this.total = { t: 0, p: 0 }; this.dirs = {}; this.touched = new Map(); this.ready = null; }

  async init(userKey) {
    this.ready = (async () => {
      const root = await navigator.storage.getDirectory();
      const base = await (await root.getDirectoryHandle('ghost-gallery', { create: true })).getDirectoryHandle(userKey, { create: true });
      this.base = base;
      this.dirs.t = await base.getDirectoryHandle('t', { create: true });
      this.dirs.p = await base.getDirectoryHandle('p', { create: true });
      for (const e of await getAll('cache')) { this.index.set(e.key, e); this.total[e.kind] += e.bytes; }
      try { if (navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* ignore */ }
    })();
    return this.ready;
  }

  usage() { return { thumbs: this.total.t, previews: this.total.p, total: this.total.t + this.total.p, count: this.index.size }; }
  has(kind, key) { return this.index.has(kind + key); }

  async get(kind, key) {
    await this.ready;
    const e = this.index.get(kind + key);
    if (!e) return null;
    try {
      const f = await (await this.dirs[kind].getFileHandle(key)).getFile();
      e.at = Date.now(); this.touched.set(e.key, e); this.flushTouched();
      return f;
    } catch (err) {
      this.forget(e);
      return null;
    }
  }

  async put(kind, key, blob) {
    await this.ready;
    const h = await this.dirs[kind].getFileHandle(key, { create: true });
    const w = await h.createWritable();
    await w.write(blob);
    await w.close();
    const k = kind + key;
    const old = this.index.get(k);
    if (old) this.total[old.kind] -= old.bytes;
    const e = { key: k, kind, name: key, bytes: blob.size, at: Date.now() };
    this.index.set(k, e);
    this.total[kind] += e.bytes;
    await batch('cache', [['put', e]]);
    this.emit('usage');
    if (this.total.t + this.total.p > settings.cacheBytes()) this.evictSoon();
  }

  forget(e) {
    this.index.delete(e.key);
    this.total[e.kind] -= e.bytes;
    batch('cache', [['del', e.key]]).catch(() => {});
  }

  flushTouched = debounce(() => {
    const list = [...this.touched.values()];
    this.touched.clear();
    batch('cache', list.map((e) => ['put', e])).catch(() => {});
  }, 3000);

  evictSoon = debounce(() => this.evict(), 500);

  /** Drop least-recently-used entries (previews first) until the cache is under 90% of the cap. */
  async evict(capBytes = settings.cacheBytes()) {
    const target = capBytes * 0.9;
    if (this.total.t + this.total.p <= capBytes) return;
    const order = [...this.index.values()].sort((a, b) => (a.kind === b.kind ? a.at - b.at : a.kind === 'p' ? -1 : 1));
    const dels = [];
    for (const e of order) {
      if (this.total.t + this.total.p <= target) break;
      try { await this.dirs[e.kind].removeEntry(e.name); } catch (err) { /* already gone */ }
      this.index.delete(e.key);
      this.total[e.kind] -= e.bytes;
      dels.push(['del', e.key]);
    }
    await batch('cache', dels);
    this.emit('usage');
  }

  async clear(kind = null) {
    await this.ready;
    for (const k of kind ? [kind] : ['t', 'p']) {
      await this.base.removeEntry(k, { recursive: true }).catch(() => {});
      this.dirs[k] = await this.base.getDirectoryHandle(k, { create: true });
      this.total[k] = 0;
      for (const [key, e] of this.index) if (e.kind === k) this.index.delete(key);
    }
    await idbClear('cache');   // rewrite the index with what is left
    await batch('cache', [...this.index.values()].map((e) => ['put', e]));
    this.emit('usage');
  }
}

export const cache = new Cache();

/** A bounded set of object URLs (thumbnails shown in the grid), revoked when evicted. */
export class UrlCache {
  constructor(max) { this.max = max; this.map = new Map(); }
  get(k) { const u = this.map.get(k); if (u) { this.map.delete(k); this.map.set(k, u); } return u || null; }
  set(k, blob) {
    const old = this.map.get(k);
    if (old) URL.revokeObjectURL(old);
    const u = URL.createObjectURL(blob);
    this.map.delete(k); this.map.set(k, u);
    while (this.map.size > this.max) { const [ok, ou] = this.map.entries().next().value; this.map.delete(ok); URL.revokeObjectURL(ou); }
    return u;
  }
  delete(k) { const u = this.map.get(k); if (u) { URL.revokeObjectURL(u); this.map.delete(k); } }
  clear() { for (const u of this.map.values()) URL.revokeObjectURL(u); this.map.clear(); }
}
