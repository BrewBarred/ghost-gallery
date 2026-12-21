// WebP (RIFF) chunks: VP8X flags, EXIF and "XMP " chunks.
import { ascii, asciiBytes, concat, u32le, w32le, td, te } from './bytes.js';

export const isWebp = (u8) => u8.length > 12 && ascii(u8, 0, 4) === 'RIFF' && ascii(u8, 8, 4) === 'WEBP';

export function chunks(u8) {
  const out = [];
  let p = 12;
  const end = Math.min(u8.length, 8 + u32le(u8, 4));
  while (p + 8 <= end) {
    const type = ascii(u8, p, 4);
    const len = u32le(u8, p + 4);
    out.push({ type, offset: p, length: 8 + len + (len & 1), dataOffset: p + 8, dataLength: len });
    p += 8 + len + (len & 1);
  }
  return out;
}

export function dims(u8) {
  for (const c of chunks(u8)) {
    const d = c.dataOffset;
    if (c.type === 'VP8X') return { width: 1 + (u8[d + 4] | (u8[d + 5] << 8) | (u8[d + 6] << 16)), height: 1 + (u8[d + 7] | (u8[d + 8] << 8) | (u8[d + 9] << 16)) };
    if (c.type === 'VP8 ') return { width: (u8[d + 6] | (u8[d + 7] << 8)) & 0x3fff, height: (u8[d + 8] | (u8[d + 9] << 8)) & 0x3fff };
    if (c.type === 'VP8L') {
      const b = u8[d + 1] | (u8[d + 2] << 8) | (u8[d + 3] << 16) | (u8[d + 4] << 24);
      return { width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
    }
  }
  return { width: 0, height: 0 };
}

export function readWebpMeta(u8) {
  const res = { exif: null, xmp: null };
  for (const c of chunks(u8)) {
    const d = u8.subarray(c.dataOffset, c.dataOffset + c.dataLength);
    if (c.type === 'EXIF') res.exif = ascii(d, 0, 6) === 'Exif\0\0' ? d.subarray(6) : d;
    if (c.type === 'XMP ') res.xmp = td.decode(d);
  }
  return res;
}

function chunk(type, data) {
  const head = new Uint8Array(8);
  head.set(asciiBytes(type)); w32le(head, 4, data.length);
  return data.length & 1 ? concat([head, data, new Uint8Array(1)]) : concat([head, data]);
}

/** opts: { exif?: Uint8Array|null, xmp?: string|null } (undefined = keep, null = remove). */
export function rewriteWebp(u8, opts) {
  const list = chunks(u8);
  const { width, height } = dims(u8);
  let vp8x = list.find((c) => c.type === 'VP8X');
  const keepExif = opts.exif === undefined ? list.find((c) => c.type === 'EXIF') : null;
  const keepXmp = opts.xmp === undefined ? list.find((c) => c.type === 'XMP ') : null;
  const hasExif = !!(opts.exif || keepExif), hasXmp = !!(opts.xmp || keepXmp);
  const parts = [];
  let flags = vp8x ? u8[vp8x.dataOffset] : 0;
  flags = (flags & ~0x0c) | (hasExif ? 0x08 : 0) | (hasXmp ? 0x04 : 0);
  if (vp8x || hasExif || hasXmp) {
    const d = new Uint8Array(10);
    if (vp8x) d.set(u8.subarray(vp8x.dataOffset, vp8x.dataOffset + 10));
    else { const w = width - 1, h = height - 1; d[4] = w & 0xff; d[5] = (w >> 8) & 0xff; d[6] = (w >> 16) & 0xff; d[7] = h & 0xff; d[8] = (h >> 8) & 0xff; d[9] = (h >> 16) & 0xff; }
    d[0] = flags;
    parts.push(chunk('VP8X', d));
  }
  for (const c of list) {
    if (c.type === 'VP8X' || c.type === 'EXIF' || c.type === 'XMP ') continue;
    parts.push(u8.subarray(c.offset, c.offset + c.length));
  }
  // EXIF and XMP go at the end (the spec's order: ... image data, EXIF, XMP)
  if (opts.exif) parts.push(chunk('EXIF', opts.exif));
  else if (keepExif) parts.push(u8.subarray(keepExif.offset, keepExif.offset + keepExif.length));
  if (opts.xmp) parts.push(chunk('XMP ', te.encode(opts.xmp)));
  else if (keepXmp) parts.push(u8.subarray(keepXmp.offset, keepXmp.offset + keepXmp.length));
  const body = concat(parts);
  const head = new Uint8Array(12);
  head.set(asciiBytes('RIFF')); w32le(head, 4, body.length + 4); head.set(asciiBytes('WEBP'), 8);
  return concat([head, body]);
}
