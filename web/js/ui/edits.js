// Adding edits to photos (as recipe operations), undo/redo, and the checks that keep unsafe edits from starting.
import { library } from '../core/library.js';
import { sourceById } from '../core/sources.js';
import { jobs } from '../core/jobs.js';
import { toast } from './dom.js';

export function editBlocker(item) {
  if (!item) return 'Photo not found.';
  const src = sourceById(item.src);
  if (!src) return 'Its folder is no longer linked.';
  if (src.readOnly) return 'This folder was opened read-only in this browser, so changes can\'t be saved.';
  if (item.motion === 2) return 'This file says it is a motion photo, but its video couldn\'t be found safely, so it is read-only.';
  if (item.kind === 'video') return 'Videos can be viewed, moved and deleted; editing them comes later.';
  if (item.missing) return 'The file is missing from its folder.';
  return null;
}

export async function pushOp(id, op) {
  const item = library.get(id);
  const why = editBlocker(item);
  if (why) { toast(why, { kind: 'warn' }); return false; }
  const r = library.recipe(id) || { id, ops: [], cursor: 0 };
  const ops = r.ops.slice(0, r.cursor);
  // consecutive adjust operations merge (moving a slider is one step in the history)
  if (op.t === 'adjust' && ops.length && ops[ops.length - 1].t === 'adjust' && op.merge) ops[ops.length - 1] = { t: 'adjust', values: op.values };
  else ops.push(op.merge ? { t: op.t, values: op.values } : op);
  await library.saveRecipe({ ...r, ops, cursor: ops.length, state: 'pending', error: null });
  return true;
}

export async function pushOpMany(ids, op) {
  let n = 0, skipped = 0;
  for (const id of ids) {
    const item = library.get(id);
    if (editBlocker(item)) { skipped++; continue; }
    const r = library.recipe(id) || { id, ops: [], cursor: 0 };
    const ops = r.ops.slice(0, r.cursor);
    ops.push(op);
    await library.saveRecipe({ ...r, ops, cursor: ops.length, state: 'pending', error: null });
    n++;
  }
  if (skipped) toast(`${skipped} item${skipped > 1 ? 's were' : ' was'} skipped (read-only, video or unsafe motion photo).`, { kind: 'warn' });
  return n;
}

/** Lowest point undo can reach: the kept original (0), or what is already baked into the file when no original was kept. */
export function floorOf(r) { return r ? (r.backup ? 0 : (r.applied || 0)) : 0; }

export async function setCursor(id, cursor) {
  const r = library.recipe(id);
  if (!r) return;
  const c = Math.max(floorOf(r), Math.min(r.ops.length, cursor));
  if (c === r.cursor) return;
  const state = r.applied === c ? 'applied' : 'pending';
  await library.saveRecipe({ ...r, cursor: c, state, error: null });
}
export const undo = (id) => { const r = library.recipe(id); if (r) return setCursor(id, r.cursor - 1); };
export const redo = (id) => { const r = library.recipe(id); if (r) return setCursor(id, r.cursor + 1); };

/** Throw away edits that are not saved yet. */
export async function discard(id) {
  const r = library.recipe(id);
  if (!r) return;
  const c = r.applied || 0;
  await library.saveRecipe({ ...r, ops: r.ops.slice(0, c), cursor: c, state: 'applied', error: null, force: false });
}

/** Save now (skips the auto-apply delay). */
export function applyNow(ids) { return jobs.add('apply', ids.filter((id) => { const r = library.recipe(id); return r && r.state !== 'applied'; })); }

/** After a conflict: write anyway (the edits are applied to the file as it is now). */
export async function forceApply(id) {
  const r = library.recipe(id);
  if (!r) return;
  const item = library.get(id);
  await library.saveRecipe({ ...r, force: true, fp: null, backup: null, applied: 0, state: 'pending' });
  await library.patch(id, { meta: 0 });
  return jobs.add('apply', [item.id]);
}
