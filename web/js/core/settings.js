// Settings: defaults, this device's limits, saving locally and to the server (per person).
import { kvGet, kvSet } from './idb.js';
import { getSettings, putSettings } from './api.js';
import { Emitter, debounce } from './util.js';

export const isPhone = () => /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 900);

// Settings that describe this device, not the person: never synced to other devices.
const DEVICE_ONLY = new Set(['diskCacheMB', 'memoryMB', 'forgetFoldersOnClose']);

export const DEFAULTS = {
  applyMode: 'auto',          // 'auto' = edits are written to disk a few seconds after you stop; 'manual' = only when you press Apply
  autoApplyDelay: 4,          // seconds
  keepOriginals: 'all',       // keep a copy of the original before every change ('all'), only before pixel edits ('pixel'), or never
  retentionDays: 14,          // how long deleted files and kept originals stay in the trash
  jpegQuality: 92,
  webpQuality: 92,
  heicForJpegEdits: false,    // save pixel-edited JPEGs as HEIC (smaller; changes the file extension)
  diskCacheMB: null,          // null = automatic (see defaults below)
  memoryMB: null,             // null = automatic
  preloadAhead: 20,
  preloadBehind: 5,
  readyWindow: 3,             // photos kept decoded either side of the one on screen
  backgroundThumbs: true,
  forgetFoldersOnClose: false,
  stripOnExport: false,
  tileSize: 180,
  theme: 'system',
  sortKey: 'taken',
  sortDir: 'desc',
  groupByMonth: true,
  showVideos: true,
  warnUnsupported: true,
  infoOpen: false,
};

class Settings extends Emitter {
  constructor() { super(); this.values = { ...DEFAULTS }; this.updated = null; this.canSync = false; this.storage = { quota: 0, usage: 0 }; }

  async load({ sync }) {
    this.canSync = sync;
    const local = (await kvGet('settings')) || {};
    Object.assign(this.values, local.values || {});
    this.updated = local.updated || null;
    try { const est = await navigator.storage.estimate(); this.storage = { quota: est.quota || 0, usage: est.usage || 0 }; } catch (e) { /* no estimate */ }
    if (sync) {
      try {
        const remote = await getSettings();
        if (remote && remote.settings && (!this.updated || (remote.updated && remote.updated > this.updated))) {
          for (const [k, v] of Object.entries(remote.settings)) if (!DEVICE_ONLY.has(k) && k in DEFAULTS) this.values[k] = v;
          this.updated = remote.updated;
          await this.saveLocal();
        } else if (remote && !remote.settings && this.updated) this.pushRemote();   // a new account that kept this browser's settings
      } catch (e) { console.warn('settings sync failed', e.message); }
    }
    this.emit('change', null);
  }

  get(k) { return this.values[k]; }

  async set(k, v) {
    if (this.values[k] === v) return;
    this.values[k] = v;
    this.updated = new Date().toISOString();
    await this.saveLocal();
    if (!DEVICE_ONLY.has(k)) this.pushRemote();
    this.emit('change', k);
  }

  saveLocal() { return kvSet('settings', { values: this.values, updated: this.updated }); }

  pushRemote = debounce(() => {
    if (!this.canSync) return;
    const out = {};
    for (const [k, v] of Object.entries(this.values)) if (!DEVICE_ONLY.has(k)) out[k] = v;
    return putSettings(out).catch((e) => console.warn('settings upload failed', e.message));
  }, 1500);

  // --- limits for this device -------------------------------------------------------------------------------------
  cacheRangeMB() {
    const quotaMB = this.storage.quota / 2 ** 20;
    return { min: 250, max: Math.max(500, Math.floor(quotaMB / 2)) };
  }
  defaultCacheMB() {
    const quotaMB = this.storage.quota / 2 ** 20 || 4096;
    return Math.max(250, Math.min(isPhone() ? 500 : 2048, Math.floor(quotaMB * 0.1)));
  }
  cacheBytes() { return (this.values.diskCacheMB || this.defaultCacheMB()) * 2 ** 20; }

  defaultMemoryMB() {
    const gb = navigator.deviceMemory || 4;   // Chrome reports up to 8 (GB), rounded
    return Math.max(96, Math.min(isPhone() ? 192 : 512, Math.floor((gb * 1024) / 8)));
  }
  memoryRangeMB() { return { min: 64, max: Math.max(256, Math.floor(((navigator.deviceMemory || 4) * 1024) / 3)) }; }
  memoryBytes() { return (this.values.memoryMB || this.defaultMemoryMB()) * 2 ** 20; }
}

export const settings = new Settings();
