// Full-screen viewer with preloading. Each photo shows instantly as an enlarged thumbnail and sharpens when its screen-size
// preview is ready. Previews ahead (and a few behind) are fetched in advance, and the nearest ones are kept decoded in memory
// within the memory budget, so moving between photos never waits on the disk.
import { h, icon, ibtn, toast, menu, confirmDialog, replaceKids } from './dom.js';
import { library } from '../core/library.js';
import { sourceById } from '../core/sources.js';
import { previewBlob, thumbUrl, thumbUrls, fileOf } from '../core/media.js';
import { codec } from '../core/codec.js';
import { settings } from '../core/settings.js';
import { infoPanel } from './info.js';
import { pushOp, editBlocker } from './edits.js';
import { saveAsCopy } from '../core/jobs.js';
import { fmtDate, fmtTaken, fmtBytes, clamp } from '../core/util.js';
import { normalize } from '../edit/recipe.js';

const previewSide = () => clamp(Math.ceil((Math.max(screen.width, screen.height) * Math.min(devicePixelRatio || 1, 2)) / 512) * 512, 1024, 3072);

export class Viewer {
  constructor(actions) {
    this.actions = actions;   // { edit(id), trash(ids), rename(id), bulkMeta(ids), moveCopy(ids, mode), addToCollection(ids), convert(ids), close() }
    this.ready = new Map();   // id -> { url, img, bytes }
    this.urls = new Map();    // id -> preview object URL (kept while within the preload window)
    this.el = null;
  }

  open(list, index) {
    this.list = list;
    this.index = clamp(index, 0, list.length - 1);
    this.build();
    this.show(this.index);
    document.body.classList.add('viewing');
    this.offChange = library.on('recipe', (id) => { if (this.cur && id === this.cur.id) { this.dropReady(id); this.show(this.index, { keepZoom: false }); } });
  }

  close() {
    if (!this.el) return;
    this.el.remove();
    this.el = null;
    document.body.classList.remove('viewing');
    document.removeEventListener('keydown', this.onKey, true);
    if (this.offChange) this.offChange();
    if (this.info) this.info.destroy();
    for (const id of [...this.ready.keys()]) this.dropReady(id);
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
    this.urls.clear();
    if (this.motionUrl) URL.revokeObjectURL(this.motionUrl);
    if (this.origUrl) URL.revokeObjectURL(this.origUrl);
    this.actions.close(this.cur ? this.cur.id : null);
  }

  build() {
    this.pic = h('img.pic', { alt: '', draggable: false });
    this.video = h('video.pic.vid', { controls: true, playsInline: true });
    this.stage = h('div.stage', this.pic);
    this.title = h('div.v-title');
    this.counter = h('span.v-count');
    this.motionBtn = h('button.btn.motion-btn', { type: 'button', on: { click: () => this.playMotion() } }, icon('play'), h('span', 'Play motion'));
    this.side = h('aside.v-side');
    this.el = h('div.viewer', { role: 'dialog', 'aria-label': 'Photo viewer' },
      h('div.v-top',
        ibtn('left', 'Back to gallery (Esc)', () => this.close()),
        this.title, this.counter,
        h('div.v-actions',
          ibtn('rotl', 'Rotate left (Shift+R)', () => this.rotate(-90)),
          ibtn('rotr', 'Rotate right (R)', () => this.rotate(90)),
          ibtn('pencil', 'Edit (E)', () => this.cur && this.actions.edit(this.cur.id)),
          ibtn('info', 'Info and metadata (I)', () => this.toggleInfo()),
          ibtn('trash', 'Move to trash (Delete)', () => this.trash()),
          ibtn('more', 'More', (e) => this.more(e.currentTarget)))),
      h('div.v-main', h('div.v-stage-wrap', this.stage,
        h('button.v-nav.prev', { type: 'button', 'aria-label': 'Previous', on: { click: () => this.go(-1) } }, icon('left')),
        h('button.v-nav.next', { type: 'button', 'aria-label': 'Next', on: { click: () => this.go(1) } }, icon('right')),
        this.motionBtn,
        h('div.v-zoom', ibtn('zoomout', 'Zoom out (-)', () => this.zoomBy(1 / 1.5)), h('button.link.zl', { type: 'button', on: { click: () => this.fit() } }, 'Fit'), ibtn('zoomin', 'Zoom in (+)', () => this.zoomBy(1.5)))),
        this.side));
    this.zoomLabel = this.el.querySelector('.zl');
    document.body.appendChild(this.el);
    this.onKey = (e) => this.key(e);
    document.addEventListener('keydown', this.onKey, true);
    this.setupGestures();
    if (settings.get('infoOpen')) this.toggleInfo(true);
  }

  key(e) {
    if (!this.el || document.querySelector('.modal-back, .editor')) return;
    if (e.target.closest && e.target.closest('input, textarea, select')) return;
    const k = e.key;
    if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); if (this.zoomed()) this.fit(); else this.close(); }
    else if (k === 'ArrowRight' || k === 'PageDown') { e.preventDefault(); this.go(1); }
    else if (k === 'ArrowLeft' || k === 'PageUp') { e.preventDefault(); this.go(-1); }
    else if (k === 'Home') this.goto(0);
    else if (k === 'End') this.goto(this.list.length - 1);
    else if (k === 'Delete') this.trash();
    else if (k === 'i' || k === 'I') this.toggleInfo();
    else if (k === 'e' || k === 'E') { if (this.cur) this.actions.edit(this.cur.id); }
    else if (k === 'r') this.rotate(90);
    else if (k === 'R') this.rotate(-90);
    else if (k === '+' || k === '=') this.zoomBy(1.5);
    else if (k === '-') this.zoomBy(1 / 1.5);
    else if (k === '0') this.fit();
  }

  go(d) { this.goto(this.index + d); }
  goto(i) { if (i < 0 || i >= this.list.length || i === this.index) return; this.index = i; this.show(i); }

  async show(i, { keepZoom = false } = {}) {
    const it = library.get(this.list[i].id) || this.list[i];
    this.cur = it;
    const seq = (this.seq = (this.seq || 0) + 1);
    this.counter.textContent = `${i + 1} / ${this.list.length}`;
    replaceKids(this.title, h('strong', it.name), h('span.muted', [it.taken ? fmtTaken(it) : fmtDate(it.mtime), fmtBytes(it.size)].join(' · ')));
    this.motionBtn.hidden = it.motion !== 1;
    if (this.motionVideo) { this.motionVideo.remove(); this.motionVideo = null; }
    if (this.origUrl) { URL.revokeObjectURL(this.origUrl); this.origUrl = null; this.origFor = null; }
    if (!keepZoom) this.resetZoom();
    if (this.info) { this.info.destroy(); this.info = null; if (this.side.classList.contains('open')) this.mountInfo(); }

    if (it.kind === 'video') {
      this.pic.remove();
      this.stage.appendChild(this.video);
      try { const f = await fileOf(it); if (seq !== this.seq) return; this.setVideo(f); } catch (e) { toast('Can\'t open this video: ' + e.message, { kind: 'warn' }); }
      this.prefetch();
      return;
    }
    if (this.video.parentNode) { this.video.pause(); this.video.removeAttribute('src'); this.video.load(); this.video.remove(); this.stage.appendChild(this.pic); }

    const ready = this.ready.get(it.id);
    if (ready) { this.setPic(ready.url, it, true); }
    else {
      this.pic.classList.add('lowres');
      thumbUrl(it, 0).then((u) => { if (seq === this.seq && !this.pic.dataset.sharp) this.setPic(u, it, false); }).catch(() => {});
      this.pic.dataset.sharp = '';
      try {
        const url = await this.previewUrl(it, 0);
        if (seq !== this.seq) return;
        await this.decodeInto(it, url);
        if (seq !== this.seq) return;
        this.setPic(url, it, true);
      } catch (e) {
        if (seq === this.seq && !e.cancelled) { this.pic.classList.remove('lowres'); toast('Can\'t show this photo: ' + e.message, { kind: 'warn' }); }
      }
    }
    this.prefetch();
  }

  setVideo(file) {
    if (this.videoUrl) URL.revokeObjectURL(this.videoUrl);
    this.videoUrl = URL.createObjectURL(file);
    this.video.src = this.videoUrl;
    this.video.play().catch(() => {});
  }

  setPic(url, it, sharp) {
    if (this.pic.getAttribute('src') !== url) this.pic.src = url;
    this.pic.classList.toggle('lowres', !sharp);
    this.pic.dataset.sharp = sharp ? '1' : '';
    this.pic.style.rotate = '';
    this.applyZoom();
  }

  async previewUrl(it, prio) {
    let u = this.urls.get(it.id);
    if (u) return u;
    const blob = await previewBlob(it, previewSide(), prio);
    u = this.urls.get(it.id);   // someone else got there first
    if (u) return u;
    u = URL.createObjectURL(blob);
    this.urls.set(it.id, u);
    return u;
  }

  async decodeInto(it, url) {
    if (this.ready.has(it.id)) return this.ready.get(it.id);
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    const entry = { url, img, bytes: img.naturalWidth * img.naturalHeight * 4 };
    this.ready.set(it.id, entry);
    this.trimMemory();
    return entry;
  }

  dropReady(id) {
    const e = this.ready.get(id);
    if (e) { e.img.src = ''; this.ready.delete(id); }
    const u = this.urls.get(id);
    if (u && (!this.cur || id !== this.cur.id)) { URL.revokeObjectURL(u); this.urls.delete(id); }
    if (u && this.cur && id === this.cur.id) { URL.revokeObjectURL(u); this.urls.delete(id); }
  }

  /** Keep decoded pictures within the memory budget, dropping the ones furthest from the current photo first. */
  trimMemory() {
    const budget = settings.memoryBytes();
    let total = 0;
    for (const e of this.ready.values()) total += e.bytes;
    if (total <= budget) return;
    const pos = new Map(this.list.map((x, i) => [x.id, i]));
    const order = [...this.ready.keys()].sort((a, b) => Math.abs((pos.get(b) ?? 1e9) - this.index) - Math.abs((pos.get(a) ?? 1e9) - this.index));
    for (const id of order) {
      if (total <= budget * 0.85) break;
      if (this.cur && id === this.cur.id) continue;
      total -= this.ready.get(id).bytes;
      this.dropReady(id);
    }
  }

  /** Fetch previews ahead/behind (disk cache or made by the codec workers) and decode the nearest ones. */
  prefetch() {
    const ahead = settings.get('preloadAhead'), behind = settings.get('preloadBehind'), readyN = settings.get('readyWindow');
    const want = new Set([this.cur.id]);
    const plan = [];
    for (let d = 1; d <= Math.max(ahead, behind); d++) {
      if (d <= ahead && this.index + d < this.list.length) plan.push([this.index + d, d]);
      if (d <= behind && this.index - d >= 0) plan.push([this.index - d, d * 1.5]);
    }
    plan.sort((a, b) => a[1] - b[1]);
    for (const [i, dist] of plan) {
      const it = library.get(this.list[i].id);
      if (!it || it.kind === 'video') continue;
      want.add(it.id);
      this.previewUrl(it, 10 + dist).then((url) => {
        if (!this.el) return;
        const dIdx = Math.abs(this.list.findIndex((x) => x.id === it.id) - this.index);
        if (dIdx <= readyN) return this.decodeInto(it, url);
      }).catch(() => {});
    }
    // let go of what is now far away
    codec.cancel((t) => t.key && t.key.startsWith('p:') && !want.has(t.key.split(':').slice(1, -1).join(':')));
    for (const id of [...this.urls.keys()]) if (!want.has(id)) this.dropReady(id);
  }

  // --- zoom and pan -----------------------------------------------------------------------------------------------------
  resetZoom() { this.z = { s: 1, x: 0, y: 0 }; this.applyZoom(); }
  zoomed() { return this.z && this.z.s > 1.01; }
  fit() { this.resetZoom(); }
  zoomBy(f, cx = null, cy = null) {
    const r = this.stage.getBoundingClientRect();
    if (cx == null) { cx = r.width / 2; cy = r.height / 2; }
    const s = clamp(this.z.s * f, 1, 16);
    const k = s / this.z.s;
    this.z.x = cx - (cx - this.z.x) * k;
    this.z.y = cy - (cy - this.z.y) * k;
    this.z.s = s;
    if (s <= 1.001) this.z = { s: 1, x: 0, y: 0 };
    this.applyZoom();
    this.maybeLoadOriginal();
  }
  applyZoom() {
    if (!this.z) this.z = { s: 1, x: 0, y: 0 };
    this.pic.style.transform = `translate(${this.z.x}px, ${this.z.y}px) scale(${this.z.s})`;
    if (this.zoomLabel) this.zoomLabel.textContent = this.z.s > 1.01 ? Math.round(this.z.s * 100) + '%' : 'Fit';
    this.el && this.el.classList.toggle('zoomed', this.z.s > 1.01);
  }

  /** Past the preview's own resolution, swap in the full-resolution original (unless edits are pending: then the preview stays). */
  async maybeLoadOriginal() {
    const it = this.cur;
    if (!it || it.kind !== 'image' || this.origFor === it.id) return;
    const shown = this.pic.getBoundingClientRect();
    if (shown.width * devicePixelRatio <= this.pic.naturalWidth * 1.05) return;
    const r = library.recipe(it.id);
    if (r && r.state !== 'applied' && r.ops.length) return;
    this.origFor = it.id;
    try {
      let url;
      if (it.fmt === 'heic' || it.fmt === 'heif') {
        const res = await codec.run('thumb', { blob: await fileOf(it), fmt: it.fmt, maxSide: Math.max(it.w, it.h, 4096), quality: 0.92 }, 1);
        url = URL.createObjectURL(res.blob);
      } else url = URL.createObjectURL(await fileOf(it));
      if (this.cur !== it) { URL.revokeObjectURL(url); return; }
      const img = new Image(); img.src = url; await img.decode();
      if (this.cur !== it) { URL.revokeObjectURL(url); return; }
      this.origUrl = url;
      this.pic.src = url;
    } catch (e) { /* keep the preview */ }
  }

  setupGestures() {
    const pts = new Map();
    let start = null, swipe = null;
    this.stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = this.stage.getBoundingClientRect();
      this.zoomBy(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    this.stage.addEventListener('dblclick', (e) => {
      const r = this.stage.getBoundingClientRect();
      if (this.zoomed()) this.fit(); else this.zoomBy(2.5, e.clientX - r.left, e.clientY - r.top);
    });
    this.stage.addEventListener('pointerdown', (e) => {
      this.stage.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 1) { start = { x: e.clientX, y: e.clientY, zx: this.z.x, zy: this.z.y, t: Date.now() }; swipe = !this.zoomed(); }
      if (pts.size === 2) { const [a, b] = [...pts.values()]; start = { dist: Math.hypot(a.x - b.x, a.y - b.y), s: this.z.s }; swipe = false; }
    });
    this.stage.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2 && start && start.dist) {
        const [a, b] = [...pts.values()];
        const r = this.stage.getBoundingClientRect();
        const f = (Math.hypot(a.x - b.x, a.y - b.y) / start.dist) * start.s / this.z.s;
        this.zoomBy(f, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
      } else if (pts.size === 1 && start && this.zoomed()) {
        this.z.x = start.zx + (e.clientX - start.x); this.z.y = start.zy + (e.clientY - start.y); this.applyZoom();
      } else if (pts.size === 1 && swipe && start) {
        this.pic.style.translate = `${e.clientX - start.x}px 0`;
      }
    });
    const end = (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (swipe && start && start.x != null && pts.size === 0) {
        const dx = e.clientX - start.x, dt = Date.now() - start.t;
        this.pic.style.translate = '';
        if (Math.abs(dx) > 60 || (Math.abs(dx) > 25 && dt < 250)) this.go(dx < 0 ? 1 : -1);
      }
      if (!pts.size) { start = null; swipe = null; }
    };
    this.stage.addEventListener('pointerup', end);
    this.stage.addEventListener('pointercancel', end);
  }

  // --- actions ----------------------------------------------------------------------------------------------------------
  async rotate(deg) {
    const it = this.cur;
    if (!it) return;
    if (await pushOp(it.id, { t: 'rotate', deg })) {
      const cur = parseFloat(this.pic.style.rotate || '0') || 0;
      this.pic.style.rotate = (cur + deg) + 'deg';   // instant feedback; the real preview replaces it
    }
  }

  async trash() {
    const it = this.cur;
    if (!it) return;
    const src = sourceById(it.src);
    if (src && src.readOnly) { toast('This folder was opened read-only.', { kind: 'warn' }); return; }
    await this.actions.trash([it.id]);
    this.list = this.list.filter((x) => x.id !== it.id);
    if (!this.list.length) { this.close(); return; }
    this.index = Math.min(this.index, this.list.length - 1);
    this.show(this.index);
  }

  toggleInfo(force) {
    const open = force != null ? force : !this.side.classList.contains('open');
    this.side.classList.toggle('open', open);
    settings.set('infoOpen', open);
    if (open) this.mountInfo(); else if (this.info) { this.info.destroy(); this.info = null; replaceKids(this.side, ); }
  }
  mountInfo() {
    if (!this.cur) return;
    this.info = infoPanel(this.cur.id, { onBulk: () => this.actions.bulkMeta([this.cur.id]), onRename: (id) => this.actions.rename(id) });
    replaceKids(this.side, h('div.v-side-head', h('h2', 'Info'), ibtn('close', 'Close info', () => this.toggleInfo(false))), this.info);
  }

  async playMotion() {
    const it = this.cur;
    if (!it || it.motion !== 1) return;
    try {
      const src = sourceById(it.src);
      const { readMeta } = await import('../formats/metadata.js');
      const reader = await src.reader(it.path);
      const m = await readMeta(reader, it.name);
      if (!m.motion || !m.motion.supported) throw new Error('video not found');
      const bytes = await reader.read(m.motion.start, m.motion.start + m.motion.length);
      if (this.motionUrl) URL.revokeObjectURL(this.motionUrl);
      this.motionUrl = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
      if (this.cur !== it) return;
      if (this.motionVideo) this.motionVideo.remove();
      this.motionVideo = h('video.pic.motion', { src: this.motionUrl, autoplay: true, loop: true, muted: true, playsInline: true, on: { click: () => { this.motionVideo.remove(); this.motionVideo = null; } } });
      this.stage.appendChild(this.motionVideo);
    } catch (e) { toast('Can\'t play the motion part: ' + e.message, { kind: 'warn' }); }
  }

  /** The part of the picture currently on screen, as a crop rectangle (0..1). */
  visibleRect() {
    const st = this.stage.getBoundingClientRect(), p = this.pic.getBoundingClientRect();
    const x0 = clamp((st.left - p.left) / p.width, 0, 1), y0 = clamp((st.top - p.top) / p.height, 0, 1);
    const x1 = clamp((st.right - p.left) / p.width, 0, 1), y1 = clamp((st.bottom - p.top) / p.height, 0, 1);
    return { x: x0, y: y0, w: Math.max(0.01, x1 - x0), h: Math.max(0.01, y1 - y0) };
  }

  more(anchor) {
    const it = this.cur;
    if (!it) return;
    const blocked = editBlocker(it);
    menu(anchor, [
      this.zoomed() ? { label: 'Save this view as a copy', icon: 'copy', disabled: !!blocked, onClick: async () => {
        const rect = this.visibleRect();
        try { toast('Saving the zoomed view…'); await saveAsCopy(it.id, [{ t: 'crop', rect }], ' (zoomed)'); toast('Saved the zoomed view as a copy next to the original.'); }
        catch (e) { toast('Could not save: ' + e.message, { kind: 'warn' }); }
      } } : null,
      this.zoomed() ? { label: 'Crop the photo to this view', icon: 'crop', disabled: !!blocked, onClick: async () => { await pushOp(it.id, { t: 'crop', rect: this.visibleRect() }); this.fit(); } } : null,
      { label: 'Save a copy', icon: 'copy', disabled: !!blocked, onClick: async () => { try { await saveAsCopy(it.id, [], ' (copy)'); toast('Saved a copy next to the original.'); } catch (e) { toast(e.message, { kind: 'warn' }); } } },
      { label: 'Download', icon: 'download', onClick: () => this.actions.download([it.id]) },
      '-',
      { label: 'Rename…', icon: 'pencil', disabled: !!blocked, onClick: () => this.actions.rename(it.id) },
      { label: 'Move or copy to…', icon: 'move', onClick: () => this.actions.moveCopy([it.id]) },
      { label: 'Add to collection…', icon: 'album', onClick: () => this.actions.addToCollection([it.id]) },
      { label: 'Convert to HEIC', icon: 'shrink', disabled: !!blocked || it.fmt === 'heic' || it.motion, onClick: () => this.actions.convert([it.id]) },
      { label: 'Flip horizontally', icon: 'fliph', disabled: !!blocked, onClick: () => pushOp(it.id, { t: 'flip', axis: 'h' }) },
      { label: 'Flip vertically', icon: 'flipv', disabled: !!blocked, onClick: () => pushOp(it.id, { t: 'flip', axis: 'v' }) },
    ]);
  }
}

export { normalize };
