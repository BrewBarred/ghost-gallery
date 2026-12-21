// PNG chunks: metadata lives in eXIf (EXIF), iTXt "XML:com.adobe.xmp" (XMP), tEXt/zTXt/iTXt (text), tIME (modified time).
import { ascii, asciiBytes, concat, crc32, u32be, w32be, td } from './bytes.js';

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const isPng = (u8) => u8.length > 8 && SIG.every((b, i) => u8[i] === b);

export function chunks(u8) {
  const out = [];
  let p = 8;
  while (p + 12 <= u8.length) {
    const len = u32be(u8, p);
    const type = ascii(u8, p + 4, 4);
    if (p + 12 + len > u8.length) break;
    out.push({ type, offset: p, length: len + 12, dataOffset: p + 8, dataLength: len });
    p += 12 + len;
    if (type === 'IEND') break;
  }
  return out;
}

export function chunkBytes(type, data) {
  const out = new Uint8Array(data.length + 12);
  w32be(out, 0, data.length);
  out.set(asciiBytes(type), 4);
  out.set(data, 8);
  w32be(out, 8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

export function dims(u8) {
  const c = chunks(u8).find((x) => x.type === 'IHDR');
  return c ? { width: u32be(u8, c.dataOffset), height: u32be(u8, c.dataOffset + 4) } : { width: 0, height: 0 };
}

export function readPngMeta(u8) {
  const res = { exif: null, xmp: null, text: [], time: null };
  for (const c of chunks(u8)) {
    const d = u8.subarray(c.dataOffset, c.dataOffset + c.dataLength);
    if (c.type === 'eXIf') res.exif = d;
    else if (c.type === 'tIME' && d.length >= 7) res.time = Date.UTC((d[0] << 8) | d[1], d[2] - 1, d[3], d[4], d[5], d[6]);
    else if (c.type === 'tEXt') { const z = d.indexOf(0); res.text.push({ key: ascii(d, 0, z), value: ascii(d, z + 1, d.length - z - 1), type: c.type }); }
    else if (c.type === 'iTXt') {
      const z = d.indexOf(0);
      const key = ascii(d, 0, z);
      const compressed = d[z + 1];
      let p = z + 3;
      p = d.indexOf(0, p) + 1;   // language tag
      p = d.indexOf(0, p) + 1;   // translated keyword
      if (!compressed) {
        const text = td.decode(d.subarray(p));
        if (key === 'XML:com.adobe.xmp') res.xmp = text; else res.text.push({ key, value: text, type: c.type });
      } else res.text.push({ key, value: '(compressed text)', type: c.type });
    } else if (c.type === 'zTXt') { const z = d.indexOf(0); res.text.push({ key: ascii(d, 0, z), value: '(compressed text)', type: c.type }); }
  }
  return res;
}

/**
 * Rewrite metadata chunks. opts: { exif?: Uint8Array|null, xmp?: string|null, dropText?: (key)=>boolean, dropTime?: boolean }
 * undefined = keep as is, null = remove. Image data chunks are copied unchanged.
 */
export function rewritePng(u8, opts) {
  const list = chunks(u8);
  const parts = [u8.subarray(0, 8)];
  let wroteMeta = false;
  const meta = () => {
    if (wroteMeta) return;
    wroteMeta = true;
    if (opts.exif) parts.push(chunkBytes('eXIf', opts.exif));
    if (opts.xmp) {
      const head = asciiBytes('XML:com.adobe.xmp\0\0\0\0\0');
      parts.push(chunkBytes('iTXt', concat([head, new TextEncoder().encode(opts.xmp)])));
    }
  };
  for (const c of list) {
    const d = u8.subarray(c.dataOffset, c.dataOffset + c.dataLength);
    const whole = u8.subarray(c.offset, c.offset + c.length);
    if (c.type === 'IDAT' || c.type === 'IEND') meta();
    if (c.type === 'eXIf' && opts.exif !== undefined) continue;
    if (c.type === 'iTXt' && opts.xmp !== undefined && ascii(d, 0, 17) === 'XML:com.adobe.xmp') continue;
    if (c.type === 'tIME' && opts.dropTime) continue;
    if ((c.type === 'tEXt' || c.type === 'zTXt' || c.type === 'iTXt') && opts.dropText) {
      const key = ascii(d, 0, Math.max(0, d.indexOf(0)));
      if (key !== 'XML:com.adobe.xmp' && opts.dropText(key)) continue;
    }
    parts.push(whole);
  }
  return concat(parts);
}
