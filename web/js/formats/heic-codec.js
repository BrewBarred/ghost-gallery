// The built-in HEIC codec: libheif + libde265 (decode) + kvazaar (encode), compiled to WebAssembly (the elheif build),
// shipped with the app in vendor/elheif/ and loaded only when a HEIC file is actually decoded or encoded.
// Runs in a worker in the app (and in Node for tests). After encoding, the file is tidied by rewriteHeif:
// the alpha plane libheif adds for RGBA input is dropped (photos are opaque) and the original Exif is attached.
import { rewriteHeif } from './heif.js';

let modPromise = null;
function load(url) {
  if (modPromise) modPromise.catch(() => { modPromise = null; });   // allow a retry after a failure
  if (!modPromise) {
    modPromise = (async () => {
      await import(url || new URL('../../vendor/elheif/elheif-wasm.js', import.meta.url).href);
      if (typeof globalThis.__init__ELHEIF_MODULE !== 'function') throw new Error('the HEIC codec did not load');
      const M = {};
      const ready = new Promise((res, rej) => {
        M.onRuntimeInitialized = res;
        M.onAbort = (why) => rej(new Error('the HEIC codec could not start: ' + why));
        try { globalThis.__init__ELHEIF_MODULE(M); } catch (e) { rej(new Error('the HEIC codec could not start: ' + e.message)); }
      });
      await ready;
      return M;
    })();
  }
  return modPromise;
}

export async function ensureHeic(url) { await load(url); }

/** HEIC bytes -> { width, height, data: Uint8ClampedArray RGBA } (the primary image, rotation/mirror already applied) */
export async function decodeHeic(bytes) {
  const M = await load();
  const r = M.jsDecodeImage(bytes);
  if (r.err) throw new Error('HEIC decode failed: ' + r.err);
  if (!r.data || !r.data.length) throw new Error('HEIC has no image');
  // the first image is the primary one; copy it out of the WebAssembly heap
  const img = r.data[0];
  return { width: img.width, height: img.height, data: toRgba(img.data, img.width, img.height) };
}

/** libheif hands back RGB for opaque images and RGBA with alpha, possibly with padded rows: normalise to tight RGBA. */
function toRgba(src, w, h) {
  const n = w * h;
  // elheif returns tightly packed RGBA; its buffer can be longer than the picture (a reused heap view), so take the first w*h*4 bytes
  if (src.length >= n * 4) return new Uint8ClampedArray(src.subarray(0, n * 4));
  const stride = src.length / h;
  if (!Number.isInteger(stride)) throw new Error('HEIC decode returned an unexpected pixel layout');
  const bpp = stride >= w * 4 ? 4 : 3;
  const out = new Uint8ClampedArray(n * 4);
  for (let y = 0; y < h; y++) {
    let s = y * stride, d = y * w * 4;
    for (let x = 0; x < w; x++, s += bpp, d += 4) {
      out[d] = src[s]; out[d + 1] = src[s + 1]; out[d + 2] = src[s + 2]; out[d + 3] = bpp === 4 ? src[s + 3] : 255;
    }
  }
  return out;
}

/** RGBA pixels -> HEIC bytes. exif: TIFF block to attach (or null). */
export async function encodeHeic(rgba, width, height, exif = null) {
  const M = await load();
  if (width * height > 64e6) throw new Error('photo too large to encode as HEIC in the browser (over 64 megapixels)');
  const r = M.jsEncodeImage(rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength), width, height);
  if (r.err) throw new Error('HEIC encode failed: ' + r.err);
  return rewriteHeif(new Uint8Array(r.data), { dropAlpha: true, exif: exif || undefined });
}
