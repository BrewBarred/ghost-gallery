// Motion photos: a still photo with a short video stored inside the same file.
//   Google / newer Samsung: XMP GCamera:MotionPhoto=1 + Container:Directory (video = the last Item:Length bytes of the file)
//   Older Google:          XMP GCamera:MicroVideo=1 + GCamera:MicroVideoOffset (video starts that many bytes before the end)
//   Samsung:               "SEF" trailer at the end of the file with a block named MotionPhoto_Data holding the MP4
//   Samsung HEIC:          a top-level 'mpvd' box holding the MP4
// The gallery only treats a file as a *supported* motion photo when it finds the video and it starts with an MP4 'ftyp' box.
// Anything that says "motion photo" but doesn't check out is reported as kind 'unknown' and stays read-only.
import { ascii, u32le, u32be } from './bytes.js';

const looksLikeMp4 = (h) => h.length >= 8 && ascii(h, 4, 4) === 'ftyp';

async function verify(reader, start, length) {
  if (!(start >= 0) || !(length > 16) || start + length > reader.size) return false;
  return looksLikeMp4(await reader.read(start, start + 12));
}

/** Samsung SEF trailer: [{name, start, length}] for every data block, or [] */
export async function readSef(reader) {
  if (reader.size < 16) return [];
  const tail = await reader.read(reader.size - 8, reader.size);
  if (ascii(tail, 4, 4) !== 'SEFT') return [];
  const dirLen = u32le(tail, 0);
  const sefh = reader.size - 8 - dirLen;
  if (dirLen < 12 || dirLen > 1 << 20 || sefh < 0) return [];
  const dir = await reader.read(sefh, sefh + dirLen);
  if (ascii(dir, 0, 4) !== 'SEFH') return [];
  const count = u32le(dir, 8);
  const blocks = [];
  for (let i = 0; i < count && 12 + i * 12 + 12 <= dir.length; i++) {
    const e = 12 + i * 12;
    const offset = u32le(dir, e + 4), length = u32le(dir, e + 8);
    const start = sefh - offset;
    if (start < 0 || length < 8) continue;
    const head = await reader.read(start, start + Math.min(length, 8 + 256));
    const nameLen = u32le(head, 4);
    if (nameLen > 256 || 8 + nameLen > length) continue;
    const name = ascii(head, 8, nameLen);
    blocks.push({ name, start: start + 8 + nameLen, length: length - 8 - nameLen, blockStart: start });
  }
  return blocks;
}

/**
 * @param reader  rangeReader over the file
 * @param facts   xmpFacts() of the file's XMP (or null)
 * @param heifTop top-level HEIF box list (for HEIC files) or null
 * @returns null | { kind, start, length, supported, sef? }
 */
export async function detectMotion(reader, facts, heifTop = null) {
  if (heifTop) {
    let p = 0;
    for (const b of heifTop) {
      if (b.type === 'mpvd' && (await verify(reader, p + 8, b.size - 8))) return { kind: 'samsung-heic', start: p + 8, length: b.size - 8, supported: true };
      p += b.size;
    }
    return heifTop.some((b) => b.type === 'mpvd') ? { kind: 'unknown', supported: false } : null;
  }
  const claims = facts && (facts.motionPhoto || facts.microVideo);
  if (facts && facts.motionPhoto && facts.containerItems.length) {
    const vid = facts.containerItems.find((x) => x.semantic === 'MotionPhoto' || /^video\//.test(x.mime || ''));
    if (vid && vid.length) {
      // the video is the last item; any padding listed for it is at the very end
      const start = reader.size - vid.length - (vid.padding || 0);
      if (await verify(reader, start, vid.length)) return { kind: 'google', start, length: vid.length, supported: true };
    }
  }
  if (facts && facts.microVideo && facts.microVideoOffset) {
    const start = reader.size - facts.microVideoOffset;
    if (await verify(reader, start, facts.microVideoOffset)) return { kind: 'microvideo', start, length: facts.microVideoOffset, supported: true };
  }
  const sef = await readSef(reader);
  const mp = sef.find((b) => b.name === 'MotionPhoto_Data');
  if (mp && (await verify(reader, mp.start, mp.length))) return { kind: 'samsung', start: mp.start, length: mp.length, supported: true, sef: sef.map((b) => b.name) };
  if (claims || mp) return { kind: 'unknown', supported: false, sef: sef.map((b) => b.name) };
  return null;
}

/** Length of an MP4 starting at `start` by walking its top-level boxes (for sanity checks). */
export async function mp4Length(reader, start, max = reader.size - start) {
  let p = start;
  while (p + 8 <= start + max) {
    const h = await reader.read(p, p + 16);
    let size = u32be(h, 0);
    if (size === 1) size = u32be(h, 8) * 4294967296 + u32be(h, 12);
    if (size === 0) return start + max - start;
    if (size < 8 || !/^[a-zA-Z0-9 ]{4}$/.test(ascii(h, 4, 4))) break;
    p += size;
  }
  return p - start;
}
