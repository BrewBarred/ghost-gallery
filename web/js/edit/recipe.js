// Edits are stored as a list of small operations ("recipe"), never as edited images.
//   {t:'rotate', deg: 90|-90|180}         {t:'flip', axis:'h'|'v'}
//   {t:'crop', rect:{x,y,w,h}, shape}      rect is 0..1 of the picture as it looks at that point (after earlier edits)
//   {t:'adjust', values:{brightness, contrast, saturation, warmth, tint, fade, vignette, exposure}}   -100..100, replaces earlier adjust
//   {t:'filter', name, amount}             replaces an earlier filter
//   {t:'meta', edits:{presets, remove, set}}
// normalize() folds a list into one canonical edit: a single rotate/flip, one crop rectangle, the latest adjustments and filter,
// and merged metadata edits. Undo = drop the last operation(s); nothing is ever baked in until the file is written.
import { IDENTITY, compose, rotate, flipH, flipV, mapRect } from './geometry.js';

export const ADJUST_KEYS = ['exposure', 'brightness', 'contrast', 'saturation', 'warmth', 'tint', 'fade', 'vignette'];
export const SHAPES = ['rect', 'rounded', 'circle', 'ellipse', 'heart', 'star', 'hexagon'];
export const FULL = { x: 0, y: 0, w: 1, h: 1 };

export function normalize(ops) {
  let t = IDENTITY, crop = FULL, shape = 'rect', adjust = null, filter = null;
  const meta = { presets: new Set(), remove: new Set(), set: new Map() };
  for (const op of ops || []) {
    if (op.t === 'rotate' || op.t === 'flip') {
      const g = op.t === 'rotate' ? rotate(op.deg) : op.axis === 'v' ? flipV() : flipH();
      t = compose(t, g);
      crop = mapRect(crop, g);
    } else if (op.t === 'crop') {
      const c = op.rect;
      crop = { x: crop.x + c.x * crop.w, y: crop.y + c.y * crop.h, w: c.w * crop.w, h: c.h * crop.h };
      shape = op.shape || 'rect';
    } else if (op.t === 'adjust') adjust = { ...op.values };
    else if (op.t === 'filter') filter = op.name && op.name !== 'none' ? { name: op.name, amount: op.amount == null ? 1 : op.amount } : null;
    else if (op.t === 'meta') {
      const e = op.edits || {};
      for (const p of e.presets || []) meta.presets.add(p);
      for (const k of e.remove || []) { meta.remove.add(k); meta.set.delete(k); }
      for (const s of e.set || []) { meta.set.set(s.key, s.value); meta.remove.delete(s.key); }
    }
  }
  if (adjust && ADJUST_KEYS.every((k) => !adjust[k])) adjust = null;
  const cropped = crop.x > 1e-6 || crop.y > 1e-6 || crop.w < 1 - 1e-6 || crop.h < 1 - 1e-6;
  const metaEdits = { presets: [...meta.presets], remove: [...meta.remove], set: [...meta.set].map(([key, value]) => ({ key, value })) };
  const hasMeta = metaEdits.presets.length + metaEdits.remove.length + metaEdits.set.length > 0;
  return {
    t, crop, shape, adjust, filter, meta: metaEdits, hasMeta,
    turned: t.k !== 0 || t.f,
    pixel: cropped || shape !== 'rect' || !!adjust || !!filter,   // needs the pixels redrawn (and re-encoded)
    cropped,
    empty: !(t.k !== 0 || t.f) && !cropped && shape === 'rect' && !adjust && !filter && !hasMeta,
  };
}

export function describeOp(op) {
  switch (op.t) {
    case 'rotate': return op.deg === 180 ? 'Rotate 180°' : op.deg > 0 ? 'Rotate right' : 'Rotate left';
    case 'flip': return op.axis === 'v' ? 'Flip vertical' : 'Flip horizontal';
    case 'crop': return op.shape && op.shape !== 'rect' ? `Crop (${op.shape})` : 'Crop';
    case 'adjust': return 'Adjust ' + Object.entries(op.values).filter(([, v]) => v).map(([k]) => k).join(', ');
    case 'filter': return op.name === 'none' ? 'Remove filter' : `Filter: ${op.name}`;
    case 'meta': {
      const e = op.edits || {};
      const bits = [...(e.presets || []).map((p) => `remove ${p === 'all' ? 'all metadata' : p}`), ...(e.remove || []).map(() => 'remove field'), ...(e.set || []).map(() => 'edit field')];
      return 'Metadata: ' + (bits.length > 3 ? bits.slice(0, 3).join(', ') + '…' : bits.join(', '));
    }
    default: return op.t;
  }
}

/** A stable key for "what the photo looks like" (for preview caches). Metadata edits don't change the picture. */
export function visualKey(norm) {
  if (!norm || (!norm.turned && !norm.pixel)) return '';
  return JSON.stringify([norm.t, norm.crop, norm.shape, norm.adjust, norm.filter]);
}
