// Turning a recipe into bytes on disk. Chooses the safest way for each case:
//   - rotations/flips of a JPEG, rotations of a HEIC, and every metadata edit: lossless (only metadata changes)
//   - anything that changes pixels: redrawn from the original and re-encoded once (same format; HEIC if the setting says so)
//   - motion photos and shape crops: saved as a NEW file; the original is never overwritten
import { normalize } from './recipe.js';
import { compose, fromExif, toExif } from './geometry.js';
import { applyMetaEdits, readMeta, exifForReencode } from '../formats/metadata.js';
import * as jpeg from '../formats/jpeg.js';
import * as heif from '../formats/heif.js';
import * as png from '../formats/png.js';
import * as webp from '../formats/webp.js';
import { Xmp, NS } from '../formats/xmp.js';
import { equalBytes } from '../formats/bytes.js';
import { codec } from '../core/codec.js';
import { withExt, variantName } from '../core/util.js';

const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', heic: 'heic' };

/**
 * plan + produce the output for one photo.
 * @param base     {File} the file the ops apply to (the kept original, or the current file)
 * @param item     index item (fmt, name, motion, orient)
 * @param ops      operations to apply on top of `base`
 * @param opts     { jpegQuality, webpQuality, heicForJpegEdits }
 * @returns { mode: 'inplace'|'replace'|'copy'|'none', bytes, ext, name, lossless, note }
 */
export async function produce(base, item, ops, opts) {
  const norm = normalize(ops);
  const fmt = item.fmt || 'unknown';
  const bytes = new Uint8Array(await base.arrayBuffer());
  const info = await readMeta(bytes, item.name);
  if (info.motion && !info.motion.supported) throw new Error('this file says it is a motion photo but the gallery can\'t find its video safely, so it is read-only');
  const motion = info.motion && info.motion.supported ? info.motion : null;
  if (norm.empty) return { mode: 'none' };

  // ---- lossless paths ----
  if (!norm.pixel && !opts.forceCopy) {
    if (fmt === 'jpeg') {
      const edits = { ...norm.meta };
      if (norm.turned) edits.orientation = toExif(compose(fromExif(info.orientation || 1), norm.t));
      const out = applyMetaEdits(bytes, 'jpeg', edits, { motion });
      await checkMotion(out, item.name, motion, bytes);
      return { mode: 'inplace', bytes: out, ext: item.ext, lossless: true };
    }
    if ((fmt === 'heic' || fmt === 'avif') && (!norm.turned || !norm.t.f)) {
      let out = bytes;
      if (norm.turned) out = heif.rewriteHeif(out, { rotateCw: norm.t.k });
      if (norm.hasMeta) out = applyMetaEdits(out, fmt, norm.meta, { motion });
      return { mode: 'inplace', bytes: out, ext: item.ext, lossless: true };
    }
    if ((fmt === 'png' || fmt === 'webp') && !norm.turned) {
      return { mode: 'inplace', bytes: applyMetaEdits(bytes, fmt, norm.meta), ext: item.ext, lossless: true };
    }
  }

  // ---- re-encode paths ----
  let outFmt = { jpeg: opts.heicForJpegEdits ? 'heic' : 'jpeg', png: 'png', webp: 'webp', heic: 'heic', avif: 'heic', gif: 'png', bmp: 'png' }[fmt];
  if (!outFmt) throw new Error(`editing ${fmt.toUpperCase()} files isn't supported`);
  let mode = 'inplace';
  if (norm.shape !== 'rect' && (outFmt === 'jpeg' || outFmt === 'heic')) { outFmt = 'png'; mode = 'copy'; }   // needs transparency
  if (motion || opts.forceCopy) mode = 'copy';                                                              // never overwrite a motion photo's video
  if (mode === 'inplace' && EXT[outFmt] !== item.ext && !(outFmt === 'jpeg' && /^(jpe?g|jpe|jfif)$/.test(item.ext))) mode = 'replace';

  const exifTiff = info.tiff ? info.tiff.bytes() : null;
  const out = { type: outFmt === 'heic' ? 'heic' : MIME[outFmt], quality: outFmt === 'webp' ? opts.webpQuality / 100 : opts.jpegQuality / 100 };
  if (outFmt === 'heic') out.exif = null;   // attached below, after the size is known
  const res = await codec.run('render', { blob: base, fmt, norm, out }, 20);
  let result = res.bytes || new Uint8Array(await res.blob.arrayBuffer());
  const exif = exifForReencode(exifTiff, res.w, res.h);
  const xmp = carryXmp(info.xmp);
  if (outFmt === 'jpeg') {
    result = jpeg.rewriteHeader(result, (list) => {
      const l = list.filter((s) => s.kind !== 'jfif' && s.kind !== 'exif' && s.kind !== 'xmp');
      const add = [];
      if (exif) add.push({ marker: 0xe1, kind: 'exif', bytes: jpeg.exifSegment(exif) });
      if (xmp) add.push({ marker: 0xe1, kind: 'xmp', bytes: jpeg.xmpSegment(new TextEncoder().encode(xmp)) });
      return [...add, ...l];
    });
  } else if (outFmt === 'heic') {
    result = heif.rewriteHeif(result, exif ? { exif } : {});
  } else if (outFmt === 'png') {
    result = png.rewritePng(result, { exif: exif || undefined, xmp: xmp || undefined });
  } else if (outFmt === 'webp') {
    result = webp.rewriteWebp(result, { exif: exif || undefined, xmp: xmp || undefined });
  }
  if (norm.hasMeta) result = applyMetaEdits(result, outFmt, norm.meta);
  const ext = EXT[outFmt];
  let name = item.name;
  if (mode === 'copy') name = withExt(item.name.replace(/\.[^.]+$/, '') + (opts.copySuffix || ' (edited)'), ext);
  else if (mode === 'replace') name = withExt(item.name, ext);
  return { mode, bytes: result, ext, name, lossless: false, width: res.w, height: res.h, note: motion ? 'Saved as a still copy: the motion photo was left untouched.' : norm.shape !== 'rect' ? 'Shape crops need transparency, so this was saved as a PNG copy.' : '' };
}

/** XMP worth keeping on a redrawn copy: everything except the motion-photo video links (the copy is a still photo). */
function carryXmp(xmp) {
  if (!xmp) return null;
  const x = new Xmp(xmp.toString());
  x.remove((ns, local) => ns === NS.Container || (ns === NS.GCamera && /^(MotionPhoto|MicroVideo)/.test(local)) || ns === NS.hdrgm);
  return x.isEmpty() ? null : x.toString();
}

/** After an edit, a motion photo must still be one, with exactly the same video bytes. */
async function checkMotion(out, name, before, beforeBytes) {
  if (!before) return;
  const after = (await readMeta(out, name)).motion;
  if (!after || !after.supported) throw new Error('saving would have unlinked the motion photo\'s video, so nothing was changed');
  const a = beforeBytes.subarray(before.start, before.start + before.length);
  const b = out.subarray(after.start, after.start + after.length);
  if (!equalBytes(a, b)) throw new Error('saving would have changed the motion photo\'s video, so nothing was changed');
}

export { variantName };
