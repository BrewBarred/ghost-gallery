// HEIF/HEIC (ISO base media file format) reading and rewriting.
// Reading: items, properties, primary image size/rotation, Exif and XMP items.
// Rewriting: rebuild the file with some items dropped (e.g. an unneeded alpha plane) and a new Exif item added, every item's
// data copied unchanged into one mdat. Files with anything we don't understand at the top level (image sequences, Samsung's
// motion-photo 'mpvd' box) are refused, so nothing can be silently lost.
import { ascii, asciiBytes, concat, u16be, u32be, w16be, w32be } from './bytes.js';

const u64be = (u8, o) => u32be(u8, o) * 4294967296 + u32be(u8, o + 4);

export function isHeif(u8) {
  if (u8.length < 12 || ascii(u8, 4, 4) !== 'ftyp') return false;
  const size = Math.min(u32be(u8, 0), u8.length);
  for (let p = 8; p + 4 <= size; p += 4) {
    if (p === 12) continue;   // minor version
    if (/^(heic|heix|heim|heis|hevc|hevx|mif1|msf1|avif|avis|mif2)$/.test(ascii(u8, p, 4))) return true;
  }
  return false;
}

export function readBoxes(u8, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = u32be(u8, p);
    const type = ascii(u8, p + 4, 4);
    let hdr = 8;
    if (size === 1) { if (p + 16 > end) break; size = u64be(u8, p + 8); hdr = 16; }
    else if (size === 0) size = end - p;
    if (size < hdr) break;
    out.push({ type, offset: p, size, start: p + hdr, end: Math.min(p + size, end), truncated: p + size > end });
    p += size;
  }
  return out;
}

/** Top-level boxes using only a reader (no need to load the file): [{type, offset, size}] */
export async function topLevel(reader) {
  const out = [];
  let p = 0;
  while (p + 8 <= reader.size && out.length < 64) {
    const h = await reader.read(p, p + 16);
    let size = u32be(h, 0);
    const type = ascii(h, 4, 4);
    if (size === 1) size = u64be(h, 8); else if (size === 0) size = reader.size - p;
    if (size < 8) break;
    out.push({ type, offset: p, size });
    p += size;
  }
  return out;
}

function parseMeta(u8, box) {
  const meta = { boxes: [], items: new Map(), pitm: 0, refs: [], ipco: [], ipma: new Map(), idat: null, ilocVersion: 0 };
  meta.boxes = readBoxes(u8, box.start + 4, box.end);   // meta is a FullBox
  for (const b of meta.boxes) {
    const v = u8[b.start];
    const body = b.start + 4;
    if (b.type === 'pitm') meta.pitm = v === 0 ? u16be(u8, body) : u32be(u8, body);
    else if (b.type === 'idat') meta.idat = { start: b.start, end: b.end };
    else if (b.type === 'iinf') {
      const n = v === 0 ? u16be(u8, body) : u32be(u8, body);
      for (const e of readBoxes(u8, body + (v === 0 ? 2 : 4), b.end).slice(0, n)) {
        if (e.type !== 'infe') continue;
        const ev = u8[e.start];
        if (ev < 2) continue;
        let q = e.start + 4;
        const id = ev === 2 ? u16be(u8, q) : u32be(u8, q); q += ev === 2 ? 2 : 4;
        q += 2;   // protection index
        const type = ascii(u8, q, 4); q += 4;
        let z = u8.indexOf(0, q); if (z < 0 || z > e.end) z = e.end;
        const name = ascii(u8, q, z - q);
        let contentType = '';
        if (type === 'mime') { const s = z + 1; let z2 = u8.indexOf(0, s); if (z2 < 0 || z2 > e.end) z2 = e.end; contentType = ascii(u8, s, z2 - s); }
        const hidden = (u8[e.start + 3] & 1) === 1;
        const it = meta.items.get(id) || { id, extents: [], method: 0 };
        Object.assign(it, { type, name, contentType, hidden, infe: u8.subarray(e.offset, e.offset + e.size) });
        meta.items.set(id, it);
      }
    } else if (b.type === 'iloc') {
      meta.ilocVersion = v;
      const s1 = u8[body], s2 = u8[body + 1];
      const offSize = s1 >> 4, lenSize = s1 & 15, baseSize = s2 >> 4, idxSize = v >= 1 ? s2 & 15 : 0;
      let q = body + 2;
      const rd = (n) => { let x = 0; for (let i = 0; i < n; i++) x = x * 256 + u8[q + i]; q += n; return x; };
      const count = v < 2 ? rd(2) : rd(4);
      for (let i = 0; i < count; i++) {
        const id = v < 2 ? rd(2) : rd(4);
        const method = v >= 1 ? rd(2) & 15 : 0;
        rd(2);   // data reference index
        const base = rd(baseSize);
        const ec = rd(2);
        const extents = [];
        for (let k = 0; k < ec; k++) { if (idxSize) rd(idxSize); const off = rd(offSize), len = rd(lenSize); extents.push({ offset: base + off, length: len }); }
        const it = meta.items.get(id) || { id, type: '', name: '', contentType: '' };
        it.extents = extents; it.method = method;
        meta.items.set(id, it);
      }
    } else if (b.type === 'iref') {
      for (const r of readBoxes(u8, body, b.end)) {
        let q = r.start;
        const from = v === 0 ? u16be(u8, q) : u32be(u8, q); q += v === 0 ? 2 : 4;
        const n = u16be(u8, q); q += 2;
        const to = [];
        for (let k = 0; k < n; k++) { to.push(v === 0 ? u16be(u8, q) : u32be(u8, q)); q += v === 0 ? 2 : 4; }
        meta.refs.push({ type: r.type, from, to });
      }
    } else if (b.type === 'iprp') {
      for (const c of readBoxes(u8, b.start, b.end)) {
        if (c.type === 'ipco') meta.ipco = readBoxes(u8, c.start, c.end).map((x) => ({ type: x.type, bytes: u8.subarray(x.offset, x.offset + x.size), start: x.start, end: x.end }));
        if (c.type === 'ipma') {
          const iv = u8[c.start], flags = u8[c.start + 3];
          let q = c.start + 4;
          const n = u32be(u8, q); q += 4;
          for (let k = 0; k < n; k++) {
            const id = iv < 1 ? u16be(u8, q) : u32be(u8, q); q += iv < 1 ? 2 : 4;
            const ac = u8[q++];
            const props = [];
            for (let a = 0; a < ac; a++) {
              if (flags & 1) { const x = u16be(u8, q); q += 2; props.push({ essential: !!(x & 0x8000), index: x & 0x7fff }); }
              else { const x = u8[q++]; props.push({ essential: !!(x & 0x80), index: x & 0x7f }); }
            }
            meta.ipma.set(id, props);
          }
        }
      }
    }
  }
  return meta;
}

function propsOf(meta, id) {
  return (meta.ipma.get(id) || []).map((a) => ({ ...a, box: meta.ipco[a.index - 1] })).filter((x) => x.box);
}

function describe(u8, meta) {
  const primary = meta.items.get(meta.pitm);
  const info = { primaryId: meta.pitm, primaryType: primary ? primary.type : '', width: 0, height: 0, rotation: 0, mirror: null, exifId: 0, xmpId: 0, alphaIds: [], thumbIds: [] };
  for (const p of propsOf(meta, meta.pitm)) {
    const b = p.box;
    if (b.type === 'ispe') { info.width = u32be(u8, b.start + 4); info.height = u32be(u8, b.start + 8); }
    if (b.type === 'irot') info.rotation = (u8[b.start] & 3) * 90;   // anti-clockwise
    if (b.type === 'imir') info.mirror = u8[b.start] & 1 ? 'horizontal' : 'vertical';
  }
  for (const r of meta.refs) {
    if (!r.to.includes(meta.pitm)) continue;
    const it = meta.items.get(r.from);
    if (!it) continue;
    if (r.type === 'cdsc' && it.type === 'Exif') info.exifId = it.id;
    if (r.type === 'cdsc' && it.type === 'mime' && /xmp|rdf/.test(it.contentType)) info.xmpId = it.id;
    if (r.type === 'auxl') {
      const aux = propsOf(meta, it.id).find((p) => p.box.type === 'auxC');
      const urn = aux ? ascii(u8, aux.box.start + 4, aux.box.end - aux.box.start - 4) : '';
      if (urn.includes('auxid:1') || urn.includes(':alpha')) info.alphaIds.push(it.id);
    }
    if (r.type === 'thmb') info.thumbIds.push(it.id);
  }
  if (!info.exifId) for (const it of meta.items.values()) if (it.type === 'Exif') { info.exifId = it.id; break; }
  if (info.rotation === 90 || info.rotation === 270) info.displayWidth = info.height, info.displayHeight = info.width;
  else info.displayWidth = info.width, info.displayHeight = info.height;
  return info;
}

/** Read an item's bytes from the whole file. */
export function itemData(u8, meta, id) {
  const it = meta.items.get(id);
  if (!it) return null;
  const parts = it.extents.map((e) => {
    if (it.method === 1) return u8.subarray(meta.idat.start + e.offset, meta.idat.start + e.offset + e.length);
    if (it.method !== 0) throw new Error('unsupported HEIF item construction');
    return u8.subarray(e.offset, e.offset + (e.length || (u8.length - e.offset)));
  });
  return parts.length === 1 ? parts[0] : concat(parts);
}

/** Exif item payload -> the TIFF block inside it. */
export function exifFromItem(data) {
  if (!data || data.length < 8) return null;
  let off = 4 + u32be(data, 0);
  if (off >= data.length) return null;
  if (ascii(data, off, 6) === 'Exif\0\0') off += 6;
  if (!(data[off] === 0x49 && data[off + 1] === 0x49) && !(data[off] === 0x4d && data[off + 1] === 0x4d)) {
    // some writers omit the offset field
    const i = ascii(data, 0, 16).indexOf('MM\0*') >= 0 ? ascii(data, 0, 16).indexOf('MM\0*') : ascii(data, 0, 16).indexOf('II*\0');
    if (i < 0) return null;
    off = i;
  }
  return data.subarray(off);
}

/** Metadata from a HEIF file using a range reader (reads only the meta box and the Exif/XMP items). */
export async function readHeif(reader) {
  const top = await topLevel(reader);
  const metaBox = top.find((b) => b.type === 'meta');
  if (!metaBox) throw new Error('HEIF without meta box');
  const head = await reader.read(0, metaBox.offset + metaBox.size);
  const box = readBoxes(head, metaBox.offset, metaBox.offset + metaBox.size)[0];
  const meta = parseMeta(head, box);
  const info = describe(head, meta);
  const readItem = async (id) => {
    const it = meta.items.get(id);
    if (!it) return null;
    if (it.method === 1) return itemData(head, meta, id);
    const parts = [];
    for (const e of it.extents) parts.push(await reader.read(e.offset, e.offset + e.length));
    return concat(parts);
  };
  info.exif = info.exifId ? exifFromItem(await readItem(info.exifId)) : null;
  info.xmp = info.xmpId ? new TextDecoder().decode(await readItem(info.xmpId)) : null;
  info.topLevel = top.map((b) => b.type);
  info.motion = top.some((b) => b.type === 'mpvd' || b.type === 'moov');   // Samsung motion photo / image sequence
  info.items = meta.items.size;
  return info;
}

// --- writing --------------------------------------------------------------------------------------------------------
function box(type, ...parts) {
  const body = concat(parts);
  const h = new Uint8Array(8);
  w32be(h, 0, body.length + 8); h.set(asciiBytes(type), 4);
  return concat([h, body]);
}
const fullHead = (v, flags = 0) => new Uint8Array([v, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]);
const be16 = (v) => { const b = new Uint8Array(2); w16be(b, 0, v); return b; };
const be32 = (v) => { const b = new Uint8Array(4); w32be(b, 0, v); return b; };

/**
 * Rebuild a HEIF file. opts: { dropAlpha?: bool, exif?: Uint8Array (TIFF block) | null (remove) | undefined (keep) }.
 * Returns a new Uint8Array. Throws if the file holds things this rewriter can't carry over safely.
 */
export function rewriteHeif(u8, opts = {}) {
  const top = readBoxes(u8, 0, u8.length);
  const allowed = new Set(['ftyp', 'meta', 'mdat', 'free', 'skip']);
  const odd = top.filter((b) => !allowed.has(b.type));
  if (odd.length) throw new Error('this HEIF file contains ' + odd.map((b) => b.type).join(', ') + ' data the gallery cannot rewrite safely');
  const ftyp = top.find((b) => b.type === 'ftyp');
  const metaBox = top.find((b) => b.type === 'meta');
  const meta = parseMeta(u8, metaBox);
  const info = describe(u8, meta);
  const drop = new Set();
  if (opts.dropAlpha) info.alphaIds.forEach((id) => drop.add(id));
  if (opts.exif !== undefined) for (const it of meta.items.values()) if (it.type === 'Exif') drop.add(it.id);
  // items that reference dropped items through dimg (derived images) must keep them: never drop a dimg input
  for (const r of meta.refs) if (r.type === 'dimg' && !drop.has(r.from)) r.to.forEach((id) => drop.delete(id));

  const items = [...meta.items.values()].filter((it) => !drop.has(it.id));
  const data = new Map(items.map((it) => [it.id, itemData(u8, meta, it.id)]));

  // Lossless rotation: change (or add) the 'irot' property of the primary image and its thumbnails. irot turns anti-clockwise
  // and is applied before any mirror ('imir'); turning after a mirror equals turning the other way before it.
  if (opts.rotateCw) {
    const targets = [meta.pitm, ...info.thumbIds].filter((id) => meta.ipma.has(id));
    const assoc = meta.ipma.get(meta.pitm) || [];
    const mirrored = assoc.some((a) => meta.ipco[a.index - 1] && meta.ipco[a.index - 1].type === 'imir');
    const existing = assoc.find((a) => meta.ipco[a.index - 1] && meta.ipco[a.index - 1].type === 'irot');
    const oldCcw = existing ? u8[meta.ipco[existing.index - 1].start] & 3 : 0;
    const turns = ((opts.rotateCw % 4) + 4) % 4;
    const newCcw = (((mirrored ? oldCcw + turns : oldCcw - turns) % 4) + 4) % 4;
    const irotBox = box('irot', new Uint8Array([newCcw]));
    let index;
    if (existing) { index = existing.index; meta.ipco[index - 1] = { type: 'irot', bytes: irotBox }; }
    else { meta.ipco.push({ type: 'irot', bytes: irotBox }); index = meta.ipco.length; }
    for (const id of targets) {
      const list = meta.ipma.get(id).filter((a) => !(meta.ipco[a.index - 1] && meta.ipco[a.index - 1].type === 'irot'));
      const at = list.findIndex((a) => meta.ipco[a.index - 1] && meta.ipco[a.index - 1].type === 'imir');
      list.splice(at < 0 ? list.length : at, 0, { essential: true, index });
      meta.ipma.set(id, list);
    }
  }
  let newExifId = 0;
  if (opts.exif) {
    newExifId = Math.max(0, ...meta.items.keys()) + 1;
    const payload = concat([new Uint8Array(4), opts.exif]);   // exif_tiff_header_offset = 0
    data.set(newExifId, payload);
    const infe = box('infe', fullHead(2), be16(newExifId), be16(0), asciiBytes('Exif'), new Uint8Array([0]));
    items.push({ id: newExifId, type: 'Exif', infe, extents: [], method: 0 });
  }
  if (items.some((it) => it.id > 0xffff)) throw new Error('HEIF item ids too large to rewrite');

  const refs = meta.refs
    .map((r) => ({ type: r.type, from: r.from, to: r.to.filter((t) => !drop.has(t)) }))
    .filter((r) => !drop.has(r.from) && r.to.length);
  if (newExifId) refs.push({ type: 'cdsc', from: newExifId, to: [meta.pitm] });

  const iinf = box('iinf', fullHead(0), be16(items.length), ...items.map((it) => it.infe));
  const iref = refs.length ? box('iref', fullHead(0), ...refs.map((r) => box(r.type, be16(r.from), be16(r.to.length), ...r.to.map(be16)))) : new Uint8Array(0);
  const ipmaEntries = items.filter((it) => meta.ipma.has(it.id));
  const ipma = box('ipma', fullHead(0, 1), be32(ipmaEntries.length), ...ipmaEntries.map((it) => {
    const props = meta.ipma.get(it.id);
    return concat([be16(it.id), new Uint8Array([props.length]), ...props.map((p) => be16((p.essential ? 0x8000 : 0) | p.index))]);
  }));
  const ipco = box('ipco', ...meta.ipco.map((p) => p.bytes));
  const iprp = box('iprp', ipco, ipma);
  const ilocFor = (offsets) => box('iloc', fullHead(1), new Uint8Array([0x44, 0x00]), be16(items.length), ...items.map((it, i) => concat([
    be16(it.id), be16(0), be16(0), be16(1), be32(offsets[i]), be32(data.get(it.id).length),
  ])));
  const others = meta.boxes.filter((b) => !['pitm', 'iinf', 'iloc', 'iref', 'iprp', 'idat'].includes(b.type)).map((b) => u8.subarray(b.offset, b.offset + b.size));
  const hdlrIdx = others.findIndex((b) => ascii(b, 4, 4) === 'hdlr');
  const hdlr = hdlrIdx >= 0 ? others.splice(hdlrIdx, 1)[0] : box('hdlr', fullHead(0), be32(0), asciiBytes('pict'), new Uint8Array(13));
  const pitm = box('pitm', fullHead(0), be16(meta.pitm));
  const buildMeta = (offsets) => box('meta', fullHead(0), hdlr, pitm, ilocFor(offsets), iinf, iref, iprp, ...others);
  const ftypBytes = u8.subarray(ftyp.offset, ftyp.offset + ftyp.size);
  const metaLen = buildMeta(items.map(() => 0)).length;
  let pos = ftypBytes.length + metaLen + 8;
  const offsets = items.map((it) => { const o = pos; pos += data.get(it.id).length; return o; });
  const mdatBody = concat(items.map((it) => data.get(it.id)));
  return concat([ftypBytes, buildMeta(offsets), box('mdat', mdatBody)]);
}

/** Parse a whole file (for tests and the rewrite path): {meta, info} */
export function parseHeif(u8) {
  const top = readBoxes(u8, 0, u8.length);
  const metaBox = top.find((b) => b.type === 'meta');
  if (!metaBox) throw new Error('HEIF without meta box');
  const meta = parseMeta(u8, metaBox);
  const info = describe(u8, meta);
  if (info.exifId) info.exif = exifFromItem(itemData(u8, meta, info.exifId));
  return { meta, info, top };
}
