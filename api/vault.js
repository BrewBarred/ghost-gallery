'use strict';
/**
 * Ghost-Vault access for Ghost-Gallery.
 *
 * A person can use their Ghost-Vault folder as a gallery source once an admin has linked it (table ghost_gallery.vault_links,
 * see deploy/mysql-setup.sql). The API container mounts the vault's user folders at VAULT_ROOT and only ever touches the one
 * folder linked to the signed-in person. Every path the browser sends is relative to that folder and is checked twice:
 * lexically (no "..", absolute paths or control characters) and after resolving symlinks (the real path must stay inside).
 *
 *   GET  /api/vault/walk?path=        every media file below path, streamed as NDJSON lines {"p","s","m"}  (the scanner)
 *   GET  /api/vault/list?path=        one folder's entries {name, dir, size, mtime}                         (folder pickers)
 *   GET  /api/vault/file?path=        the file, with Range support                                           (viewing)
 *   PUT  /api/vault/file?path=&overwrite=1   raw body -> temp file -> rename (atomic). Header X-Ghost-Gallery: 1 required.
 *                                     Optional X-If-Fp: "<size>:<mtimeMs>" -> 409 if the file changed since the app last saw it.
 *   POST /api/vault/mkdir   {path}
 *   POST /api/vault/move    {from, to, overwrite}
 *   POST /api/vault/trash   {path}    moves it to <folder>/.ghost-gallery/trash/<stamp>/<path>
 *   POST /api/vault/purge   {path}    permanently deletes, but only inside <folder>/.ghost-gallery/ (emptying trash, old backups)
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { HttpError } = require('./errors');

const VAULT_ROOT = path.resolve(process.env.VAULT_ROOT || '/vault');
const LINKS = process.env.VAULT_LINKS || (process.env.DB_HOST ? 'mysql' : 'off');   // mysql | file:/path/links.json | off
const DENY = (process.env.VAULT_DENY || 'public/databases').split(',').map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(VAULT_ROOT, s));
const MAX_UPLOAD = Number(process.env.VAULT_MAX_UPLOAD || 4 * 1024 ** 3);   // bytes
const LINK_TTL = Number(process.env.VAULT_LINK_TTL_MS || 60 * 1000);   // a link change (or removal) takes effect within a minute
const MEDIA_RE = /\.(jpe?g|png|webp|gif|heic|heif|avif|bmp|mp4|mov|m4v|webm|3gp|mkv|ghostlock)$/i;
const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heif',
  avif: 'image/avif', bmp: 'image/bmp', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp', mkv: 'video/x-matroska',
};

const within = (p, root) => p === root || p.startsWith(root + path.sep);
const denied = (abs) => DENY.some((d) => within(abs, d));

let pool = null;
function db() {
  if (!pool) {
    const mysql = require('mysql2/promise');   // only needed when links live in MySQL
    pool = mysql.createPool({
      host: process.env.DB_HOST, user: process.env.DB_USER, database: process.env.DB_NAME || 'ghost_gallery',
      password: fs.readFileSync(process.env.DB_PASSWORD_FILE, 'utf8').trim(), connectionLimit: 4, connectTimeout: 3000,
    });
  }
  return pool;
}

async function lookup(userId) {
  if (LINKS === 'off') return null;
  if (LINKS.startsWith('file:')) {   // for development and tests: {"<user id>": "<folder under VAULT_ROOT>"}
    const map = JSON.parse(fs.readFileSync(LINKS.slice(5), 'utf8'));
    return map[String(userId)] ? { vault_path: map[String(userId)], enabled: 1 } : null;
  }
  const [rows] = await db().query('SELECT vault_path, enabled FROM vault_links WHERE user_id = ?', [userId]);
  return rows[0] || null;
}

const linkCache = new Map();   // user id -> { link, at }
/** { base, name } for the signed-in person's linked folder, or null. */
async function linkFor(user) {
  if (!user || user.is_guest) return null;
  const hit = linkCache.get(user.id);
  if (hit && Date.now() - hit.at < LINK_TTL) return hit.link;
  const row = await lookup(user.id);
  let link = null;
  if (row && Number(row.enabled) === 1 && typeof row.vault_path === 'string') {
    const rel = row.vault_path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const base = path.resolve(VAULT_ROOT, rel);
    if (rel && !rel.split('/').includes('..') && within(base, VAULT_ROOT) && base !== VAULT_ROOT && !denied(base)) link = { base, name: path.basename(base) };
  }
  if (linkCache.size > 1000) linkCache.clear();
  linkCache.set(user.id, { link, at: Date.now() });
  return link;
}

/** A relative path from the browser, checked lexically. '' means the linked folder itself. */
function cleanRel(rel) {
  if (rel == null) rel = '';
  if (typeof rel !== 'string' || rel.length > 2048 || /[\u0000-\u001f\u007f]/.test(rel)) throw new HttpError(400, 'bad path');
  const parts = rel.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.');
  if (parts.some((s) => s === '..')) throw new HttpError(400, 'bad path');
  return parts.join('/');
}

/** Absolute path for rel inside the link, refusing anything that escapes it (also through symlinks) or is on the deny list. */
async function resolveIn(link, rel, { allowMissing = false } = {}) {
  const clean = cleanRel(rel);
  const abs = path.resolve(link.base, clean);
  if (!within(abs, link.base) || denied(abs)) throw new HttpError(403, 'not allowed');
  const realBase = await fsp.realpath(link.base).catch(() => { throw new HttpError(404, 'your vault folder does not exist'); });
  let probe = abs;
  for (;;) {   // the deepest part of the path that exists must really be inside the folder
    try {
      const real = await fsp.realpath(probe);
      if (!within(real, realBase) || denied(real)) throw new HttpError(403, 'not allowed');
      break;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e.code !== 'ENOENT') throw e;
      if (probe === abs && !allowMissing) throw new HttpError(404, 'not found');
      if (probe === link.base) throw new HttpError(404, 'your vault folder does not exist');
      probe = path.dirname(probe);
    }
  }
  return { abs, rel: clean };
}

const relOf = (link, abs) => path.relative(link.base, abs).split(path.sep).join('/');

async function walk(link, startAbs, res) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no' });
  const stack = [startAbs];
  let buf = '';
  const flush = async () => {
    if (!buf) return;
    const ok = res.write(buf);
    buf = '';
    if (!ok) await new Promise((r) => res.once('drain', r));
  };
  let aborted = false;
  res.on('close', () => { aborted = true; });
  while (stack.length && !aborted) {
    const dir = stack.pop();
    let handle;
    try { handle = await fsp.opendir(dir); } catch (e) { continue; }   // unreadable folder: skip it
    for await (const ent of handle) {
      if (ent.name.startsWith('.') || ent.name === '@eaDir' || ent.name === '$RECYCLE.BIN') continue;   // hidden, NAS thumbnails, recycle bins
      const abs = path.join(dir, ent.name);
      if (denied(abs)) continue;
      if (ent.isDirectory()) { stack.push(abs); continue; }
      if (!ent.isFile() || !MEDIA_RE.test(ent.name)) continue;
      try {
        const st = await fsp.stat(abs);
        buf += JSON.stringify({ p: relOf(link, abs), s: st.size, m: Math.round(st.mtimeMs) }) + '\n';
        if (buf.length > 64 * 1024) await flush();
      } catch (e) { /* vanished while walking */ }
    }
  }
  await flush();
  res.end();
}

async function list(link, abs) {
  const out = [];
  const ents = await fsp.readdir(abs, { withFileTypes: true }).catch(() => { throw new HttpError(404, 'not found'); });
  for (const ent of ents) {
    if (ent.name.startsWith('.')) continue;
    const p = path.join(abs, ent.name);
    if (denied(p)) continue;
    try {
      const st = await fsp.stat(p);
      out.push({ name: ent.name, dir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: Math.round(st.mtimeMs) });
    } catch (e) { /* skip */ }
  }
  out.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  return out;
}

async function sendFile(req, res, abs) {
  const st = await fsp.stat(abs).catch(() => { throw new HttpError(404, 'not found'); });
  if (!st.isFile()) throw new HttpError(404, 'not found');
  const ext = path.extname(abs).slice(1).toLowerCase();
  const etag = `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream', 'Accept-Ranges': 'bytes', ETag: etag,
    'Last-Modified': st.mtime.toUTCString(), 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Fp': `${st.size}:${Math.round(st.mtimeMs)}`,
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  let start = 0, end = st.size - 1, code = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (range && st.size > 0) {
    if (range[1] === '' && range[2] !== '') { start = Math.max(0, st.size - Number(range[2])); }
    else { start = Number(range[1] || 0); if (range[2] !== '') end = Math.min(end, Number(range[2])); }
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    code = 206; headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['Content-Length'] = st.size === 0 ? 0 : end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  await new Promise((resolve) => {
    const rs = fs.createReadStream(abs, { start, end });
    rs.on('error', () => { res.destroy(); resolve(); });
    res.on('close', () => { rs.destroy(); resolve(); });
    rs.pipe(res);
  });
}

const fpOf = (st) => `${st.size}:${Math.round(st.mtimeMs)}`;

async function putFile(req, link, rel, overwrite) {
  if (req.headers['x-ghost-gallery'] !== '1') throw new HttpError(400, 'missing X-Ghost-Gallery header');   // a cross-site form can't set it
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_UPLOAD) throw new HttpError(413, 'too large');
  const { abs } = await resolveIn(link, rel, { allowMissing: true });
  if (!path.basename(abs)) throw new HttpError(400, 'bad path');
  const existing = await fsp.stat(abs).catch(() => null);
  if (existing && existing.isDirectory()) throw new HttpError(409, 'a folder with that name exists');
  if (existing && !overwrite) throw new HttpError(409, 'exists');
  const want = req.headers['x-if-fp'];
  if (want && existing && want !== fpOf(existing)) throw new HttpError(409, 'changed since you last looked at it');
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.ghost-gallery-upload-${crypto.randomBytes(6).toString('hex')}`);
  let n = 0;
  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o644, flush: true });
    req.on('data', (c) => { n += c.length; if (n > MAX_UPLOAD) { req.destroy(); ws.destroy(new HttpError(413, 'too large')); } });
    req.on('aborted', () => ws.destroy(new HttpError(400, 'upload interrupted')));
    ws.on('error', reject);
    ws.on('finish', resolve);
    req.pipe(ws);
  }).catch(async (e) => { await fsp.rm(tmp, { force: true }); throw e instanceof HttpError ? e : new HttpError(500, 'could not write'); });
  if (len && n !== len) { await fsp.rm(tmp, { force: true }); throw new HttpError(400, 'upload incomplete'); }
  await fsp.rename(tmp, abs);
  const st = await fsp.stat(abs);
  return { size: st.size, mtime: Math.round(st.mtimeMs), fp: fpOf(st) };
}

function stamp() { return new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-'); }

async function handle(req, res, user, url, { send, readJson }) {
  const link = await linkFor(user);
  if (!link) throw new HttpError(404, 'no Ghost-Vault folder is linked to your account');
  const op = url.pathname.slice('/api/vault/'.length);
  const q = (k) => url.searchParams.get(k);
  const m = req.method;

  if (op === 'walk' && m === 'GET') { const { abs } = await resolveIn(link, q('path')); return walk(link, abs, res); }
  if (op === 'list' && m === 'GET') { const { abs } = await resolveIn(link, q('path')); return send(200, { entries: await list(link, abs) }); }
  if (op === 'file' && (m === 'GET' || m === 'HEAD')) { const { abs } = await resolveIn(link, q('path')); return sendFile(req, res, abs); }
  if (op === 'file' && m === 'PUT') return send(200, await putFile(req, link, q('path'), q('overwrite') === '1'));
  if (op === 'stat' && m === 'GET') {
    const { abs } = await resolveIn(link, q('path'));
    const st = await fsp.stat(abs);
    return send(200, { dir: st.isDirectory(), size: st.size, mtime: Math.round(st.mtimeMs), fp: fpOf(st) });
  }
  if (m !== 'POST') throw new HttpError(404, 'not found');
  const body = await readJson(req, 16 * 1024);
  if (op === 'mkdir') {
    const { abs } = await resolveIn(link, body.path, { allowMissing: true });
    await fsp.mkdir(abs, { recursive: true });
    return send(200, { ok: true });
  }
  if (op === 'move') {
    const from = await resolveIn(link, body.from);
    const to = await resolveIn(link, body.to, { allowMissing: true });
    if (from.abs === link.base || within(to.abs, from.abs)) throw new HttpError(400, 'cannot move a folder into itself');
    const exists = await fsp.stat(to.abs).catch(() => null);
    if (exists && !body.overwrite) throw new HttpError(409, 'exists');
    await fsp.mkdir(path.dirname(to.abs), { recursive: true });
    await fsp.rename(from.abs, to.abs);
    const st = await fsp.stat(to.abs);
    return send(200, { ok: true, fp: fpOf(st), mtime: Math.round(st.mtimeMs) });
  }
  if (op === 'trash') {
    const from = await resolveIn(link, body.path);
    if (from.abs === link.base) throw new HttpError(400, 'cannot trash your whole vault folder');
    const rel = path.posix.join('.ghost-gallery/trash', stamp(), from.rel);
    const dest = path.resolve(link.base, rel);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rename(from.abs, dest);
    return send(200, { ok: true, trashPath: rel });
  }
  if (op === 'purge') {
    const target = await resolveIn(link, body.path);
    const area = path.resolve(link.base, '.ghost-gallery');
    if (!within(target.abs, area) || target.abs === area) throw new HttpError(403, 'only files inside .ghost-gallery can be deleted permanently');
    await fsp.rm(target.abs, { recursive: true, force: true });
    return send(200, { ok: true });
  }
  throw new HttpError(404, 'not found');
}

module.exports = { handle, linkFor, cleanRel };
