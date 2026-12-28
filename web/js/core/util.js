// Small shared helpers for the page and workers.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

export function fmtBytes(n) {
  if (n == null || !Number.isFinite(n)) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n < 10 ? n.toFixed(1) : Math.round(n)) + ' ' + u[i];
}

export function fmtDate(ms, opts = { dateStyle: 'medium', timeStyle: 'short' }) {
  if (ms == null) return '';
  try { return new Intl.DateTimeFormat(undefined, opts).format(new Date(ms)); } catch (e) { return new Date(ms).toLocaleString(); }
}
/** When a photo was taken, in the time zone it was taken in (if the camera recorded it), like the camera's own clock showed. */
export function fmtTaken(item, opts = { dateStyle: 'medium', timeStyle: 'short' }) {
  if (!item || item.taken == null) return '';
  if (item.tz == null) return fmtDate(item.taken, opts);
  try { return new Intl.DateTimeFormat(undefined, { ...opts, timeZone: 'UTC' }).format(new Date(item.taken + item.tz * 60000)); } catch (e) { return fmtDate(item.taken, opts); }
}
export const fmtMonth = (ms) => fmtDate(ms, { year: 'numeric', month: 'long' });
export const fmtCount = (n) => Number(n || 0).toLocaleString();

export function debounce(fn, ms) {
  let t = null, args = [];
  const d = (...a) => { args = a; clearTimeout(t); t = setTimeout(() => { t = null; fn(...args); }, ms); };
  /** run a waiting call now (returns what fn returns), e.g. before signing out */
  d.flush = () => { if (t === null) return undefined; clearTimeout(t); t = null; return fn(...args); };
  return d;
}

/** Run at most once per ms (first call runs soon, the last call is never lost). */
export function throttle(fn, ms) {
  let t = null, last = 0, pending = false;
  return (...a) => {
    pending = true;
    if (t) return;
    const wait = Math.max(0, ms - (Date.now() - last));
    t = setTimeout(() => { t = null; if (pending) { pending = false; last = Date.now(); fn(...a); } }, wait);
  };
}

export function throttleRaf(fn) {
  let queued = false, args;
  return (...a) => { args = a; if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; fn(...args); }); } };
}

/** Tiny event emitter. */
export class Emitter {
  constructor() { this.h = new Map(); }
  on(ev, fn) { if (!this.h.has(ev)) this.h.set(ev, new Set()); this.h.get(ev).add(fn); return () => this.off(ev, fn); }
  off(ev, fn) { const s = this.h.get(ev); if (s) s.delete(fn); }
  emit(ev, ...a) { const s = this.h.get(ev); if (s) for (const fn of [...s]) { try { fn(...a); } catch (e) { console.error(e); } } }
}

/** SHA-256 hex of bytes (Uint8Array/ArrayBuffer). */
export async function sha256(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A short stable hash of a string (for cache file names). */
export async function shortHash(str) {
  return (await sha256(new TextEncoder().encode(str))).slice(0, 24);
}

/** Hash of a file's content (all of it up to 64 MB, else first+last 16 MB + size) for verifying copies. */
export async function fileHash(blob) {
  const LIMIT = 64 * 1024 * 1024, PART = 16 * 1024 * 1024;
  if (blob.size <= LIMIT) return sha256(await blob.arrayBuffer());
  const a = new Uint8Array(await blob.slice(0, PART).arrayBuffer());
  const b = new Uint8Array(await blob.slice(blob.size - PART).arrayBuffer());
  const size = new TextEncoder().encode(':' + blob.size);
  const all = new Uint8Array(a.length + b.length + size.length);
  all.set(a); all.set(b, a.length); all.set(size, a.length + b.length);
  return sha256(all);
}

export const fingerprint = (file) => `${file.size}:${Math.round(file.lastModified)}`;

export function splitPath(p) { const i = p.lastIndexOf('/'); return i < 0 ? ['', p] : [p.slice(0, i), p.slice(i + 1)]; }
export const joinPath = (...parts) => parts.filter((x) => x !== '' && x != null).join('/');

/** "name (2).jpg" style de-duplication */
export function variantName(name, n) {
  const i = name.lastIndexOf('.');
  return i <= 0 ? `${name} (${n})` : `${name.slice(0, i)} (${n})${name.slice(i)}`;
}
export function withExt(name, ext) { const i = name.lastIndexOf('.'); return (i <= 0 ? name : name.slice(0, i)) + '.' + ext; }

/** Simple priority queue by numeric priority (lower = sooner), with removal by key. */
export class PQueue {
  constructor() { this.map = new Map(); }
  push(key, prio, value) { const e = this.map.get(key); if (!e || prio < e.prio) this.map.set(key, { prio, value }); }
  pop() {
    let bestK = null, best = null;
    for (const [k, e] of this.map) if (!best || e.prio < best.prio) { best = e; bestK = k; }
    if (bestK !== null) this.map.delete(bestK);
    return best ? [bestK, best.value] : null;
  }
  delete(key) { this.map.delete(key); }
  get size() { return this.map.size; }
  clear() { this.map.clear(); }
  reprioritize(fn) { for (const [k, e] of this.map) e.prio = fn(k, e.prio, e.value); }
}

export function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
