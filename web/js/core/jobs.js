// Background jobs that change files: applying edits, bulk metadata changes, converting to HEIC, moving/copying, deleting
// (to the trash), restoring and emptying the trash. Jobs are stored in IndexedDB, so an interrupted job resumes on the next visit.
//
// Every write follows the same safety steps:
//   1. the file must still be what the gallery last saw (size + modified time), otherwise it's a conflict and nothing is written
//   2. the original is copied to .ghost-gallery/originals/ first (if the "keep originals" setting says so)
//   3. the new bytes are written (Chrome swaps the file in atomically), then read back and compared hash-for-hash
import { library, itemId, newItem } from './library.js';
import { sourceById } from './sources.js';
import { settings } from './settings.js';
import { put, del, getAll } from './idb.js';
import { produce } from '../edit/save.js';
import { normalize } from '../edit/recipe.js';
import { codec } from './codec.js';
import { rewriteHeif } from '../formats/heif.js';
import { readMeta, applyMetaEdits, exifForReencode } from '../formats/metadata.js';
import { enrichMeta } from './media.js';
import { Emitter, uid, sha256, fileHash, fingerprint, joinPath, splitPath, variantName, withExt, sleep } from './util.js';
import { APP_DIR } from './sources.js';

class JobError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

async function uniquePath(src, path) {
  if (!(await src.exists(path))) return path;
  const [dir, name] = splitPath(path);
  for (let n = 2; n < 1000; n++) { const p = joinPath(dir, variantName(name, n)); if (!(await src.exists(p))) return p; }
  throw new JobError('could not find a free file name for ' + name);
}

async function writeVerified(src, path, bytes, opts) {
  const res = await src.writeFile(path, new Blob([bytes]), opts);
  const back = await src.getFile(path);
  if (back.size !== bytes.length || (await fileHash(back)) !== (await sha256(bytes))) throw new JobError(`${path} didn't read back the same after saving: the old version may need restoring from the trash`, 'verify');
  return { size: back.size, mtime: back.lastModified, fp: fingerprint(back) };
}

/** Copy the file to .ghost-gallery/originals/<path> unless a copy is already there. Returns its path. */
async function keepOriginal(src, item, file) {
  const path = joinPath(APP_DIR, 'originals', item.path);
  if (await src.exists(path)) {
    const f = await src.getFile(path);
    if (f.size === file.size) return path;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  await writeVerified(src, path, bytes, { overwrite: true });
  return path;
}

// --- applying one photo's edits -------------------------------------------------------------------------------------------
/**
 * Write a photo's pending edits to disk. Returns { note } and updates the index.
 * The ops are always applied to the kept original when there is one, so undoing after saving works by saving again.
 */
export async function applyItem(id, { keepOriginals = settings.get('keepOriginals') } = {}) {
  const item = library.get(id);
  const r = library.recipe(id);
  if (!item || !r) return {};
  const src = sourceById(item.src);
  if (!src) throw new JobError('its folder is no longer linked');
  if (src.readOnly) throw new JobError('this folder was opened read-only', 'readonly');
  const base = r.backup ? 0 : (r.applied || 0);
  if (r.cursor < base) throw new JobError('these changes were saved without keeping the original, so they can\'t be undone');
  const current = await src.getFile(item.path).catch(() => { throw new JobError('the file is no longer there', 'missing'); });
  const knownFp = r.fp || `${item.size}:${item.mtime}`;
  if (fingerprint(current) !== knownFp && !r.force) {
    await library.saveRecipe({ ...r, state: 'conflict', error: 'Changed outside the gallery since you edited it.' });
    throw new JobError('the file changed outside the gallery since you edited it', 'conflict');
  }
  const baseFile = r.backup ? await src.getFile(r.backup.path) : current;
  const ops = r.ops.slice(base, r.cursor);
  const plan = await produce(baseFile, item, ops, { jpegQuality: settings.get('jpegQuality'), webpQuality: settings.get('webpQuality'), heicForJpegEdits: settings.get('heicForJpegEdits') });

  if (plan.mode === 'none') {
    if (r.backup) {   // everything undone: put the kept original back exactly
      const orig = new Uint8Array(await baseFile.arrayBuffer());
      const w = await writeVerified(src, item.path, orig, { overwrite: true, ifFp: fingerprint(current) });
      await src.purge(r.backup.path).catch(() => {});
      await library.patch(id, { size: w.size, mtime: w.mtime, meta: 0, thumb: 0 });
      await enrichMeta(library.get(id)).catch(() => {});
    }
    await library.saveRecipe({ id, ops: [], cursor: 0, state: 'applied' });
    return { note: 'Back to the original.' };
  }

  if (plan.mode === 'copy') {
    const [dir] = splitPath(item.path);
    const path = await uniquePath(src, joinPath(dir, plan.name));
    const w = await writeVerified(src, path, plan.bytes, { overwrite: false });
    const copy = { ...newItem(item.src, { path, size: w.size, mtime: w.mtime }) };
    await library.upsert([copy]);
    await enrichMeta(library.get(copy.id)).catch(() => {});
    await library.saveRecipe({ id, ops: [], cursor: 0, state: 'applied' });   // the original stays as it was
    return { note: plan.note || 'Saved as a copy.', newId: copy.id };
  }

  const needBackup = keepOriginals === 'all' || (keepOriginals === 'pixel' && !plan.lossless);
  let backup = r.backup || null;
  if (!backup && needBackup) backup = { path: await keepOriginal(src, item, current), at: Date.now() };

  if (plan.mode === 'replace') {   // new extension (e.g. saved as HEIC): write the new file, then trash the old one
    const [dir] = splitPath(item.path);
    const path = await uniquePath(src, joinPath(dir, plan.name));
    const w = await writeVerified(src, path, plan.bytes, { overwrite: false });
    const trashPath = await src.trash(item.path);
    await recordTrash(item, trashPath, 'replaced');
    const next = await library.rename(id, item.src, path, { size: w.size, mtime: w.mtime, meta: 0, thumb: 0, fmt: null });
    await library.saveRecipe({ id: next.id, ops: r.ops, cursor: r.cursor, applied: r.cursor, state: 'applied', fp: w.fp, backup, replacedFrom: item.path });
    await enrichMeta(library.get(next.id)).catch(() => {});
    return { note: `Saved as ${plan.name}.`, newId: next.id };
  }

  const w = await writeVerified(src, item.path, plan.bytes, { overwrite: true, ifFp: fingerprint(current) });
  await library.patch(id, { size: w.size, mtime: w.mtime, meta: 0, thumb: 0 }, { silent: true });
  await enrichMeta(library.get(id)).catch(() => {});
  await library.saveRecipe({ id, ops: r.ops, cursor: r.cursor, applied: r.cursor, state: 'applied', fp: w.fp, backup, error: null, force: false });
  library.emit('change', { upsert: [id] });
  return { note: plan.lossless ? 'Saved without re-compressing.' : 'Saved.' };
}

/** Save the photo (with its edits, plus extraOps) as a new file next to it. The original is not touched. Returns the new id. */
export async function saveAsCopy(id, extraOps = [], suffix = ' (copy)') {
  const item = library.get(id);
  if (!item) throw new JobError('photo not found');
  const src = sourceById(item.src);
  if (!src || src.readOnly) throw new JobError('this folder is read-only');
  const r = library.recipe(id);
  const current = await src.getFile(item.path);
  const base = r && r.backup ? await src.getFile(r.backup.path) : current;
  const from = r ? (r.backup ? 0 : (r.applied || 0)) : 0;
  const ops = [...(r ? r.ops.slice(from, r.cursor) : []), ...extraOps];
  const plan = await produce(base, item, ops, { jpegQuality: settings.get('jpegQuality'), webpQuality: settings.get('webpQuality'), heicForJpegEdits: settings.get('heicForJpegEdits'), forceCopy: true, copySuffix: suffix });
  const bytes = plan.mode === 'none' ? new Uint8Array(await current.arrayBuffer()) : plan.bytes;
  const name = plan.mode === 'none' ? item.name.replace(/(\.[^.]+)?$/, (ext) => suffix + ext) : plan.name;
  const [dir] = splitPath(item.path);
  const path = await uniquePath(src, joinPath(dir, name));
  const w = await writeVerified(src, path, bytes, { overwrite: false });
  const copy = newItem(item.src, { path, size: w.size, mtime: w.mtime });
  await library.upsert([copy]);
  await enrichMeta(library.get(copy.id)).catch(() => {});
  return copy.id;
}

async function recordTrash(item, trashPath, reason = 'deleted') {
  await put('trash', { id: uid(), src: item.src, path: item.path, trashPath, at: Date.now(), size: item.size, name: item.name, reason });
}

// --- job runner -------------------------------------------------------------------------------------------------------------
const LABELS = {
  apply: 'Saving changes', meta: 'Changing metadata', convert: 'Converting to HEIC', move: 'Moving', copy: 'Copying',
  trash: 'Moving to trash', restore: 'Restoring from trash', purge: 'Emptying trash', mkfolder: 'Making a real folder', rename: 'Renaming',
};

class Jobs extends Emitter {
  constructor() { super(); this.list = []; this.running = null; this.timers = new Map(); this.held = new Set(); }

  /** While a photo is open in the editor, don't auto-save it on every change. */
  hold(id) { this.held.add(id); clearTimeout(this.timers.get(id)); }
  release(id) { this.held.delete(id); this.onRecipe(id); }

  async load() {
    this.list = (await getAll('jobs')).sort((a, b) => a.created - b.created);
    for (const j of this.list) if (j.state === 'running') j.state = 'queued';   // interrupted last time: resume
    library.on('recipe', (id) => this.onRecipe(id));
    this.next();
  }

  /** Auto-apply: a few seconds after the last edit to a photo, save it (unless the setting is "manual"). */
  onRecipe(id) {
    const r = library.recipe(id);
    clearTimeout(this.timers.get(id));
    if (!r || r.state !== 'pending' || settings.get('applyMode') !== 'auto' || this.held.has(id)) return;
    this.timers.set(id, setTimeout(() => { this.timers.delete(id); this.add('apply', [id], { auto: true }); }, settings.get('autoApplyDelay') * 1000));
  }

  async add(type, ids, params = {}) {
    if (!ids.length) return null;
    if (type === 'apply') {   // merge into a queued apply job instead of making many small ones
      const q = this.list.find((j) => j.type === 'apply' && j.state === 'queued');
      if (q) { const have = new Set(q.ids); for (const id of ids) if (!have.has(id)) { q.ids.push(id); q.total++; } await put('jobs', q); this.emit('change'); this.next(); return q; }
    }
    const job = { id: uid(), type, label: params.label || LABELS[type], ids: [...ids], total: ids.length, done: 0, failed: 0, errors: [], params, state: 'queued', created: Date.now(), results: [] };
    this.list.push(job);
    await put('jobs', job);
    this.emit('change');
    this.next();
    return job;
  }

  async next() {
    if (this.running) return;
    const job = this.list.find((j) => j.state === 'queued');
    if (!job) return;
    this.running = job;
    job.state = 'running';
    this.emit('change');
    try {
      while (job.ids.length) {
        if (job.state === 'paused' || job.state === 'cancelled') break;
        const id = job.ids[0];
        try {
          const res = await this.step(job, id);
          if (res && res.note) job.lastNote = res.note;
          if (res && res.newId) job.results.push(res.newId);
          job.done++;
        } catch (e) {
          job.failed++;
          const it = library.get(id);
          const name = it ? it.name : (job.params.names && job.params.names[id]) || id.split('|').pop();
          if (job.errors.length < 200) job.errors.push({ id, name, error: e.message || String(e), code: e.code || null });
          if (job.type === 'apply' && library.recipe(id) && e.code !== 'conflict') await library.saveRecipe({ ...library.recipe(id), state: 'error', error: e.message });
        }
        job.ids.shift();
        if ((job.done + job.failed) % 10 === 0 || !job.ids.length) await put('jobs', job);
        this.emit('progress', job);
      }
      if (job.state === 'running') job.state = job.failed ? 'done-errors' : 'done';
    } finally {
      job.finished = Date.now();
      await put('jobs', job);
      this.running = null;
      this.emit('change');
      this.emit('finished', job);
      this.cleanup();
      setTimeout(() => this.next(), 0);
    }
  }

  async step(job, id) {
    const p = job.params;
    switch (job.type) {
      case 'apply': return applyItem(id);
      case 'meta': {
        const r = library.recipe(id) || { id, ops: [], cursor: 0 };
        const ops = r.ops.slice(0, r.cursor);
        ops.push({ t: 'meta', edits: p.edits });
        await library.saveRecipe({ ...r, ops, cursor: ops.length, state: 'pending' });
        clearTimeout(this.timers.get(id));
        return applyItem(id, { keepOriginals: p.keepOriginals ? settings.get('keepOriginals') : 'none' });
      }
      case 'convert': return this.convertOne(id, p);
      case 'rename': {
        const it = library.get(id);
        if (!it) return {};
        const name = p.names[id];
        if (!name || name === it.name) return {};
        if (/[\\/:*?"<>|\u0000-\u001f]/.test(name) || name === '.' || name === '..') throw new JobError(`"${name}" isn't a valid file name`);
        const src = sourceById(it.src);
        const [dir] = splitPath(it.path);
        const to = joinPath(dir, name);
        if (await src.exists(to)) throw new JobError(`${name} already exists in that folder`);
        await src.move(it.path, to);
        const f = await src.getFile(to);
        await library.rename(id, it.src, to, { size: f.size, mtime: f.lastModified });
        return {};
      }
      case 'move': case 'copy': return this.moveOne(id, p, job.type === 'move');
      case 'trash': {
        const it = library.get(id);
        if (!it) return {};
        const src = sourceById(it.src);
        const trashPath = await src.trash(it.path);
        await recordTrash(it, trashPath);
        await library.remove([id]);
        return {};
      }
      case 'restore': {
        const t = (await getAll('trash')).find((x) => x.id === id);
        if (!t) return {};
        const src = sourceById(t.src);
        if (!src) throw new JobError('its folder is no longer linked');
        const path = await uniquePath(src, t.path);
        await src.move(t.trashPath, path);
        await del('trash', id);
        const f = await src.getFile(path);
        await library.upsert([newItem(t.src, { path, size: f.size, mtime: f.lastModified })]);
        return {};
      }
      case 'purge': {
        const t = (await getAll('trash')).find((x) => x.id === id);
        if (!t) return {};
        const src = sourceById(t.src);
        if (src) await src.purge(t.trashPath);
        await del('trash', id);
        return {};
      }
      default: throw new JobError('unknown job ' + job.type);
    }
  }

  /** HEIC conversion: render (with any pending edits), encode, write name.heic next to it, verify, trash the original. */
  async convertOne(id) {
    const item = library.get(id);
    if (!item) return {};
    if (item.kind !== 'image') throw new JobError('only photos can be converted');
    if (item.fmt === 'heic') return { note: 'already HEIC' };
    if (item.motion) throw new JobError('motion photos are skipped so their video is never lost');
    if (!['jpeg', 'png', 'webp', 'avif', 'bmp'].includes(item.fmt)) throw new JobError(`${(item.fmt || item.ext).toUpperCase()} files can't be converted`);
    const src = sourceById(item.src);
    if (!src || src.readOnly) throw new JobError('this folder is read-only');
    const file = await src.getFile(item.path);
    const r = library.recipe(id);
    const pending = r && r.state !== 'applied' ? r.ops.slice(0, r.cursor) : [];
    const norm = normalize(pending.filter((o) => o.t !== 'meta'));
    norm.shape = 'rect';   // HEIC photos here are opaque
    const res = await codec.run('render', { blob: file, fmt: item.fmt, norm, out: { type: 'heic' } }, 60);
    const info = await readMeta(file, item.name);
    const exif = exifForReencode(info.tiff ? info.tiff.bytes() : null, res.w, res.h);
    let bytes = rewriteHeif(res.bytes, exif ? { exif } : {});
    const mnorm = normalize(pending.filter((o) => o.t === 'meta'));
    if (mnorm.hasMeta) bytes = applyMetaEdits(bytes, 'heic', mnorm.meta);
    const [dir] = splitPath(item.path);
    const path = await uniquePath(src, joinPath(dir, withExt(item.name, 'heic')));
    const w = await writeVerified(src, path, bytes, { overwrite: false });
    const trashPath = await src.trash(item.path);
    await recordTrash(item, trashPath, 'converted');
    const next = await library.rename(id, item.src, path, { size: w.size, mtime: w.mtime, meta: 0, thumb: 0, fmt: 'heic' });
    if (library.recipe(next.id)) await library.saveRecipe({ id: next.id, ops: [], cursor: 0, state: 'applied' });
    await enrichMeta(library.get(next.id)).catch(() => {});
    return { note: `${item.name} → ${splitPath(path)[1]} (${Math.round((1 - w.size / item.size) * 100)}% smaller)`, saved: item.size - w.size };
  }

  /** Move or copy a file into (dest source, folder). Same source: a rename. Across sources: copy, verify, then trash the original. */
  async moveOne(id, p, move) {
    const item = library.get(id);
    if (!item) return {};
    const from = sourceById(item.src), to = sourceById(p.dest);
    if (!from || !to) throw new JobError('a folder is no longer linked');
    if (to.readOnly) throw new JobError('the destination is read-only');
    if (move && from.readOnly) throw new JobError('the source folder is read-only, so files can only be copied');
    const r = library.recipe(id);
    if (r && (r.state === 'pending' || r.state === 'error')) await applyItem(id).catch(() => {});
    const destPath = await uniquePath(to, joinPath(p.folder || '', item.name));
    if (move && from === to) {
      if (destPath === item.path) return {};
      await from.move(item.path, destPath);
      const f = await to.getFile(destPath);
      await library.rename(id, item.src, destPath, { size: f.size, mtime: f.lastModified });
      if (p.collection) await library.addToCollection(p.collection, [itemId(item.src, destPath)]);
      return {};
    }
    const file = await from.getFile(item.path);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const w = await writeVerified(to, destPath, bytes, { overwrite: false });
    const copy = { ...item, ...newItem(p.dest, { path: destPath, size: w.size, mtime: w.mtime }), meta: item.meta, fmt: item.fmt, taken: item.taken, w: item.w, h: item.h, gps: item.gps, cam: item.cam, motion: item.motion, color: item.color, tags: item.tags || [], thumb: 0 };
    await library.upsert([copy]);
    if (move) {
      const trashPath = await from.trash(item.path);
      await recordTrash(item, trashPath, 'moved');
      await library.replaceInCollections(id, copy.id);
      await library.remove([id]);
    }
    return { newId: copy.id };
  }

  pause(id) { const j = this.list.find((x) => x.id === id); if (j && (j.state === 'running' || j.state === 'queued')) { j.state = 'paused'; put('jobs', j); this.emit('change'); } }
  resume(id) { const j = this.list.find((x) => x.id === id); if (j && j.state === 'paused') { j.state = 'queued'; put('jobs', j); this.emit('change'); this.next(); } }
  cancel(id) { const j = this.list.find((x) => x.id === id); if (j && !/^done/.test(j.state)) { j.state = 'cancelled'; j.ids = []; put('jobs', j); this.emit('change'); } }
  async dismiss(id) { this.list = this.list.filter((x) => x.id !== id); await del('jobs', id); this.emit('change'); }

  /** Forget finished jobs older than a day. */
  async cleanup() {
    const old = this.list.filter((j) => (/^done|cancelled/.test(j.state)) && j.finished && Date.now() - j.finished > 86400000);
    for (const j of old) await this.dismiss(j.id);
  }

  active() { return this.list.filter((j) => j.state === 'running' || j.state === 'queued' || j.state === 'paused'); }
}

export const jobs = new Jobs();

/** Purge trash entries and kept originals older than the retention period. */
export async function retentionSweep() {
  const days = settings.get('retentionDays');
  const cutoff = Date.now() - days * 86400000;
  const old = (await getAll('trash')).filter((t) => t.at < cutoff).map((t) => t.id);
  if (old.length) await jobs.add('purge', old, { label: 'Clearing old items from the trash' });
  for (const r of [...library.recipes.values()]) {
    if (r.backup && r.backup.at < cutoff && r.state === 'applied') {
      const it = library.get(r.id);
      const src = it && sourceById(it.src);
      if (src) await src.purge(r.backup.path).catch(() => {});
      await library.saveRecipe({ ...r, backup: null });   // edits up to here are now permanent
    }
  }
}

export async function trashList() { return (await getAll('trash')).sort((a, b) => b.at - a.at); }
