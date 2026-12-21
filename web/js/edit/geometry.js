// Rotations and flips form a small group (8 elements). We represent one as {k, f}: first mirror left-right if f, then rotate
// k quarter-turns clockwise. EXIF orientation values map onto the same 8 elements, so a stack of rotate/flip edits on a JPEG
// can be saved by changing one number in its metadata: no pixels touched, no quality lost.

export const IDENTITY = { k: 0, f: false };

// EXIF orientation -> transform that turns the stored pixels into the upright picture
const FROM_EXIF = { 1: [0, false], 2: [0, true], 3: [2, false], 4: [2, true], 5: [3, true], 6: [1, false], 7: [1, true], 8: [3, false] };
export function fromExif(o) { const [k, f] = FROM_EXIF[o] || FROM_EXIF[1]; return { k, f }; }
export function toExif(t) {
  for (const [o, [k, f]] of Object.entries(FROM_EXIF)) if (k === ((t.k % 4) + 4) % 4 && f === !!t.f) return Number(o);
  return 1;
}

/** b after a */
export function compose(a, b) {
  const k = ((b.k + (b.f ? -a.k : a.k)) % 4 + 4) % 4;
  return { k, f: a.f !== b.f };
}

export const rotate = (cw) => ({ k: (((cw / 90) % 4) + 4) % 4, f: false });
export const flipH = () => ({ k: 0, f: true });
export const flipV = () => ({ k: 2, f: true });   // mirror top-bottom = mirror left-right then rotate 180

/** Apply transform t to a normalized rect {x,y,w,h} (0..1 of the frame before t), giving the rect in the frame after t. */
export function mapRect(r, t) {
  let { x, y, w, h } = r;
  if (t.f) x = 1 - x - w;
  for (let i = 0; i < t.k; i++) { const nx = 1 - y - h, ny = x; x = nx; y = ny; const tmp = w; w = h; h = tmp; }
  return { x, y, w, h };
}

export const swapsAxes = (t) => t.k % 2 === 1;

/**
 * Set up a 2D canvas context so drawing an image of size (w, h) at (0,0) shows it transformed by t.
 * The output canvas must be (h, w) when swapsAxes(t), else (w, h).
 */
export function applyToContext(ctx, t, w, h) {
  const ow = swapsAxes(t) ? h : w, oh = swapsAxes(t) ? w : h;
  ctx.translate(ow / 2, oh / 2);
  ctx.rotate((t.k * Math.PI) / 2);
  if (t.f) ctx.scale(-1, 1);
  ctx.translate(-w / 2, -h / 2);
}
