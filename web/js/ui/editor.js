// The editor: crop (with shapes), rotate, flip, adjustments, filters, and a history list you can click to jump back.
// Every change is a recipe operation drawn live on a screen-size copy of the original; nothing is written until saving.
import { h, icon, ibtn, btn, toast, slider, confirmDialog, replaceKids } from './dom.js';
import { library } from '../core/library.js';
import { sourceById } from '../core/sources.js';
import { codec } from '../core/codec.js';
import { jobs, saveAsCopy } from '../core/jobs.js';
import { settings } from '../core/settings.js';
import { normalize, describeOp, ADJUST_KEYS, SHAPES } from '../edit/recipe.js';
import { render, FILTERS, shapePath } from '../edit/render.js';
import { editBlocker, floorOf } from './edits.js';
import { clamp } from '../core/util.js';

const ASPECTS = [['free', 'Free'], ['orig', 'Original'], ['1', 'Square'], ['1.3333', '4:3'], ['1.5', '3:2'], ['1.7778', '16:9'], ['0.5625', '9:16'], ['0.8', '4:5']];
const ADJ_LABEL = { exposure: 'Exposure', brightness: 'Brightness', contrast: 'Contrast', saturation: 'Saturation', warmth: 'Warmth', tint: 'Tint', fade: 'Fade', vignette: 'Vignette' };

export async function openEditor(id, { onClose } = {}) {
  const item = library.get(id);
  const why = editBlocker(item);
  if (why) { toast(why, { kind: 'warn' }); return; }
  const src = sourceById(item.src);
  const rec = library.recipe(id) || { id, ops: [], cursor: 0 };
  const floor = floorOf(rec);
  let ops = rec.ops.slice();           // full list (redo-able tail kept)
  let cursor = rec.cursor;
  let temp = null;                     // an uncommitted op shown live (slider being dragged)
  let mode = 'crop';                   // tab
  let cropping = null;                 // { rect, aspect, shape } while the crop box is out
  let bmp = null;
  jobs.hold(id);

  const canvas = h('canvas.ed-canvas');
  const overlay = h('div.ed-overlay');
  const stage = h('div.ed-stage', canvas, overlay, h('div.ed-loading', 'Loading…'));
  const history = h('ol.ed-history');
  const tools = h('div.ed-tools');
  const tabs = h('div.ed-tabs');
  const el = h('div.editor', { role: 'dialog', 'aria-label': 'Edit photo' },
    h('div.ed-top',
      ibtn('close', 'Close editor', () => close()),
      h('div.ed-title', h('strong', item.name), h('span.muted', 'Changes save automatically to the photo’s recipe; the file is written when you finish.')),
      ibtn('undo', 'Undo (Ctrl+Z)', () => setCursor(cursor - 1)),
      ibtn('redo', 'Redo (Ctrl+Shift+Z)', () => setCursor(cursor + 1)),
      btn('Save as copy', () => saveCopy(), 'ghost', 'copy'),
      btn('Done', () => close(true), 'primary', 'check')),
    h('div.ed-body', h('aside.ed-left', h('h3', 'History'), history), stage, h('aside.ed-right', tabs, tools)));
  document.body.appendChild(el);

  // the base picture: the kept original (if any) or the file as it is, at screen size
  try {
    const file = rec.backup ? await src.getFile(rec.backup.path) : await src.getFile(item.path);
    const side = clamp(Math.ceil(Math.max(window.innerWidth, window.innerHeight) * Math.min(devicePixelRatio || 1, 2) / 256) * 256, 1024, 2560);
    bmp = (await codec.run('decode', { blob: file, fmt: item.fmt || item.ext, maxSide: side }, 1)).bitmap;
    stage.querySelector('.ed-loading').remove();
  } catch (e) {
    toast('Could not open the photo for editing: ' + e.message, { kind: 'warn' });
    close();
    return;
  }

  const effective = () => { const list = ops.slice(floor, cursor); if (temp) list.push(temp); return list; };

  function draw() {
    if (!bmp) return;
    const r = stage.getBoundingClientRect();
    const dpr = Math.min(devicePixelRatio || 1, 2);
    render(bmp, bmp.width, bmp.height, normalize(effective()), { maxSide: Math.max(r.width, r.height) * dpr, canvas });
    const s = Math.min((r.width - 32) / canvas.width, (r.height - 32) / canvas.height) * dpr;
    canvas.style.width = Math.round(canvas.width * s / dpr) + 'px';
    canvas.style.height = Math.round(canvas.height * s / dpr) + 'px';
    placeOverlay();
  }

  function placeOverlay() {
    replaceKids(overlay, );
    if (!cropping) return;
    const cr = canvas.getBoundingClientRect(), sr = stage.getBoundingClientRect();
    Object.assign(overlay.style, { left: cr.left - sr.left + 'px', top: cr.top - sr.top + 'px', width: cr.width + 'px', height: cr.height + 'px' });
    const r = cropping.rect;
    const box = h('div.crop-box', { class: 'shape-' + cropping.shape, style: { left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%' } },
      ...['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((d) => h('span.handle', { class: 'h-' + d, dataset: { d } })));
    if (cropping.shape !== 'rect') {
      const c = h('canvas.crop-shape');
      c.width = Math.max(2, Math.round(r.w * cr.width)); c.height = Math.max(2, Math.round(r.h * cr.height));
      const ctx = c.getContext('2d');
      ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
      shapePath(ctx, cropping.shape, c.width, c.height); ctx.stroke();
      box.appendChild(c);
    }
    overlay.append(h('div.crop-shade'), box);
    box.addEventListener('pointerdown', (e) => dragCrop(e, box, cr));
  }

  function dragCrop(e, box, cr) {
    e.preventDefault();
    const d = e.target.dataset.d || 'move';
    const start = { x: e.clientX, y: e.clientY, r: { ...cropping.rect } };
    const ratio = aspectRatio();
    box.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const dx = (ev.clientX - start.x) / cr.width, dy = (ev.clientY - start.y) / cr.height;
      let { x, y, w, h: hh } = start.r;
      if (d === 'move') { x = clamp(x + dx, 0, 1 - w); y = clamp(y + dy, 0, 1 - hh); }
      else {
        if (d.includes('w')) { const nx = clamp(x + dx, 0, x + w - 0.02); w += x - nx; x = nx; }
        if (d.includes('e')) w = clamp(w + dx, 0.02, 1 - x);
        if (d.includes('n')) { const ny = clamp(y + dy, 0, y + hh - 0.02); hh += y - ny; y = ny; }
        if (d.includes('s')) hh = clamp(hh + dy, 0.02, 1 - y);
        if (ratio) {   // keep the aspect ratio (in pixels)
          const pxRatio = ratio * cr.height / cr.width;
          if (d === 'n' || d === 's') w = Math.min(hh * pxRatio, 1 - x); else hh = Math.min(w / pxRatio, 1 - y);
          if (hh * pxRatio > w + 1e-6) hh = w / pxRatio; else w = hh * pxRatio;
          if (d.includes('n')) y = start.r.y + start.r.h - hh;
          if (d.includes('w')) x = start.r.x + start.r.w - w;
        }
      }
      cropping.rect = { x, y, w, h: hh };
      Object.assign(box.style, { left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: hh * 100 + '%' });
    };
    const up = () => { box.removeEventListener('pointermove', move); box.removeEventListener('pointerup', up); placeOverlay(); };
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
  }

  function aspectRatio() {
    if (!cropping || cropping.aspect === 'free') return null;
    if (cropping.aspect === 'orig') return canvas.width / canvas.height;
    return Number(cropping.aspect);
  }

  function fitAspect() {
    const ratio = aspectRatio();
    if (!ratio) return;
    const pxRatio = ratio * canvas.height / canvas.width;   // in normalized units
    let w = 0.9, hh = w / pxRatio;
    if (hh > 0.9) { hh = 0.9; w = hh * pxRatio; }
    cropping.rect = { x: (1 - w) / 2, y: (1 - hh) / 2, w, h: hh };
  }

  // --- history & persistence -------------------------------------------------------------------------------------------
  async function commit(op) {
    temp = null;
    ops = ops.slice(0, cursor);
    if (op.t === 'adjust' && ops.length > floor && ops[ops.length - 1].t === 'adjust') ops[ops.length - 1] = op;
    else if (op.t === 'filter' && ops.length > floor && ops[ops.length - 1].t === 'filter') ops[ops.length - 1] = op;
    else ops.push(op);
    cursor = ops.length;
    await persist();
  }
  async function setCursor(c) {
    c = clamp(c, floor, ops.length);
    if (c === cursor) return;
    cursor = c; temp = null; cropping = null;
    await persist();
  }
  async function persist() {
    const cur = library.recipe(id) || rec;
    await library.saveRecipe({ ...cur, id, ops: ops.slice(), cursor, state: cur.applied === cursor && cursor === ops.length ? 'applied' : 'pending', error: null });
    refresh();
  }

  function refresh() {
    draw();
    const list = [h('li', { class: cursor === floor ? 'current' : '', on: { click: () => setCursor(floor) } }, floor ? 'Saved version' : 'Original')];
    ops.forEach((op, i) => {
      if (i < floor) return;
      list.push(h('li', { class: (i + 1 === cursor ? 'current ' : '') + (i + 1 > cursor ? 'undone' : ''), on: { click: () => setCursor(i + 1) } }, describeOp(op)));
    });
    replaceKids(history, ...list);
    if (floor && !rec.backup) history.prepend(h('li.note', 'Earlier changes were saved without keeping the original, so they can’t be undone here.'));
    renderTools();
  }

  // --- tools ------------------------------------------------------------------------------------------------------------
  function tab(name, label, ic) {
    return h('button.ed-tab', { type: 'button', class: mode === name ? 'active' : '', on: { click: () => { mode = name; if (name !== 'crop') cropping = null; refresh(); } } }, icon(ic), h('span', label));
  }

  function renderTools() {
    replaceKids(tabs, tab('crop', 'Crop & rotate', 'crop'), tab('adjust', 'Adjust', 'sliders'), tab('filter', 'Filters', 'wand'));
    const norm = normalize(ops.slice(floor, cursor));
    if (mode === 'crop') {
      replaceKids(tools, 
        h('div.tool-row', ibtn('rotl', 'Rotate left', () => commit({ t: 'rotate', deg: -90 })), ibtn('rotr', 'Rotate right', () => commit({ t: 'rotate', deg: 90 })),
          ibtn('fliph', 'Flip horizontally', () => commit({ t: 'flip', axis: 'h' })), ibtn('flipv', 'Flip vertically', () => commit({ t: 'flip', axis: 'v' }))),
        h('p.muted.small', item.fmt === 'jpeg' || item.fmt === 'heic' ? 'Rotating and flipping on their own are saved without any quality loss.' : ''),
        h('h4', 'Crop'),
        h('div.chips', ASPECTS.map(([v, label]) => h('button.chip', { type: 'button', class: cropping && cropping.aspect === v ? 'active' : '', on: { click: () => { cropping = cropping || { rect: { x: 0.05, y: 0.05, w: 0.9, h: 0.9 }, shape: 'rect' }; cropping.aspect = v; fitAspect(); refresh(); } } }, label))),
        h('h4', 'Shape'),
        h('div.chips', SHAPES.map((s) => h('button.chip', { type: 'button', class: cropping && cropping.shape === s ? 'active' : '', on: { click: () => { cropping = cropping || { rect: { x: 0.05, y: 0.05, w: 0.9, h: 0.9 }, aspect: s === 'circle' ? '1' : 'free' }; cropping.shape = s; if (s === 'circle' || s === 'star' || s === 'heart' || s === 'hexagon') { cropping.aspect = '1'; fitAspect(); } refresh(); } } }, s === 'rect' ? 'Rectangle' : s[0].toUpperCase() + s.slice(1)))),
        cropping && cropping.shape !== 'rect' ? h('p.muted.small', 'Shapes need a transparent background, so they are saved as a PNG copy; the original stays as it is.') : null,
        cropping ? h('div.tool-row', btn('Apply crop', () => { const c = cropping; cropping = null; commit({ t: 'crop', rect: c.rect, shape: c.shape }); }, 'primary'), btn('Cancel', () => { cropping = null; refresh(); })) : btn('Start cropping', () => { cropping = { rect: { x: 0.05, y: 0.05, w: 0.9, h: 0.9 }, aspect: 'free', shape: 'rect' }; refresh(); }, '', 'crop'),
      );
    } else if (mode === 'adjust') {
      const cur = { ...(norm.adjust || {}) };
      replaceKids(tools, ...ADJUST_KEYS.map((k) => slider({
        label: ADJ_LABEL[k], min: k === 'fade' || k === 'vignette' ? 0 : -100, max: 100, value: cur[k] || 0, format: (v) => (v > 0 ? '+' : '') + v,
        onInput: (v) => { cur[k] = v; temp = { t: 'adjust', values: { ...cur } }; requestAnimationFrame(draw); },
        onChange: (v) => { cur[k] = v; commit({ t: 'adjust', values: { ...cur } }); },
      })), btn('Reset adjustments', () => commit({ t: 'adjust', values: {} }), 'small'));
    } else {
      const active = norm.filter ? norm.filter.name : 'none';
      const amount = norm.filter ? norm.filter.amount : 1;
      const grid = h('div.filter-grid');
      const small = previewCanvas();
      for (const [name, f] of Object.entries(FILTERS)) {
        const c = h('canvas');
        render(small, small.width, small.height, { ...normalize([]), filter: name === 'none' ? null : { name, amount: 1 } }, { maxSide: 110, canvas: c });
        grid.appendChild(h('button.filter-tile', { type: 'button', class: active === name ? 'active' : '', on: { click: () => commit({ t: 'filter', name, amount: 1 }) } }, c, h('span', f.label)));
      }
      replaceKids(tools, grid, active !== 'none' ? slider({
        label: 'Strength', min: 0, max: 100, value: Math.round(amount * 100), format: (v) => v + '%',
        onInput: (v) => { temp = { t: 'filter', name: active, amount: v / 100 }; requestAnimationFrame(draw); },
        onChange: (v) => commit({ t: 'filter', name: active, amount: v / 100 }),
      }) : null);
    }
  }

  let smallCache = null;
  function previewCanvas() {   // the current picture (without its filter) at filter-tile size
    const list = ops.slice(floor, cursor).filter((o) => o.t !== 'filter');
    const key = JSON.stringify(list);
    if (smallCache && smallCache.key === key) return smallCache.c;
    const c = render(bmp, bmp.width, bmp.height, normalize(list), { maxSide: 220 });
    smallCache = { key, c };
    return c;
  }

  async function saveCopy() {
    const cur = library.recipe(id);
    try {
      toast('Saving a copy…');
      const newId = await saveAsCopy(id, [], ' (edited)');
      // the copy holds the edits; the original goes back to how it was saved
      if (cur) await library.saveRecipe({ ...cur, ops: cur.ops.slice(0, cur.applied || 0), cursor: cur.applied || 0, state: 'applied' });
      toast('Saved as a copy next to the original.');
      close(false, newId);
    } catch (e) { toast('Could not save a copy: ' + e.message, { kind: 'warn' }); }
  }

  function onKey(e) {
    if (document.querySelector('.modal-back')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.stopPropagation(); setCursor(e.shiftKey ? cursor + 1 : cursor - 1); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); setCursor(cursor + 1); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (cropping) { cropping = null; refresh(); } else close(true); }
    else if (e.key === 'Enter' && cropping) { const c = cropping; cropping = null; commit({ t: 'crop', rect: c.rect, shape: c.shape }); }
  }
  document.addEventListener('keydown', onKey, true);
  const ro = new ResizeObserver(() => draw());
  ro.observe(stage);

  function close(done = false, newId = null) {
    document.removeEventListener('keydown', onKey, true);
    ro.disconnect();
    el.remove();
    if (bmp) bmp.close();
    jobs.release(id);
    const r = library.recipe(id);
    if (done && r && r.state === 'pending' && settings.get('applyMode') === 'auto') jobs.add('apply', [id]);
    if (onClose) onClose(newId);
  }

  refresh();
}

export { confirmDialog };
