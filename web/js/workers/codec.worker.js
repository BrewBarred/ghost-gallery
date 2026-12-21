// Picture work off the main thread: decoding (HEIC with the built-in codec), thumbnails, previews, rendering edits, encoding.
import { render, outputSize } from '../edit/render.js';
import { decodeHeic, encodeHeic } from '../formats/heic-codec.js';

const HEIF_FMTS = new Set(['heic', 'heif']);

async function decode(blob, fmt, hint) {
  if (HEIF_FMTS.has(fmt)) {
    const d = await decodeHeic(new Uint8Array(await blob.arrayBuffer()));
    const bmp = await createImageBitmap(new ImageData(d.data, d.width, d.height));
    return bmp;
  }
  const opts = { imageOrientation: 'from-image' };
  if (hint && hint.resizeWidth) { opts.resizeWidth = hint.resizeWidth; opts.resizeQuality = 'medium'; }
  try { return await createImageBitmap(blob, opts); }
  catch (e) {
    if (opts.resizeWidth) return createImageBitmap(blob, { imageOrientation: 'from-image' });
    throw new Error(`this ${fmt ? fmt.toUpperCase() + ' ' : ''}file can't be decoded by this browser`);
  }
}

function scaled(bmp, maxSide) {
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  return c;
}

function averageColor(canvas) {
  const c = new OffscreenCanvas(1, 1);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  return '#' + [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('');
}

async function encodeCanvas(canvas, type, quality) {
  const blob = await canvas.convertToBlob({ type, quality });
  if (type === 'image/webp' && blob.type !== 'image/webp') return canvas.convertToBlob({ type: 'image/jpeg', quality });
  return blob;
}

const ops = {
  /** { blob, fmt, maxSide, quality, srcW } -> { blob, w, h, color } */
  async thumb({ blob, fmt, maxSide = 320, quality = 0.8, norm = null, srcW = 0 }) {
    const hint = !norm && srcW > maxSide * 4 ? { resizeWidth: Math.round(maxSide * 2) } : null;
    const bmp = await decode(blob, fmt, hint);
    try {
      const srcSize = { w: bmp.width, h: bmp.height };
      const canvas = norm ? render(bmp, bmp.width, bmp.height, norm, { maxSide }) : scaled(bmp, maxSide);
      const out = await encodeCanvas(canvas, 'image/webp', quality);
      return { blob: out, w: canvas.width, h: canvas.height, color: averageColor(canvas), srcW: srcSize.w, srcH: srcSize.h };
    } finally { bmp.close(); }
  },
  /** full-size (or limited) decode, returned as an ImageBitmap (transferred) */
  async decode({ blob, fmt, maxSide = 0 }) {
    const bmp = await decode(blob, fmt);
    if (!maxSide || Math.max(bmp.width, bmp.height) <= maxSide) return { bitmap: bmp, transfer: [bmp] };
    const c = scaled(bmp, maxSide);
    bmp.close();
    const out = c.transferToImageBitmap();
    return { bitmap: out, transfer: [out] };
  },
  /**
   * Render a recipe at full size and encode. out: {type: 'image/jpeg'|'image/png'|'image/webp'|'heic', quality, exif}
   * -> { bytes: Uint8Array (heic) | blob, w, h }
   */
  async render({ blob, fmt, norm, maxSide = 0, out }) {
    const bmp = await decode(blob, fmt);
    try {
      const { w: fw, h: fh } = outputSize(bmp.width, bmp.height, norm);
      if (fw * fh > 120e6) throw new Error('photo too large to edit in the browser');
      const canvas = render(bmp, bmp.width, bmp.height, norm, { maxSide });
      if (out.type === 'heic') {
        const img = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
        const bytes = await encodeHeic(img.data, canvas.width, canvas.height, out.exif || null);
        return { bytes, w: canvas.width, h: canvas.height, transfer: [bytes.buffer] };
      }
      const b = await canvas.convertToBlob({ type: out.type, quality: out.quality });
      if (b.type !== out.type) throw new Error(`this browser can't save ${out.type}`);
      return { blob: b, w: canvas.width, h: canvas.height };
    } finally { bmp.close(); }
  },
};

self.onmessage = async (e) => {
  const { id, op, args } = e.data;
  try {
    const res = await ops[op](args);
    const transfer = res.transfer || [];
    delete res.transfer;
    self.postMessage({ id, ok: true, res }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
