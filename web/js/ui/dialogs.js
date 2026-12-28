// Dialogs: settings, many-photo metadata changes, HEIC conversion, move/copy (incl. "make real folder"), rename, collections, jobs.
import { h, icon, ibtn, btn, modal, toast, slider, confirmDialog, promptDialog, replaceKids } from './dom.js';
import { library } from '../core/library.js';
import { sourceList, sourceById } from '../core/sources.js';
import { settings, isPhone } from '../core/settings.js';
import { cache } from '../core/cache.js';
import { jobs } from '../core/jobs.js';
import { state } from './state.js';
import { fmtBytes, fmtCount, fmtDate, splitPath } from '../core/util.js';
import { PRESET_LABELS } from './info.js';

// --- scope picker: which photos a bulk action applies to ---------------------------------------------------------------------
function scopePicker({ ids, filter, initial }) {
  const sel = (ids || []).map((id) => library.get(id)).filter(Boolean).filter(filter);
  const view = state.list.filter(filter);
  const srcs = sourceList().filter((s) => !s.readOnly);
  const counts = new Map(srcs.map((s) => [s.id, 0]));
  let allN = 0;
  for (const it of library.items.values()) if (filter(it)) { allN++; if (counts.has(it.src)) counts.set(it.src, counts.get(it.src) + 1); }
  let scope = initial || (sel.length ? 'selection' : 'view');
  const chosen = new Set();
  const opt = (value, label, n) => h('label.radio', h('input', { type: 'radio', name: 'scope', value, checked: scope === value, disabled: n === 0, on: { change: () => { scope = value; onChange(); } } }), h('span', label), h('small', fmtCount(n)));
  const srcBoxes = h('div.src-boxes', srcs.map((s) => h('label.check', h('input', { type: 'checkbox', on: { change: (e) => { e.target.checked ? chosen.add(s.id) : chosen.delete(s.id); scope = 'sources'; el.querySelector('input[value=sources]').checked = true; onChange(); } } }), h('span', s.name), h('small', fmtCount(counts.get(s.id))))));
  let listeners = [];
  const onChange = () => listeners.forEach((f) => f());
  const el = h('fieldset.scope', h('legend', 'Apply to'),
    sel.length ? opt('selection', 'The selected photos', sel.length) : null,
    opt('view', 'Everything in the current view', view.length),
    opt('sources', 'Whole galleries (folders/sources):', [...chosen].reduce((a, id) => a + counts.get(id), 0)),
    srcBoxes,
    opt('all', 'Everything in all galleries', allN));
  return {
    el,
    onChange: (f) => listeners.push(f),
    items() {
      if (scope === 'selection') return sel;
      if (scope === 'view') return view;
      if (scope === 'all') return [...library.items.values()].filter(filter);
      return [...library.items.values()].filter((it) => chosen.has(it.src) && filter(it));
    },
  };
}

const writable = (it) => { const s = sourceById(it.src); return s && !s.readOnly; };

// --- many-photo metadata --------------------------------------------------------------------------------------------------------
export function bulkMetaDialog(ids) {
  const filter = (it) => it.kind === 'image' && writable(it) && it.motion !== 2 && ['jpeg', 'png', 'webp', 'heic', 'avif'].includes(it.fmt || it.ext);
  const scope = scopePicker({ ids, filter });
  let action = 'location';
  const fieldSel = h('select.input', [['exif:ifd0:270', 'Description'], ['exif:ifd0:315', 'Artist'], ['exif:ifd0:33432', 'Copyright'], ['exif:ifd0:271', 'Camera make'], ['exif:ifd0:272', 'Camera model']].map(([v, l]) => h('option', { value: v }, l)));
  const fieldVal = h('input.input', { type: 'text', placeholder: 'Value' });
  const keep = h('input', { type: 'checkbox', checked: settings.get('keepOriginals') !== 'none' });
  const summary = h('p.summary');
  const update = () => {
    const items = scope.items();
    const bytes = items.reduce((a, it) => a + it.size, 0);
    summary.textContent = `${fmtCount(items.length)} photos (${fmtBytes(bytes)}).` + (keep.checked ? ` Keeping originals needs about ${fmtBytes(bytes)} extra for ${settings.get('retentionDays')} days.` : ' Without kept originals this can\'t be undone.');
  };
  scope.onChange(update);
  keep.addEventListener('change', update);
  const actions = h('fieldset', h('legend', 'Change'),
    ...Object.entries(PRESET_LABELS).map(([p, label]) => h('label.radio', h('input', { type: 'radio', name: 'act', value: p, checked: p === action, on: { change: () => { action = p; } } }), h('span', label))),
    h('label.radio', h('input', { type: 'radio', name: 'act', value: 'set', on: { change: () => { action = 'set'; } } }), h('span', 'Set a field:'), fieldSel, fieldVal));
  update();
  modal({
    title: 'Change metadata on many photos', wide: true,
    body: h('div.form', scope.el, actions, h('label.check', keep, h('span', 'Keep the originals so this can be undone')), summary,
      h('p.muted.small', 'Only metadata blocks are rewritten: no photo is re-compressed. Motion photos keep their video. Videos and read-only folders are skipped.')),
    buttons: [{ label: 'Cancel' }, {
      label: 'Start', kind: 'primary', onClick: async () => {
        const items = scope.items();
        if (!items.length) { toast('Nothing to change in that selection.', { kind: 'warn' }); return false; }
        let edits;
        if (action === 'set') { if (!fieldVal.value.trim()) { toast('Enter a value for the field.', { kind: 'warn' }); return false; } edits = { set: [{ key: fieldSel.value, value: fieldVal.value.trim() }] }; }
        else edits = { presets: [action] };
        if (action === 'all' && !(await confirmDialog('Remove all metadata?', `All metadata will be removed from ${fmtCount(items.length)} photos (orientation and motion-photo videos are kept).`, 'Remove all', 'danger'))) return false;
        await jobs.add('meta', items.map((x) => x.id), { edits, keepOriginals: keep.checked, label: action === 'set' ? 'Setting a metadata field' : PRESET_LABELS[action] });
        toast('Started. Progress is shown at the bottom of the window.');
      },
    }],
  });
}

// --- convert to HEIC -------------------------------------------------------------------------------------------------------------
export function convertDialog(ids) {
  const filter = (it) => it.kind === 'image' && writable(it) && !it.motion && ['jpeg', 'png', 'webp', 'avif', 'bmp'].includes(it.fmt || it.ext);
  const scope = scopePicker({ ids, filter });
  const summary = h('p.summary');
  const update = () => {
    const items = scope.items();
    const bytes = items.reduce((a, it) => a + it.size, 0);
    const mp = items.reduce((a, it) => a + ((it.w * it.h) || 12e6), 0) / 1e6;
    const mins = Math.max(1, Math.round((mp / 12) * 3.5 / 60 / Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1))));
    summary.textContent = items.length ? `${fmtCount(items.length)} photos, ${fmtBytes(bytes)} now. As HEIC they are typically 40–60% smaller (about ${fmtBytes(bytes * 0.5)} saved). Roughly ${mins < 90 ? mins + ' minutes' : Math.round(mins / 60) + ' hours'} on this device.` : 'Nothing to convert in this selection.';
  };
  scope.onChange(update);
  update();
  modal({
    title: 'Convert to HEIC', wide: true,
    body: h('div.form', scope.el, summary,
      h('ul.notes',
        h('li', 'Each photo is re-saved once as HEIC next to the original, checked, and then the original goes to the trash for ', settings.get('retentionDays'), ' days — so you can undo by restoring it.'),
        h('li', 'Date taken, camera details and location (unless you removed it) are kept.'),
        h('li', 'Motion photos and files already in HEIC are skipped.'),
        h('li', 'Samsung phones, iPhones and Macs open HEIC directly. Windows needs the free “HEIF Image Extensions” and “HEVC Video Extensions” from the Microsoft Store, and most web browsers except Safari can\'t show HEIC (this gallery can).'))),
    buttons: [{ label: 'Cancel' }, {
      label: 'Convert', kind: 'primary', onClick: async () => {
        const items = scope.items();
        if (!items.length) return false;
        await jobs.add('convert', items.map((x) => x.id));
        toast('Converting in the background. You can keep using the gallery.');
      },
    }],
  });
}

// --- folder picker + move/copy ---------------------------------------------------------------------------------------------------
function folderPicker({ srcId, folder = '' }) {
  const srcs = sourceList().filter((s) => !s.readOnly);
  let cur = { src: srcId && sourceById(srcId) && !sourceById(srcId).readOnly ? srcId : (srcs[0] && srcs[0].id), folder };
  const crumbs = h('div.crumbs');
  const list = h('div.folder-list');
  const srcSel = h('select.input', { on: { change: () => { cur = { src: srcSel.value, folder: '' }; load(); } } }, srcs.map((s) => h('option', { value: s.id, selected: s.id === cur.src }, s.name)));
  async function load() {
    const src = sourceById(cur.src);
    replaceKids(crumbs, h('button.link', { type: 'button', on: { click: () => { cur.folder = ''; load(); } } }, src ? src.name : ''),
      ...cur.folder.split('/').filter(Boolean).map((part, i, arr) => [h('span', ' / '), h('button.link', { type: 'button', on: { click: () => { cur.folder = arr.slice(0, i + 1).join('/'); load(); } } }, part)]));
    replaceKids(list, h('p.muted', 'Loading…'));
    try {
      const dirs = await src.listDirs(cur.folder);
      replaceKids(list, ...(dirs.length ? dirs.map((d) => h('button.folder-row', { type: 'button', on: { click: () => { cur.folder = cur.folder ? cur.folder + '/' + d : d; load(); } } }, icon('folder'), h('span', d))) : [h('p.muted', 'No folders here.')]));
    } catch (e) { replaceKids(list, h('p.err', 'Can\'t list this folder: ' + e.message)); }
  }
  const newBtn = btn('New folder', async () => {
    const name = await promptDialog('New folder', 'Folder name');
    if (!name) return;
    if (/[\\/:*?"<>|]/.test(name)) { toast('That name has characters folders can\'t use.', { kind: 'warn' }); return; }
    const p = cur.folder ? cur.folder + '/' + name : name;
    try { await sourceById(cur.src).mkdir(p); cur.folder = p; load(); } catch (e) { toast('Could not create it: ' + e.message, { kind: 'warn' }); }
  }, 'small', 'folderplus');
  if (cur.src) load();
  return { el: h('div.picker', h('label.field', h('span', 'Gallery'), srcSel), crumbs, list, newBtn), value: () => cur };
}

export function moveCopyDialog(ids, { mode = 'move', title, folderName = null, collection = null } = {}) {
  const items = ids.map((id) => library.get(id)).filter(Boolean);
  if (!items.length) return;
  const first = items[0];
  const picker = folderPicker({ srcId: first.src, folder: folderName ? '' : first.dir });
  let m = mode;
  const modeBox = h('div.seg', ['move', 'copy'].map((v) => h('label.radio', h('input', { type: 'radio', name: 'mc', value: v, checked: v === m, on: { change: () => { m = v; } } }), h('span', v === 'move' ? 'Move' : 'Copy'))));
  const nameInput = folderName != null ? h('input.input', { type: 'text', value: folderName }) : null;
  modal({
    title: title || `Move or copy ${items.length} item${items.length > 1 ? 's' : ''}`, wide: true,
    body: h('div.form', modeBox, nameInput ? h('label.field', h('span', 'New folder name (created inside the folder chosen below)'), nameInput) : null, picker.el,
      h('p.muted.small', 'Between galleries each file is copied, checked, and only then is the original moved to its gallery\'s trash. Within one gallery, a move is a rename.')),
    buttons: [{ label: 'Cancel' }, {
      label: 'Start', kind: 'primary', onClick: async () => {
        const v = picker.value();
        if (!v.src) { toast('Add a writable folder first.', { kind: 'warn' }); return false; }
        let folder = v.folder;
        if (nameInput) {
          const n = nameInput.value.trim();
          if (!n || /[\\/:*?"<>|]/.test(n)) { toast('Enter a valid folder name.', { kind: 'warn' }); return false; }
          folder = folder ? folder + '/' + n : n;
          try { await sourceById(v.src).mkdir(folder); } catch (e) { toast('Could not create the folder: ' + e.message, { kind: 'warn' }); return false; }
        }
        await jobs.add(m, items.map((x) => x.id), { dest: v.src, folder, collection, names: Object.fromEntries(items.map((x) => [x.id, x.name])) });
        toast(`${m === 'move' ? 'Moving' : 'Copying'} ${items.length} item${items.length > 1 ? 's' : ''}…`);
      },
    }],
  });
}

// --- rename -------------------------------------------------------------------------------------------------------------------
export function renameDialog(ids) {
  const items = ids.map((id) => library.get(id)).filter(Boolean);
  if (!items.length) return;
  if (items.length === 1) {
    const it = items[0];
    const dot = it.name.lastIndexOf('.');
    const input = h('input.input', { type: 'text', value: it.name });
    const m = modal({
      title: 'Rename', body: h('label.field', h('span', 'File name'), input),
      buttons: [{ label: 'Cancel' }, { label: 'Rename', kind: 'primary', onClick: () => go() }],
    });
    const go = async () => { const name = input.value.trim(); if (!name || name === it.name) return; await jobs.add('rename', [it.id], { names: { [it.id]: name } }); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { go(); m.close('enter'); } });
    setTimeout(() => input.setSelectionRange(0, dot > 0 ? dot : it.name.length), 50);
    return;
  }
  const pattern = h('input.input', { type: 'text', value: '{name}' });
  const startN = h('input.input', { type: 'number', value: 1, min: 0 });
  const preview = h('ol.rename-preview');
  const sorted = items.slice().sort((a, b) => (a.taken || a.mtime) - (b.taken || b.mtime));
  const pad = String(sorted.length + Number(startN.value)).length;
  const names = () => sorted.map((it, i) => {
    const d = new Date(it.taken || it.mtime);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const base = it.name.replace(/\.[^.]+$/, '');
    const out = pattern.value.replace(/\{name\}/g, base).replace(/\{n\}/g, String(Number(startN.value) + i).padStart(pad, '0')).replace(/\{date\}/g, date).replace(/\{folder\}/g, splitPath(it.dir)[1] || 'photos');
    return [it, out + '.' + it.ext];
  });
  const update = () => replaceKids(preview, ...names().slice(0, 8).map(([it, n]) => h('li', h('span.muted', it.name), ' → ', n)), sorted.length > 8 ? h('li.muted', `…and ${sorted.length - 8} more`) : null);
  pattern.addEventListener('input', update); startN.addEventListener('input', update);
  update();
  modal({
    title: `Rename ${items.length} items`, wide: true,
    body: h('div.form', h('label.field', h('span', 'Pattern'), pattern), h('p.muted.small', 'Use {name} (current name), {n} (number), {date} (date taken), {folder}. In date order. The extension is kept.'), h('label.field', h('span', 'First number'), startN), preview),
    buttons: [{ label: 'Cancel' }, {
      label: 'Rename', kind: 'primary', onClick: async () => {
        const map = {};
        const seen = new Set();
        for (const [it, n] of names()) { const k = it.src + '|' + it.dir + '|' + n.toLowerCase(); if (seen.has(k)) { toast('The pattern gives two files the same name: add {n}.', { kind: 'warn' }); return false; } seen.add(k); map[it.id] = n; }
        await jobs.add('rename', items.map((x) => x.id), { names: map });
      },
    }],
  });
}

// --- collections ------------------------------------------------------------------------------------------------------------
export function addToCollectionDialog(ids) {
  const list = h('div.coll-list');
  const render = () => replaceKids(list, ...[...library.collections.values()].map((c) => h('button.folder-row', { type: 'button', on: { click: async () => { await library.addToCollection(c.id, ids); toast(`Added to “${c.name}”.`); m.close('pick'); } } }, icon('album'), h('span', c.name), h('small', fmtCount(c.items.length)))));
  render();
  const m = modal({
    title: `Add ${ids.length} item${ids.length > 1 ? 's' : ''} to a collection`,
    body: h('div.form', list, btn('New collection', async () => { const name = await promptDialog('New collection', 'Name'); if (name) { const c = await library.createCollection(name); await library.addToCollection(c.id, ids); toast(`Added to “${name}”.`); m.close('new'); } }, '', 'plus'),
      h('p.muted.small', 'Collections are virtual: a photo can be in several without being copied. Use “Make real folder” on a collection to put its photos in an actual folder.')),
  });
}

// --- jobs panel ---------------------------------------------------------------------------------------------------------------
export function jobsDialog() {
  const box = h('div.jobs');
  const render = () => {
    const list = jobs.list.slice().reverse();
    replaceKids(box, ...(list.length ? list.map((j) => {
      const pct = j.total ? Math.round(((j.done + j.failed) / j.total) * 100) : 0;
      return h('div.job', { class: j.state },
        h('div.job-head', h('strong', j.label), h('span.muted', stateLabel(j)),
          j.state === 'running' || j.state === 'queued' ? ibtn('pause', 'Pause', () => jobs.pause(j.id), 'small') : null,
          j.state === 'paused' ? ibtn('play', 'Resume', () => jobs.resume(j.id), 'small') : null,
          /^(running|queued|paused)$/.test(j.state) ? ibtn('close', 'Cancel', () => jobs.cancel(j.id), 'small') : ibtn('close', 'Dismiss', () => jobs.dismiss(j.id), 'small')),
        h('progress', { max: 100, value: pct }),
        h('div.muted.small', `${fmtCount(j.done)} done${j.failed ? `, ${fmtCount(j.failed)} failed` : ''} of ${fmtCount(j.total)}` + (j.lastNote ? ' · ' + j.lastNote : '')),
        j.errors.length ? h('details', h('summary', `${j.errors.length} problem${j.errors.length > 1 ? 's' : ''}`), h('ul.errors', j.errors.map((e) => h('li', h('strong', e.name), ': ', e.error)))) : null);
    }) : [h('p.muted', 'Nothing running. Saving edits, metadata changes, conversions and moves show up here.')]));
  };
  const off1 = jobs.on('change', render), off2 = jobs.on('progress', render);
  render();
  modal({ title: 'Background work', body: box, wide: true, onClose: () => { off1(); off2(); } });
}
const stateLabel = (j) => ({ running: 'working…', queued: 'waiting', paused: 'paused', done: 'finished', 'done-errors': 'finished with problems', cancelled: 'cancelled' }[j.state] || j.state);

// --- settings -----------------------------------------------------------------------------------------------------------------
export function settingsDialog({ onClearCache, accountCard = null } = {}) {
  const s = settings;
  const radio = (key, options) => h('div.seg', options.map(([v, label]) => h('label.radio', h('input', { type: 'radio', name: key, checked: s.get(key) === v, on: { change: () => s.set(key, v) } }), h('span', label))));
  const check = (key, label) => h('label.check', h('input', { type: 'checkbox', checked: !!s.get(key), on: { change: (e) => s.set(key, e.target.checked) } }), h('span', label));
  const cr = s.cacheRangeMB();
  const usage = h('span.muted');
  const showUsage = () => { const u = cache.usage(); usage.textContent = `Using ${fmtBytes(u.total)} (thumbnails ${fmtBytes(u.thumbs)}, previews ${fmtBytes(u.previews)})`; };
  showUsage();
  const offUsage = cache.on('usage', showUsage);
  const mr = s.memoryRangeMB();
  const memAuto = h('input', { type: 'checkbox', checked: !s.get('memoryMB') });
  const mem = slider({ label: 'Memory for photos ready on screen', min: mr.min, max: mr.max, step: 16, value: s.get('memoryMB') || s.defaultMemoryMB(), format: (v) => v + ' MB', onChange: (v) => { memAuto.checked = false; s.set('memoryMB', v); } });
  memAuto.addEventListener('change', () => { s.set('memoryMB', memAuto.checked ? null : Number(mem.input.value)); if (memAuto.checked) mem.set(s.defaultMemoryMB()); });
  const body = h('div.settings',
    accountCard ? accountCard() : null,
    h('section', h('h3', 'Saving'),
      h('p', 'When you edit a photo the change is remembered straight away; the file itself is written:'),
      radio('applyMode', [['auto', 'Automatically, a few seconds after you stop'], ['manual', 'Only when I press Apply (you\'ll be warned before leaving with unsaved changes)']]),
      h('p', 'Keep the original before changing a file:'),
      radio('keepOriginals', [['all', 'Always (every change can be undone)'], ['pixel', 'Only for changes that re-compress the photo'], ['none', 'Never (saves space; changes are final)']]),
      slider({ label: 'Keep deleted files and originals for', min: 1, max: 90, value: s.get('retentionDays'), format: (v) => v + ' days', onChange: (v) => s.set('retentionDays', v) }),
      slider({ label: 'JPEG quality when a photo has to be re-compressed', min: 70, max: 100, value: s.get('jpegQuality'), format: (v) => v, onChange: (v) => s.set('jpegQuality', v) }),
      check('heicForJpegEdits', 'Save edited JPEGs as HEIC (smaller files; the extension changes to .heic)')),
    h('section', h('h3', 'Performance'),
      slider({ label: 'Disk cache for thumbnails and previews', min: cr.min, max: cr.max, step: 50, value: s.get('diskCacheMB') || s.defaultCacheMB(), format: (v) => (v >= 1024 ? (v / 1024).toFixed(1) + ' GB' : v + ' MB'), onChange: (v) => { s.set('diskCacheMB', v); cache.evict(); } }),
      h('div.row', usage, btn('Clear cache', async () => { await cache.clear(); if (onClearCache) onClearCache(); toast('Cache cleared. Thumbnails will be made again as you scroll.'); }, 'small')),
      h('p.muted.small', `Default for this ${isPhone() ? 'phone' : 'computer'}: ${fmtBytes(s.defaultCacheMB() * 2 ** 20)}.`),
      mem, h('label.check', memAuto, h('span', `Automatic (${s.defaultMemoryMB()} MB on this device)`)),
      slider({ label: 'Photos to load ahead in the viewer', min: 2, max: 60, value: s.get('preloadAhead'), onChange: (v) => s.set('preloadAhead', v) }),
      slider({ label: 'Photos to keep loaded behind', min: 0, max: 30, value: s.get('preloadBehind'), onChange: (v) => s.set('preloadBehind', v) }),
      check('backgroundThumbs', 'Make thumbnails for the whole library in the background')),
    h('section', h('h3', 'Display'),
      radio('theme', [['system', 'Match device'], ['dark', 'Dark'], ['light', 'Light']]),
      check('groupByMonth', 'Group by month when sorted by date'),
      check('showVideos', 'Show videos'),
      slider({ label: 'Thumbnail size', min: 90, max: 320, step: 10, value: s.get('tileSize'), format: (v) => v + ' px', onInput: (v) => s.set('tileSize', v) })),
    h('section', h('h3', 'Privacy'),
      check('forgetFoldersOnClose', 'Forget folder access when I close the gallery (use on shared computers; you\'ll reconnect folders each visit)'),
      h('p.muted.small', 'Your photos never leave your device, except Ghost-Vault files, which already live on the server. Settings are kept with your account (not for guests); folder access, cache and this device\'s limits stay in this browser.')),
    h('section', h('h3', 'About'),
      h('p', 'Ghost-Gallery ', h('span.muted', state.version || '')),
      h('p.muted.small', 'Built-in HEIC support: elheif (MIT), compiled from libheif and libde265 (LGPL-3.0) and kvazaar (BSD-3-Clause). Full notices: THIRD-PARTY-NOTICES.md in the source.')));
  modal({ title: 'Settings', body, wide: true, onClose: () => offUsage() });
}

// --- trash --------------------------------------------------------------------------------------------------------------------
export function trashRow(t, onRestore, onPurge) {
  const src = sourceById(t.src);
  return h('div.trash-row',
    icon('image'),
    h('div.tr-main', h('strong', t.name), h('div.muted.small', `${src ? src.name : '(unlinked folder)'} / ${splitPath(t.path)[0] || ''} · ${fmtBytes(t.size)} · ${t.reason === 'converted' ? 'original of a HEIC conversion' : t.reason === 'replaced' ? 'replaced by an edited version' : t.reason === 'moved' ? 'moved to another gallery' : 'deleted'} ${fmtDate(t.at)}`)),
    btn('Restore', () => onRestore(t), 'small'), btn('Delete forever', () => onPurge(t), 'small danger'));
}

export { confirmDialog, promptDialog };
