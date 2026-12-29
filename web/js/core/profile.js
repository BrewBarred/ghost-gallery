// Which browser storage belongs to which account. Each storage is an IndexedDB 'ghost-gallery-<name>' (the library index, folder
// permissions, edits and their history) and an OPFS folder 'ghost-gallery/<name>' (thumbnails and previews).
// An account's key comes from the server: 'u<hub id>' for a Ghost-Hub account (the names the gallery always used, so nothing
// existing moves), 's<id>' for a Ghost-Gallery account; guests use 'guest'. A key can point at another storage, so a library
// follows its person when an account is linked, or when a guest makes an account "with the details in this browser".
const MAP = 'gg.store.';
const dbName = (store) => 'ghost-gallery-' + store;

export const storageFor = (key) => { try { return localStorage.getItem(MAP + key) || key; } catch (e) { return key; } };
export function adopt(key, store) { try { localStorage.setItem(MAP + key, store); } catch (e) { /* private mode: lives for this visit */ } }
/** guests start blank after their library went to an account */
export function freshGuest() { adopt('guest', 'guest-' + Date.now().toString(36)); }

/** does this storage hold a library (at least one folder)? */
export async function hasLibrary(store) {
  try {
    if (indexedDB.databases) { const all = await indexedDB.databases(); if (!all.some((d) => d.name === dbName(store))) return false; }
    return await new Promise((resolve) => {
      const req = indexedDB.open(dbName(store));
      req.onupgradeneeded = () => { req.transaction.abort(); resolve(false); };
      req.onerror = () => resolve(false);
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('sources')) { db.close(); resolve(false); return; }
        const c = db.transaction('sources').objectStore('sources').count();
        c.onsuccess = () => { db.close(); resolve(c.result > 0); };
        c.onerror = () => { db.close(); resolve(false); };
      };
    });
  } catch (e) { return false; }
}

/** take a storage off this browser: the database, the thumbnails, and every key pointing at it. Never touches the person's folders. */
export async function wipe(store) {
  await new Promise((resolve) => { const r = indexedDB.deleteDatabase(dbName(store)); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
  try { const root = await navigator.storage.getDirectory(); const base = await root.getDirectoryHandle('ghost-gallery'); await base.removeEntry(store, { recursive: true }); } catch (e) { /* none */ }
  try { for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k && k.startsWith(MAP) && localStorage.getItem(k) === store) localStorage.removeItem(k); } } catch (e) { /* none */ }
}

// small per-browser notes the sign-in pages keep (never a token or password)
export const note = {
  get: (k) => { try { return JSON.parse(localStorage.getItem('gg.' + k)); } catch (e) { return null; } },
  set: (k, v) => { try { if (v == null) localStorage.removeItem('gg.' + k); else localStorage.setItem('gg.' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
};
