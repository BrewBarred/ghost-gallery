// EXIF (TIFF structure) reader and an append-only editor.
//
// Why append-only: camera files carry maker notes and other blocks whose internal offsets point at absolute positions in the
// TIFF block. Rebuilding the block from scratch moves data and silently corrupts them. This editor never moves existing data:
// changed values are written in place when they fit, otherwise appended at the end; a directory (IFD) that needs a new entry is
// copied to the end and its pointer updated. Removing an entry shrinks its directory in place. Everything else stays where it was.

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };
export const TYPES = { BYTE: 1, ASCII: 2, SHORT: 3, LONG: 4, RATIONAL: 5, SBYTE: 6, UNDEFINED: 7, SSHORT: 8, SLONG: 9, SRATIONAL: 10, FLOAT: 11, DOUBLE: 12, IFD: 13 };

export const POINTER_TAGS = { exif: 0x8769, gps: 0x8825, interop: 0xa005 };
const PARENT = { exif: 'ifd0', gps: 'ifd0', interop: 'exif' };

export class Tiff {
  /** @param {Uint8Array} bytes  the TIFF block (starting at "II*\0" or "MM\0*") */
  constructor(bytes) {
    if (bytes.length < 8) throw new Error('EXIF block too short');
    this.buf = new Uint8Array(bytes);   // own copy; grows when data is appended
    this.len = bytes.length;
    const b0 = this.buf[0], b1 = this.buf[1];
    if (b0 === 0x49 && b1 === 0x49) this.le = true;
    else if (b0 === 0x4d && b1 === 0x4d) this.le = false;
    else throw new Error('not a TIFF/EXIF block');
    if (this.u16(2) !== 42) throw new Error('bad TIFF magic');
    this.parse();
  }

  // --- low-level access -------------------------------------------------------------------------------------------
  u16(o) { const b = this.buf; return this.le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]; }
  u32(o) { const b = this.buf; return this.le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + ((b[o + 3] << 24) >>> 0) : ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]); }
  w16(o, v) { const b = this.buf; if (this.le) { b[o] = v & 0xff; b[o + 1] = (v >> 8) & 0xff; } else { b[o] = (v >> 8) & 0xff; b[o + 1] = v & 0xff; } }
  w32(o, v) { const b = this.buf; v >>>= 0; if (this.le) { b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = v >>> 24; } else { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 0xff; b[o + 2] = (v >>> 8) & 0xff; b[o + 3] = v & 0xff; } }

  ensure(n) {
    if (n <= this.buf.length) return;
    const nb = new Uint8Array(Math.max(n, this.buf.length * 2));
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  /** Append bytes at the end (word-aligned), return their offset. */
  append(bytes) {
    let o = this.len + (this.len & 1);
    this.ensure(o + bytes.length);
    if (o > this.len) this.buf[this.len] = 0;
    this.buf.set(bytes, o);
    this.len = o + bytes.length;
    return o;
  }
  bytes() { return this.buf.slice(0, this.len); }

  // --- parsing -----------------------------------------------------------------------------------------------------
  readIfd(off) {
    if (!off || off + 2 > this.len) return null;
    const n = this.u16(off);
    if (n > 1000 || off + 2 + n * 12 + 4 > this.len) return null;
    const entries = [];
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      const tag = this.u16(e), type = this.u16(e + 2), count = this.u32(e + 4);
      const size = (TYPE_SIZE[type] || 1) * count;
      const valueAt = size <= 4 ? e + 8 : this.u32(e + 8);
      entries.push({ tag, type, count, size, valueAt, entryAt: e, bad: size > 4 && valueAt + size > this.len });
    }
    return { offset: off, entries, next: this.u32(off + 2 + n * 12) };
  }

  parse() {
    this.ifds = {};
    this.ifds.ifd0 = this.readIfd(this.u32(4));
    if (!this.ifds.ifd0) throw new Error('EXIF has no first directory');
    const sub = (name) => {
      const parent = this.ifds[PARENT[name]];
      const e = parent && parent.entries.find((x) => x.tag === POINTER_TAGS[name]);
      this.ifds[name] = e ? this.readIfd(this.u32(e.valueAt)) : null;
    };
    sub('exif'); sub('gps'); sub('interop');
    this.ifds.ifd1 = this.ifds.ifd0.next ? this.readIfd(this.ifds.ifd0.next) : null;
  }

  entry(ifd, tag) { const d = this.ifds[ifd]; return d ? d.entries.find((e) => e.tag === tag) || null : null; }

  /** Decoded value: string for ASCII, number for a single number, array otherwise; Uint8Array for UNDEFINED/BYTE blobs. */
  value(e) {
    if (!e || e.bad) return null;
    const { type, count, valueAt } = e;
    if (type === 2) {
      let s = '';
      for (let i = 0; i < count; i++) { const c = this.buf[valueAt + i]; if (c === 0) break; s += String.fromCharCode(c); }
      try { return decodeURIComponent(escape(s)); } catch (_) { return s; }   // UTF-8 if it is UTF-8, else Latin-1
    }
    if (type === 7 || type === 1 || type === 6) {
      const raw = this.buf.slice(valueAt, valueAt + count);
      if (type === 6) return count === 1 ? (raw[0] << 24) >> 24 : Array.from(raw, (v) => (v << 24) >> 24);
      return type === 1 && count <= 4 ? (count === 1 ? raw[0] : Array.from(raw)) : raw;
    }
    const out = [];
    for (let i = 0; i < Math.min(count, 4096); i++) {
      const o = valueAt + i * TYPE_SIZE[type];
      switch (type) {
        case 3: out.push(this.u16(o)); break;
        case 8: out.push((this.u16(o) << 16) >> 16); break;
        case 4: case 13: out.push(this.u32(o)); break;
        case 9: out.push(this.u32(o) | 0); break;
        case 5: out.push([this.u32(o), this.u32(o + 4)]); break;
        case 10: out.push([this.u32(o) | 0, this.u32(o + 4) | 0]); break;
        case 11: out.push(new DataView(this.buf.buffer, this.buf.byteOffset + o, 4).getFloat32(0, this.le)); break;
        case 12: out.push(new DataView(this.buf.buffer, this.buf.byteOffset + o, 8).getFloat64(0, this.le)); break;
        default: out.push(null);
      }
    }
    return out.length === 1 ? out[0] : out;
  }

  get(ifd, tag) { return this.value(this.entry(ifd, tag)); }

  // --- encoding values ---------------------------------------------------------------------------------------------
  encode(type, value) {
    if (type === 2) {
      const s = unescape(encodeURIComponent(String(value)));   // UTF-8 bytes as a binary string
      const out = new Uint8Array(s.length + 1);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
      return { bytes: out, count: out.length };
    }
    if (type === 7 || type === 1) {
      const arr = value instanceof Uint8Array ? value : Uint8Array.from(Array.isArray(value) ? value : [value]);
      return { bytes: arr, count: arr.length };
    }
    const vals = Array.isArray(value) && !(type === 5 || type === 10) ? value
      : (type === 5 || type === 10) ? (Array.isArray(value[0]) ? value : [value]) : [value];
    const size = TYPE_SIZE[type];
    const tmp = new Tiff.Writer(this.le, size * vals.length);
    vals.forEach((v, i) => {
      const o = i * size;
      switch (type) {
        case 3: case 8: tmp.w16(o, v & 0xffff); break;
        case 4: case 9: case 13: tmp.w32(o, v); break;
        case 5: case 10: tmp.w32(o, v[0]); tmp.w32(o + 4, v[1]); break;
        case 11: new DataView(tmp.buf.buffer).setFloat32(o, v, this.le); break;
        case 12: new DataView(tmp.buf.buffer).setFloat64(o, v, this.le); break;
        default: throw new Error('cannot write EXIF type ' + type);
      }
    });
    return { bytes: tmp.buf, count: vals.length };
  }

  // --- editing -----------------------------------------------------------------------------------------------------
  /** Set (or add) a tag. Creates the GPS / Exif / Interop directory if needed. */
  set(ifd, tag, type, value) {
    if (!this.ifds[ifd]) this.createIfd(ifd);
    const { bytes, count } = this.encode(type, value);
    const e = this.entry(ifd, tag);
    if (e) {
      let at;
      if (bytes.length <= 4) at = e.entryAt + 8;
      else if (!e.bad && e.size >= bytes.length && e.size > 4) at = e.valueAt;   // fits where the old value was
      else at = this.append(bytes);
      this.w16(e.entryAt + 2, type);
      this.w32(e.entryAt + 4, count);
      if (bytes.length <= 4) { this.buf.fill(0, e.entryAt + 8, e.entryAt + 12); this.buf.set(bytes, e.entryAt + 8); }
      else { if (at === e.valueAt) this.buf.fill(0, at, at + e.size); this.buf.set(bytes, at); this.w32(e.entryAt + 8, at); }
      this.parse();
      return;
    }
    // new entry: copy the directory to the end with room for it
    const d = this.ifds[ifd];
    const entries = d.entries.map((x) => ({ tag: x.tag, raw: this.buf.slice(x.entryAt, x.entryAt + 12) }));
    const raw = new Uint8Array(12);
    const w = new Tiff.Writer(this.le, 12, raw);
    w.w16(0, tag); w.w16(2, type); w.w32(4, count);
    if (bytes.length <= 4) raw.set(bytes, 8);
    else w.w32(8, this.append(bytes));
    entries.push({ tag, raw });
    entries.sort((a, b) => a.tag - b.tag);
    this.writeIfdAtEnd(ifd, entries, d.next);
  }

  writeIfdAtEnd(ifd, entries, next) {
    const block = new Uint8Array(2 + entries.length * 12 + 4);
    const w = new Tiff.Writer(this.le, block.length, block);
    w.w16(0, entries.length);
    entries.forEach((x, i) => block.set(x.raw, 2 + i * 12));
    w.w32(2 + entries.length * 12, next || 0);
    const off = this.append(block);
    this.pointTo(ifd, off);
    this.parse();
  }

  pointTo(ifd, off) {
    if (ifd === 'ifd0') { this.w32(4, off); return; }
    if (ifd === 'ifd1') { const d = this.ifds.ifd0; this.w32(d.offset + 2 + d.entries.length * 12, off); return; }
    const parent = PARENT[ifd];
    const pe = this.entry(parent, POINTER_TAGS[ifd]);
    if (pe) { this.w32(pe.entryAt + 8, off); this.w16(pe.entryAt + 2, 4); this.w32(pe.entryAt + 4, 1); return; }
    this.parse();
    this.set(parent, POINTER_TAGS[ifd], 4, off);
  }

  createIfd(ifd) {
    if (ifd === 'interop' && !this.ifds.exif) this.createIfd('exif');
    const block = new Uint8Array(6);   // zero entries, next = 0
    const off = this.append(block);
    this.pointTo(ifd, off);
    this.parse();
  }

  /** Remove a tag (directory shrinks in place). */
  remove(ifd, tag) {
    const d = this.ifds[ifd];
    if (!d) return false;
    const idx = d.entries.findIndex((x) => x.tag === tag);
    if (idx < 0) return false;
    const n = d.entries.length;
    const start = d.offset + 2;
    this.buf.copyWithin(start + idx * 12, start + (idx + 1) * 12, start + n * 12 + 4);   // entries after it + the next pointer
    this.buf.fill(0, start + (n - 1) * 12 + 4, start + n * 12 + 4);
    this.w16(d.offset, n - 1);
    this.parse();
    return true;
  }

  /** Drop a whole directory: GPS, Interop, Exif (its pointer goes), or IFD1 (the embedded thumbnail). */
  removeIfd(ifd) {
    if (ifd === 'ifd1') {
      const d = this.ifds.ifd0;
      this.w32(d.offset + 2 + d.entries.length * 12, 0);
      this.parse();
      return;
    }
    if (ifd === 'exif') this.removeIfd('interop');
    if (this.ifds[ifd]) this.remove(PARENT[ifd], POINTER_TAGS[ifd]);
  }

  /** The embedded JPEG thumbnail (IFD1), or null. */
  thumbnail() {
    const d = this.ifds.ifd1;
    if (!d) return null;
    const off = this.get('ifd1', 0x0201), len = this.get('ifd1', 0x0202);
    if (!off || !len || off + len > this.len) return null;
    return this.buf.slice(off, off + len);
  }

  /** All entries as {ifd, tag, type, count, value}. */
  *all() {
    for (const ifd of ['ifd0', 'exif', 'gps', 'interop', 'ifd1']) {
      const d = this.ifds[ifd];
      if (!d) continue;
      for (const e of d.entries) {
        if (ifd !== 'interop' && Object.values(POINTER_TAGS).includes(e.tag)) continue;
        yield { ifd, tag: e.tag, type: e.type, count: e.count, value: this.value(e) };
      }
    }
  }
}

Tiff.Writer = class {
  constructor(le, n, buf) { this.le = le; this.buf = buf || new Uint8Array(n); }
  w16(o, v) { const b = this.buf; if (this.le) { b[o] = v & 0xff; b[o + 1] = (v >> 8) & 0xff; } else { b[o] = (v >> 8) & 0xff; b[o + 1] = v & 0xff; } }
  w32(o, v) { const b = this.buf; v >>>= 0; if (this.le) { b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = v >>> 24; } else { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 0xff; b[o + 2] = (v >>> 8) & 0xff; b[o + 3] = v & 0xff; } }
};

/** A minimal new EXIF block (for files that have none): little-endian, empty IFD0. */
export function emptyTiff() {
  const b = new Uint8Array(8 + 6);
  b.set([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
  return b;
}

// --- helpers for common values -----------------------------------------------------------------------------------
export function rationalToNumber(r) { return Array.isArray(r) && r[1] ? r[0] / r[1] : Number(r) || 0; }

/** EXIF "YYYY:MM:DD HH:MM:SS" (+ optional offset "+12:00") -> ms since epoch. Without an offset, the time is read as local time. */
export function parseExifDate(s, offset) {
  if (typeof s !== 'string') return null;
  const m = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s.trim());
  if (!m || m[1] === '0000') return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  const off = typeof offset === 'string' && /^[+-]\d{2}:\d{2}$/.test(offset.trim()) ? offset.trim() : '';
  const t = Date.parse(iso + off);
  return Number.isFinite(t) ? t : null;
}

export function formatExifDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}:${p(d.getMonth() + 1)}:${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function gpsFromTiff(t) {
  if (!t.ifds.gps) return null;
  const lat = t.get('gps', 2), lon = t.get('gps', 4);
  if (!Array.isArray(lat) || !Array.isArray(lon) || lat.length !== 3 || lon.length !== 3) return null;
  const dms = (v) => rationalToNumber(v[0]) + rationalToNumber(v[1]) / 60 + rationalToNumber(v[2]) / 3600;
  let la = dms(lat), lo = dms(lon);
  if (String(t.get('gps', 1)).toUpperCase().startsWith('S')) la = -la;
  if (String(t.get('gps', 3)).toUpperCase().startsWith('W')) lo = -lo;
  if (!Number.isFinite(la) || !Number.isFinite(lo) || (la === 0 && lo === 0)) return null;
  const altR = t.get('gps', 6);
  let alt = altR != null ? rationalToNumber(altR) : null;
  if (alt != null && t.get('gps', 5) === 1) alt = -alt;
  return { lat: la, lon: lo, alt };
}

/** Degrees -> [[d,1],[m,1],[s*1000,1000]] */
export function toDms(deg) {
  const a = Math.abs(deg);
  const d = Math.floor(a);
  const mFloat = (a - d) * 60;
  const m = Math.floor(mFloat);
  const s = Math.round((mFloat - m) * 60 * 1000);
  return [[d, 1], [m, 1], [s, 1000]];
}

export function setGps(t, lat, lon) {
  t.set('gps', 0x0000, TYPES.BYTE, [2, 3, 0, 0]);
  t.set('gps', 0x0001, TYPES.ASCII, lat < 0 ? 'S' : 'N');
  t.set('gps', 0x0002, TYPES.RATIONAL, toDms(lat));
  t.set('gps', 0x0003, TYPES.ASCII, lon < 0 ? 'W' : 'E');
  t.set('gps', 0x0004, TYPES.RATIONAL, toDms(lon));
}
