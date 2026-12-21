// UI state shared by the views: what is being shown, the search, the selection.
import { Emitter } from '../core/util.js';
import { kvGet, kvSet } from '../core/idb.js';
import { library } from '../core/library.js';
import { settings } from '../core/settings.js';

class State extends Emitter {
  constructor() {
    super();
    this.user = null; this.vault = null;
    this.view = { mode: 'all' };
    this.search = '';
    this.hidden = new Set();
    this.selection = new Set();
    this.anchor = null;
    this.selectMode = false;
    this.list = [];
    this.listVersion = -1;
  }

  async load() {
    const saved = (await kvGet('ui')) || {};
    this.hidden = new Set(saved.hidden || []);
    if (saved.view && saved.view.mode !== 'trash') this.view = saved.view;
  }
  persist() { kvSet('ui', { hidden: [...this.hidden], view: this.view }).catch(() => {}); }

  setView(view) {
    this.view = view;
    this.clearSelection();
    this.persist();
    this.recompute(true);
    this.emit('view');
  }

  setSearch(q) { this.search = q; this.recompute(true); this.emit('list'); }

  toggleHidden(srcId) {
    this.hidden.has(srcId) ? this.hidden.delete(srcId) : this.hidden.add(srcId);
    this.persist();
    this.recompute(true);
    this.emit('list');
    this.emit('sources');
  }

  /** Recompute the visible list if the library changed (or forced). */
  recompute(force = false) {
    if (this.view.mode === 'trash') { this.list = []; return; }
    if (!force && this.listVersion === library.version) return;
    this.list = library.view({
      ...this.view, search: this.search, hidden: this.hidden,
      sortKey: settings.get('sortKey'), sortDir: settings.get('sortDir'), showVideos: settings.get('showVideos'),
    });
    this.listVersion = library.version;
    if (this.selection.size) {   // drop selected items that disappeared
      const ids = new Set(this.list.map((x) => x.id));
      for (const id of [...this.selection]) if (!ids.has(id)) this.selection.delete(id);
    }
  }

  // --- selection --------------------------------------------------------------------------------------------------------
  select(id, { toggle = false, range = false } = {}) {
    if (range && this.anchor != null) {
      const a = this.list.findIndex((x) => x.id === this.anchor), b = this.list.findIndex((x) => x.id === id);
      if (a >= 0 && b >= 0) { const [lo, hi] = a < b ? [a, b] : [b, a]; for (let i = lo; i <= hi; i++) this.selection.add(this.list[i].id); }
    } else if (toggle) { this.selection.has(id) ? this.selection.delete(id) : this.selection.add(id); this.anchor = id; }
    else { this.selection.clear(); this.selection.add(id); this.anchor = id; }
    this.emit('selection');
  }
  selectAll() { for (const it of this.list) this.selection.add(it.id); this.emit('selection'); }
  clearSelection() { if (!this.selection.size && !this.selectMode) return; this.selection.clear(); this.anchor = null; this.emit('selection'); }
  selectedItems() { return [...this.selection].map((id) => library.get(id)).filter(Boolean); }
}

export const state = new State();
