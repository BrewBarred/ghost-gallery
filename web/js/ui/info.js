// The Info panel: file facts, edit status, and every metadata field with view / edit / remove, plus privacy buttons.
import { h, icon, ibtn, btn, toast, modal, confirmDialog, replaceKids } from './dom.js';
import { library } from '../core/library.js';
import { sourceById } from '../core/sources.js';
import { readMeta, fieldsOf, GROUPS, canEditMeta } from '../formats/metadata.js';
import { parseExifDate, formatExifDate } from '../formats/tiff.js';
import { ORIENTATION_NAMES } from '../formats/exif-tags.js';
import { NS } from '../formats/xmp.js';
import { fmtBytes, fmtDate, fmtTaken } from '../core/util.js';
import { pushOp, editBlocker, applyNow, discard, forceApply, undo, floorOf } from './edits.js';
import { jobs } from '../core/jobs.js';
import { describeOp } from '../edit/recipe.js';

const PROTECTED = (key) => key.startsWith(`xmp:${NS.GCamera} MotionPhoto`) || key.startsWith(`xmp:${NS.GCamera} MicroVideo`) || key.startsWith(`xmp:${NS.Container} `);

export const PRESET_LABELS = { location: 'Remove location', time: 'Remove timestamps', camera: 'Remove camera info', all: 'Remove all metadata' };

export function infoPanel(itemId, { onBulk, onRename }) {
  const el = h('div.info');
  let alive = true;
  const off = [library.on('change', (e) => { if (e && (e.reset || (e.upsert && e.upsert.includes(itemId)))) render(); }), library.on('recipe', (id) => { if (id === itemId) render(); })];
  el.destroy = () => { alive = false; off.forEach((f) => f()); };
  let seq = 0;

  async function render() {
    const my = ++seq;
    const item = library.get(itemId);
    if (!item) { replaceKids(el, h('p.muted', 'This photo is no longer in the gallery.')); return; }
    const src = sourceById(item.src);
    let meta = null, err = null;
    try { if (item.kind === 'image') meta = await readMeta(await src.reader(item.path), item.name); } catch (e) { err = e.message; }
    if (!alive || my !== seq) return;
    const blocked = editBlocker(item);
    const editable = !blocked && meta && canEditMeta(meta.fmt);
    const kids = [];

    // file
    kids.push(h('section.info-sec',
      h('div.info-name', h('strong', item.name), !blocked ? ibtn('pencil', 'Rename', () => onRename(item.id), 'small') : null),
      h('div.muted', (src ? src.name : '?') + (item.dir ? ' / ' + item.dir : '')),
      h('dl.facts',
        h('dt', 'Size'), h('dd', fmtBytes(item.size)),
        item.w ? [h('dt', 'Dimensions'), h('dd', `${item.w} × ${item.h}` + (item.w * item.h ? ` (${(item.w * item.h / 1e6).toFixed(1)} MP)` : ''))] : null,
        h('dt', 'Format'), h('dd', (item.fmt || item.ext || '').toUpperCase() + (meta && meta.orientation > 1 ? ` · ${ORIENTATION_NAMES[meta.orientation]}` : '')),
        h('dt', 'Taken'), h('dd', item.taken ? fmtTaken(item) + (item.tz != null ? ` (UTC${item.tz >= 0 ? '+' : '−'}${String(Math.floor(Math.abs(item.tz) / 60)).padStart(2, '0')}:${String(Math.abs(item.tz) % 60).padStart(2, '0')})` : '') : h('span.muted', 'unknown')),
        h('dt', 'Modified'), h('dd', fmtDate(item.mtime)),
      )));

    // edit status
    const r = library.recipe(item.id);
    if (r && r.ops.length) {
      const pending = r.state !== 'applied';
      const steps = r.ops.slice(floorOf(r), r.cursor).map(describeOp);
      kids.push(h('section.info-sec.status', { class: r.state },
        h('div.status-line', icon(r.state === 'applied' ? 'check' : r.state === 'pending' ? 'pencil' : 'warn'),
          h('span', r.state === 'applied' ? 'Saved' : r.state === 'pending' ? 'Edited — not saved yet' : r.state === 'conflict' ? 'Changed outside the gallery' : 'Could not save')),
        r.error ? h('p.err', r.error) : null,
        steps.length ? h('ol.steps', steps.map((s) => h('li', s))) : null,
        h('div.row',
          pending && r.state !== 'conflict' ? btn('Save now', () => applyNow([item.id]), 'small primary') : null,
          r.state === 'conflict' ? btn('Save over it anyway', () => forceApply(item.id), 'small danger') : null,
          pending ? btn('Discard', () => discard(item.id), 'small') : null,
          r.cursor > floorOf(r) ? btn('Undo', () => undo(item.id), 'small', 'undo') : null,
        ),
        r.backup ? h('p.muted.small', 'The original is kept, so every change can be undone.') : null));
    }

    if (item.motion === 1) kids.push(h('section.info-sec.note', icon('motion'), h('span', 'Motion photo. Metadata edits and rotations keep its video; other edits are saved as a still copy.')));
    if (item.motion === 2) kids.push(h('section.info-sec.note.warn', icon('lock'), h('span', 'This file says it is a motion photo but its video can\'t be found safely. It is read-only so nothing in it can be lost.')));
    if (blocked && item.motion !== 2) kids.push(h('section.info-sec.note', icon('info'), h('span', blocked)));
    if (err) kids.push(h('p.err', 'Could not read metadata: ' + err));

    if (meta) {
      // privacy
      if (editable) {
        kids.push(h('section.info-sec',
          h('h3', 'Privacy'),
          h('div.chips', Object.entries(PRESET_LABELS).map(([p, label]) => h('button.chip', { type: 'button', on: { click: () => preset(item, p) } }, icon(p === 'location' ? 'pin' : p === 'time' ? 'clock' : p === 'camera' ? 'camera' : 'trash'), label))),
          h('button.link', { type: 'button', on: { click: () => onBulk() } }, 'Do this for many photos or whole galleries…')));
      }
      const fields = fieldsOf(meta);
      if (meta.sef && meta.sef.includes('Image_UTC_Data')) {
        const f = fields.find((x) => x.key === 'sef');
        if (f) f.display += item.motion === 1 ? ' (includes the capture time; kept because it also holds the motion video)' : ' (includes the capture time)';
      }
      const byGroup = new Map(GROUPS.map(([g]) => [g, []]));
      for (const f of fields) (byGroup.get(f.group) || byGroup.get('other')).push(f);
      for (const [g, label] of GROUPS) {
        const list = byGroup.get(g);
        if (!list.length) continue;
        kids.push(h('section.info-sec', h('h3', label),
          h('div.fields', list.map((f) => fieldRow(item, f, editable)))));
      }
      if (editable) kids.push(h('section.info-sec', h('h3', 'Add'), h('div.chips',
        [['exif:exif:36867', 'Date taken', 'date'], ['exif:ifd0:270', 'Description', 'text'], ['exif:ifd0:315', 'Artist', 'text'], ['exif:ifd0:33432', 'Copyright', 'text'], ['gps', 'Location', 'gps']]
          .filter(([k]) => !fields.some((f) => f.key === k))
          .map(([key, label, kind]) => h('button.chip', { type: 'button', on: { click: () => editField(item, { key, label, edit: kind, value: '' }) } }, icon('plus'), label)))));
      if (!fields.length) kids.push(h('p.muted', 'No metadata in this file.'));
      if (!canEditMeta(meta.fmt) && fields.length) kids.push(h('p.muted.small', `Metadata in ${meta.fmt.toUpperCase()} files can be viewed but not edited.`));
    }
    replaceKids(el, ...kids);
  }

  function fieldRow(item, f, editable) {
    if (f.edit === 'date' && typeof f.value === 'string') { const ms = parseExifDate(f.value); if (ms) f.display = fmtDate(ms, { dateStyle: 'medium', timeStyle: 'medium' }); }
    const canEdit = editable && f.edit;
    const canRemove = editable && !PROTECTED(f.key) && f.key !== 'exif:ifd0:274';
    return h('div.field-row', { title: `${f.source}${f.key.startsWith('exif:') ? ' ' + f.key.slice(5) : ''}` },
      h('div.fl', f.label, h('small', f.source)),
      h('div.fv', f.display === '' ? h('span.muted', '(empty)') : f.display),
      h('div.fa',
        canEdit ? ibtn('pencil', 'Edit ' + f.label, () => editField(item, f), 'small') : null,
        canRemove ? ibtn('close', 'Remove ' + f.label, () => pushOp(item.id, { t: 'meta', edits: { remove: [f.key] } }), 'small') : null));
  }

  async function preset(item, p) {
    if (p === 'all' && !(await confirmDialog('Remove all metadata?', 'Dates, location, camera details, descriptions and keywords will be removed from this photo. Its orientation (and a motion photo\'s video) are kept. You can undo this until the original is cleared from the trash.', 'Remove all', 'danger'))) return;
    await pushOp(item.id, { t: 'meta', edits: { presets: [p] } });
    toast(PRESET_LABELS[p] + ': saving…');
  }

  function editField(item, f) {
    let input, input2;
    if (f.edit === 'date') {
      const ms = parseExifDate(typeof f.value === 'string' ? f.value : '') || item.taken || Date.now();
      const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 19);
      input = h('input.input', { type: 'datetime-local', step: '1', value: d });
    } else if (f.edit === 'orientation') {
      input = h('select.input', Object.entries(ORIENTATION_NAMES).map(([v, n]) => h('option', { value: v, selected: Number(v) === f.value }, n)));
    } else if (f.edit === 'gps') {
      input = h('input.input', { type: 'number', step: 'any', placeholder: 'Latitude, e.g. -36.8485', value: f.value ? f.value.lat : '' });
      input2 = h('input.input', { type: 'number', step: 'any', placeholder: 'Longitude, e.g. 174.7633', value: f.value ? f.value.lon : '' });
    } else input = h('input.input', { type: 'text', value: typeof f.value === 'string' ? f.value : f.display });
    modal({
      title: 'Edit ' + f.label,
      body: h('div.form', h('label.field', h('span', f.edit === 'gps' ? 'Latitude' : f.label), input), input2 ? h('label.field', h('span', 'Longitude'), input2) : null,
        f.edit === 'date' ? h('p.muted.small', 'Saved as local time in the photo, like cameras do.') : null),
      buttons: [{ label: 'Cancel' }, {
        label: 'Save', kind: 'primary', onClick: async () => {
          let value = input.value;
          if (f.edit === 'date') { if (!value) return false; value = formatExifDate(Date.parse(value)); }
          if (f.edit === 'gps') {
            const lat = Number(input.value), lon = Number(input2.value);
            if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || input.value === '' || input2.value === '') { toast('Enter a latitude (-90 to 90) and longitude (-180 to 180).', { kind: 'warn' }); return false; }
            value = { lat, lon };
          }
          const set = [{ key: f.key, value }];
          if (f.key === 'exif:exif:36867') set.push({ key: 'exif:exif:36868', value });   // keep "digitized" in step
          await pushOp(item.id, { t: 'meta', edits: { set } });
        },
      }],
    });
  }

  render();
  return el;
}
