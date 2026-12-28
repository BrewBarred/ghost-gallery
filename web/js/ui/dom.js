// DOM helpers, icons, toasts and modal dialogs. No framework: small functions that build elements.

/** h('div.cls#id', {attrs, on: {click}}, ...children) */
export function h(sel, props, ...kids) {
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) { kids.unshift(props); props = null; }
  const m = /^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i.exec(sel);
  const el = document.createElement((m && m[1]) || 'div');
  if (m && m[2]) for (const part of m[2].match(/[.#][\w-]+/g)) part[0] === '.' ? el.classList.add(part.slice(1)) : (el.id = part.slice(1));
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else if (k === 'style') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'class') String(v).split(/\s+/).filter(Boolean).forEach((c) => el.classList.add(c));
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, kids);
  return el;
}

function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
export const replaceKids = (el, ...kids) => { clear(el); append(el, kids); return el; };

// --- icons (24x24, stroke) ---------------------------------------------------------------------------------------------
const P = {
  menu: 'M4 6h16M4 12h16M4 18h16',
  search: 'M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14zM20 20l-4-4',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12l5 5L20 7',
  plus: 'M12 5v14M5 12h14',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  folderplus: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 10v6M9 13h6',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9.5a1 1 0 1 0 0.01 0',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  tree: 'M5 4v16M5 8h6M5 16h6M11 6h8v4h-8zM11 14h8v4h-8z',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  rotl: 'M4 9a8 8 0 1 1 2 7M4 4v5h5',
  rotr: 'M20 9a8 8 0 1 0-2 7M20 4v5h-5',
  fliph: 'M12 3v18M8 7L3 12l5 5zM16 7l5 5-5 5z',
  flipv: 'M3 12h18M7 8l5-5 5 5zM7 16l5 5 5-5z',
  crop: 'M6 2v16h16M2 6h16v16',
  sliders: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M16 4v4M10 10v4M16 16v4',
  wand: 'M4 20L16 8M14 4l1 2 2 1-2 1-1 2-1-2-2-1 2-1zM19 11l.5 1 1 .5-1 .5-.5 1-.5-1-1-.5 1-.5z',
  info: 'M12 3a9 9 0 1 0 0.01 0M12 11v6M12 7.5v.01',
  tag: 'M3 12V4h8l10 10-8 8zM7.5 7.5v.01',
  album: 'M5 4h14v16H5zM8 4v16M12 9h4M12 13h4',
  move: 'M5 12h14M15 8l4 4-4 4M3 5v14',
  copy: 'M8 8h12v12H8zM4 16V4h12',
  download: 'M12 4v12M7 11l5 5 5-5M5 20h14',
  left: 'M15 5l-7 7 7 7',
  right: 'M9 5l7 7-7 7',
  up: 'M5 15l7-7 7 7',
  down: 'M5 9l7 7 7-7',
  zoomin: 'M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14zM20 20l-4-4M11 8v6M8 11h6',
  zoomout: 'M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14zM20 20l-4-4M8 11h6',
  play: 'M7 4l13 8-13 8z',
  pause: 'M7 4h4v16H7zM13 4h4v16h-4z',
  gear: 'M12 9a3 3 0 1 0 0.01 0M19 12l2-1-1-3-2 .3-1.3-1.3.3-2-3-1-1 2h-2l-1-2-3 1 .3 2L6 7.3 4 7 3 10l2 1v2l-2 1 1 3 2-.3 1.3 1.3-.3 2 3 1 1-2h2l1 2 3-1-.3-2 1.3-1.3 2 .3 1-3-2-1z',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0.01 0',
  eyeoff: 'M3 3l18 18M10.6 6.1A10 10 0 0 1 12 6c6 0 10 6 10 6a17 17 0 0 1-3 3.4M6.3 6.3A17 17 0 0 0 2 12s4 6 10 6a10 10 0 0 0 4.2-.9M9.9 9.9a3 3 0 0 0 4.2 4.2',
  refresh: 'M20 11a8 8 0 0 0-14-5L4 8M4 4v4h4M4 13a8 8 0 0 0 14 5l2-2M20 20v-4h-4',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
  redo: 'M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3',
  vault: 'M4 6h16v13H4zM4 10h16M9 14h6M8 3h8v3H8z',
  lock: 'M6 11h12v9H6zM8 11V7a4 4 0 0 1 8 0v4',
  shrink: 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z',
  pin: 'M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11zM12 7.5a2.5 2.5 0 1 0 .01 0',
  clock: 'M12 3a9 9 0 1 0 0.01 0M12 7v5l3 3',
  camera: 'M4 8h4l2-3h4l2 3h4v11H4zM12 10a3.5 3.5 0 1 0 0.01 0',
  pencil: 'M4 20l4-1 11-11-3-3L5 16zM14 6l3 3',
  save: 'M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6',
  warn: 'M12 4l9 16H3zM12 10v4M12 17v.01',
  phone: 'M8 3h8v18H8zM11 18h2',
  sort: 'M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4',
  select: 'M4 4h4M4 4v4M20 4h-4M20 4v4M4 20h4M4 20v-4M20 20h-4M20 20v-4M9 12l2 2 4-4',
  user: 'M12 4a4 4 0 1 0 .01 0M4 21a8 8 0 0 1 16 0',
  heart: 'M12 20s-8-4.5-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 9c0 6.5-8 11-8 11z',
  motion: 'M4 6h12v12H4zM18 9l3-2v10l-3-2zM9 9.5v5l4-2.5z',
  apply: 'M5 12l5 5L20 7M3 21h18',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  'chevron-down': 'M6 9l6 6 6-6',
  logout: 'M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3',
};
export function icon(name, cls = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'ic ' + cls);
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', P[name] || P.image);
  svg.appendChild(p);
  return svg;
}

/** Icon button with a tooltip label. */
export function ibtn(name, label, onClick, cls = '') {
  return h('button.ibtn', { type: 'button', title: label, 'aria-label': label, class: cls, on: { click: onClick } }, icon(name));
}
export function btn(label, onClick, cls = '', iconName = null) {
  return h('button.btn', { type: 'button', class: cls, on: { click: onClick } }, iconName ? icon(iconName) : null, h('span', label));
}

// --- toasts ----------------------------------------------------------------------------------------------------------------
let toastBox = null;
export function toast(msg, { kind = 'info', ms = 4000, action = null } = {}) {
  if (!toastBox) { toastBox = h('div.toasts', { role: 'status', 'aria-live': 'polite' }); document.body.appendChild(toastBox); }
  const t = h('div.toast', { class: 'toast-' + kind }, h('span', msg), action ? h('button.link', { type: 'button', on: { click: () => { action.fn(); t.remove(); } } }, action.label) : null);
  toastBox.appendChild(t);
  while (toastBox.children.length > 3) toastBox.firstChild.remove();   // never a wall of messages
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
  return t;
}

// --- modal dialogs ------------------------------------------------------------------------------------------------------------
const stack = [];
/**
 * modal({title, body (Node), buttons: [{label, kind, onClick -> false keeps it open}], wide, onClose})
 * Returns { el, close }.
 */
export function modal({ title, body, buttons = [], wide = false, onClose = null, className = '' }) {
  const back = h('div.modal-back');
  const close = (why) => {
    back.classList.add('out');
    setTimeout(() => back.remove(), 150);
    const i = stack.indexOf(api);
    if (i >= 0) stack.splice(i, 1);
    if (onClose) onClose(why);
  };
  const foot = buttons.length ? h('div.modal-foot', buttons.map((b) => h('button.btn', {
    type: 'button', class: b.kind || '', disabled: b.disabled,
    on: { click: async (e) => { const r = b.onClick ? await b.onClick(e) : undefined; if (r !== false) close(b.label); } },
  }, b.label))) : null;
  const box = h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, class: (wide ? 'wide ' : '') + className },
    h('div.modal-head', h('h2', title), ibtn('close', 'Close', () => close('x'))),
    h('div.modal-body', body), foot);
  back.appendChild(box);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close('backdrop'); });
  // keep focus inside the dialog: Tab and Shift+Tab wrap around its own controls
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const f = [...box.querySelectorAll('a[href], button:not([disabled]):not([hidden]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => el.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  document.body.appendChild(back);
  const api = { el: box, close, foot };
  stack.push(api);
  // focus the first field now, not a moment later: a late focus() would pull typing (or a password manager's fill) into the wrong box
  const f = box.querySelector('input:not([type=hidden]):not([disabled]), select, textarea, .modal-foot .primary');
  if (f) f.focus();
  return api;
}
export const topModal = () => stack[stack.length - 1] || null;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && stack.length) { e.stopPropagation(); stack[stack.length - 1].close('esc'); } }, true);

export function confirmDialog(title, message, okLabel = 'OK', kind = 'primary') {
  return new Promise((resolve) => {
    let ok = false;
    modal({ title, body: h('p', message), onClose: () => resolve(ok), buttons: [{ label: 'Cancel' }, { label: okLabel, kind, onClick: () => { ok = true; } }] });
  });
}

export function promptDialog(title, label, value = '', okLabel = 'OK') {
  return new Promise((resolve) => {
    let result = null;
    const input = h('input.input', { type: 'text', value });
    const m = modal({
      title, body: h('label.field', h('span', label), input), onClose: () => resolve(result),
      buttons: [{ label: 'Cancel' }, { label: okLabel, kind: 'primary', onClick: () => { result = input.value.trim(); } }],
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { result = input.value.trim(); m.close('enter'); } });
    setTimeout(() => input.select(), 40);
  });
}

/** A labelled range slider: {label, min, max, step, value, format(v), onInput(v)} */
export function slider({ label, min, max, step = 1, value, format = (v) => v, onInput, onChange }) {
  const out = h('output', format(value));
  const input = h('input', { type: 'range', min, max, step, value, on: {
    input: () => { out.textContent = format(Number(input.value)); if (onInput) onInput(Number(input.value)); },
    change: () => { if (onChange) onChange(Number(input.value)); },
  } });
  const wrap = h('label.slider', h('span.slider-label', label, out), input);
  wrap.input = input;
  wrap.set = (v) => { input.value = v; out.textContent = format(Number(v)); };
  return wrap;
}

export function menu(anchor, items) {
  const back = h('div.menu-back');
  const box = h('div.menu', { role: 'menu' }, items.filter(Boolean).map((it) => it === '-' ? h('hr') : h('button.menu-item', { type: 'button', role: 'menuitem', disabled: it.disabled, on: { click: () => { back.remove(); it.onClick(); } } }, it.icon ? icon(it.icon) : null, h('span', it.label), it.hint ? h('small', it.hint) : null)));
  back.appendChild(box);
  back.addEventListener('mousedown', (e) => { if (e.target === back) back.remove(); });
  document.body.appendChild(back);
  const r = anchor.getBoundingClientRect();
  const bw = 240;
  box.style.left = Math.max(8, Math.min(window.innerWidth - bw - 8, r.right - bw)) + 'px';
  box.style.top = Math.min(window.innerHeight - 40, r.bottom + 4) + 'px';
  requestAnimationFrame(() => {
    const br = box.getBoundingClientRect();
    if (br.bottom > window.innerHeight - 8) box.style.top = Math.max(8, r.top - br.height - 4) + 'px';
  });
  const onKey = (e) => { if (e.key === 'Escape') { back.remove(); document.removeEventListener('keydown', onKey, true); } };
  document.addEventListener('keydown', onKey, true);
  return back;
}
