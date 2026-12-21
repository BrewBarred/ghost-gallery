// IPTC-IIM inside a JPEG APP13 "Photoshop 3.0" block: read the datasets, remove some, write it back.
import { asciiBytes, concat, u16be, u32be, w16be, w32be, td } from './bytes.js';

export const DATASETS = {
  '2:5': ['Title', 'description'], '2:15': ['Category', 'description'], '2:25': ['Keywords', 'description'],
  '2:40': ['Instructions', 'description'], '2:55': ['Date created', 'time'], '2:60': ['Time created', 'time'],
  '2:62': ['Digital creation date', 'time'], '2:63': ['Digital creation time', 'time'], '2:65': ['Program', 'camera'],
  '2:80': ['By-line (author)', 'description'], '2:85': ['By-line title', 'description'], '2:90': ['City', 'location'],
  '2:92': ['Sub-location', 'location'], '2:95': ['State/Province', 'location'], '2:100': ['Country code', 'location'],
  '2:101': ['Country', 'location'], '2:105': ['Headline', 'description'], '2:110': ['Credit', 'description'],
  '2:115': ['Source', 'description'], '2:116': ['Copyright notice', 'description'], '2:120': ['Caption', 'description'],
};
export const PRESET_DATASETS = {
  location: ['2:90', '2:92', '2:95', '2:100', '2:101'],
  time: ['2:55', '2:60', '2:62', '2:63'],
  camera: ['2:65'],
};

const SIG = 'Photoshop 3.0\0';

/** Parse an APP13 payload (after FFED + length). Returns {resources:[{id, name, data}]}, or null. */
export function parseIrb(payload) {
  if (payload.length < SIG.length || String.fromCharCode(...payload.subarray(0, SIG.length)) !== SIG) return null;
  const resources = [];
  let p = SIG.length;
  while (p + 12 <= payload.length) {
    if (String.fromCharCode(payload[p], payload[p + 1], payload[p + 2], payload[p + 3]) !== '8BIM') break;
    const id = u16be(payload, p + 4);
    const nameLen = payload[p + 6];
    let q = p + 7 + nameLen;
    if ((nameLen + 1) % 2) q++;   // pascal string padded to even length
    const size = u32be(payload, q);
    const data = payload.slice(q + 4, q + 4 + size);
    resources.push({ id, name: payload.slice(p + 6, p + 7 + nameLen), data });
    p = q + 4 + size + (size % 2);
  }
  return { resources };
}

export function buildIrb(irb) {
  const parts = [asciiBytes(SIG)];
  for (const r of irb.resources) {
    const head = new Uint8Array(6);
    head.set(asciiBytes('8BIM')); w16be(head, 4, r.id);
    const name = r.name.length % 2 ? concat([r.name, new Uint8Array(1)]) : r.name;   // length byte + chars, padded to even
    const size = new Uint8Array(4); w32be(size, 0, r.data.length);
    parts.push(head, name, size, r.data);
    if (r.data.length % 2) parts.push(new Uint8Array(1));
  }
  return concat(parts);
}

/** IIM datasets from resource 0x0404: [{key:'2:25', value}] */
export function parseIim(data) {
  const out = [];
  let p = 0;
  while (p + 5 <= data.length && data[p] === 0x1c) {
    const rec = data[p + 1], ds = data[p + 2];
    let len = u16be(data, p + 3), h = 5;
    if (len & 0x8000) { const n = len & 0x7fff; len = 0; for (let i = 0; i < n; i++) len = len * 256 + data[p + 5 + i]; h += n; }
    out.push({ key: `${rec}:${ds}`, raw: data.slice(p, p + h + len), value: td.decode(data.subarray(p + h, p + h + len)) });
    p += h + len;
  }
  return out;
}

/** Remove datasets whose key is in `keys` (or all when keys === 'all'). Returns the new APP13 payload, or null if nothing remains. */
export function removeIptc(payload, keys) {
  const irb = parseIrb(payload);
  if (!irb) return payload;
  for (const r of irb.resources) {
    if (r.id !== 0x0404) continue;
    const kept = keys === 'all' ? [] : parseIim(r.data).filter((d) => !keys.includes(d.key));
    r.data = concat(kept.map((d) => d.raw));
  }
  irb.resources = irb.resources.filter((r) => !(r.id === 0x0404 && r.data.length === 0));
  if (keys === 'all') irb.resources = irb.resources.filter((r) => r.id !== 0x0404 && r.id !== 0x040c && r.id !== 0x0409);   // IPTC + thumbnails
  return irb.resources.length ? buildIrb(irb) : null;
}

export function readIptc(payload) {
  const irb = parseIrb(payload);
  if (!irb) return [];
  const r = irb.resources.find((x) => x.id === 0x0404);
  return r ? parseIim(r.data) : [];
}
