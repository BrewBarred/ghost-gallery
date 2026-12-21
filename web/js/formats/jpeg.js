// JPEG container handling: find segments, swap metadata segments, keep everything else byte-for-byte.
// Image data (the scans) and anything after the end-of-image marker (Samsung/Google motion-photo video, Samsung SEF data,
// MPF secondary images) are never touched by metadata edits. That is what makes metadata edits lossless and motion-photo safe.
import { ascii, concat, u16be, u32be, u16le, u32le, w16be, w32be, w32le, asciiBytes } from './bytes.js';

export const SIG = {
  EXIF: 'Exif\0\0',
  XMP: 'http://ns.adobe.com/xap/1.0/\0',
  XMP_EXT: 'http://ns.adobe.com/xmp/extension/\0',
  PHOTOSHOP: 'Photoshop 3.0\0',
  ICC: 'ICC_PROFILE\0',
  MPF: 'MPF\0',
  JFIF: 'JFIF\0',
};

export const isJpeg = (u8) => u8.length > 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff;

function kindOf(marker, u8, dataOffset, dataLength) {
  const starts = (sig) => dataLength >= sig.length && ascii(u8, dataOffset, sig.length) === sig;
  if (marker === 0xe1) { if (starts(SIG.EXIF)) return 'exif'; if (starts(SIG.XMP)) return 'xmp'; if (starts(SIG.XMP_EXT)) return 'xmpext'; return 'app1'; }
  if (marker === 0xe2) { if (starts(SIG.ICC)) return 'icc'; if (starts(SIG.MPF)) return 'mpf'; return 'app2'; }
  if (marker === 0xe0) return starts(SIG.JFIF) ? 'jfif' : 'app0';
  if (marker === 0xed) return starts(SIG.PHOTOSHOP) ? 'iptc' : 'app13';
  if (marker === 0xee) return 'adobe';
  if (marker === 0xfe) return 'com';
  if (marker === 0xda) return 'sos';
  if (marker >= 0xe0 && marker <= 0xef) return 'app';
  if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return 'sof';
  return 'other';
}

/**
 * Segments before the first scan (where all metadata lives). Needs only the head of the file.
 * Returns { segments: [{marker, kind, offset, length, dataOffset, dataLength}], sosOffset, width, height, complete }.
 * complete=false means the buffer ended before the first SOS (read more of the file and try again).
 */
export function parseHeader(u8) {
  if (!isJpeg(u8)) throw new Error('not a JPEG');
  const segments = [];
  let p = 2, width = 0, height = 0;
  while (p + 4 <= u8.length) {
    if (u8[p] !== 0xff) throw new Error('bad JPEG marker at ' + p);
    while (u8[p] === 0xff && u8[p + 1] === 0xff) p++;   // fill bytes
    const marker = u8[p + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { p += 2; continue; }
    if (marker === 0xd9) return { segments, sosOffset: -1, width, height, complete: true };
    if (p + 4 > u8.length) break;
    const len = u16be(u8, p + 2);
    const seg = { marker, offset: p, length: len + 2, dataOffset: p + 4, dataLength: len - 2 };
    if (p + 2 + len > u8.length && marker !== 0xda) return { segments, sosOffset: -1, width, height, complete: false };
    seg.kind = kindOf(marker, u8, seg.dataOffset, seg.dataLength);
    if (seg.kind === 'sof' && seg.dataLength >= 5) { height = u16be(u8, seg.dataOffset + 1); width = u16be(u8, seg.dataOffset + 3); }
    if (marker === 0xda) return { segments, sosOffset: p, width, height, complete: true };
    segments.push(seg);
    p += 2 + len;
  }
  return { segments, sosOffset: -1, width, height, complete: false };
}

/** Offset just after the EOI marker of the main image (the trailer starts there), scanning the entropy-coded data. */
export function findEoi(u8, sosOffset) {
  let p = sosOffset;
  while (p + 4 <= u8.length) {
    if (u8[p] !== 0xff) { p++; continue; }
    const m = u8[p + 1];
    if (m === 0xd9) return p + 2;
    if (m === 0x00 || m === 0xff || (m >= 0xd0 && m <= 0xd7)) { p += m === 0xff ? 1 : 2; continue; }
    // a real marker inside the image data (next scan, DHT, DRI...): skip its segment
    const len = u16be(u8, p + 2);
    p += 2 + len;
    if (m === 0xda) {   // and then this scan's entropy-coded data
      while (p + 1 < u8.length && !(u8[p] === 0xff && u8[p + 1] !== 0x00 && !(u8[p + 1] >= 0xd0 && u8[p + 1] <= 0xd7))) p++;
    }
  }
  return -1;
}

export function segmentBytes(marker, payload) {
  if (payload.length + 2 > 0xffff) throw new Error('metadata block too large for one JPEG segment (' + payload.length + ' bytes)');
  const out = new Uint8Array(payload.length + 4);
  out[0] = 0xff; out[1] = marker;
  w16be(out, 2, payload.length + 2);
  out.set(payload, 4);
  return out;
}

export const exifSegment = (tiff) => segmentBytes(0xe1, concat([asciiBytes(SIG.EXIF), tiff]));
export const xmpSegment = (xmlBytes) => segmentBytes(0xe1, concat([asciiBytes(SIG.XMP), xmlBytes]));

/** The TIFF block of the APP1 Exif segment, or null. */
export function exifTiff(u8, header = parseHeader(u8)) {
  const s = header.segments.find((x) => x.kind === 'exif');
  return s ? u8.subarray(s.dataOffset + 6, s.dataOffset + s.dataLength) : null;
}

export function xmpPacket(u8, header = parseHeader(u8)) {
  const s = header.segments.find((x) => x.kind === 'xmp');
  return s ? u8.subarray(s.dataOffset + SIG.XMP.length, s.dataOffset + s.dataLength) : null;
}

/**
 * Rebuild the file with a new list of header segments. `transform(list)` gets [{marker, kind, bytes}] for every segment
 * before the first scan and returns the list to write. Scans, EOI and the trailer are copied unchanged.
 * MPF (multi-picture) offsets are corrected if segments after the MPF block changed size.
 */
export function rewriteHeader(u8, transform) {
  const header = parseHeader(u8);
  if (header.sosOffset < 0) throw new Error('JPEG has no image data');
  const list = header.segments.map((s) => ({ marker: s.marker, kind: s.kind, bytes: u8.subarray(s.offset, s.offset + s.length) }));
  const out = transform(list.slice());
  // MPF: offsets of the extra images (after EOI) are relative to the MPF block's TIFF header, which sits inside the header area.
  const mpfIdx = out.findIndex((s) => s.kind === 'mpf');
  if (mpfIdx >= 0) {
    const origMpf = header.segments.find((s) => s.kind === 'mpf');
    if (origMpf) {
      const origAfter = header.sosOffset - (origMpf.offset + origMpf.length);
      let newAfter = 0;
      for (let i = mpfIdx + 1; i < out.length; i++) newAfter += out[i].bytes.length;
      const delta = newAfter - origAfter;
      if (delta !== 0) out[mpfIdx] = { ...out[mpfIdx], bytes: patchMpfOffsets(out[mpfIdx].bytes, delta) };
    }
  }
  return concat([new Uint8Array([0xff, 0xd8]), ...out.map((s) => s.bytes), u8.subarray(header.sosOffset)]);
}

/** Shift every non-zero MP entry offset in an APP2 MPF segment by delta bytes. */
export function patchMpfOffsets(segBytes, delta) {
  const seg = segBytes.slice();
  const t = 4 + 4;   // FFE2 + length, "MPF\0"
  const le = seg[t] === 0x49;
  const r16 = le ? u16le : u16be, r32 = le ? u32le : u32be;
  const w32 = le ? w32le : w32be;
  const ifd = t + r32(seg, t + 4);
  const n = r16(seg, ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (r16(seg, e) !== 0xb002) continue;   // MPEntry
    const count = r32(seg, e + 4);
    const off = t + r32(seg, e + 8);
    for (let k = 0; k + 16 <= count; k += 16) {
      const o = off + k + 8;
      const v = r32(seg, o);
      if (v !== 0) w32(seg, o, v + delta);
    }
  }
  return seg;
}
