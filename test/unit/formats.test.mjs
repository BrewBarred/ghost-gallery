// Unit tests for the file-format layer. Run: node --test test/unit/   (after: python3 test/make-fixtures.py test/fixtures/generated)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMeta, applyMetaEdits, fieldsOf, exifForReencode } from '../../web/js/formats/metadata.js';
import * as jpeg from '../../web/js/formats/jpeg.js';
import * as heif from '../../web/js/formats/heif.js';
import { Tiff, emptyTiff, TYPES } from '../../web/js/formats/tiff.js';
import { Xmp, NS } from '../../web/js/formats/xmp.js';
import { rangeReader, equalBytes } from '../../web/js/formats/bytes.js';
import { compose, fromExif, toExif, rotate, flipH, flipV, mapRect } from '../../web/js/edit/geometry.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'generated');
const load = (n) => new Uint8Array(fs.readFileSync(path.join(DIR, n)));
export const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.out');
fs.mkdirSync(OUT, { recursive: true });

/** bytes from the start of the first scan to the end of the file: image data + trailer */
function imageAndTrailer(u8) { const h = jpeg.parseHeader(u8); return u8.subarray(h.sosOffset); }

test('reads camera JPEG metadata', async () => {
  const m = await readMeta(load('camera.jpg'), 'camera.jpg');
  assert.equal(m.fmt, 'jpeg');
  assert.equal(m.orientation, 6);
  assert.equal(m.width, 480); assert.equal(m.height, 640);   // displayed sideways-corrected
  assert.equal(m.make, 'samsung'); assert.equal(m.model, 'SM-S918B');
  assert.equal(new Date(m.taken).toISOString(), '2024-05-05T19:08:09.000Z');   // 07:08:09 at +12:00
  assert.ok(m.gps && Math.abs(m.gps.lat + 36.841667) < 1e-4 && Math.abs(m.gps.lon - 174.76) < 1e-4, JSON.stringify(m.gps));
  assert.ok(m.thumbnail && m.thumbnail[0] === 0xff && m.thumbnail[1] === 0xd8, 'embedded thumbnail is a JPEG');
  assert.equal(m.motion, null);
  const f = fieldsOf(m);
  assert.ok(f.find((x) => x.key === 'gps'));
  assert.ok(f.find((x) => x.label === 'Date taken' && x.edit === 'date'));
  assert.ok(f.find((x) => x.label.startsWith('Maker note') && x.edit === false));
});

test('privacy presets remove what they say and keep the image data byte-for-byte', async () => {
  const src = load('camera.jpg');
  const loc = applyMetaEdits(src, 'jpeg', { presets: ['location'] });
  let m = await readMeta(loc);
  assert.equal(m.gps, null);
  assert.ok(m.taken, 'dates stay');
  assert.ok(equalBytes(imageAndTrailer(loc), imageAndTrailer(src)), 'image data unchanged');
  assert.ok(m.tiff.get('exif', 0x927c), 'maker note still there');

  const time = applyMetaEdits(src, 'jpeg', { presets: ['time'] });
  m = await readMeta(time);
  assert.equal(m.taken, null);
  assert.equal(m.tiff.get('exif', 0x9003), null);
  assert.equal(m.tiff.get('ifd0', 0x0132), null);
  assert.equal(m.tiff.get('gps', 0x001d), null, 'GPS date stamp removed too');
  assert.ok(m.gps, 'location stays');

  const cam = applyMetaEdits(src, 'jpeg', { presets: ['camera'] });
  m = await readMeta(cam);
  assert.equal(m.make, null); assert.equal(m.model, null);
  assert.equal(m.tiff.get('exif', 0x927c), null); assert.equal(m.tiff.get('exif', 0xa431), null);
  assert.ok(m.tiff.get('exif', 0x829a), 'exposure kept');

  const all = applyMetaEdits(src, 'jpeg', { presets: ['all'] });
  m = await readMeta(all);
  assert.equal(m.orientation, 6, 'orientation survives "remove all" so the photo stays upright');
  assert.equal(m.make, null); assert.equal(m.taken, null); assert.equal(m.gps, null);
  assert.deepEqual([...m.tiff.all()].map((x) => x.tag), [0x0112]);
  assert.ok(equalBytes(imageAndTrailer(all), imageAndTrailer(src)));
  fs.writeFileSync(path.join(OUT, 'camera-all-removed.jpg'), all);
});

test('XMP and IPTC presets', async () => {
  const src = load('xmp-iptc.jpg');
  let m = await readMeta(src);
  assert.equal(m.rating, 4);
  assert.deepEqual(m.keywords, ['beach', 'sunset']);
  assert.ok(m.iptc.find((d) => d.key === '2:90' && d.value === 'Auckland'));
  const out = applyMetaEdits(src, 'jpeg', { presets: ['location', 'time'] });
  m = await readMeta(out);
  assert.equal(m.xmp.get(NS.photoshop, 'City'), null);
  assert.equal(m.xmp.get(NS.exif, 'GPSLatitude'), null);
  assert.equal(m.xmp.get(NS.xmp, 'CreateDate'), null);
  assert.equal(m.xmp.get(NS.xmp, 'Rating'), '4', 'rating kept');
  assert.deepEqual(m.keywords, ['beach', 'sunset'], 'keywords kept');
  assert.equal(m.iptc.find((d) => d.key === '2:90'), undefined);
  assert.equal(m.iptc.find((d) => d.key === '2:55'), undefined);
  assert.ok(m.iptc.find((d) => d.key === '2:25'));
  const all = applyMetaEdits(src, 'jpeg', { presets: ['all'] });
  m = await readMeta(all);
  assert.equal(m.xmp, null); assert.deepEqual(m.iptc, []); assert.equal(m.tiff, null);
  fs.writeFileSync(path.join(OUT, 'xmp-iptc-cleaned.jpg'), out);
});

test('set and remove single fields', async () => {
  const src = load('plain-progressive.jpg');
  let out = applyMetaEdits(src, 'jpeg', { set: [{ key: 'exif:ifd0:270', value: 'Café at dawn ☕' }, { key: 'exif:exif:36867', value: '2020:02:02 02:02:02' }, { key: 'gps', value: { lat: -41.2865, lon: 174.7762 } }] });
  let m = await readMeta(out);
  assert.equal(m.tiff.get('ifd0', 0x010e), 'Café at dawn ☕');
  assert.equal(new Date(m.taken).getFullYear(), 2020);
  assert.ok(Math.abs(m.gps.lat + 41.2865) < 1e-5 && Math.abs(m.gps.lon - 174.7762) < 1e-5);
  out = applyMetaEdits(out, 'jpeg', { remove: ['exif:ifd0:270', 'gps'] });
  m = await readMeta(out);
  assert.equal(m.tiff.get('ifd0', 0x010e), null);
  assert.equal(m.gps, null);
  assert.ok(m.taken);
  out = applyMetaEdits(out, 'jpeg', { set: [{ key: 'xmp:http://ns.adobe.com/xap/1.0/ Rating', value: '5' }] });
  m = await readMeta(out);
  assert.equal(m.rating, 5);
  fs.writeFileSync(path.join(OUT, 'progressive-edited.jpg'), out);
});

test('TIFF editor appends instead of moving data (maker note offsets stay valid)', () => {
  const src = load('camera.jpg');
  const tiffBytes = jpeg.exifTiff(src);
  const t = new Tiff(tiffBytes);
  const mn = t.entry('exif', 0x927c);
  const mnBefore = t.value(mn);
  const mnAt = mn.valueAt;
  t.set('ifd0', 0x010e, TYPES.ASCII, 'a much longer description than anything that was there before');
  t.set('ifd0', 0x8298, TYPES.ASCII, '© Someone');   // new entry -> IFD0 copied to the end
  t.remove('exif', 0x9004);
  const t2 = new Tiff(t.bytes());
  const mn2 = t2.entry('exif', 0x927c);
  assert.equal(mn2.valueAt, mnAt, 'maker note did not move');
  assert.ok(equalBytes(t2.value(mn2), mnBefore));
  assert.equal(t2.get('ifd0', 0x8298), '© Someone');
  assert.equal(t2.get('exif', 0x9004), null);
  assert.ok(t2.ifds.ifd1, 'thumbnail directory still linked');
});

test('orientation-only edit is lossless', async () => {
  const src = load('camera.jpg');   // orientation 6
  const t = compose(fromExif(6), rotate(90));   // rotate a further 90 clockwise
  assert.equal(toExif(t), 3);
  const out = applyMetaEdits(src, 'jpeg', { orientation: toExif(t) });
  const m = await readMeta(out);
  assert.equal(m.orientation, 3);
  assert.ok(equalBytes(imageAndTrailer(out), imageAndTrailer(src)));
  fs.writeFileSync(path.join(OUT, 'camera-rot180.jpg'), out);
});

test('geometry: compositions match EXIF semantics', () => {
  for (let o = 1; o <= 8; o++) assert.equal(toExif(fromExif(o)), o);
  assert.equal(toExif(compose(rotate(90), rotate(90))), 3);
  assert.equal(toExif(compose(rotate(90), rotate(-90))), 1);
  assert.equal(toExif(compose(flipH(), flipH())), 1);
  assert.equal(toExif(flipV()), 4);
  assert.equal(toExif(compose(rotate(90), flipH())), 5);   // rotate then mirror = transpose
  assert.equal(toExif(compose(flipH(), rotate(90))), 7);
  const r = mapRect({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, rotate(90));
  assert.deepEqual(Object.values(r).map((v) => +v.toFixed(6)), [0.4, 0.1, 0.4, 0.3]);
  const back = mapRect(mapRect(mapRect(r, rotate(90)), rotate(90)), rotate(90));
  assert.deepEqual(Object.values(back).map((v) => +v.toFixed(6)), [0.1, 0.2, 0.3, 0.4]);
});

test('motion photos are detected and their video located', async () => {
  const clip = load('clip.mp4');
  for (const [name, kind] of [['motion-google.jpg', 'google'], ['motion-samsung.jpg', 'samsung'], ['motion-microvideo.jpg', 'microvideo']]) {
    const u8 = load(name);
    const m = await readMeta(u8, name);
    assert.ok(m.motion, name);
    assert.equal(m.motion.kind, kind, name);
    assert.equal(m.motion.supported, true, name);
    assert.ok(equalBytes(u8.subarray(m.motion.start, m.motion.start + m.motion.length), clip), name + ' video bytes');
  }
  const broken = await readMeta(load('motion-broken.jpg'));
  assert.deepEqual({ kind: broken.motion.kind, supported: broken.motion.supported }, { kind: 'unknown', supported: false });
  assert.equal((await readMeta(load('camera.jpg'))).motion, null);
  const sefOnly = await readMeta(load('samsung-sef-only.jpg'));
  assert.equal(sefOnly.motion, null);
  assert.deepEqual(sefOnly.sef, ['Image_UTC_Data']);
});

test('metadata edits on motion photos keep the video and its XMP links', async () => {
  for (const name of ['motion-google.jpg', 'motion-samsung.jpg', 'motion-microvideo.jpg']) {
    const src = load(name);
    const before = await readMeta(src, name);
    const out = applyMetaEdits(src, 'jpeg', { presets: ['all'] }, { motion: before.motion });
    const after = await readMeta(out, name);
    assert.ok(after.motion && after.motion.supported, name + ' still a motion photo');
    assert.ok(equalBytes(out.subarray(after.motion.start, after.motion.start + after.motion.length), load('clip.mp4')), name + ' video identical');
    assert.equal(after.gps, null, name);
    if (name === 'motion-google.jpg') assert.equal(after.xmp.get(NS.exif, 'GPSLatitude'), null, 'XMP location gone');
    fs.writeFileSync(path.join(OUT, 'clean-' + name), out);
  }
  // Samsung extra data with only a timestamp is dropped by the "time" preset when there is no video in it
  const s = load('samsung-sef-only.jpg');
  const out = applyMetaEdits(s, 'jpeg', { presets: ['time'] }, { motion: null });
  assert.deepEqual((await readMeta(out)).sef, []);
});

test('PNG and WebP metadata', async () => {
  let m = await readMeta(load('meta.png'), 'meta.png');
  assert.equal(m.fmt, 'png');
  assert.equal(new Date(m.taken).getFullYear(), 2022);
  assert.ok(m.gps);
  assert.ok(m.pngText.find((t) => t.key === 'Creation Time'));
  let out = applyMetaEdits(load('meta.png'), 'png', { presets: ['all'] });
  m = await readMeta(out, 'x.png');
  assert.equal(m.tiff, null); assert.equal(m.xmp, null); assert.deepEqual(m.pngText, []);
  out = applyMetaEdits(load('meta.png'), 'png', { presets: ['location'] });
  m = await readMeta(out, 'x.png');
  assert.equal(m.gps, null); assert.ok(m.taken);
  fs.writeFileSync(path.join(OUT, 'meta-location-removed.png'), out);

  m = await readMeta(load('meta.webp'), 'meta.webp');
  assert.equal(m.fmt, 'webp');
  assert.equal(m.width, 400);
  assert.ok(m.gps); assert.equal(new Date(m.taken).getFullYear(), 2021);
  out = applyMetaEdits(load('meta.webp'), 'webp', { presets: ['location', 'camera'] });
  m = await readMeta(out, 'x.webp');
  assert.equal(m.gps, null); assert.equal(m.make, null); assert.ok(m.taken);
  fs.writeFileSync(path.join(OUT, 'meta-cleaned.webp'), out);
});

test('HEIC: read Exif, rewrite with new Exif', async () => {
  const src = load('camera.heic');
  let m = await readMeta(src, 'camera.heic');
  assert.equal(m.fmt, 'heic');
  assert.equal(new Date(m.taken).getUTCFullYear(), 2024);
  assert.ok(m.gps);
  assert.equal(m.make, 'samsung');
  const out = applyMetaEdits(src, 'heic', { presets: ['location'] });
  m = await readMeta(out, 'x.heic');
  assert.equal(m.gps, null);
  assert.ok(m.taken);
  fs.writeFileSync(path.join(OUT, 'camera-location-removed.heic'), out);
  const again = heif.parseHeif(out);
  assert.equal(again.info.primaryType, 'hvc1');
});

test('exif for re-encoded copies resets orientation and drops the stale thumbnail', () => {
  const tb = jpeg.exifTiff(load('camera.jpg'));
  const t = new Tiff(exifForReencode(tb, 300, 200));
  assert.equal(t.get('ifd0', 0x0112), 1);
  assert.equal(t.ifds.ifd1, null);
  assert.equal(t.get('ifd0', 0x010f), 'samsung');
});

test('empty TIFF can be built up from nothing', () => {
  const t = new Tiff(emptyTiff());
  t.set('ifd0', 0x0112, TYPES.SHORT, 8);
  t.set('exif', 0x9003, TYPES.ASCII, '2001:02:03 04:05:06');
  const t2 = new Tiff(t.bytes());
  assert.equal(t2.get('ifd0', 0x0112), 8);
  assert.equal(t2.get('exif', 0x9003), '2001:02:03 04:05:06');
});

test('XMP round trip keeps unknown content', () => {
  const x = new Xmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:foo="urn:foo" foo:a="1 &amp; 2"><foo:b>x &lt; y</foo:b></rdf:Description></rdf:RDF></x:xmpmeta>');
  assert.equal(x.get('urn:foo', 'a'), '1 & 2');
  assert.equal(x.get('urn:foo', 'b'), 'x < y');
  x.set(NS.xmp, 'Rating', '3');
  const y = new Xmp(x.toString());
  assert.equal(y.get(NS.xmp, 'Rating'), '3');
  assert.equal(y.get('urn:foo', 'b'), 'x < y');
});

test('range reader only reads what it needs', async () => {
  const u8 = load('motion-samsung.jpg');
  let bytes = 0;
  const r = rangeReader(u8);
  const counting = { size: r.size, read: async (s, e) => { bytes += e - s; return r.read(s, e); } };
  const { detectMotion } = await import('../../web/js/formats/motion.js');
  const res = await detectMotion(counting, null);
  assert.equal(res.kind, 'samsung');
  assert.ok(bytes < 2000, 'read ' + bytes + ' bytes');
});

test('HEIC rotation is lossless (irot property only)', async () => {
  const src = load('camera.heic');
  const before = heif.parseHeif(src);
  const out = heif.rewriteHeif(src, { rotateCw: 1 });
  const after = heif.parseHeif(out);
  assert.equal((before.info.rotation - after.info.rotation + 360) % 360, 90, 'one quarter turn clockwise = irot one step lower');
  const mdat = (u8) => { const b = heif.readBoxes(u8, 0, u8.length).find((x) => x.type === 'mdat'); return u8.subarray(b.start, b.end); };
  const hevc = (u8, p) => heif.itemData(u8, p.meta, p.info.primaryId);
  assert.ok(equalBytes(hevc(src, before), hevc(out, after)), 'compressed image data identical');
  assert.ok(mdat(out).length > 0);
  fs.writeFileSync(path.join(OUT, 'camera-rot90.heic'), out);
});
