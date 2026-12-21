// Names, groups and editing rules for EXIF tags shown in the Info panel.
// group: camera | time | location | description | image | exposure | other.  edit: 'text' | 'date' | 'number' | 'orientation' | false
const T = (name, group, edit = false) => ({ name, group, edit });

export const IFD0 = {
  0x010e: T('Description', 'description', 'text'),
  0x010f: T('Camera make', 'camera', 'text'),
  0x0110: T('Camera model', 'camera', 'text'),
  0x0112: T('Orientation', 'image', 'orientation'),
  0x011a: T('X resolution', 'image'),
  0x011b: T('Y resolution', 'image'),
  0x0128: T('Resolution unit', 'image'),
  0x0131: T('Software', 'camera', 'text'),
  0x0132: T('Date modified', 'time', 'date'),
  0x013b: T('Artist', 'description', 'text'),
  0x013c: T('Host computer', 'camera', 'text'),
  0x0213: T('YCbCr positioning', 'image'),
  0x8298: T('Copyright', 'description', 'text'),
  0x9c9b: T('Title (Windows)', 'description'),
  0x9c9c: T('Comment (Windows)', 'description'),
  0x9c9d: T('Author (Windows)', 'description'),
  0x9c9e: T('Keywords (Windows)', 'description'),
  0x9c9f: T('Subject (Windows)', 'description'),
  0x4746: T('Rating', 'description'),
  0x4749: T('Rating percent', 'description'),
  0xa401: T('Custom rendered', 'image'),
};

export const EXIF = {
  0x829a: T('Exposure time', 'exposure'),
  0x829d: T('F-number', 'exposure'),
  0x8822: T('Exposure program', 'exposure'),
  0x8827: T('ISO', 'exposure'),
  0x8830: T('Sensitivity type', 'exposure'),
  0x9000: T('EXIF version', 'other'),
  0x9003: T('Date taken', 'time', 'date'),
  0x9004: T('Date digitized', 'time', 'date'),
  0x9010: T('Time zone offset', 'time', 'text'),
  0x9011: T('Time zone offset (taken)', 'time', 'text'),
  0x9012: T('Time zone offset (digitized)', 'time', 'text'),
  0x9101: T('Components configuration', 'other'),
  0x9201: T('Shutter speed value', 'exposure'),
  0x9202: T('Aperture value', 'exposure'),
  0x9203: T('Brightness value', 'exposure'),
  0x9204: T('Exposure bias', 'exposure'),
  0x9205: T('Max aperture', 'exposure'),
  0x9206: T('Subject distance', 'exposure'),
  0x9207: T('Metering mode', 'exposure'),
  0x9208: T('Light source', 'exposure'),
  0x9209: T('Flash', 'exposure'),
  0x920a: T('Focal length', 'exposure'),
  0x927c: T('Maker note (camera-specific data)', 'camera'),
  0x9286: T('User comment', 'description'),
  0x9290: T('Sub-second time', 'time'),
  0x9291: T('Sub-second time (taken)', 'time'),
  0x9292: T('Sub-second time (digitized)', 'time'),
  0xa000: T('FlashPix version', 'other'),
  0xa001: T('Color space', 'image'),
  0xa002: T('Width (pixels)', 'image'),
  0xa003: T('Height (pixels)', 'image'),
  0xa217: T('Sensing method', 'camera'),
  0xa300: T('File source', 'camera'),
  0xa301: T('Scene type', 'camera'),
  0xa401: T('Custom rendered', 'image'),
  0xa402: T('Exposure mode', 'exposure'),
  0xa403: T('White balance', 'exposure'),
  0xa404: T('Digital zoom ratio', 'exposure'),
  0xa405: T('Focal length (35 mm)', 'exposure'),
  0xa406: T('Scene capture type', 'exposure'),
  0xa420: T('Image unique ID', 'camera', 'text'),
  0xa430: T('Camera owner', 'camera', 'text'),
  0xa431: T('Camera serial number', 'camera', 'text'),
  0xa432: T('Lens specification', 'camera'),
  0xa433: T('Lens make', 'camera', 'text'),
  0xa434: T('Lens model', 'camera', 'text'),
  0xa435: T('Lens serial number', 'camera', 'text'),
};

export const GPS = {
  0x0000: T('GPS version', 'location'),
  0x0001: T('Latitude ref', 'location'),
  0x0002: T('Latitude', 'location'),
  0x0003: T('Longitude ref', 'location'),
  0x0004: T('Longitude', 'location'),
  0x0005: T('Altitude ref', 'location'),
  0x0006: T('Altitude', 'location'),
  0x0007: T('GPS time (UTC)', 'time'),
  0x0010: T('Direction ref', 'location'),
  0x0011: T('Direction', 'location'),
  0x0012: T('Map datum', 'location'),
  0x001b: T('Positioning method', 'location'),
  0x001d: T('GPS date', 'time'),
};

export const INTEROP = { 0x0001: T('Interoperability index', 'other'), 0x0002: T('Interoperability version', 'other') };
export const IFD1 = { 0x0103: T('Thumbnail compression', 'image'), 0x0201: T('Thumbnail offset', 'image'), 0x0202: T('Thumbnail length', 'image') };

export const TABLES = { ifd0: IFD0, exif: EXIF, gps: GPS, interop: INTEROP, ifd1: IFD1 };

export function tagInfo(ifd, tag) {
  const t = TABLES[ifd] && TABLES[ifd][tag];
  return t || { name: `${ifd.toUpperCase()} tag 0x${tag.toString(16).padStart(4, '0')}`, group: ifd === 'gps' ? 'location' : 'other', edit: false };
}

// Tags removed by the privacy presets (all directories by name; GPS is removed as a whole directory).
export const PRESET_TAGS = {
  time: [['ifd0', 0x0132], ['exif', 0x9003], ['exif', 0x9004], ['exif', 0x9010], ['exif', 0x9011], ['exif', 0x9012],
    ['exif', 0x9290], ['exif', 0x9291], ['exif', 0x9292], ['gps', 0x0007], ['gps', 0x001d]],
  camera: [['ifd0', 0x010f], ['ifd0', 0x0110], ['ifd0', 0x0131], ['ifd0', 0x013c], ['exif', 0x927c], ['exif', 0xa420],
    ['exif', 0xa430], ['exif', 0xa431], ['exif', 0xa432], ['exif', 0xa433], ['exif', 0xa434], ['exif', 0xa435]],
};

export const ORIENTATION_NAMES = {
  1: 'Normal', 2: 'Mirrored', 3: 'Rotated 180°', 4: 'Mirrored vertically', 5: 'Mirrored + rotated 90° left',
  6: 'Rotated 90° right', 7: 'Mirrored + rotated 90° right', 8: 'Rotated 90° left',
};

const ENUMS = {
  'exif:0x8822': { 0: 'Not defined', 1: 'Manual', 2: 'Normal', 3: 'Aperture priority', 4: 'Shutter priority', 5: 'Creative', 6: 'Action', 7: 'Portrait', 8: 'Landscape' },
  'exif:0x9207': { 0: 'Unknown', 1: 'Average', 2: 'Center-weighted', 3: 'Spot', 4: 'Multi-spot', 5: 'Pattern', 6: 'Partial' },
  'exif:0xa001': { 1: 'sRGB', 65535: 'Uncalibrated' },
  'exif:0xa402': { 0: 'Auto', 1: 'Manual', 2: 'Auto bracket' },
  'exif:0xa403': { 0: 'Auto', 1: 'Manual' },
  'exif:0xa406': { 0: 'Standard', 1: 'Landscape', 2: 'Portrait', 3: 'Night' },
  'ifd0:0x0128': { 1: 'None', 2: 'Inches', 3: 'Centimetres' },
};

/** A short human-readable rendering of a value for the Info panel. */
export function displayValue(ifd, tag, value) {
  if (value == null) return '';
  const key = `${ifd}:0x${tag.toString(16).padStart(4, '0')}`;
  if (ifd === 'ifd0' && tag === 0x0112) return ORIENTATION_NAMES[value] || String(value);
  if (ENUMS[key] && typeof value === 'number') return ENUMS[key][value] || String(value);
  if (value instanceof Uint8Array) {
    if (ifd === 'exif' && tag === 0x9286 && value.length > 8) return new TextDecoder().decode(value.subarray(8)).replace(/\0+$/, '').trim();
    if (ifd === 'exif' && (tag === 0x9000 || tag === 0xa000)) return String.fromCharCode(...value);
    if (value.length <= 16) return Array.from(value, (b) => b.toString(16).padStart(2, '0')).join(' ');
    return `${value.length.toLocaleString()} bytes of data`;
  }
  if (ifd === 'ifd0' && tag >= 0x9c9b && tag <= 0x9c9f && Array.isArray(value)) {
    const b = Uint8Array.from(value);
    return new TextDecoder('utf-16le').decode(b).replace(/\0+$/, '');
  }
  if (ifd === 'exif' && tag === 0x829a && Array.isArray(value) && typeof value[0] === 'number') {
    const v = value[0] / value[1];
    return v >= 1 ? `${v} s` : `1/${Math.round(1 / v)} s`;
  }
  if (ifd === 'exif' && tag === 0x829d && Array.isArray(value) && typeof value[0] === 'number') return `f/${(value[0] / value[1]).toFixed(1)}`;
  if (ifd === 'exif' && tag === 0x920a && Array.isArray(value) && typeof value[0] === 'number') return `${(value[0] / value[1]).toFixed(1)} mm`;
  if (ifd === 'gps' && (tag === 2 || tag === 4) && Array.isArray(value)) {
    const [d, m, s] = value.map((r) => (Array.isArray(r) && r[1] ? r[0] / r[1] : 0));
    return `${d}° ${m}′ ${s.toFixed(2)}″`;
  }
  if (Array.isArray(value)) {
    if (value.length && Array.isArray(value[0])) return value.map((r) => (r[1] ? +(r[0] / r[1]).toFixed(4) : 0)).join(', ');
    if (typeof value[0] === 'number' && value.length === 2 && ifd !== 'gps') return value[1] ? String(+(value[0] / value[1]).toFixed(4)) : String(value[0]);
    return value.slice(0, 32).join(', ') + (value.length > 32 ? '…' : '');
  }
  return String(value);
}
