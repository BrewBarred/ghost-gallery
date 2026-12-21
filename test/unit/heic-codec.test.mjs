// The bundled HEIC codec (elheif): encode, tidy (drop alpha, attach Exif), decode. Output is checked with libheif via Python in test/verify.py.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeHeic, decodeHeic, ensureHeic } from '../../web/js/formats/heic-codec.js';
import { readMeta } from '../../web/js/formats/metadata.js';
import { parseHeif } from '../../web/js/formats/heif.js';
import * as jpeg from '../../web/js/formats/jpeg.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'test', '.out');
fs.mkdirSync(OUT, { recursive: true });

test('encode RGBA to HEIC with Exif and no alpha plane, then decode it', async () => {
  await ensureHeic(pathToFileURL(path.join(ROOT, 'web/vendor/elheif/elheif-wasm.js')).href);
  const w = 320, h = 240;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; rgba[i] = x; rgba[i + 1] = y; rgba[i + 2] = (x + y) & 255; rgba[i + 3] = 255; }
  const exif = jpeg.exifTiff(new Uint8Array(fs.readFileSync(path.join(ROOT, 'test/fixtures/generated/camera.jpg'))));
  const t0 = Date.now();
  const heic = await encodeHeic(rgba, w, h, exif);
  const ms = Date.now() - t0;
  fs.writeFileSync(path.join(OUT, 'encoded.heic'), heic);
  const p = parseHeif(heic);
  assert.equal(p.info.alphaIds.length, 0, 'no alpha plane');
  assert.ok(p.info.exifId, 'has Exif item');
  const m = await readMeta(heic, 'x.heic');
  assert.equal(m.make, 'samsung');
  assert.equal(m.width, 320); assert.equal(m.height, 240);
  const d = await decodeHeic(heic);
  assert.equal(d.width, 320); assert.equal(d.height, 240);
  let err = 0;
  for (let i = 0; i < rgba.length; i += 4) err += Math.abs(d.data[i] - rgba[i]) + Math.abs(d.data[i + 1] - rgba[i + 1]);
  const mean = err / (w * h * 2);
  assert.ok(mean < 6, 'mean error ' + mean.toFixed(2));
  console.log(`# encoded 320x240 in ${ms} ms, ${heic.length} bytes, mean abs error ${mean.toFixed(2)}`);
});
