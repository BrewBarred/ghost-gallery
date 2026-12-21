// Getting pictures on screen: reading metadata, making thumbnails and previews (cached on disk), video poster frames.
// One scheduler ("enricher") works through items: what is visible first, then the direction of scrolling, then everything else
// in idle time (if background thumbnails are on).
import { library } from './library.js';
import { sourceById } from './sources.js';
import { cache, UrlCache } from './cache.js';
import { codec } from './codec.js';
import { settings } from './settings.js';
import { readMeta } from '../formats/metadata.js';
import { normalize, visualKey } from '../edit/recipe.js';
import { shortHash, Emitter, sleep } from './util.js';

export const THUMB_SIDE = 360;
export const thumbUrls = new UrlCache(3000);
const HEIF = new Set(['heic', 'heif']);

export async function fileOf(item) {
  const src = sourceById(item.src);
  if (!src) throw new Error('its folder is no longer linked');
  return src.getFile(item.path);
}

function recipeNorm(item) {
  const r = library.recipe(item.id);
  if (!r || !r.ops.length || r.state === 'applied') return null;
  const n = normalize(r.ops.slice(0, r.cursor));
  return n.turned || n.pixel ? n : null;
}

const fpOf = (item) => `${item.size}:${item.mtime}`;
async function cacheKey(item, kind, extra = '') {
  const norm = recipeNorm(item);
  return shortHash(`${kind}|${item.id}|${fpOf(item)}|${visualKey(norm)}|${extra}`);
}

/** Read metadata into the item (date taken, size, GPS flag, camera, motion photo). */
export async function enrichMeta(item, file) {
  let f = file;
  if (!f) { const src = sourceById(item.src); if (!src) throw new Error('its folder is no longer linked'); f = await src.reader(item.path); }
  const m = await readMeta(f, item.name);
  const fields = {
    meta: m.error && !m.width ? 2 : 1, fmt: m.fmt, taken: m.taken || null, w: m.width || item.w || 0, h: m.height || item.h || 0,
    orient: m.orientation || 1, gps: !!m.gps, cam: [m.make, m.model].filter(Boolean).join(' ') || null,
    motion: m.motion ? (m.motion.supported ? 1 : 2) : 0, rating: m.rating, sef: m.sef && m.sef.length ? m.sef.length : 0,
    tz: m.tzOffset == null ? null : m.tzOffset,
  };
  if (m.keywords && m.keywords.length) fields.keywords = m.keywords;
  if (f.lastModified && (f.size !== item.size || f.lastModified !== item.mtime)) { fields.size = f.size; fields.mtime = f.lastModified; }
  await library.patch(item.id, fields, { silent: true });
  return m;
}

/** Poster frame of a video (main thread: workers can't play video). */
async function videoThumb(file) {
  const url = URL.createObjectURL(file);
  try {
    const v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.src = url; v.playsInline = true;
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('this video format can\'t be played here')); setTimeout(() => rej(new Error('video took too long to load')), 15000); });
    v.currentTime = Math.min(1, (v.duration || 2) / 3);
    await new Promise((res) => { v.onseeked = res; setTimeout(res, 3000); });
    const s = Math.min(1, THUMB_SIDE / Math.max(v.videoWidth, v.videoHeight));
    const c = new OffscreenCanvas(Math.max(1, Math.round(v.videoWidth * s)), Math.max(1, Math.round(v.videoHeight * s)));
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    const blob = await c.convertToBlob({ type: 'image/webp', quality: 0.8 });
    const px = c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
    return { blob, w: v.videoWidth, h: v.videoHeight, duration: v.duration, color: '#' + [px[0], px[1], px[2]].map((x) => x.toString(16).padStart(2, '0')).join('') };
  } finally { URL.revokeObjectURL(url); }
}

/** Object URL of the item's thumbnail, making it if needed. prio: lower = sooner. */
export async function thumbUrl(item, prio = 50) {
  const key = await cacheKey(item, 't');
  const mem = thumbUrls.get(key);
  if (mem) return mem;
  let blob = await cache.get('t', key);
  if (!blob) {
    const file = await fileOf(item);
    if (item.meta === 0 && item.kind === 'image') await enrichMeta(item, file).catch(() => {});
    let res;
    if (item.kind === 'video') res = await videoThumb(file);
    else res = await codec.run('thumb', { blob: file, fmt: item.fmt || item.ext, maxSide: THUMB_SIDE, quality: 0.8, norm: recipeNorm(item), srcW: item.w || 0 }, prio, 't:' + item.id);
    blob = res.blob;
    await cache.put('t', key, blob);
    const fields = { thumb: 1, color: res.color };
    if (item.kind === 'video') Object.assign(fields, { w: res.w, h: res.h, duration: res.duration, meta: 1 });
    else if (!item.w && res.srcW) Object.assign(fields, { w: res.srcW, h: res.srcH });
    await library.patch(item.id, fields, { silent: true });
  }
  return thumbUrls.set(key, blob);
}

/** Screen-size preview Blob (edits applied). */
export async function previewBlob(item, maxSide, prio = 10) {
  if (item.kind === 'video') return null;
  const key = await cacheKey(item, 'p', maxSide);
  let blob = await cache.get('p', key);
  if (blob) return blob;
  const file = await fileOf(item);
  const norm = recipeNorm(item);
  const big = Math.max(item.w || 0, item.h || 0);
  if (!norm && !HEIF.has(item.fmt) && big && big <= maxSide * 1.15 && /^(jpeg|png|webp|gif)$/.test(item.fmt || '')) return file;   // small enough already
  const res = await codec.run('thumb', { blob: file, fmt: item.fmt || item.ext, maxSide, quality: 0.86, norm, srcW: item.w || 0 }, prio, 'p:' + item.id + ':' + maxSide);
  blob = res.blob;
  cache.put('p', key, blob).catch(() => {});
  return blob;
}

/** Full-resolution picture for zooming in / the editor: an ImageBitmap (HEIC decoded by the built-in codec). */
export async function originalBitmap(item, maxSide = 0, prio = 5) {
  const file = await fileOf(item);
  const fmt = item.fmt || item.ext;
  if (!HEIF.has(fmt) && !maxSide) return createImageBitmap(file, { imageOrientation: 'from-image' });
  const res = await codec.run('decode', { blob: file, fmt, maxSide }, prio);
  return res.bitmap;
}

export function invalidateThumb(item) {
  // URL cache entries are keyed by hash; drop all for this item lazily by bumping a counter in the item
  library.patch(item.id, { thumb: 0 }, { silent: true });
}

// --- the enricher: metadata + thumbnails, visible first ------------------------------------------------------------------
class Enricher extends Emitter {
  constructor() { super(); this.wanted = new Map(); this.running = 0; this.max = 4; this.idleCursor = null; this.paused = false; this.done = 0; this.failed = 0; }

  /** Mark items as wanted with a priority (0 = on screen now). */
  want(ids, prio) {
    for (const id of ids) {
      const cur = this.wanted.get(id);
      if (cur == null || prio < cur) this.wanted.set(id, prio);
    }
    this.pump();
  }
  unwant(ids) { for (const id of ids) this.wanted.delete(id); }

  /** Re-rank what is waiting after a scroll: on screen first, then nearby, everything else to the back. */
  retarget(visible, near) {
    const v = new Set(visible), n = new Map(near.map((id, i) => [id, 5 + i]));
    for (const [id] of this.wanted) this.wanted.set(id, v.has(id) ? 0 : n.has(id) ? n.get(id) : 900);
    codec.reprioritize((t) => {
      if (!t.key || !t.key.startsWith('t:')) return t.prio;
      const id = t.key.slice(2);
      return v.has(id) ? 0 : n.has(id) ? n.get(id) : Math.max(t.prio, 900);
    });
    this.want(visible, 0);
    this.want(near, 5);
  }

  pump() {
    if (this.paused) return;
    while (this.running < this.max) {
      const next = this.next();
      if (!next) break;
      const [id, prio] = next;
      this.running++;
      this.work(id, prio).finally(() => { this.running--; this.pump(); });
    }
    if (!this.running && !this.wanted.size) this.idle();
  }

  next() {
    let best = null;
    for (const e of this.wanted) if (!best || e[1] < best[1]) best = e;
    if (best) { this.wanted.delete(best[0]); return best; }
    return null;
  }

  async work(id, prio) {
    const item = library.get(id);
    if (!item) return;
    try {
      const url = await thumbUrl(item, prio);
      this.done++;
      this.emit('thumb', id, url);
    } catch (e) {
      if (e.cancelled) return;
      this.failed++;
      await library.patch(id, { thumb: 2, thumbError: e.message, meta: item.meta || 2 }, { silent: true });
      this.emit('thumb', id);
    }
  }

  /** Background filling: when nothing visible is waiting, slowly work through items without thumbnails. */
  async idle() {
    if (this.idling || !settings.get('backgroundThumbs')) return;
    this.idling = true;
    await sleep(800);
    this.idling = false;
    if (this.wanted.size || this.running || this.paused) return;
    const batch = [];
    for (const it of library.items.values()) {
      if (it.thumb === 0) { batch.push(it.id); if (batch.length >= 24) break; }
    }
    if (batch.length) this.want(batch, 1000);
  }

  remaining() { let n = 0; for (const it of library.items.values()) if (it.thumb === 0) n++; return n; }
}

export const enricher = new Enricher();
