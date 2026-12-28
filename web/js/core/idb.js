// Promise wrapper over IndexedDB. One database per account (and one for guests), so two people sharing a browser never see each
// other's index. Which database belongs to which account: core/profile.js.
const VERSION = 1;
let dbp = null;

export function openDb(name) {
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(name, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const mk = (n, opts) => (db.objectStoreNames.contains(n) ? null : db.createObjectStore(n, opts));
      mk('kv');
      mk('sources', { keyPath: 'id' });
      const items = mk('items', { keyPath: 'id' });
      if (items) items.createIndex('src', 'src');
      mk('recipes', { keyPath: 'id' });
      mk('collections', { keyPath: 'id' });
      const trash = mk('trash', { keyPath: 'id' });
      if (trash) trash.createIndex('src', 'src');
      mk('jobs', { keyPath: 'id' });
      mk('cache', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const db = req.result;
      // another tab is deleting this database (signed out) or upgrading it: let go, and let the page say so
      db.onversionchange = () => { db.close(); dbp = null; window.dispatchEvent(new CustomEvent('ghost-db-gone')); };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('the gallery is open in another tab with an older version: close it and reload'));
  });
  return dbp;
}

/** close the open database (before deleting it on sign-out) */
export async function closeDb() { if (dbp) { const p = dbp; dbp = null; try { (await p).close(); } catch (e) { /* never opened */ } } }

const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

/** the database was closed (signing out, or another tab took it over): late background writes fail with this, and the page,
 *  which is leaving anyway, ignores them */
export class DbClosed extends Error { constructor() { super('the library database is closed'); this.name = 'DbClosed'; } }
/** a transaction, or DbClosed if the database is gone or closing (InvalidStateError: a writer held the old connection) */
function txOn(db, name, mode) {
  if (!db) throw new DbClosed();
  try { return db.transaction(name, mode); } catch (e) { if (e && e.name === 'InvalidStateError') throw new DbClosed(); throw e; }
}
async function store(name, mode = 'readonly') {
  return txOn(await dbp, name, mode).objectStore(name);
}

export const get = async (s, key) => done((await store(s)).get(key));
export const getAll = async (s) => done((await store(s)).getAll());
export const put = async (s, value, key) => done((await store(s, 'readwrite')).put(value, key));
export const del = async (s, key) => done((await store(s, 'readwrite')).delete(key));
export const clear = async (s) => done((await store(s, 'readwrite')).clear());
export const getAllByIndex = async (s, index, value) => done((await store(s)).index(index).getAll(value));

/** Many puts/deletes in one transaction (fast for scans). ops: [['put', value] | ['del', key]] */
export async function batch(s, ops) {
  if (!ops.length) return;
  const tx = txOn(await dbp, s, 'readwrite');
  await new Promise((resolve, reject) => {
    const st = tx.objectStore(s);
    for (const [op, v] of ops) op === 'put' ? st.put(v) : st.delete(v);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

export const kvGet = (key) => get('kv', key);
export const kvSet = (key, value) => put('kv', value, key);
