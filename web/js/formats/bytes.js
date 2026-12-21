// Small byte helpers shared by the format modules. Everything here works in the page, in workers and in Node (tests).

export const te = new TextEncoder();
export const td = new TextDecoder('utf-8', { fatal: false });
export const latin1 = new TextDecoder('latin1');

export function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function ascii(u8, start, len) {
  let s = '';
  const end = Math.min(u8.length, start + len);
  for (let i = start; i < end; i++) s += String.fromCharCode(u8[i]);
  return s;
}

export function asciiBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export const u16be = (u8, o) => (u8[o] << 8) | u8[o + 1];
export const u32be = (u8, o) => ((u8[o] << 24) >>> 0) + ((u8[o + 1] << 16) | (u8[o + 2] << 8) | u8[o + 3]);
export const u16le = (u8, o) => u8[o] | (u8[o + 1] << 8);
export const u32le = (u8, o) => (u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16)) + ((u8[o + 3] << 24) >>> 0);

export function w16be(u8, o, v) { u8[o] = (v >>> 8) & 0xff; u8[o + 1] = v & 0xff; }
export function w32be(u8, o, v) { u8[o] = (v >>> 24) & 0xff; u8[o + 1] = (v >>> 16) & 0xff; u8[o + 2] = (v >>> 8) & 0xff; u8[o + 3] = v & 0xff; }
export function w32le(u8, o, v) { u8[o] = v & 0xff; u8[o + 1] = (v >>> 8) & 0xff; u8[o + 2] = (v >>> 16) & 0xff; u8[o + 3] = (v >>> 24) & 0xff; }

/** Index of needle (Uint8Array or string) in hay, starting at from; -1 if absent. */
export function indexOf(hay, needle, from = 0, to = hay.length) {
  const n = typeof needle === 'string' ? asciiBytes(needle) : needle;
  const last = Math.min(to, hay.length) - n.length;
  outer: for (let i = Math.max(0, from); i <= last; i++) {
    for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer;
    return i;
  }
  return -1;
}

/** Last index of needle in hay at or before `from`. */
export function lastIndexOf(hay, needle, from = hay.length) {
  const n = typeof needle === 'string' ? asciiBytes(needle) : needle;
  outer: for (let i = Math.min(from, hay.length - n.length); i >= 0; i--) {
    for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer;
    return i;
  }
  return -1;
}

export function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

let CRC_TABLE = null;
export function crc32(u8, start = 0, end = u8.length) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A reader over a Blob/File (browser) or Uint8Array (tests): readRange(start, end) -> Promise<Uint8Array>. */
export function rangeReader(src) {
  if (src instanceof Uint8Array) {
    return { size: src.length, read: async (s, e) => src.subarray(Math.max(0, s), Math.min(src.length, e)) };
  }
  return {
    size: src.size,
    read: async (s, e) => new Uint8Array(await src.slice(Math.max(0, s), Math.min(src.size, e)).arrayBuffer()),
  };
}
