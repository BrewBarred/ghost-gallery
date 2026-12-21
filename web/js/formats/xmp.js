// XMP (Adobe's XML metadata) reading and editing: list properties, remove by preset, set simple properties.
import { parseXml, serializeXml, walkXml, splitName, escapeAttr } from './xml.js';
import { td, te } from './bytes.js';

export const NS = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  x: 'adobe:ns:meta/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  xmpMM: 'http://ns.adobe.com/xap/1.0/mm/',
  exif: 'http://ns.adobe.com/exif/1.0/',
  exifEX: 'http://cipa.jp/exif/1.0/',
  tiff: 'http://ns.adobe.com/tiff/1.0/',
  aux: 'http://ns.adobe.com/exif/1.0/aux/',
  photoshop: 'http://ns.adobe.com/photoshop/1.0/',
  dc: 'http://purl.org/dc/elements/1.1/',
  Iptc4xmpCore: 'http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/',
  Iptc4xmpExt: 'http://iptc.org/std/Iptc4xmpExt/2008-02-29/',
  GCamera: 'http://ns.google.com/photos/1.0/camera/',
  Container: 'http://ns.google.com/photos/1.0/container/',
  Item: 'http://ns.google.com/photos/1.0/container/item/',
  GImage: 'http://ns.google.com/photos/1.0/image/',
  hdrgm: 'http://ns.adobe.com/hdr-gain-map/1.0/',
};
const PREFIX_OF = Object.fromEntries(Object.entries(NS).map(([p, u]) => [u, p]));

// Properties that describe the motion-photo video; kept when "remove all" runs on a motion photo, so the video stays linked.
const MOTION_KEEP = (ns, local) => (ns === NS.GCamera && /^(MotionPhoto|MicroVideo)/.test(local)) || ns === NS.Container || ns === NS.Item;
// Gain map / HDR data describes how the picture itself is displayed: never treated as personal metadata.
const IMAGE_KEEP = (ns) => ns === NS.hdrgm || ns === NS.GImage;

export const PRESETS = {
  location: (ns, local) => (ns === NS.exif && local.startsWith('GPS') && !/^GPS(TimeStamp|DateStamp)$/.test(local))
    || (ns === NS.photoshop && /^(City|State|Country)$/.test(local))
    || (ns === NS.Iptc4xmpCore && /^(Location|CountryCode)$/.test(local))
    || (ns === NS.Iptc4xmpExt && /^Location(Created|Shown)$/.test(local)),
  time: (ns, local) => (ns === NS.xmp && /^(CreateDate|ModifyDate|MetadataDate)$/.test(local))
    || (ns === NS.exif && /^(DateTimeOriginal|DateTimeDigitized|GPSTimeStamp|GPSDateStamp|SubSecTime.*)$/.test(local))
    || (ns === NS.photoshop && local === 'DateCreated') || (ns === NS.xmpMM && local === 'History'),
  camera: (ns, local) => (ns === NS.tiff && /^(Make|Model|Software)$/.test(local)) || (ns === NS.xmp && local === 'CreatorTool')
    || ns === NS.aux || (ns === NS.exifEX && /^(BodySerialNumber|LensMake|LensModel|LensSerialNumber|CameraOwnerName|LensSpecification)$/.test(local))
    || (ns === NS.exif && local === 'MakerNote'),
  all: (ns, local) => !MOTION_KEEP(ns, local) && !IMAGE_KEEP(ns),
};

export class Xmp {
  constructor(bytesOrString) {
    const src = typeof bytesOrString === 'string' ? bytesOrString : td.decode(bytesOrString);
    this.root = parseXml(src);
  }

  /** rdf:Description elements */
  descriptions() {
    const out = [];
    walkXml(this.root, (el, ns) => { const [p, l] = splitName(el.name); if (l === 'Description' && ns[p] === NS.rdf) out.push({ el, ns }); });
    return out;
  }

  /** [{ns, prefix, local, value, kind:'attr'|'el'}] for every top-level property. */
  props() {
    const out = [];
    for (const { el, ns } of this.descriptions()) {
      for (const [k, v] of el.attrs) {
        if (k === 'xmlns' || k.startsWith('xmlns:')) continue;
        const [p, l] = splitName(k);
        if (ns[p] === NS.rdf) continue;
        out.push({ ns: ns[p] || '', prefix: p, local: l, value: v, kind: 'attr' });
      }
      for (const c of el.children) {
        if (c.type !== 'el') continue;
        const scope = localScope(c, ns);
        const [p, l] = splitName(c.name);
        out.push({ ns: scope[p] || '', prefix: p, local: l, value: valueOf(c, scope), kind: 'el' });
      }
    }
    return out;
  }

  get(nsUri, local) {
    const p = this.props().find((x) => x.ns === nsUri && x.local === local);
    return p ? p.value : null;
  }

  /** Remove every top-level property for which pred(nsUri, local) is true. Returns how many were removed. */
  remove(pred) {
    let n = 0;
    for (const { el, ns } of this.descriptions()) {
      const before = el.attrs.length;
      el.attrs = el.attrs.filter(([k]) => {
        if (k === 'xmlns' || k.startsWith('xmlns:')) return true;
        const [p, l] = splitName(k);
        if (ns[p] === NS.rdf) return true;
        return !pred(ns[p] || '', l);
      });
      n += before - el.attrs.length;
      const kids = el.children.length;
      el.children = el.children.filter((c) => {
        if (c.type !== 'el') return true;
        const scope = localScope(c, ns);
        const [p, l] = splitName(c.name);
        return !pred(scope[p] || '', l);
      });
      n += kids - el.children.length;
    }
    return n;
  }

  /** Set a simple (text) property as an attribute on the first rdf:Description, declaring its namespace if needed. */
  set(nsUri, local, value) {
    this.remove((ns, l) => ns === nsUri && l === local);
    let d = this.descriptions()[0];
    if (!d) {
      this.root = parseXml(EMPTY_PACKET);
      d = this.descriptions()[0];
    }
    let prefix = Object.keys(d.ns).find((p) => d.ns[p] === nsUri);
    if (prefix === undefined) {
      prefix = PREFIX_OF[nsUri] || 'ns' + Math.floor(Math.random() * 1e6);
      d.el.attrs.push([`xmlns:${prefix}`, nsUri]);
    }
    d.el.attrs.push([`${prefix}:${local}`, String(value)]);
  }

  isEmpty() { return this.props().length === 0; }
  toString() { return serializeXml(this.root); }
  toBytes() { return te.encode(this.toString()); }
}

function localScope(el, ns) {
  if (!el.attrs.some(([k]) => k.startsWith('xmlns'))) return ns;
  const s = { ...ns };
  for (const [k, v] of el.attrs) if (k === 'xmlns') s[''] = v; else if (k.startsWith('xmlns:')) s[k.slice(6)] = v;
  return s;
}

/** Text value, or array for rdf:Seq/Bag/Alt, or a short description of a nested structure. */
function valueOf(el, ns) {
  const kids = el.children.filter((c) => c.type === 'el');
  if (!kids.length) {
    const resAttr = el.attrs.find(([k]) => { const [p, l] = splitName(k); return ns[p] === NS.rdf && l === 'resource'; });
    if (resAttr) return resAttr[1];
    const own = el.attrs.filter(([k]) => { if (k.startsWith('xmlns')) return false; const [p] = splitName(k); return ns[p] !== NS.rdf; });
    if (own.length) return Object.fromEntries(own);   // a structure written as attributes (e.g. Container:Item)
    return el.children.filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
  }
  if (kids.length === 1) {
    const [p, l] = splitName(kids[0].name);
    if (ns[p] === NS.rdf && (l === 'Seq' || l === 'Bag' || l === 'Alt')) {
      return kids[0].children.filter((c) => c.type === 'el').map((li) => valueOf(li, localScope(li, ns)));
    }
  }
  const fields = {};
  for (const k of kids) fields[k.name] = valueOf(k, localScope(k, ns));
  for (const [k, v] of el.attrs) if (!k.startsWith('xmlns') && !k.startsWith('rdf:')) fields[k] = v;
  return fields;
}

export const EMPTY_PACKET = '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>'
  + '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
  + '<rdf:Description rdf:about=""/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';

/** Facts the gallery cares about, read from XMP. */
export function xmpFacts(xmp) {
  const g = (ns, l) => xmp.get(ns, l);
  const num = (v) => (v == null || v === '' ? null : Number(v));
  const facts = {
    motionPhoto: g(NS.GCamera, 'MotionPhoto') === '1',
    microVideo: g(NS.GCamera, 'MicroVideo') === '1',
    microVideoOffset: num(g(NS.GCamera, 'MicroVideoOffset')),
    containerItems: [],
    rating: num(g(NS.xmp, 'Rating')),
    dateTaken: g(NS.exif, 'DateTimeOriginal') || g(NS.photoshop, 'DateCreated') || g(NS.xmp, 'CreateDate') || null,
    keywords: (() => { const v = g(NS.dc, 'subject'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; })(),
  };
  const dir = g(NS.Container, 'Directory');
  if (Array.isArray(dir)) {
    for (const li of dir) {
      // each li is {Container:Item: {...}} or attributes directly
      const it = li && typeof li === 'object' ? (Object.entries(li).find(([k]) => /(^|:)Item$/.test(k)) || [null, li])[1] : null;
      if (!it || typeof it !== 'object') continue;
      const pick = (name) => { const e = Object.entries(it).find(([k]) => k.endsWith(':' + name) || k === name); return e ? e[1] : null; };
      facts.containerItems.push({ mime: pick('Mime'), semantic: pick('Semantic'), length: num(pick('Length')), padding: num(pick('Padding')) || 0 });
    }
  }
  return facts;
}

export const escapeForAttr = escapeAttr;
