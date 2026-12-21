// The virtual grid: only the tiles near the screen exist, so a library of 200,000 photos scrolls as smoothly as one of 200.
// Rows are laid out once per change (month headers + tile rows); scrolling just positions a recycled pool of tiles.
import { h, icon } from './dom.js';
import { library } from '../core/library.js';
import { enricher, thumbUrl } from '../core/media.js';
import { settings } from '../core/settings.js';
import { fmtMonth, fmtCount, fmtBytes, throttleRaf } from '../core/util.js';

const HEADER_H = 46, GAP = 4, PAD = 12;

export class Grid {
  constructor(handlers) {
    this.handlers = handlers;
    this.el = h('div.grid', { tabindex: '0', role: 'grid', 'aria-label': 'Photos' });
    this.inner = h('div.grid-inner');
    this.el.appendChild(this.inner);
    this.list = [];
    this.rows = [];
    this.tiles = new Map();   // item id -> element
    this.free = [];
    this.headerEls = new Map();
    this.lastScroll = 0; this.dir = 1;
    this.el.addEventListener('scroll', throttleRaf(() => { const st = this.el.scrollTop; this.dir = st >= this.lastScroll ? 1 : -1; this.lastScroll = st; this.render(); }), { passive: true });
    new ResizeObserver(throttleRaf(() => this.layout())).observe(this.el);
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('dblclick', (e) => { const t = e.target.closest('.tile'); if (t) this.handlers.open(t.dataset.id); });
    this.el.addEventListener('contextmenu', (e) => { const t = e.target.closest('.tile'); if (t && this.handlers.context) { e.preventDefault(); this.handlers.context(t.dataset.id, e); } });
    this.setupLongPress();
    enricher.on('thumb', (id, url) => { const t = this.tiles.get(id); if (t) this.paint(t, library.get(id), url); });
  }

  setItems(list, { keepScroll = true } = {}) {
    this.list = list;
    if (!keepScroll) this.el.scrollTop = 0;
    this.layout();
  }

  layout() {
    const width = this.el.clientWidth - PAD * 2;
    if (width <= 0) return;
    const want = settings.get('tileSize');
    this.cols = Math.max(2, Math.floor((width + GAP) / (want + GAP)));
    this.tileW = (width - GAP * (this.cols - 1)) / this.cols;
    this.rowH = this.tileW + GAP;
    const group = settings.get('groupByMonth') && ['taken', 'modified'].includes(settings.get('sortKey'));
    const rows = [];
    let y = PAD, i = 0;
    const list = this.list;
    while (i < list.length) {
      let end = list.length;
      if (group) {
        const key = monthKey(list[i]);
        end = i;
        let bytes = 0;
        while (end < list.length && monthKey(list[end]) === key) { bytes += list[end].size; end++; }
        rows.push({ type: 'h', y, h: HEADER_H, label: fmtMonth(dateOf(list[i])), count: end - i, bytes, key });
        y += HEADER_H;
      }
      for (let s = i; s < end; s += this.cols) { rows.push({ type: 't', y, start: s, end: Math.min(end, s + this.cols) }); y += this.rowH; }
      i = end;
    }
    this.rows = rows;
    this.inner.style.height = (y + PAD) + 'px';
    for (const t of this.tiles.values()) { t.style.width = this.tileW + 'px'; t.style.height = this.tileW + 'px'; }
    this.render(true);
  }

  /** Index of the first row whose bottom is below y. */
  rowAt(y) {
    let lo = 0, hi = this.rows.length - 1, ans = this.rows.length;
    while (lo <= hi) { const mid = (lo + hi) >> 1; const r = this.rows[mid]; if (r.y + (r.type === 'h' ? r.h : this.rowH) > y) { ans = mid; hi = mid - 1; } else lo = mid + 1; }
    return ans;
  }

  render(force = false) {
    const top = this.el.scrollTop, vh = this.el.clientHeight;
    const over = vh * 1.5;
    const first = this.rowAt(Math.max(0, top - over));
    const want = new Set(), wantHeaders = new Set();
    const visible = [], near = [];
    for (let r = first; r < this.rows.length; r++) {
      const row = this.rows[r];
      if (row.y > top + vh + over) break;
      if (row.type === 'h') { wantHeaders.add(r); this.header(r, row); continue; }
      const onScreen = row.y + this.rowH > top && row.y < top + vh;
      for (let i = row.start; i < row.end; i++) {
        const it = this.list[i];
        want.add(it.id);
        const t = this.tile(it, row.y, (i - row.start) * (this.tileW + GAP) + PAD, force);
        (onScreen ? visible : near).push(it.id);
        if (!t.dataset.loaded && !t.dataset.req && it.thumb !== 2) t.dataset.needs = '1';
      }
    }
    for (const [id, t] of this.tiles) if (!want.has(id)) { this.tiles.delete(id); t.remove(); delete t.dataset.loaded; delete t.dataset.req; delete t.dataset.needs; this.free.push(t); }
    for (const [r, el] of this.headerEls) if (!wantHeaders.has(r)) { el.remove(); this.headerEls.delete(r); }
    if (this.dir < 0) near.reverse();
    this.request(visible, near);
  }

  request(visible, near) {
    const needV = [], needN = [];
    for (const id of visible) { const t = this.tiles.get(id); if (t && t.dataset.needs) needV.push(id); }
    for (const id of near) { const t = this.tiles.get(id); if (t && t.dataset.needs) needN.push(id); }
    for (const id of [...needV, ...needN]) {
      const it = library.get(id), t = this.tiles.get(id);
      delete t.dataset.needs;
      t.dataset.req = '1';
      if (it.thumb === 1) thumbUrl(it, 0).then((url) => { if (this.tiles.get(id) === t) this.paint(t, it, url); }).catch(() => enricher.want([id], 0));
    }
    enricher.retarget(needV.filter((id) => library.get(id).thumb !== 1), needN.filter((id) => library.get(id).thumb !== 1));
  }

  header(r, row) {
    let el = this.headerEls.get(r);
    if (!el) {
      el = h('div.grid-header', h('span.gh-title'), h('span.gh-sub'),
        h('button.link.gh-select', { type: 'button', on: { click: () => this.handlers.selectRange(el.dataset.key) } }, 'Select'));
      this.headerEls.set(r, el);
      this.inner.appendChild(el);
    }
    const sub = `${fmtCount(row.count)} · ${fmtBytes(row.bytes)}`;
    if (el.dataset.sig !== row.key + sub) {   // rows are re-laid out as the library changes: keep the text in step
      el.dataset.sig = row.key + sub;
      el.dataset.key = row.key;
      el.children[0].textContent = row.label;
      el.children[1].textContent = sub;
    }
    el.style.transform = `translateY(${row.y}px)`;
  }

  tile(it, y, x, force) {
    let t = this.tiles.get(it.id);
    if (!t) {
      t = this.free.pop() || h('div.tile', { role: 'gridcell' }, h('img', { alt: '', decoding: 'async', draggable: false }), h('div.badges'), h('button.check', { type: 'button', 'aria-label': 'Select' }, icon('check')));
      t.dataset.id = it.id;
      t.querySelector('img').removeAttribute('src');
      t.classList.remove('loaded');
      this.tiles.set(it.id, t);
      this.inner.appendChild(t);
      this.decorate(t, it);
      force = true;
    }
    if (force) { t.style.width = this.tileW + 'px'; t.style.height = this.tileW + 'px'; t.style.transform = `translate(${x}px, ${y}px)`; }
    return t;
  }

  decorate(t, it) {
    t.style.backgroundColor = it.color || '';
    t.classList.toggle('selected', this.handlers.isSelected(it.id));
    t.title = it.name;
    const b = t.querySelector('.badges');
    b.textContent = '';
    const r = library.recipe(it.id);
    if (it.kind === 'video') b.appendChild(h('span.badge', icon('play'), it.duration ? fmtDur(it.duration) : ''));
    if (it.motion === 1) b.appendChild(h('span.badge', { title: 'Motion photo' }, icon('motion')));
    if (it.motion === 2) b.appendChild(h('span.badge.warn', { title: 'Looks like a motion photo but its video could not be found: read-only' }, icon('lock')));
    if (it.fmt === 'heic') b.appendChild(h('span.badge.txt', 'HEIC'));
    if (r && (r.state === 'pending')) b.appendChild(h('span.badge.pending', { title: 'Edited, not saved yet' }, icon('pencil')));
    if (r && (r.state === 'error' || r.state === 'conflict')) b.appendChild(h('span.badge.err', { title: r.error || 'Could not save' }, icon('warn')));
    if (it.thumb === 2) { t.classList.add('broken'); t.title = it.name + ' — ' + (it.thumbError || "can't be shown"); }
    else t.classList.remove('broken');
  }

  paint(t, it, url) {
    if (!t || !it || t.dataset.id !== it.id) return;
    this.decorate(t, it);
    if (!url) return;
    const img = t.querySelector('img');
    if (img.getAttribute('src') !== url) {
      img.onload = () => { t.classList.add('loaded'); t.dataset.loaded = '1'; };
      img.src = url;
    }
  }

  /** Refresh tiles after a change (selection, badges, new thumbnails). */
  refresh(ids = null) {
    const list = ids ? ids.map((id) => [id, this.tiles.get(id)]).filter(([, t]) => t) : [...this.tiles];
    for (const [id, t] of list) {
      const it = library.get(id);
      if (!it) continue;
      this.decorate(t, it);
      if (ids) { delete t.dataset.loaded; delete t.dataset.req; t.dataset.needs = '1'; }
    }
    if (ids) this.render();
  }

  scrollToItem(id) {
    const i = this.list.findIndex((x) => x.id === id);
    if (i < 0) return;
    const row = this.rows.find((r) => r.type === 't' && i >= r.start && i < r.end);
    if (!row) return;
    const top = this.el.scrollTop, vh = this.el.clientHeight;
    if (row.y < top || row.y + this.rowH > top + vh) this.el.scrollTop = row.y - vh / 3;
  }

  onClick(e) {
    const t = e.target.closest('.tile');
    if (!t) return;
    const id = t.dataset.id;
    if (this.suppressClick) { this.suppressClick = false; return; }
    if (e.target.closest('.check') || this.handlers.selectMode() || e.ctrlKey || e.metaKey || e.shiftKey) {
      this.handlers.select(id, { toggle: !e.shiftKey, range: e.shiftKey });
      return;
    }
    this.handlers.open(id);
  }

  setupLongPress() {
    let timer = null, startX = 0, startY = 0;
    this.el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return;
      const t = e.target.closest('.tile');
      if (!t) return;
      startX = e.clientX; startY = e.clientY;
      timer = setTimeout(() => { this.suppressClick = true; this.handlers.select(t.dataset.id, { toggle: true }); this.handlers.enterSelectMode(); if (navigator.vibrate) navigator.vibrate(15); }, 450);
    });
    const cancel = (e) => { if (timer && (!e || e.type !== 'pointermove' || Math.hypot(e.clientX - startX, e.clientY - startY) > 10)) { clearTimeout(timer); timer = null; } };
    this.el.addEventListener('pointermove', cancel, { passive: true });
    this.el.addEventListener('pointerup', cancel);
    this.el.addEventListener('pointercancel', cancel);
  }

  /** Item ids in a month group (for "Select" on a header). */
  idsOfGroup(key) { return this.list.filter((it) => monthKey(it) === key).map((it) => it.id); }
}

export const dateOf = (it) => it.taken || it.mtime;
function monthKey(it) { const d = new Date(dateOf(it)); return d.getFullYear() * 100 + d.getMonth(); }
function fmtDur(s) { s = Math.round(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
