// sync.js — keep scripts in step between devices through a free, private
// GitHub repository. Your scripts are stored as one JSON file in that repo,
// and every sync is a commit, so GitHub also keeps a full history.
//
// Safety rules:
// - Nothing is ever deleted by syncing.
// - If the same script changed on both devices since the last sync,
//   the newer text wins and the other is saved as a version.

import * as db from './db.js';

const API = 'https://api.github.com';
const FILE = 'qalam-sync.json';

export async function getConfig() {
  return db.getMeta('sync', null);
}
export async function saveConfig(cfg) {
  return db.setMeta('sync', cfg);
}
export async function clearConfig() {
  return db.setMeta('sync', null);
}

function cleanRepo(repo) {
  return repo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
}

async function gh(cfg, method, path, body, accept = 'application/vnd.github+json') {
  let res;
  try {
    res = await fetch(API + path, {
      method,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${cfg.token.trim()}`,
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    const err = new Error('No internet connection. Your work is saved on this device and will sync later.');
    err.offline = true;
    throw err;
  }
  return res;
}

function explain(res, what) {
  if (res.status === 401) return new Error('GitHub rejected the access key. Paste a new key in Settings › Sync.');
  if (res.status === 403) return new Error('The access key cannot use this repository. Give it “Contents: Read and write” access.');
  if (res.status === 404) return new Error('Repository not found. Check the name, and that the key has access to it.');
  return new Error(`${what} failed (GitHub error ${res.status}).`);
}

// Check the repository before the first sync.
export async function testConnection(cfg) {
  const repo = cleanRepo(cfg.repo);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Write the repository as owner/name, for example aslam/qalam-scripts.');
  const res = await gh({ ...cfg, repo }, 'GET', `/repos/${repo}`);
  if (!res.ok) throw explain(res, 'Connecting');
  const info = await res.json();
  if (!info.private) throw new Error('This repository is public, so anyone could read your scripts. Make it private on GitHub, then connect again.');
  if (info.permissions && info.permissions.push === false) throw new Error('The access key can read but not write. Give it “Contents: Read and write” access.');
  return { repo };
}

const b64encode = (str) => {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const b64decode = (b64) => {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
};

async function readRemote(cfg) {
  const res = await gh(cfg, 'GET', `/repos/${cfg.repo}/contents/${FILE}`);
  if (res.status === 404) return { sha: null, data: null };
  if (!res.ok) throw explain(res, 'Downloading');
  const meta = await res.json();
  let text;
  if (meta.content) {
    text = b64decode(meta.content);
  } else {
    // Files over 1 MB come without inline content; ask for the raw file.
    const raw = await gh(cfg, 'GET', `/repos/${cfg.repo}/contents/${FILE}`, null, 'application/vnd.github.raw+json');
    if (!raw.ok) throw explain(raw, 'Downloading');
    text = await raw.text();
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('The sync file on GitHub is damaged. Restore it from the repository history on github.com.');
  }
  return { sha: meta.sha, data };
}

// Merge remote data into this device. Returns counts for the status message.
async function mergeRemote(data) {
  const out = { fromRemote: 0, conflicts: 0 };
  if (!data || !Array.isArray(data.scripts)) return out;
  const base = (await db.getMeta('syncBase', {})) || {};
  const tomb = new Set((await db.getMeta('tombstones', [])) || []);

  for (const f of data.folders || []) {
    if (tomb.has(f.id)) continue;
    const local = await db.get('folders', f.id);
    if (!local || (f.updatedAt || 0) > (local.updatedAt || 0)) await db.put('folders', f);
  }
  for (const remote of data.scripts) {
    if (tomb.has(remote.id)) continue;
    const local = await db.get('scripts', remote.id);
    if (!local) {
      await db.put('scripts', remote);
      out.fromRemote++;
      continue;
    }
    const sameContent = local.text === remote.text && local.name === remote.name &&
      local.folderId === remote.folderId && local.deletedAt === remote.deletedAt;
    if (sameContent) continue;
    const b = base[remote.id] || 0;
    const remoteChanged = (remote.updatedAt || 0) > b;
    const localChanged = (local.updatedAt || 0) > b;
    if ((remote.updatedAt || 0) > (local.updatedAt || 0)) {
      if (localChanged && remoteChanged && local.text !== remote.text) {
        await db.addSnapshot(local, { label: 'Your copy before syncing' });
        out.conflicts++;
      } else if (local.text !== remote.text) {
        // Not a conflict, but keep a local undo anyway.
        await db.addSnapshot(local, { auto: true, label: 'Before syncing' });
      }
      await db.put('scripts', remote);
      out.fromRemote++;
    } else if (localChanged && remoteChanged && local.text !== remote.text) {
      await db.addSnapshot(remote, { label: 'Other device’s copy' });
      out.conflicts++;
    }
  }
  return out;
}

async function localPayload() {
  const [scripts, folders] = await Promise.all([db.getAll('scripts'), db.getAll('folders')]);
  // The untouched welcome sample stays on each device instead of appearing twice.
  return { app: 'qalam', format: 1, kind: 'sync', scripts: scripts.filter((s) => !s.sample), folders };
}

const fingerprint = (p) => JSON.stringify({
  s: (p.scripts || []).map((s) => [s.id, s.updatedAt || 0, (s.text || '').length, s.deletedAt || 0, s.folderId || '', s.name || '']).sort(),
  f: (p.folders || []).map((f) => [f.id, f.updatedAt || 0, f.name]).sort(),
});

export async function syncNow(cfg, { device = 'this device' } = {}) {
  const repo = cleanRepo(cfg.repo);
  const c = { ...cfg, repo };
  for (let attempt = 0; attempt < 3; attempt++) {
    const remote = await readRemote(c);
    const merged = await mergeRemote(remote.data);
    const payload = await localPayload();
    const unchanged = remote.data && fingerprint(remote.data) === fingerprint(payload);
    if (!unchanged) {
      payload.syncedAt = new Date().toISOString();
      payload.device = device;
      const res = await gh(c, 'PUT', `/repos/${repo}/contents/${FILE}`, {
        message: `Sync from ${device}`,
        content: b64encode(JSON.stringify(payload)),
        ...(remote.sha ? { sha: remote.sha } : {}),
      });
      if (res.status === 409 || res.status === 422) continue; // the other device synced at the same moment; try again
      if (!res.ok) throw explain(res, 'Uploading');
    }
    const base = {};
    for (const s of payload.scripts) base[s.id] = s.updatedAt || 0;
    await db.setMeta('syncBase', base);
    const at = Date.now();
    await saveConfig({ ...cfg, repo, lastSyncAt: at });
    return { ...merged, uploaded: !unchanged, at };
  }
  throw new Error('Sync kept colliding with another device. Try again in a moment.');
}
