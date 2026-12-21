// Promise wrapper over IndexedDB. One database per hub user, so two people sharing a browser never see each other's index.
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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('the gallery is open in another tab with an older version: close it and reload'));
  });
  return dbp;
}

const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

async function store(name, mode = 'readonly') {
  const db = await dbp;
  return db.transaction(name, mode).objectStore(name);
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
  const db = await dbp;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(s, 'readwrite');
    const st = tx.objectStore(s);
    for (const [op, v] of ops) op === 'put' ? st.put(v) : st.delete(v);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

export const kvGet = (key) => get('kv', key);
export const kvSet = (key, value) => put('kv', value, key);
