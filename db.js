// db.js — all data lives in IndexedDB on this device.
// Stores: scripts, folders, snapshots (versions), meta (settings and app state).

const DB_NAME = 'qalam';
const DB_VERSION = 1;
let dbPromise = null;

export function uid() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('scripts')) db.createObjectStore('scripts', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('snapshots')) {
        const s = db.createObjectStore('snapshots', { keyPath: 'id' });
        s.createIndex('scriptId', 'scriptId');
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Close other Qalam windows and try again.'));
  });
  return dbPromise;
}

function done(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

export async function getAll(name) {
  return done((await store(name)).getAll());
}
export async function get(name, key) {
  return done((await store(name)).get(key));
}
export async function put(name, value) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, 'readwrite');
    tx.objectStore(name).put(value);
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Save was interrupted.'));
  });
}
export async function del(name, key) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, 'readwrite');
    tx.objectStore(name).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function snapshotsFor(scriptId) {
  const s = await store('snapshots');
  const list = await done(s.index('scriptId').getAll(scriptId));
  return list.sort((a, b) => b.createdAt - a.createdAt);
}

export async function getMeta(key, fallback = null) {
  const row = await get('meta', key);
  return row ? row.value : fallback;
}
export async function setMeta(key, value) {
  return put('meta', { key, value });
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------
const MAX_AUTO_VERSIONS = 40;

export async function addSnapshot(script, { label = '', auto = false } = {}) {
  const snap = {
    id: uid(),
    scriptId: script.id,
    text: script.text,
    label,
    auto,
    createdAt: Date.now(),
  };
  await put('snapshots', snap);
  if (auto) {
    // Keep the newest automatic versions; versions you saved yourself are never pruned.
    const autos = (await snapshotsFor(script.id)).filter((s) => s.auto);
    for (const old of autos.slice(MAX_AUTO_VERSIONS)) await del('snapshots', old.id);
  }
  return snap;
}

// ---------------------------------------------------------------------------
// Backup and restore
// ---------------------------------------------------------------------------
export async function exportAll() {
  const [scripts, folders, snapshots, settings] = await Promise.all([
    getAll('scripts'),
    getAll('folders'),
    getAll('snapshots'),
    getMeta('settings', null),
  ]);
  return {
    app: 'qalam',
    format: 1,
    exportedAt: new Date().toISOString(),
    scripts,
    folders,
    snapshots,
    settings,
  };
}

// Merge a backup into this device. Nothing here is ever deleted:
// - new scripts, folders and versions are added;
// - if a script exists on both sides, the newer text wins and the
//   other text is kept as a version, so no writing is lost.
export async function importAll(data) {
  if (!data || data.app !== 'qalam' || !Array.isArray(data.scripts)) {
    throw new Error('This file is not a Qalam backup.');
  }
  const result = { added: 0, updated: 0, unchanged: 0, folders: 0 };
  const existingFolders = new Map((await getAll('folders')).map((f) => [f.id, f]));
  for (const f of data.folders || []) {
    if (!existingFolders.has(f.id)) {
      await put('folders', f);
      result.folders++;
    }
  }
  const existingSnaps = new Set((await getAll('snapshots')).map((s) => s.id));
  for (const s of data.snapshots || []) {
    if (!existingSnaps.has(s.id)) await put('snapshots', s);
  }
  for (const incoming of data.scripts) {
    const local = await get('scripts', incoming.id);
    if (!local) {
      await put('scripts', incoming);
      result.added++;
      continue;
    }
    if (local.text === incoming.text) {
      result.unchanged++;
      continue;
    }
    if ((incoming.updatedAt || 0) > (local.updatedAt || 0)) {
      await addSnapshot(local, { label: 'Before restoring a backup' });
      await put('scripts', { ...local, ...incoming });
      result.updated++;
    } else {
      await addSnapshot(incoming, { label: 'Older copy from a backup' });
      result.unchanged++;
    }
  }
  return result;
}

// Ask the browser not to clear our data under storage pressure.
export async function requestPersistence() {
  try {
    if (!navigator.storage || !navigator.storage.persist) return 'unsupported';
    if (await navigator.storage.persisted()) return 'granted';
    return (await navigator.storage.persist()) ? 'granted' : 'denied';
  } catch {
    return 'unsupported';
  }
}
