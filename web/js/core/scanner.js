// Scanning: walk a source for photos and videos (names, sizes, dates only: no file contents), update the index, then read
// metadata (date taken, camera, location flag, motion photo) in a second, cheaper-than-thumbnails pass so sorting by date
// settles quickly. Both passes report progress and can be cancelled.
import { library, newItem, itemId } from './library.js';
import { sourceById, saveSource } from './sources.js';
import { enrichMeta } from './media.js';
import { Emitter } from './util.js';

class Scanner extends Emitter {
  constructor() { super(); this.active = new Map(); this.meta = { total: 0, done: 0, running: false }; }

  isScanning(id) { return this.active.has(id); }
  status() { return { scanning: [...this.active.values()].map((s) => ({ id: s.id, name: s.name, found: s.found })), meta: { ...this.meta } }; }

  cancel(id) { const s = this.active.get(id); if (s) s.ctrl.abort(); }

  async scan(srcId) {
    const src = sourceById(srcId);
    if (!src || this.active.has(srcId)) return;
    const state = { id: srcId, name: src.name, found: 0, ctrl: new AbortController() };
    this.active.set(srcId, state);
    this.emit('progress', this.status());
    const before = new Map(library.bySource(srcId).map((it) => [it.id, it]));
    const seen = new Set();
    let pending = [];
    let lastEmit = 0;
    try {
      const flush = async () => { if (pending.length) { await library.upsert(pending); pending = []; } };
      for await (const f of src.walk(state.ctrl.signal)) {
        const id = itemId(srcId, f.path);
        seen.add(id);
        state.found++;
        const old = before.get(id);
        if (!old) pending.push(newItem(srcId, f));
        else if (old.size !== f.size || Math.abs(old.mtime - f.mtime) > 1) {   // changed on disk: re-read everything about it
          pending.push({ ...old, size: f.size, mtime: f.mtime, meta: 0, thumb: 0 });
        }
        if (pending.length >= 500) await flush();
        if (Date.now() - lastEmit > 300) { lastEmit = Date.now(); this.emit('progress', this.status()); }
      }
      await flush();
      if (!state.ctrl.signal.aborted) {
        const gone = [...before.keys()].filter((id) => !seen.has(id));
        // photos with edits waiting to be applied are kept (marked missing) so the edits are not lost silently
        const keep = gone.filter((id) => library.recipe(id) && library.recipe(id).ops.length);
        for (const id of keep) await library.patch(id, { missing: true }, { silent: true });
        await library.remove(gone.filter((id) => !keep.includes(id)));
        src.lastScan = Date.now();
        src.count = state.found;
        await saveSource(src);
      }
    } catch (e) {
      this.emit('error', { id: srcId, name: src.name, error: e });
      throw e;
    } finally {
      this.active.delete(srcId);
      this.emit('progress', this.status());
      this.emit('done', srcId);
    }
    this.metaPass();
  }

  /** Read metadata for every image that hasn't been read yet (8 at a time: it is mostly waiting for the disk). */
  async metaPass() {
    if (this.meta.running) { this.meta.again = true; return; }
    this.meta.running = true;
    do {
      this.meta.again = false;
      const todo = [];
      for (const it of library.items.values()) if (it.meta === 0 && it.kind === 'image' && !it.missing) todo.push(it.id);
      this.meta.total = todo.length; this.meta.done = 0;
      let i = 0, lastEmit = 0, dirty = 0;
      const worker = async () => {
        while (i < todo.length) {
          const it = library.get(todo[i++]);
          if (!it || it.meta !== 0) { this.meta.done++; continue; }
          try { await enrichMeta(it); } catch (e) { await library.patch(it.id, { meta: 2, metaError: e.message }, { silent: true }); }
          this.meta.done++; dirty++;
          if (Date.now() - lastEmit > 1000) { lastEmit = Date.now(); this.emit('progress', this.status()); if (dirty) { dirty = 0; library.version++; library.emit('change', { meta: true }); } }
        }
      };
      await Promise.all(Array.from({ length: 8 }, worker));
      if (dirty) { library.version++; library.emit('change', { meta: true }); }
    } while (this.meta.again);
    this.meta.running = false;
    this.meta.total = 0; this.meta.done = 0;
    this.emit('progress', this.status());
  }
}

export const scanner = new Scanner();
