// Draw a photo with its normalized recipe onto a canvas. Used by the editor (live preview, screen size) and by the worker
// when saving (full size). Uses the browser's GPU-backed 2D canvas: CSS-style filters plus a few blend layers.
import { applyToContext, swapsAxes } from './geometry.js';
import { clamp } from '../core/util.js';

export const FILTERS = {
  none: { label: 'Original', css: '' },
  vivid: { label: 'Vivid', css: 'saturate(1.35) contrast(1.1)' },
  warm: { label: 'Warm', css: 'saturate(1.15) sepia(0.12)', tone: [255, 150, 40, 0.16] },
  cool: { label: 'Cool', css: 'saturate(1.05) hue-rotate(-6deg)', tone: [40, 120, 255, 0.16] },
  mono: { label: 'Mono', css: 'grayscale(1)' },
  noir: { label: 'Noir', css: 'grayscale(1) contrast(1.45) brightness(0.92)', vignette: 0.35 },
  sepia: { label: 'Sepia', css: 'sepia(0.85) contrast(1.05)' },
  vintage: { label: 'Vintage', css: 'sepia(0.35) saturate(0.8) contrast(0.9) brightness(1.06)', fade: 0.18, vignette: 0.3 },
  fade: { label: 'Faded', css: 'contrast(0.85) saturate(0.8) brightness(1.06)', fade: 0.12 },
  dramatic: { label: 'Dramatic', css: 'contrast(1.35) saturate(1.15) brightness(0.95)', vignette: 0.4 },
  golden: { label: 'Golden hour', css: 'saturate(1.25) contrast(1.05) brightness(1.04)', tone: [255, 170, 60, 0.22] },
};

/** Interpolate a CSS filter list toward identity by amount (0..1). */
function scaleCss(css, amount) {
  if (amount >= 1) return css;
  return css.replace(/(\w[\w-]*)\(([-\d.]+)(deg)?\)/g, (m, fn, v, unit) => {
    const n = Number(v);
    const identity = fn === 'grayscale' || fn === 'sepia' || fn === 'hue-rotate' || fn === 'blur' || fn === 'invert' ? 0 : 1;
    return `${fn}(${(identity + (n - identity) * amount).toFixed(4)}${unit || ''})`;
  });
}

/** CSS filter string + overlay layers for adjustments (-100..100) and an optional preset filter. */
export function filterPlan(adjust, filter) {
  const a = adjust || {};
  const css = [];
  const layers = [];
  if (a.exposure) css.push(`brightness(${Math.pow(2, a.exposure / 100).toFixed(4)})`);
  if (a.brightness) css.push(`brightness(${(1 + a.brightness / 200).toFixed(4)})`);
  if (a.contrast) css.push(`contrast(${(1 + a.contrast / 100).toFixed(4)})`);
  if (a.saturation) css.push(`saturate(${Math.max(0, 1 + a.saturation / 100).toFixed(4)})`);
  if (filter && FILTERS[filter.name]) {
    const f = FILTERS[filter.name];
    const amt = clamp(filter.amount == null ? 1 : filter.amount, 0, 1);
    if (f.css) css.push(scaleCss(f.css, amt));
    if (f.tone) layers.push({ kind: 'tone', rgb: f.tone.slice(0, 3), alpha: f.tone[3] * amt });
    if (f.fade) layers.push({ kind: 'fade', alpha: f.fade * amt });
    if (f.vignette) layers.push({ kind: 'vignette', alpha: f.vignette * amt });
  }
  if (a.warmth) layers.push({ kind: 'tone', rgb: a.warmth > 0 ? [255, 140, 30] : [30, 110, 255], alpha: Math.abs(a.warmth) / 100 * 0.3 });
  if (a.tint) layers.push({ kind: 'tone', rgb: a.tint > 0 ? [230, 40, 200] : [40, 220, 80], alpha: Math.abs(a.tint) / 100 * 0.25 });
  if (a.fade > 0) layers.push({ kind: 'fade', alpha: a.fade / 100 * 0.35 });
  if (a.vignette > 0) layers.push({ kind: 'vignette', alpha: a.vignette / 100 * 0.8 });
  return { css: css.join(' ') || 'none', layers };
}

export function shapePath(ctx, shape, w, h) {
  ctx.beginPath();
  const m = Math.min(w, h);
  if (shape === 'circle') { ctx.arc(w / 2, h / 2, m / 2, 0, Math.PI * 2); }
  else if (shape === 'ellipse') { ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); }
  else if (shape === 'rounded') { const r = m * 0.12; ctx.roundRect ? ctx.roundRect(0, 0, w, h, r) : ctx.rect(0, 0, w, h); }
  else if (shape === 'hexagon') {
    for (let i = 0; i < 6; i++) { const ang = Math.PI / 6 + (i * Math.PI) / 3; const x = w / 2 + (w / 2) * Math.cos(ang), y = h / 2 + (h / 2) * Math.sin(ang); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    ctx.closePath();
  } else if (shape === 'star') {
    for (let i = 0; i < 10; i++) {
      const r = i % 2 ? 0.4 : 1;
      const ang = -Math.PI / 2 + (i * Math.PI) / 5;
      const x = w / 2 + (w / 2) * r * Math.cos(ang), y = h / 2 + (h / 2) * r * Math.sin(ang) * 1.05 + h * 0.03;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
  } else if (shape === 'heart') {
    ctx.moveTo(w / 2, h * 0.95);
    ctx.bezierCurveTo(w * 0.1, h * 0.65, -w * 0.05, h * 0.3, w * 0.25, h * 0.08);
    ctx.bezierCurveTo(w * 0.38, 0, w * 0.48, h * 0.08, w / 2, h * 0.22);
    ctx.bezierCurveTo(w * 0.52, h * 0.08, w * 0.62, 0, w * 0.75, h * 0.08);
    ctx.bezierCurveTo(w * 1.05, h * 0.3, w * 0.9, h * 0.65, w / 2, h * 0.95);
    ctx.closePath();
  } else ctx.rect(0, 0, w, h);
}

/** Output size in pixels for a source of (sw, sh) under the normalized recipe, before any maxSide scaling. */
export function outputSize(sw, sh, norm) {
  const tw = swapsAxes(norm.t) ? sh : sw, th = swapsAxes(norm.t) ? sw : sh;
  return { w: Math.max(1, Math.round(norm.crop.w * tw)), h: Math.max(1, Math.round(norm.crop.h * th)), tw, th };
}

/**
 * Render. source: ImageBitmap/canvas/image of size (sw, sh), already upright (EXIF/HEIF orientation applied).
 * opts: { maxSide, canvas } -> the canvas (OffscreenCanvas unless one is passed in).
 */
export function render(source, sw, sh, norm, opts = {}) {
  const { w, h, tw, th } = outputSize(sw, sh, norm);
  const s = opts.maxSide ? Math.min(1, opts.maxSide / Math.max(w, h)) : 1;
  const W = Math.max(1, Math.round(w * s)), H = Math.max(1, Math.round(h * s));
  const canvas = opts.canvas || new OffscreenCanvas(W, H);
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: norm.shape !== 'rect' });
  ctx.save();
  ctx.imageSmoothingQuality = 'high';
  const plan = filterPlan(norm.adjust, norm.filter);
  ctx.filter = plan.css;
  ctx.scale(s, s);
  ctx.translate(-norm.crop.x * tw, -norm.crop.y * th);
  applyToContext(ctx, norm.t, sw, sh);
  ctx.drawImage(source, 0, 0, sw, sh);
  ctx.restore();
  ctx.filter = 'none';
  for (const L of plan.layers) {
    ctx.save();
    if (L.kind === 'tone') { ctx.globalCompositeOperation = 'soft-light'; ctx.globalAlpha = L.alpha * 2; ctx.fillStyle = `rgb(${L.rgb.join(',')})`; ctx.fillRect(0, 0, W, H); }
    if (L.kind === 'fade') { ctx.globalCompositeOperation = 'lighten'; ctx.globalAlpha = L.alpha; ctx.fillStyle = 'rgb(70,70,70)'; ctx.fillRect(0, 0, W, H); ctx.globalCompositeOperation = 'screen'; ctx.globalAlpha = L.alpha * 0.5; ctx.fillStyle = 'rgb(40,40,40)'; ctx.fillRect(0, 0, W, H); }
    if (L.kind === 'vignette') {
      const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.3, W / 2, H / 2, Math.hypot(W, H) / 2);
      g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, `rgba(0,0,0,${clamp(L.alpha, 0, 1)})`);
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    }
    ctx.restore();
  }
  if (norm.shape && norm.shape !== 'rect') {
    ctx.save();
    ctx.globalCompositeOperation = 'destination-in';
    shapePath(ctx, norm.shape, W, H);
    ctx.fillStyle = '#000';
    ctx.fill();
    ctx.restore();
  }
  return canvas;
}
