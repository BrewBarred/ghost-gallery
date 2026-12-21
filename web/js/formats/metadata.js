// One place that knows every supported container: read metadata for the index and the Info panel, and apply metadata edits
// (single fields, privacy presets, orientation) losslessly. Image data is never re-encoded here.
import { ascii, rangeReader, td } from './bytes.js';
import * as jpeg from './jpeg.js';
import * as png from './png.js';
import * as webp from './webp.js';
import * as heif from './heif.js';
import { Tiff, emptyTiff, parseExifDate, gpsFromTiff, setGps, TYPES, rationalToNumber } from './tiff.js';
import { tagInfo, displayValue, PRESET_TAGS } from './exif-tags.js';
import { Xmp, NS, PRESETS as XMP_PRESETS, xmpFacts } from './xmp.js';
import { readIptc, removeIptc, DATASETS, PRESET_DATASETS } from './iptc.js';
import { detectMotion, readSef } from './motion.js';

export const IMAGE_EXT = ['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'webp', 'gif', 'heic', 'heif', 'hif', 'avif', 'bmp'];
export const VIDEO_EXT = ['mp4', 'm4v', 'mov', 'webm', '3gp', 'mkv'];
export const RAW_EXT = ['dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'rw2', 'raf', 'srw', 'tif', 'tiff'];

export function extOf(name) { const i = name.lastIndexOf('.'); return i < 0 ? '' : name.slice(i + 1).toLowerCase(); }

/** Format from the first bytes (falls back to the extension). */
export function sniff(head, name = '') {
  if (jpeg.isJpeg(head)) return 'jpeg';
  if (png.isPng(head)) return 'png';
  if (webp.isWebp(head)) return 'webp';
  if (head.length > 12 && ascii(head, 4, 4) === 'ftyp') {
    const brand = ascii(head, 8, 4);
    if (/^(avif|avis)$/.test(brand)) return 'avif';
    if (heif.isHeif(head)) return 'heic';
    if (/^(qt  )$/.test(brand)) return 'mov';
    return 'mp4';
  }
  if (ascii(head, 0, 4) === 'GIF8') return 'gif';
  if (ascii(head, 0, 2) === 'BM') return 'bmp';
  if (head.length > 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm';
  const ext = extOf(name);
  if (ext === 'jpg' || ext === 'jpeg') return 'jpeg';
  if (ext === 'heif' || ext === 'hif') return 'heic';
  return ext || 'unknown';
}

export const canEditMeta = (fmt) => ['jpeg', 'png', 'webp', 'heic', 'avif'].includes(fmt);

// --- reading --------------------------------------------------------------------------------------------------------
/**
 * Read metadata. `src` is a File/Blob or Uint8Array. Reads only what it needs.
 * Returns { fmt, width, height, orientation, taken, takenSource, gps, make, model, motion, sef, rating, keywords,
 *           tiff, xmp, iptc, pngText, thumbnail, error }
 */
export async function readMeta(src, name = '') {
  const reader = src && typeof src.read === 'function' && src.size != null ? src : rangeReader(src);
  const head = await reader.read(0, Math.min(reader.size, 128 * 1024));
  const fmt = sniff(head, name);
  const info = { fmt, width: 0, height: 0, orientation: 1, taken: null, takenSource: null, gps: null, make: null, model: null, motion: null, sef: [], rating: null, keywords: [], tiff: null, xmp: null, iptc: [], pngText: [], thumbnail: null, error: null };
  try {
    let tiffBytes = null, xmpText = null;
    if (fmt === 'jpeg') {
      let h = jpeg.parseHeader(head), buf = head;
      if (!h.complete && reader.size > head.length) { buf = await reader.read(0, Math.min(reader.size, 4 * 1024 * 1024)); h = jpeg.parseHeader(buf); }
      info.width = h.width; info.height = h.height;
      tiffBytes = jpeg.exifTiff(buf, h);
      const x = jpeg.xmpPacket(buf, h);
      if (x) xmpText = td.decode(x);
      const ip = h.segments.find((s) => s.kind === 'iptc');
      if (ip) info.iptc = readIptc(buf.subarray(ip.dataOffset, ip.dataOffset + ip.dataLength));
    } else if (fmt === 'png') {
      const all = reader.size <= head.length ? head : await reader.read(0, reader.size);
      const d = png.dims(all); info.width = d.width; info.height = d.height;
      const m = png.readPngMeta(all);
      tiffBytes = m.exif; xmpText = m.xmp; info.pngText = m.text;
      if (m.time) { info.modifiedPng = m.time; }
    } else if (fmt === 'webp') {
      const all = reader.size <= head.length ? head : await reader.read(0, reader.size);
      const d = webp.dims(all); info.width = d.width; info.height = d.height;
      const m = webp.readWebpMeta(all);
      tiffBytes = m.exif; xmpText = m.xmp;
    } else if (fmt === 'heic' || fmt === 'avif') {
      const h = await heif.readHeif(reader);
      info.width = h.displayWidth; info.height = h.displayHeight;
      tiffBytes = h.exif; xmpText = h.xmp;
      info.heif = { rotation: h.rotation, mirror: h.mirror, topLevel: h.topLevel, items: h.items };
      info.motion = await detectMotion(reader, null, (await heif.topLevel(reader)));
    }
    if (tiffBytes) {
      try { info.tiff = new Tiff(tiffBytes); } catch (e) { info.error = 'EXIF unreadable: ' + e.message; }
    }
    if (xmpText) { try { info.xmp = new Xmp(xmpText); } catch (e) { /* ignore broken XMP */ } }
    const t = info.tiff;
    if (t) {
      const o = t.get('ifd0', 0x0112);
      if (fmt === 'jpeg' && typeof o === 'number' && o >= 1 && o <= 8) info.orientation = o;
      const taken = parseExifDate(t.get('exif', 0x9003), t.get('exif', 0x9011));
      const digitized = parseExifDate(t.get('exif', 0x9004), t.get('exif', 0x9012));
      const modified = parseExifDate(t.get('ifd0', 0x0132), t.get('exif', 0x9010));
      info.taken = taken || digitized || null;
      const off = String((taken ? t.get('exif', 0x9011) : t.get('exif', 0x9012)) || '').trim();
      const mo = /^([+-])(\d{2}):(\d{2})$/.exec(off);
      info.tzOffset = mo ? (mo[1] === '-' ? -1 : 1) * (Number(mo[2]) * 60 + Number(mo[3])) : null;   // minutes east of UTC, if the camera recorded it
      info.takenSource = taken ? 'exif' : digitized ? 'exif-digitized' : null;
      if (!info.taken && modified) { info.taken = modified; info.takenSource = 'exif-modified'; }
      info.gps = gpsFromTiff(t);
      info.make = t.get('ifd0', 0x010f) || null;
      info.model = t.get('ifd0', 0x0110) || null;
      info.thumbnail = t.thumbnail();
      const pw = t.get('exif', 0xa002), ph = t.get('exif', 0xa003);
      if (!info.width && pw && ph) { info.width = pw; info.height = ph; }
    }
    let facts = null;
    if (info.xmp) {
      facts = xmpFacts(info.xmp);
      info.rating = facts.rating;
      info.keywords = facts.keywords;
      if (!info.taken && facts.dateTaken) {
        const ms = Date.parse(facts.dateTaken);
        if (Number.isFinite(ms)) { info.taken = ms; info.takenSource = 'xmp'; }
      }
    }
    if (fmt === 'jpeg') {
      info.motion = await detectMotion(reader, facts);
      info.sef = (await readSef(reader)).map((b) => b.name);
    }
    if (fmt === 'jpeg' && (info.orientation >= 5)) { const w = info.width; info.width = info.height; info.height = w; }
  } catch (e) {
    info.error = e.message || String(e);
  }
  return info;
}

// --- fields for the Info panel ------------------------------------------------------------------------------------------
const XMP_GROUP = (ns, local) => {
  if (ns === NS.GCamera || ns === NS.Container || ns === NS.Item) return 'motion';
  if (XMP_PRESETS.location(ns, local)) return 'location';
  if (XMP_PRESETS.time(ns, local)) return 'time';
  if (XMP_PRESETS.camera(ns, local)) return 'camera';
  if (ns === NS.dc || ns === NS.photoshop || ns === NS.Iptc4xmpCore || (ns === NS.xmp && local === 'Rating')) return 'description';
  if (ns === NS.exif || ns === NS.tiff) return 'exposure';
  return 'other';
};
const humanize = (s) => s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

export const GROUPS = [
  ['time', 'Date & time'], ['location', 'Location'], ['camera', 'Camera'], ['exposure', 'Exposure'], ['description', 'Description & keywords'],
  ['image', 'Image'], ['motion', 'Motion photo'], ['other', 'Other'],
];

/** Flat list of fields: {key, group, label, display, value, edit, source} */
export function fieldsOf(info) {
  const out = [];
  if (info.gps) out.push({ key: 'gps', group: 'location', label: 'Location (latitude, longitude)', display: `${info.gps.lat.toFixed(6)}, ${info.gps.lon.toFixed(6)}`, value: info.gps, edit: 'gps', source: 'EXIF' });
  if (info.tiff) {
    for (const f of info.tiff.all()) {
      if (f.ifd === 'gps' && (f.tag >= 1 && f.tag <= 4)) continue;   // shown as "Location" above
      if (f.ifd === 'ifd1') continue;
      const ti = tagInfo(f.ifd, f.tag);
      out.push({ key: `exif:${f.ifd}:${f.tag}`, group: ti.group, label: ti.name, display: displayValue(f.ifd, f.tag, f.value), value: f.value, edit: f.type === TYPES.ASCII || ti.edit === 'orientation' ? ti.edit : false, source: 'EXIF' });
    }
    if (info.tiff.ifds.ifd1) out.push({ key: 'exif:ifd1', group: 'image', label: 'Embedded thumbnail', display: info.thumbnail ? `${info.thumbnail.length.toLocaleString()} bytes` : 'present', value: null, edit: false, source: 'EXIF' });
  }
  if (info.xmp) {
    for (const p of info.xmp.props()) {
      const display = typeof p.value === 'string' ? p.value : Array.isArray(p.value) ? p.value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(', ') : JSON.stringify(p.value);
      out.push({ key: `xmp:${p.ns} ${p.local}`, group: XMP_GROUP(p.ns, p.local), label: `${humanize(p.local)} (${p.prefix || 'xmp'})`, display: display.length > 300 ? display.slice(0, 300) + '…' : display, value: p.value, edit: typeof p.value === 'string' && XMP_GROUP(p.ns, p.local) !== 'motion' ? 'text' : false, source: 'XMP' });
    }
  }
  for (const d of info.iptc) {
    const [label, group] = DATASETS[d.key] || [`IPTC ${d.key}`, 'other'];
    out.push({ key: `iptc:${d.key}`, group, label, display: d.value, value: d.value, edit: false, source: 'IPTC' });
  }
  for (const t of info.pngText) out.push({ key: `png:${t.key}`, group: /time|date/i.test(t.key) ? 'time' : 'description', label: t.key, display: t.value, value: t.value, edit: false, source: 'PNG' });
  if (info.sef && info.sef.length) out.push({ key: 'sef', group: 'other', label: 'Samsung extra data', display: info.sef.join(', '), value: info.sef, edit: false, source: 'Samsung' });
  return out;
}

// --- editing ------------------------------------------------------------------------------------------------------------
/**
 * Apply metadata edits to a whole file (Uint8Array) and return the new bytes. Never re-encodes image data.
 * edits: { presets?: ['location'|'time'|'camera'|'all'], remove?: [fieldKey], set?: [{key, value}], orientation?: 1..8 }
 * opts.motion: the file's motion-photo info (keeps what the video needs)
 */
export function applyMetaEdits(u8, fmt, edits, opts = {}) {
  if (!canEditMeta(fmt)) throw new Error(`metadata can't be edited in ${fmt.toUpperCase()} files`);
  const presets = new Set(edits.presets || []);
  const motion = opts.motion && opts.motion.supported ? opts.motion : null;
  let tiffBytes, xmpText, iptcPayload = undefined;

  if (fmt === 'jpeg') {
    const h = jpeg.parseHeader(u8);
    tiffBytes = jpeg.exifTiff(u8, h);
    const x = jpeg.xmpPacket(u8, h);
    xmpText = x ? td.decode(x) : null;
  } else if (fmt === 'png') {
    const m = png.readPngMeta(u8); tiffBytes = m.exif; xmpText = m.xmp;
  } else if (fmt === 'webp') {
    const m = webp.readWebpMeta(u8); tiffBytes = m.exif; xmpText = m.xmp;
  } else {
    const p = heif.parseHeif(u8); tiffBytes = p.info.exif || null; xmpText = null;   // HEIF XMP items are kept as they are
  }

  let tiff = null;
  if (tiffBytes) { try { tiff = new Tiff(tiffBytes); } catch (e) { tiff = null; } }
  let xmp = xmpText ? new Xmp(xmpText) : null;
  const origOrientation = tiff && fmt === 'jpeg' ? tiff.get('ifd0', 0x0112) || 1 : 1;
  let tiffChanged = false, xmpChanged = false, dropSef = false;

  if (presets.has('all')) {
    tiff = null; tiffChanged = true;
    if (fmt === 'jpeg' && (edits.orientation || origOrientation) !== 1) {   // keep the photo the right way up
      tiff = new Tiff(emptyTiff());
      tiff.set('ifd0', 0x0112, TYPES.SHORT, edits.orientation || origOrientation);
    }
    if (xmp) { xmp.remove(XMP_PRESETS.all); xmpChanged = true; if (xmp.isEmpty()) xmp = null; }
    iptcPayload = null;
    dropSef = !motion;
  }
  for (const p of ['location', 'time', 'camera']) {
    if (!presets.has(p)) continue;
    if (tiff) {
      if (p === 'location') { tiff.removeIfd('gps'); }
      for (const [ifd, tag] of PRESET_TAGS[p] || []) tiff.remove(ifd, tag);
      if (p === 'time' || p === 'camera') tiff.removeIfd('ifd1');   // the embedded thumbnail can carry its own copy
      tiffChanged = true;
    }
    if (xmp) { xmp.remove(XMP_PRESETS[p]); xmpChanged = true; }
    if (iptcPayload !== null) iptcPayload = { keys: [...(iptcPayload && iptcPayload.keys || []), ...PRESET_DATASETS[p]] };
    if (p === 'time' && !motion) dropSef = true;
  }
  for (const key of edits.remove || []) {
    if (key.startsWith('exif:')) {
      const [, ifd, tag] = key.split(':');
      if (!tiff) continue;
      if (ifd === 'ifd1' && tag === undefined) tiff.removeIfd('ifd1'); else tiff.remove(ifd, Number(tag));
      tiffChanged = true;
    } else if (key === 'gps') { if (tiff) { tiff.removeIfd('gps'); tiffChanged = true; } if (xmp) { xmp.remove(XMP_PRESETS.location); xmpChanged = true; } }
    else if (key.startsWith('xmp:') && xmp) {
      const [nsUri, local] = key.slice(4).split(' ');
      if (motion && (nsUri === NS.GCamera || nsUri === NS.Container)) continue;   // never unlink the motion-photo video
      xmp.remove((ns, l) => ns === nsUri && l === local); xmpChanged = true;
    } else if (key.startsWith('iptc:')) { iptcPayload = { keys: [...(iptcPayload && iptcPayload.keys || []), key.slice(5)] }; }
    else if (key === 'sef' && !motion) dropSef = true;
  }
  for (const { key, value } of edits.set || []) {
    if (key === 'gps') {
      if (!tiff) tiff = new Tiff(emptyTiff());
      tiff.removeIfd('gps');
      if (value) setGps(tiff, Number(value.lat), Number(value.lon));
      tiffChanged = true;
    } else if (key.startsWith('exif:')) {
      const [, ifd, tagS] = key.split(':');
      const tag = Number(tagS);
      if (!tiff) tiff = new Tiff(emptyTiff());
      if (ifd === 'ifd0' && tag === 0x0112) tiff.set(ifd, tag, TYPES.SHORT, Number(value));
      else tiff.set(ifd, tag, TYPES.ASCII, String(value));
      tiffChanged = true;
    } else if (key.startsWith('xmp:')) {
      const [nsUri, local] = key.slice(4).split(' ');
      if (!xmp) xmp = new Xmp('');
      xmp.set(nsUri, local, value);
      xmpChanged = true;
    }
  }
  if (edits.orientation && fmt === 'jpeg') {
    if (!tiff) tiff = new Tiff(emptyTiff());
    if (edits.orientation !== (tiff.get('ifd0', 0x0112) || 1)) { tiff.set('ifd0', 0x0112, TYPES.SHORT, edits.orientation); tiffChanged = true; }
  }

  const newTiff = tiffChanged ? (tiff ? tiff.bytes() : null) : undefined;
  const newXmp = xmpChanged ? (xmp ? xmp.toString() : null) : undefined;

  if (fmt === 'jpeg') {
    let out = jpeg.rewriteHeader(u8, (list) => {
      let l = list;
      if (presets.has('all')) l = l.filter((s) => ['jfif', 'icc', 'mpf', 'adobe', 'exif', 'xmp', 'other', 'sof'].includes(s.kind) || s.marker < 0xe0 || s.marker > 0xef && s.marker !== 0xfe);
      if (newTiff !== undefined) {
        const i = l.findIndex((s) => s.kind === 'exif');
        const seg = newTiff ? { marker: 0xe1, kind: 'exif', bytes: jpeg.exifSegment(newTiff) } : null;
        if (i >= 0) { if (seg) l[i] = seg; else l.splice(i, 1); }
        else if (seg) { const j = l.findIndex((s) => s.kind === 'jfif'); l.splice(j + 1, 0, seg); }
      }
      if (newXmp !== undefined) {
        const i = l.findIndex((s) => s.kind === 'xmp');
        const seg = newXmp ? { marker: 0xe1, kind: 'xmp', bytes: jpeg.xmpSegment(new TextEncoder().encode(newXmp)) } : null;
        if (i >= 0) { if (seg) l[i] = seg; else l.splice(i, 1); }
        else if (seg) { const j = l.findIndex((s) => s.kind === 'exif'); l.splice(j + 1, 0, seg); }
        if (!newXmp || presets.has('all')) l = l.filter((s) => s.kind !== 'xmpext');
      }
      if (iptcPayload !== undefined) {
        const i = l.findIndex((s) => s.kind === 'iptc');
        if (i >= 0) {
          const s = l[i];
          const payload = s.bytes.subarray(4);
          const next = iptcPayload === null ? null : removeIptc(payload, iptcPayload.keys);
          if (next) l[i] = { marker: 0xed, kind: 'iptc', bytes: jpeg.segmentBytes(0xed, next) }; else l.splice(i, 1);
        }
      }
      if (presets.has('all')) l = l.filter((s) => s.kind !== 'com' && s.kind !== 'iptc' && s.kind !== 'app13');
      return l;
    });
    if (dropSef) {
      const h = jpeg.parseHeader(out);
      const eoi = jpeg.findEoi(out, h.sosOffset);
      const tail = out.length - eoi;
      // only drop a trailer that is purely Samsung SEF data (ends with SEFT) and nothing else we know of
      if (eoi > 0 && tail > 8 && ascii(out, out.length - 4, 4) === 'SEFT' && !hasMpfImages(out)) out = out.slice(0, eoi);
    }
    return out;
  }
  if (fmt === 'png') {
    const opts2 = { exif: newTiff, xmp: newXmp };
    if (presets.has('all')) { opts2.dropText = () => true; opts2.dropTime = true; }
    else if (presets.has('time')) { opts2.dropText = (k) => /time|date/i.test(k); opts2.dropTime = true; }
    for (const key of edits.remove || []) if (key.startsWith('png:')) { const k = key.slice(4); const prev = opts2.dropText; opts2.dropText = (x) => x === k || (prev ? prev(x) : false); }
    return png.rewritePng(u8, opts2);
  }
  if (fmt === 'webp') return webp.rewriteWebp(u8, { exif: newTiff, xmp: newXmp });
  return heif.rewriteHeif(u8, { exif: newTiff });
}

function hasMpfImages(u8) {
  const h = jpeg.parseHeader(u8);
  return h.segments.some((s) => s.kind === 'mpf');
}

/** Combine the file's current orientation with a rotation/flip (see orientation.js) — JPEG only. */
export function orientationOf(info) { return info.fmt === 'jpeg' ? info.orientation || 1 : 1; }

/** For a re-encoded copy: the original EXIF with orientation reset, pixel size updated and the stale thumbnail removed. */
export function exifForReencode(tiffBytes, width, height) {
  if (!tiffBytes) return null;
  let t;
  try { t = new Tiff(tiffBytes); } catch (e) { return null; }
  t.removeIfd('ifd1');
  if (t.entry('ifd0', 0x0112)) t.set('ifd0', 0x0112, TYPES.SHORT, 1);
  if (t.ifds.exif) {
    if (t.entry('exif', 0xa002)) t.set('exif', 0xa002, TYPES.LONG, width);
    if (t.entry('exif', 0xa003)) t.set('exif', 0xa003, TYPES.LONG, height);
  }
  return t.bytes();
}

export { rationalToNumber };
