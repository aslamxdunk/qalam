// app.js — Qalam's interface: script list, editor, pages, export, versions, sync.

import { typeset, parse, parseInline, isCueText, isSceneHeadingText, readsLikeSentence, TIMES_OF_DAY, lineTop, stripInline, PAGE } from './screenplay.js';
import * as db from './db.js';
import { buildPDF, warmUp } from './pdf.js';
import { toFDX, fromFDX } from './fdx.js';
import * as sync from './sync.js';

const APP_VERSION = '1.0.5';
const $ = (s, r = document) => r.querySelector(s);
const app = $('#app');
let editor = $('#editor'); // replaced by a fresh one when different text is loaded (see setEditorText)
const hlInner = $('#hlInner');
const pagesEl = $('#pages');
const previewPane = $('#previewPane');
const suggestEl = $('#suggest');

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isTouch = navigator.maxTouchPoints > 0 && matchMedia('(any-pointer: coarse)').matches;
const isMac = /Mac/.test(navigator.platform) && !isIOS;

// Inline predictive text (the grey suggestion Safari shows after the cursor) takes up room
// inside the editor but isn't part of the script, so the coloured text and the cursor drift
// a line apart. Turn it off; where that setting doesn't exist (iPadOS 17), turning off
// autocorrect in the editor stops the inline suggestions instead.
function applyNativePredictions(on) {
  editor.setAttribute('writingsuggestions', on ? 'true' : 'false');
  if ('writingSuggestions' in editor) editor.writingSuggestions = on ? 'true' : 'false';
  else if (isIOS) {
    if (on) editor.removeAttribute('autocorrect');
    else editor.setAttribute('autocorrect', 'off');
  }
}
applyNativePredictions(false);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const DEFAULT_SETTINGS = {
  theme: 'auto',
  fontSize: 17,
  smartEnter: true,
  autoCaps: true,
  colors: true,
  autoContd: true,
  sceneNumbers: false,
  boldScenes: false,
  doubleSpaceScenes: false,
  titlePage: true,
};

const state = {
  settings: { ...DEFAULT_SETTINGS },
  scripts: new Map(),
  folders: new Map(),
  current: null,
  collapsed: new Set(['__deleted']),
  query: '',
  preview: false,
  parsed: null,
  ts: null,
  caretLine: 0,
  cueModeLine: -1,
  dirty: false,
  sugs: [],
  sugIdx: 0,
  sugExplicit: false,
  sugDismissed: '',
  find: null,
  persisted: 'unknown',
  lastBackupAt: null,
  syncCfg: null,
};
const viewMemory = new Map(); // script id -> { start, end, scrollTop }

// On iPad, setting the cursor of a text box that isn't focused opens the keyboard,
// so the cursor is only moved there while you're already typing.
function setSelection(a, b = a, { force = false } = {}) {
  if (isIOS && !force && document.activeElement !== editor) return;
  editor.setSelectionRange(a, b);
}
const lastVersionText = new Map();

// Safari keeps one undo history for the whole window. If the editor's text is swapped
// (another script, or a newer copy from sync) in the same text box, Undo/Redo replays the
// old edits into the new text and garbles it. So different text always gets a fresh text
// box, with the same listeners; the old history then only ever touches the old box.
const editorListeners = [];
function onEditor(type, fn, opts) {
  const handler = (e) => {
    if (e.currentTarget === editor) fn(e); // events from an old text box are ignored
  };
  editorListeners.push([type, handler, opts]);
  editor.addEventListener(type, handler, opts);
}
// Undo and Redo only ever change the text box you're in. Safari keeps one history for the
// whole window, so undoing past the start of your typing would otherwise reach into an old
// script's text box, the search field or a closed dialog: it would change text you can't
// see and pull the cursor out of the editor.
function refuseHistoryElsewhere(e) {
  if (e.inputType && e.inputType.startsWith('history') && e.target !== document.activeElement && e.cancelable) e.preventDefault();
}
document.addEventListener('beforeinput', refuseHistoryElsewhere, true); // fields on the page
// (Fields no longer on the page get the same listener on themselves: see setEditorText and h().)
let editorRO = null;
function setEditorText(text) {
  const old = editor;
  const hadFocus = document.activeElement === old;
  const el = old.cloneNode(false);
  el.value = text;
  for (const [type, fn, opts] of editorListeners) el.addEventListener(type, fn, opts);
  old.addEventListener('beforeinput', refuseHistoryElsewhere);
  old.replaceWith(el);
  editor = el;
  if (editorRO) {
    editorRO.unobserve(old);
    editorRO.observe(el);
  }
  if (hadFocus) el.focus({ preventScroll: true });
  if (hadFocus && document.activeElement !== el) editorLeft(); // the keyboard went away
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const debounce = (fn, ms) => {
  let t;
  const d = (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
  d.cancel = () => clearTimeout(t);
  return d;
};

function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  if (tag === 'input' || tag === 'textarea') e.addEventListener('beforeinput', (ev) => refuseHistoryElsewhere(ev));
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'html') e.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return e;
}
const icon = (name) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#i-${name}`);
  s.append(u);
  return s;
};

function shortDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { month: 'numeric', day: 'numeric', year: '2-digit' });
}
function longDate(ts) {
  return new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} hr ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}
const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const wordCount = (text) => (text.match(/[\p{L}\p{N}’'-]+/gu) || []).length;
const deviceName = () => (isIOS ? 'iPad' : isMac ? 'Mac' : 'browser');
const safeFileName = (s) => s.replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Script';

// ---------------------------------------------------------------------------
// Script names and snippets
// ---------------------------------------------------------------------------
function scriptName(s) {
  if (s.name) return s.name;
  const head = s.text.slice(0, 3000);
  const m = head.match(/^[ \t]*title[ \t]*:[ \t]*(.*)$/im);
  if (m) {
    const lines = head.split('\n');
    let t = m[1].trim();
    if (!t) {
      // A title written on the next line is indented; otherwise the next line is another field.
      const i = lines.findIndex((l) => /^\s*title\s*:/i.test(l));
      const next = lines[i + 1] || '';
      if (/^\s+\S/.test(next)) t = next.trim();
    }
    if (t) return stripInline(t);
  }
  const first = meaningfulLines(s.text, 1)[0];
  return first ? first.slice(0, 60) : 'New Script';
}
function meaningfulLines(text, n) {
  const out = [];
  const lines = text.slice(0, 4000).split('\n');
  let inTitle = /^\s*(title|credit|author|authors|source|draft date|date|contact|notes|copyright)\s*:/i.test(lines.find((l) => l.trim()) || '');
  for (const raw of lines) {
    const l = raw.trim();
    if (inTitle) {
      if (!l) inTitle = false;
      continue;
    }
    if (!l || /^\[\[.*\]\]$/.test(l) || /^\/\*/.test(l) || /^={3,}$/.test(l) || /^[#=]/.test(l)) continue;
    out.push(stripInline(l.replace(/^[.!@>~]/, '').replace(/<$/, '').trim()));
    if (out.length >= n) break;
  }
  return out;
}
function scriptSnippet(s) {
  const lines = meaningfulLines(s.text, 2);
  const name = scriptName(s);
  return (lines[0] === name ? lines[1] : lines[0]) || 'No additional text';
}

// ---------------------------------------------------------------------------
// Settings & theme
// ---------------------------------------------------------------------------
function applySettings() {
  const s = state.settings;
  const root = document.documentElement;
  if (s.theme === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', s.theme);
  const dark = s.theme === 'dark' || (s.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
    if (s.theme === 'auto') m.setAttribute('content', m.media.includes('dark') ? '#1c1c1e' : '#ffffff');
    else m.setAttribute('content', dark ? '#1c1c1e' : '#ffffff');
  }
  root.style.setProperty('--fs', `${s.fontSize}px`);
  root.style.setProperty('--lh', `${Math.round(s.fontSize * 1.6)}px`);
  app.dataset.colors = s.colors ? 'on' : 'off';
  // Colour-coding and Safari's own predictive text can't line up together (see above).
  applyNativePredictions(!s.colors);
}
async function saveSettings() {
  applySettings();
  await db.setMeta('settings', state.settings);
  refresh({ now: true });
}
const layoutOptions = (withCaret = true) => ({
  autoContd: state.settings.autoContd,
  sceneNumbers: state.settings.sceneNumbers,
  boldScenes: state.settings.boldScenes,
  doubleSpaceScenes: state.settings.doubleSpaceScenes,
  caretLine: withCaret ? state.caretLine : -1,
});

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
async function loadData() {
  state.settings = { ...DEFAULT_SETTINGS, ...((await db.getMeta('settings', {})) || {}) };
  applySettings();
  const [scripts, folders] = await Promise.all([db.getAll('scripts'), db.getAll('folders')]);
  state.scripts = new Map(scripts.map((s) => [s.id, s]));
  state.folders = new Map(folders.map((f) => [f.id, f]));
  state.collapsed = new Set((await db.getMeta('collapsed', ['__deleted'])) || []);
  state.lastBackupAt = await db.getMeta('lastBackupAt', null);
  state.syncCfg = await sync.getConfig();
  if (!scripts.length) {
    const s = await createScript(SAMPLE, { open: false, sample: true });
    await db.setMeta('currentId', s.id);
  }
}

async function createScript(text = '', { name = null, folderId = null, open = true, sample = false, focus, caret = null } = {}) {
  const now = Date.now();
  const s = { id: db.uid(), name, text, folderId, createdAt: now, updatedAt: now, deletedAt: null };
  if (sample) s.sample = true;
  state.scripts.set(s.id, s);
  if (caret != null) viewMemory.set(s.id, { start: caret, end: caret, scrollTop: 0 });
  // Open it before waiting for storage: on iPad the keyboard only comes up if the editor
  // is focused during the tap itself.
  const opening = open ? openScript(s.id, focus === undefined ? {} : { focus }) : null;
  await db.put('scripts', s);
  await opening;
  renderList();
  if (text) scheduleAutoSync(); // imported or duplicated scripts go to your other device too
  return s;
}

// A new script starts with a title page, like the sample: type the title, press Return, write.
// Your name comes from the last title page you filled in.
function defaultAuthor() {
  const mine = [...state.scripts.values()].filter((x) => !x.sample && !x.deletedAt).sort((a, b) => b.updatedAt - a.updatedAt);
  for (const x of mine) {
    const head = x.text.split('\n', 40).join('\n');
    const f = parse(head).titlePage.find((t) => t.key === 'author' || t.key === 'authors');
    const name = f && f.values.join(' ').trim();
    if (name && !/^your name$/i.test(name)) return name;
  }
  return '';
}
const draftDate = () => new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
function newScript({ focus } = {}) {
  const text = `Title: \nCredit: Written by\nAuthor: ${defaultAuthor()}\nDraft date: ${draftDate()}\n\n`;
  return createScript(text, { focus, caret: 'Title: '.length });
}

function aliveScripts() {
  return [...state.scripts.values()].filter((s) => !s.deletedAt).sort((a, b) => b.updatedAt - a.updatedAt);
}

async function openScript(id, { focus = !isTouch } = {}) {
  const s = state.scripts.get(id);
  if (!s) return;
  if (state.current && state.current.id === id) {
    // Already open: keep the cursor, scroll position and undo history.
    if (window.innerWidth < 900) setSidebar(false);
    if (focus) editor.focus({ preventScroll: true });
    return;
  }
  // Switch straight away (saving the previous script carries on in the background), so
  // focusing the editor still counts as part of your tap on iPad.
  const prev = state.current;
  let saving = null;
  if (prev) {
    rememberView();
    saving = saveNow(); // takes the previous script's text right now
  }
  state.current = s;
  state.cueModeLine = -1;
  closeFind();
  setEditorText(s.text);
  const mem = viewMemory.get(id);
  if (mem) setSelection(Math.min(mem.start, s.text.length), Math.min(mem.end, s.text.length), { force: focus });
  else setSelection(0, 0, { force: focus });
  resetOverlay();
  refresh({ now: true });
  editor.scrollTop = mem ? mem.scrollTop : 0;
  syncOverlayScroll();
  renderList();
  updateTitle();
  db.setMeta('currentId', id);
  if (window.innerWidth < 900) setSidebar(false);
  if (focus) editor.focus({ preventScroll: true });
  if (saving) {
    await saving;
    maybeAutoVersion(prev);
  }
}
function rememberView() {
  if (!state.current) return;
  viewMemory.set(state.current.id, { start: editor.selectionStart, end: editor.selectionEnd, scrollTop: editor.scrollTop });
}

function markDirty() {
  if (!state.current) return;
  state.current.text = editor.value;
  state.current.updatedAt = Date.now();
  if (state.current.sample) delete state.current.sample;
  state.dirty = true;
  scheduleSave();
}
const scheduleSave = debounce(() => saveNow(), 600);
async function saveNow() {
  scheduleSave.cancel();
  const s = state.current;
  if (!s || !state.dirty) return;
  state.dirty = false;
  try {
    await db.put('scripts', { ...s });
    channel && channel.postMessage({ type: 'saved', id: s.id });
    scheduleListRender();
    scheduleAutoSync();
  } catch (e) {
    state.dirty = true;
    toast(`Qalam could not save on this device (${e.message}). Export a backup now.`, { error: true, duration: 0 });
  }
}
async function updateScript(s, changes) {
  Object.assign(s, changes, { updatedAt: Date.now() });
  await db.put('scripts', { ...s });
  renderList();
  if (s === state.current) updateTitle();
  scheduleAutoSync();
}

async function maybeAutoVersion(s) {
  if (!s || s.deletedAt || !s.text.trim()) return;
  try {
    let last = lastVersionText.get(s.id);
    if (last === undefined) {
      const snaps = await db.snapshotsFor(s.id);
      last = snaps.length ? snaps[0].text : null;
    }
    if (last !== s.text) {
      await db.addSnapshot(s, { auto: true, label: 'Saved automatically' });
      lastVersionText.set(s.id, s.text);
    } else {
      lastVersionText.set(s.id, last);
    }
  } catch {
    /* versions are best effort */
  }
}

async function reloadFromDB() {
  const [scripts, folders] = await Promise.all([db.getAll('scripts'), db.getAll('folders')]);
  const cur = state.current;
  state.scripts = new Map(scripts.map((s) => [s.id, s]));
  state.folders = new Map(folders.map((f) => [f.id, f]));
  if (cur) {
    const fresh = state.scripts.get(cur.id);
    if (!fresh) {
      state.scripts.set(cur.id, cur);
    } else if (state.dirty || cur.updatedAt > fresh.updatedAt) {
      state.scripts.set(cur.id, cur); // unsaved typing wins; it saves in a moment
    } else {
      state.current = fresh;
      if (fresh.text !== editor.value) {
        const { selectionStart: a, selectionEnd: b, scrollTop } = editor;
        setEditorText(fresh.text);
        setSelection(Math.min(a, fresh.text.length), Math.min(b, fresh.text.length));
        editor.scrollTop = scrollTop;
        resetOverlay();
        refresh({ now: true });
      }
    }
  }
  if (!state.current || state.current.deletedAt) {
    const next = aliveScripts()[0];
    if (next) await openScript(next.id, { focus: false });
  }
  renderList();
  updateTitle();
}

// Other windows of Qalam on this device
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('qalam') : null;
if (channel) {
  channel.onmessage = async (e) => {
    if (e.data && e.data.type === 'saved') {
      const fresh = await db.get('scripts', e.data.id);
      if (!fresh) return;
      if (state.current && state.current.id === fresh.id && !state.dirty && fresh.text !== editor.value) {
        state.scripts.set(fresh.id, fresh);
        state.current = fresh;
        const { selectionStart: a, scrollTop } = editor;
        setEditorText(fresh.text);
        setSelection(Math.min(a, fresh.text.length));
        editor.scrollTop = scrollTop;
        resetOverlay();
        refresh({ now: true });
      } else if (!state.current || state.current.id !== fresh.id) {
        state.scripts.set(fresh.id, fresh);
      }
      scheduleListRender();
    }
  };
}

// ---------------------------------------------------------------------------
// Script list (sidebar)
// ---------------------------------------------------------------------------
const listEl = $('#list');
const scheduleListRender = debounce(() => renderList(), 250);

function renderList() {
  const q = state.query.trim().toLowerCase();
  const all = [...state.scripts.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const match = (s) => !q || scriptName(s).toLowerCase().includes(q) || s.text.toLowerCase().includes(q);
  const alive = all.filter((s) => !s.deletedAt && match(s));
  const deleted = all.filter((s) => s.deletedAt && match(s));
  const folders = [...state.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
  const frag = document.createDocumentFragment();

  const row = (s) => {
    const r = h('div', {
      class: `row${state.current && s.id === state.current.id ? ' active' : ''}`,
      role: 'button', tabindex: '0', 'data-id': s.id,
    },
      h('div', { class: 'row-title', text: scriptName(s) }),
      h('div', { class: 'row-sub' }, h('time', { text: shortDate(s.updatedAt) }), scriptSnippet(s)),
    );
    const more = h('button', { class: 'row-more', 'aria-label': 'Script actions' }, icon('more'));
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      scriptMenu(s, more);
    });
    r.append(more);
    r.addEventListener('click', () => (s.deletedAt ? scriptMenu(s, more) : openScript(s.id)));
    r.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        r.click();
      }
    });
    r.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      scriptMenu(s, more);
    });
    return r;
  };
  const group = (key, label, items, opts = {}) => {
    const open = !state.collapsed.has(key);
    const head = h('button', { class: 'group-head', 'aria-expanded': String(open) }, icon('chevron'), h('span', { text: label }), h('span', { class: 'count', text: String(items.length) }));
    head.querySelector('svg').classList.add('chev');
    head.addEventListener('click', () => {
      if (state.collapsed.has(key)) state.collapsed.delete(key);
      else state.collapsed.add(key);
      db.setMeta('collapsed', [...state.collapsed]);
      renderList();
    });
    if (opts.folder) {
      const more = h('span', { class: 'g-more', role: 'button', tabindex: '0', 'aria-label': `Folder actions for ${label}` }, icon('more'));
      more.addEventListener('click', (e) => {
        e.stopPropagation();
        folderMenu(opts.folder, more);
      });
      head.append(more);
    }
    frag.append(head);
    if (open || q) for (const s of items) frag.append(row(s));
  };

  if (!folders.length && !deleted.length) {
    for (const s of alive) frag.append(row(s));
  } else {
    const unfiled = alive.filter((s) => !s.folderId || !state.folders.has(s.folderId));
    if (unfiled.length || !folders.length) group('__none', 'Scripts', unfiled);
    for (const f of folders) group(f.id, f.name, alive.filter((s) => s.folderId === f.id), { folder: f });
    if (deleted.length) group('__deleted', 'Recently Deleted', deleted);
  }
  if (!alive.length && !deleted.length) {
    frag.append(h('p', { class: 'group-foot', text: q ? 'No scripts match your search.' : 'No scripts yet. Tap the pencil to start one.' }));
  }
  const nudge = backupNudge();
  if (nudge) frag.append(nudge);
  listEl.replaceChildren(frag);
}

function backupNudge() {
  if (state.syncCfg && state.syncCfg.token) return null;
  const user = aliveScripts().filter((s) => !s.sample);
  if (!user.length) return null;
  const changedSince = user.some((s) => s.updatedAt > (state.lastBackupAt || 0));
  const oldest = Math.min(...user.map((s) => s.createdAt));
  const due = state.lastBackupAt ? Date.now() - state.lastBackupAt > 7 * 86400000 : Date.now() - oldest > 2 * 86400000;
  if (!changedSince || !due) return null;
  const btn = h('button', { text: 'Back up now' });
  btn.addEventListener('click', () => exportBackup());
  return h('div', { class: 'backup-nudge' },
    h('div', { text: state.lastBackupAt ? `Last backup was ${ago(state.lastBackupAt)}. Your scripts only live on this device.` : 'Your scripts only live on this device. Keep a backup in iCloud Drive or turn on sync.' }),
    btn);
}

function scriptMenu(s, anchor) {
  if (s.deletedAt) {
    menu(anchor, [
      { label: 'Restore', action: () => updateScript(s, { deletedAt: null }).then(() => openScript(s.id)) },
      { label: 'Delete Forever…', danger: true, action: () => deleteForever(s) },
    ]);
    return;
  }
  menu(anchor, [
    { label: 'Rename…', action: () => renameScript(s) },
    { label: 'Duplicate', action: () => duplicateScript(s) },
    { label: 'Move to Folder…', action: () => moveToFolder(s) },
    { label: 'Export…', action: () => openScript(s.id, { focus: false }).then(() => openExport()) },
    'sep',
    { label: 'Delete', danger: true, action: () => deleteScript(s) },
  ]);
}

async function renameScript(s) {
  const v = await promptDialog('Rename Script', s.name || scriptName(s), { ok: 'Rename', placeholder: 'Script name' });
  if (v == null) return;
  await updateScript(s, { name: v.trim() || null });
}
async function duplicateScript(s) {
  await saveNow();
  await createScript(s.text, { name: `${scriptName(s)} copy`, folderId: s.folderId });
  toast('Duplicated.');
}
async function deleteScript(s) {
  await saveNow();
  await updateScript(s, { deletedAt: Date.now() });
  if (state.current && state.current.id === s.id) {
    const next = aliveScripts()[0];
    if (next) await openScript(next.id, { focus: false });
    else await newScript();
  }
  toast('Moved to Recently Deleted.', { action: 'Undo', onAction: () => updateScript(s, { deletedAt: null }).then(() => openScript(s.id)) });
}
async function deleteForever(s) {
  const ok = await confirmDialog(`Delete “${scriptName(s)}” forever? Its versions are deleted too. This can’t be undone.`, { ok: 'Delete Forever', danger: true });
  if (!ok) return;
  await db.del('scripts', s.id);
  for (const snap of await db.snapshotsFor(s.id)) await db.del('snapshots', snap.id);
  const tomb = (await db.getMeta('tombstones', [])) || [];
  await db.setMeta('tombstones', [...tomb, s.id]);
  state.scripts.delete(s.id);
  renderList();
}
async function newFolder() {
  const name = await promptDialog('New Folder', '', { ok: 'Create', placeholder: 'Folder name' });
  if (!name || !name.trim()) return null;
  const now = Date.now();
  const f = { id: db.uid(), name: name.trim(), createdAt: now, updatedAt: now };
  await db.put('folders', f);
  state.folders.set(f.id, f);
  state.collapsed.delete(f.id);
  renderList();
  scheduleAutoSync();
  return f;
}
function folderMenu(f, anchor) {
  menu(anchor, [
    { label: 'Rename Folder…', action: async () => {
      const v = await promptDialog('Rename Folder', f.name, { ok: 'Rename' });
      if (!v || !v.trim()) return;
      f.name = v.trim();
      f.updatedAt = Date.now();
      await db.put('folders', f);
      renderList();
      scheduleAutoSync();
    } },
    { label: 'Delete Folder…', danger: true, action: async () => {
      const ok = await confirmDialog(`Delete the folder “${f.name}”? Its scripts move to Scripts; none are deleted.`, { ok: 'Delete Folder', danger: true });
      if (!ok) return;
      for (const s of state.scripts.values()) if (s.folderId === f.id) await updateScript(s, { folderId: null });
      await db.del('folders', f.id);
      const tomb = (await db.getMeta('tombstones', [])) || [];
      await db.setMeta('tombstones', [...tomb, f.id]);
      state.folders.delete(f.id);
      renderList();
    } },
  ]);
}
function moveToFolder(s) {
  const body = h('div');
  const { close } = sheet('Move to Folder', body);
  const grp = h('div', { class: 'group' });
  const choose = async (folderId) => {
    close();
    await updateScript(s, { folderId });
  };
  const item = (label, folderId) => {
    const b = h('button', { class: 'item' }, icon('folder'), h('span', { class: 'grow', text: label }), (s.folderId || null) === folderId ? h('span', { class: 'value', text: 'Current' }) : null);
    b.addEventListener('click', () => choose(folderId));
    return b;
  };
  grp.append(item('Scripts (no folder)', null));
  for (const f of [...state.folders.values()].sort((a, b) => a.name.localeCompare(b.name))) grp.append(item(f.name, f.id));
  const nf = h('button', { class: 'item accent', text: 'New Folder…' });
  nf.addEventListener('click', async () => {
    close();
    const f = await newFolder();
    if (f) await updateScript(s, { folderId: f.id });
  });
  grp.append(nf);
  body.append(grp);
}

// ---------------------------------------------------------------------------
// Editor: lines, overlay colours, element label
// ---------------------------------------------------------------------------
let linesCache = { value: null, lines: [] };
function allLines() {
  if (linesCache.value !== editor.value) linesCache = { value: editor.value, lines: editor.value.split('\n') };
  return linesCache.lines;
}
// Line under a text position. Cached, because several handlers ask on every keystroke.
let infoCache = { value: null, pos: -1, info: null };
function lineInfo(pos = editor.selectionStart) {
  const v = editor.value;
  if (infoCache.value === v && infoCache.pos === pos) return infoCache.info;
  const start = v.lastIndexOf('\n', pos - 1) + 1;
  let end = v.indexOf('\n', pos);
  if (end < 0) end = v.length;
  let idx = 0;
  for (let i = v.indexOf('\n'); i !== -1 && i < start; i = v.indexOf('\n', i + 1)) idx++;
  const info = { start, end, idx, text: v.slice(start, end) };
  infoCache = { value: v, pos, info };
  return info;
}
const isBlankLine = (idx) => idx < 0 || (allLines()[idx] || '').trim() === '';
const prevBlank = (idx) => idx === 0 || isBlankLine(idx - 1);

const CLS = {
  scene: 'h-scene', character: 'h-char', paren: 'h-paren', transition: 'h-trans', centered: 'h-center',
  section: 'h-section', synopsis: 'h-syn', title: 'h-title', page_break: 'h-pb', lyric: 'h-lyric',
  note: 'h-note', boneyard: 'h-bone',
};
const LABEL = {
  scene: 'Scene Heading', action: 'Action', character: 'Character', dialogue: 'Dialogue', paren: 'Parenthetical',
  transition: 'Transition', centered: 'Centered', section: 'Section', synopsis: 'Synopsis', note: 'Note',
  boneyard: 'Hidden text', title: 'Title Page', page_break: 'Page Break', lyric: 'Lyric',
};

function decorateLine(text) {
  const f = state.find;
  if (f && f.q) {
    const lower = text.toLowerCase();
    const q = f.q.toLowerCase();
    let out = '';
    let k = 0;
    for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, i + q.length)) {
      out += esc(text.slice(k, i)) + `<mark class="h-find">${esc(text.slice(i, i + q.length))}</mark>`;
      k = i + q.length;
    }
    if (k) return out + esc(text.slice(k));
  }
  let html = esc(text);
  if (html.includes('[[')) html = html.replace(/\[\[.*?(\]\]|$)/g, '<span class="h-note">$&</span>');
  if (html.includes('/*')) html = html.replace(/\/\*.*?(\*\/|$)/g, '<span class="h-bone">$&</span>');
  return html;
}

// ---- Colour layer ----------------------------------------------------------------------
// The editor's own text is transparent; this layer draws the same text in colour.
// It is one block per line: lines wrap exactly like the editor's, and a keystroke
// only redraws the lines that changed.
const ov = { text: [], cls: [], findQ: '' };
function lineClass(type, i, text) {
  if (state.cueModeLine === i) return text === '' ? 'h-char cue-empty' : 'h-char';
  return CLS[type] || '';
}
function resetOverlay() {
  ov.text = [];
  ov.cls = [];
  hlInner.textContent = '';
}
function renderOverlay(types) {
  const lines = allLines();
  const findQ = state.find ? state.find.q : '';
  if (findQ !== ov.findQ) {
    resetOverlay();
    ov.findQ = findQ;
  }
  const n = lines.length;
  const m = ov.text.length;
  const clsAt = (i) => lineClass(types[i], i, lines[i]);
  let p = 0;
  while (p < n && p < m && ov.text[p] === lines[p] && ov.cls[p] === clsAt(p)) p++;
  let q = 0;
  while (q < n - p && q < m - p && ov.text[m - 1 - q] === lines[n - 1 - q] && ov.cls[m - 1 - q] === clsAt(n - 1 - q)) q++;
  if (p === n && p === m) {
    markCurrentFind();
    return;
  }
  const kids = hlInner.children;
  for (let i = m - q - 1; i >= p; i--) kids[i].remove();
  const midCls = [];
  let html = '';
  for (let i = p; i < n - q; i++) {
    const c = clsAt(i);
    midCls.push(c);
    html += `<div${c ? ` class="${c}"` : ''}>${decorateLine(lines[i])}</div>`;
  }
  if (html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    hlInner.insertBefore(tpl.content, kids[p] || null);
  }
  ov.cls = [...ov.cls.slice(0, p), ...midCls, ...ov.cls.slice(m - q)];
  ov.text = lines.slice();
  markCurrentFind();
}
let appliedScroll = -1;
function syncOverlayScroll() {
  const st = editor.scrollTop;
  if (st !== appliedScroll) {
    appliedScroll = st;
    hlInner.style.transform = `translateY(${-st}px)`;
  }
}
// Safety net: for a moment after you type or scroll, keep the layer's scroll in step
// every frame (some browsers report the editor's own scrolling a frame late). It stops
// on its own so an idle editor doesn't use battery.
let scrollWatchUntil = 0;
let scrollWatching = false;
function watchScroll() {
  scrollWatchUntil = performance.now() + 700;
  if (scrollWatching) return;
  scrollWatching = true;
  const tick = () => {
    syncOverlayScroll();
    if (performance.now() < scrollWatchUntil) requestAnimationFrame(tick);
    else scrollWatching = false;
  };
  requestAnimationFrame(tick);
}
function syncOverlayWidth() {
  // Use the editor's exact (fractional) width minus any scrollbar. clientWidth alone is
  // rounded to whole pixels, which can make a line that just fits wrap in the colour layer.
  const scrollbar = editor.offsetWidth - editor.clientWidth;
  hlInner.style.width = `${Math.max(0, editor.getBoundingClientRect().width - scrollbar)}px`;
}

// Line types for the current text. Right after an edit (before the parser runs again)
// lines that didn't change keep their type, so colours never flicker while you type.
let typesCache = { lines: null, parsed: null, out: null };
function currentTypes() {
  const lines = allLines();
  if (!state.parsed) return [];
  if (state.parsedLines === lines) return state.parsed.lineTypes;
  if (typesCache.lines === lines && typesCache.parsed === state.parsed) return typesCache.out;
  const old = state.parsedLines || [];
  const oldTypes = state.parsed.lineTypes;
  const m = old.length;
  const n = lines.length;
  let p = 0;
  while (p < m && p < n && old[p] === lines[p]) p++;
  let q = 0;
  while (q < m - p && q < n - p && old[m - 1 - q] === lines[n - 1 - q]) q++;
  const out = new Array(n);
  for (let i = 0; i < p; i++) out[i] = oldTypes[i];
  for (let i = 0; i < q; i++) out[n - 1 - i] = oldTypes[m - 1 - i];
  for (let i = p; i < n - q; i++) out[i] = i < m - q ? oldTypes[i] : i > 0 ? out[i - 1] : 'blank';
  typesCache = { lines, parsed: state.parsed, out };
  return out;
}

function elementLabel() {
  if (!state.parsed) return '';
  const { idx, text } = lineInfo();
  if (state.cueModeLine === idx) return 'Character';
  const types = currentTypes();
  const t = types[idx];
  if (t && t !== 'blank') return LABEL[t] || '';
  if (text.trim() === '' && idx > 0 && !isBlankLine(idx - 1) && ['character', 'paren', 'dialogue'].includes(types[idx - 1])) return 'Dialogue';
  return prevBlank(idx) ? 'Action' : '';
}
let lastLabel = null;
function updateElementTag() {
  const label = elementLabel();
  const shown = document.activeElement === editor ? label : '';
  if (shown === lastLabel) return;
  lastLabel = shown;
  $('#elementTag').textContent = shown;
  $('#kbTag').textContent = label;
}

// Parse for colours, labels and suggestions.
function reparse() {
  const info = lineInfo();
  state.caretLine = info.idx;
  if (state.cueModeLine !== info.idx) state.cueModeLine = -1;
  state.parsed = parse(editor.value, { caretLine: info.idx });
  state.parsedLines = allLines();
  state.parsedCaret = info.idx;
}

// After typing: draw the new text at once, then re-read the script just after the
// next frame (so the parser never delays a keystroke). Very long scripts re-read
// less often while you type.
let analysisQueued = false;
let lastParseMs = 0;
function scheduleAnalysis() {
  if (analysisQueued) return;
  analysisQueued = true;
  const delay = lastParseMs > 12 ? 160 : 0;
  let started = false;
  const go = () => {
    if (started) return;
    started = true;
    setTimeout(runAnalysis, delay);
  };
  requestAnimationFrame(go);
  setTimeout(go, 100); // frames don't run while the page is hidden; never leave the colours stale
}
function runAnalysis() {
  if (!analysisQueued && state.parsedLines === allLines() && state.parsedCaret === lineInfo().idx) return;
  analysisQueued = false;
  const t0 = performance.now();
  reparse();
  lastParseMs = performance.now() - t0;
  renderOverlay(state.parsed.lineTypes);
  updateElementTag();
  scheduleTypeset();
}
// Before acting on a key (Return, Tab) make sure the line types are current.
function flushAnalysis() {
  if (analysisQueued || state.parsedLines !== allLines() || state.parsedCaret !== lineInfo().idx) {
    analysisQueued = true;
    runAnalysis();
  }
}

// Pages and page count: recomputed when you pause.
let typesetTimer = 0;
function scheduleTypeset() {
  clearTimeout(typesetTimer);
  const empty = !state.ts || !state.ts.stats.pages; // a new script shows its page count at once
  typesetTimer = setTimeout(runTypeset, empty ? 30 : state.preview ? 300 : 500);
}
function runTypeset() {
  clearTimeout(typesetTimer);
  const fresh = state.parsed && state.parsedLines === allLines() && state.parsedCaret === state.caretLine;
  state.ts = typeset(editor.value, layoutOptions(true), fresh ? state.parsed : null);
  state.vocab = buildVocab(editor.value);
  updateStats();
  if (state.preview) {
    renderPages();
    revealInPreview(state.caretLine);
  }
}
function refresh({ now = false } = {}) {
  analysisQueued = false;
  reparse();
  renderOverlay(state.parsed.lineTypes);
  syncOverlayScroll();
  updateElementTag();
  if (now) runTypeset();
  else scheduleTypeset();
}

function updateStats() {
  const st = state.ts ? state.ts.stats : null;
  const el = $('#docStats');
  if (!st || !st.pages) {
    el.textContent = 'Empty';
    return;
  }
  // Short scripts show quarter pages (¾ page, 1¼ pages); long ones show the printed page count.
  let pages;
  if (st.pages < 10) {
    const q = Math.max(0.25, Math.round(st.exactPages * 4) / 4);
    const whole = Math.floor(q);
    const frac = { 0: '', 0.25: '¼', 0.5: '½', 0.75: '¾' }[q - whole];
    pages = `${whole || ''}${frac} ${q <= 1 ? 'page' : 'pages'}`;
  } else {
    pages = plural(st.pages, 'page');
  }
  el.textContent = `${pages}, about ${plural(st.minutes, 'minute')}`;
}
function updateTitle() {
  const name = state.current ? scriptName(state.current) : 'Qalam';
  $('#docTitle').textContent = name;
  document.title = name;
}

// ---------------------------------------------------------------------------
// Editor: typing behaviour
// ---------------------------------------------------------------------------
function insertText(text, start = editor.selectionStart, end = editor.selectionEnd) {
  if (document.activeElement !== editor) editor.focus({ preventScroll: true });
  if (editor.selectionStart !== start || editor.selectionEnd !== end) editor.setSelectionRange(start, end);
  let ok = false;
  try {
    ok = text === '' ? (start === end ? true : document.execCommand('delete')) : document.execCommand('insertText', false, text);
  } catch {
    ok = false;
  }
  if (!ok) {
    editor.setRangeText(text, start, end, 'end');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

const SCENE_START = /^(?:\.(?![.\s])|(?:INT\.?\/EXT|INT\/EXT|EXT\.?\/INT|I\/E|INT|EXT|EST)(?:\.|\s))/i;
function upperContext(idx, text) {
  if (!state.settings.autoCaps) return false;
  if (state.cueModeLine === idx) return true;
  return prevBlank(idx) && SCENE_START.test(text) && !isInTitlePage(idx);
}
function isInTitlePage(idx) {
  return state.parsed && state.parsed.lineTypes[idx] === 'title';
}

onEditor('beforeinput', (e) => {
  // Only intercept when the browser lets us cancel the keystroke; otherwise the
  // letter is capitalised right after it lands (queueCapsFix).
  // Several lines at once (dictation, a pasted block) are left as they are: capitalising
  // them because the first line is a scene heading would turn the dialogue into capitals.
  if (e.isComposing || !e.cancelable || e.inputType !== 'insertText' || !e.data || e.data.includes('\n')) return;
  const up = e.data.toUpperCase();
  if (up === e.data) return;
  const info = lineInfo();
  const caret = editor.selectionStart;
  const typed = info.text.slice(0, caret - info.start);
  const before = typed + e.data;
  if (upperContext(info.idx, info.text) || upperContext(info.idx, before)) {
    e.preventDefault();
    // Capitalise what's already on the line together with the new letter, as ONE edit
    // (“int” + “.” → “INT.”). A second, separate edit made while Safari is still
    // handling the keystroke corrupts its undo history: redo duplicated text.
    if (typed !== typed.toUpperCase() && caret === editor.selectionEnd) insertText(before.toUpperCase(), info.start, caret);
    else insertText(up);
  }
});

// Fallback for text the browser inserts without letting Qalam intercept it (some
// keyboards, autocorrect). Runs just after the keystroke, never during it (see above).
function capsFixNeeded() {
  if (editor.selectionStart !== editor.selectionEnd) return false;
  const info = lineInfo();
  if (!upperContext(info.idx, info.text)) return false;
  const before = info.text.slice(0, editor.selectionStart - info.start);
  return before !== before.toUpperCase();
}
let capsFixQueued = false;
function queueCapsFix() {
  if (capsFixQueued) return;
  capsFixQueued = true;
  setTimeout(() => {
    capsFixQueued = false;
    if (!capsFixNeeded()) return;
    const info = lineInfo();
    const caret = editor.selectionStart;
    insertText(info.text.slice(0, caret - info.start).toUpperCase(), info.start, caret);
  }, 0);
}

onEditor('input', (e) => {
  if (!state.current) return;
  if (!e.isComposing && capsFixNeeded()) queueCapsFix();
  markDirty();
  renderOverlay(currentTypes()); // the new letter appears at once
  syncOverlayScroll();
  watchScroll();
  scheduleAnalysis(); // colours and labels catch up right after
  if (state.find) updateFindMatches(false);
  updateSuggestions();
  if (!state.current.name) scheduleTitleUpdate();
});
const scheduleTitleUpdate = debounce(() => {
  updateTitle();
  scheduleListRender();
}, 500);

let lastCaretLine = -1;
function onCaretMove() {
  if (document.activeElement !== editor) return;
  const info = lineInfo();
  if (info.idx !== lastCaretLine) {
    lastCaretLine = info.idx;
    if (state.cueModeLine !== -1 && state.cueModeLine !== info.idx) state.cueModeLine = -1;
    // Which line the cursor is on changes how a just-typed name reads; re-read soon.
    scheduleAnalysis();
  }
  updateElementTag();
  updateSuggestions();
}
document.addEventListener('selectionchange', () => {
  if (document.activeElement === editor) onCaretMove();
});
onEditor('scroll', () => {
  syncOverlayScroll();
  watchScroll();
  if (state.sugs.length) positionSuggestions();
});

function handleEnter(e) {
  if (e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return false;
  flushAnalysis();
  if (state.sugs.length && state.sugExplicit) {
    acceptSuggestion(state.sugs[state.sugIdx]);
    return true;
  }
  if (!state.settings.smartEnter) return false;
  let { selectionStart: s, selectionEnd: en } = editor;
  if (s !== en) return false;
  let info = lineInfo(s);
  if (s !== info.end) {
    // Typing inside “(…)” (after Tab added the brackets): Return steps past the “)”
    // and starts the dialogue line, instead of splitting the parenthetical.
    if (!(/^\s*\(/.test(info.text) && /^\)\s*$/.test(info.text.slice(s - info.start)))) return false;
    s = info.end;
    editor.setSelectionRange(s, s);
    info = lineInfo(s);
  }
  const t = info.text.trim();
  const idx = info.idx;
  if (!t) {
    state.cueModeLine = -1;
    return false;
  }
  if (isInTitlePage(idx)) {
    // Contact and notes can run over several lines; everywhere else Return means
    // “done with the title page” (a blank line here would end it and break the fields below).
    if (/^\s*(contact|contact info|notes)\s*:\s*$/i.test(info.text) || /^\s/.test(info.text)) return false;
    goToScriptStart(idx);
    return true;
  }
  const types = state.parsed.lineTypes;
  const type = types[idx];
  const pb = prevBlank(idx);
  const cueMode = state.cueModeLine === idx;
  // Inside a paragraph or speech (text continues on the next line), Return just
  // starts a new line; at the end of one it also adds the blank line after it.
  const nextHasText = idx + 1 < allLines().length && !isBlankLine(idx + 1);
  const gap = nextHasText ? '\n' : '\n\n';

  if (!cueMode && ['note', 'boneyard', 'section', 'synopsis', 'page_break', 'centered', 'transition'].includes(type)) {
    insertText(gap);
    return true;
  }
  if (pb && isSceneHeadingText(t) && !cueMode) {
    if (state.settings.autoCaps && t !== t.toUpperCase()) insertText(info.text.toUpperCase(), info.start, info.end);
    insertText(gap);
    return true;
  }
  const name = t.replace(/^@/, '').replace(/\^\s*$/, '').replace(/\(.*?\)/g, '').trim().toUpperCase();
  const known = state.settings.autoCaps && !SPECIAL_START.test(t) && state.parsed.characters.has(name);
  if (cueMode || (pb && (t.startsWith('@') || couldBeCue(t) || known))) {
    if (!t.startsWith('@') && !isCueText(t)) {
      // Scripts without capital letters (Arabic, Urdu) mark a name with @; others are capitalised.
      const hasCase = /[\p{Lu}\p{Ll}]/u.test(t);
      if (hasCase) insertText(info.text.toUpperCase(), info.start, info.end);
      else insertText('@', info.start, info.start);
    }
    state.cueModeLine = -1;
    insertText('\n');
    return true;
  }
  if (type === 'character' || type === 'paren') {
    insertText('\n');
    return true;
  }
  if (['dialogue', 'action', 'lyric', 'scene'].includes(type)) {
    insertText(gap);
    return true;
  }
  return false;
}

// Title page: Tab goes to the next line of it, Shift-Tab to the one before; past the last
// line (and on Return) the cursor goes to where the script itself starts.
function caretToLine(i, atEnd) {
  const lines = allLines();
  let pos = 0;
  for (let k = 0; k < i; k++) pos += lines[k].length + 1;
  if (atEnd) pos += lines[i].length;
  editor.setSelectionRange(pos, pos);
}
function moveInTitlePage(idx, dir) {
  const types = state.parsed.lineTypes;
  const j = idx + dir;
  if (j >= 0 && types[j] === 'title') caretToLine(j, true);
  else if (dir > 0) goToScriptStart(idx);
}
function goToScriptStart(idx) {
  const types = state.parsed.lineTypes;
  const lines = allLines();
  let e = idx;
  while (e < lines.length && types[e] === 'title') e++;
  let b = e;
  while (b < lines.length && lines[b].trim() === '') b++;
  state.cueModeLine = -1;
  if (b < lines.length) {
    caretToLine(b, false); // the script's first line
    return;
  }
  // Nothing written yet: a blank line after the title page, then the line to start on.
  const blankLines = lines.length - e;
  if (blankLines < 2) {
    const v = editor.value;
    insertText('\n'.repeat(2 - blankLines), v.length, v.length);
  }
  const v = editor.value;
  editor.setSelectionRange(v.length, v.length);
}

// Lines that start with Fountain markers are never character names.
const SPECIAL_START = /^[!>.#=~[/]/;
function couldBeCue(t) {
  return !SPECIAL_START.test(t) && !/TO:$/.test(t) && !/<$/.test(t) && isCueText(t) && !readsLikeSentence(t);
}

function handleTab(shift = false) {
  flushAnalysis();
  if (!shift && state.sugs.length) {
    acceptSuggestion(state.sugs[state.sugIdx]);
    return;
  }
  const info = lineInfo();
  if (isInTitlePage(info.idx)) {
    moveInTitlePage(info.idx, shift ? -1 : 1);
    return;
  }
  const { idx, text } = info;
  const t = text.trim();
  const types = state.parsed.lineTypes;
  const prevType = idx > 0 && !isBlankLine(idx - 1) ? types[idx - 1] : null;
  const inDialogue = ['character', 'dialogue', 'paren'].includes(prevType) || ['dialogue', 'paren'].includes(types[idx]);

  if (inDialogue && state.cueModeLine !== idx) {
    if (!t) {
      if (!shift) {
        insertText('()', info.start, info.end);
        editor.setSelectionRange(info.start + 1, info.start + 1);
      }
    } else if (/^\(.*\)$/.test(t)) {
      insertText(t.slice(1, -1), info.start, info.end);
    } else if (!shift) {
      insertText(`(${t})`, info.start, info.end);
    }
    refresh();
    return;
  }

  // Action context: cycle empty line → Character → INT. → EXT. → Action.
  if (!t) {
    if (shift) {
      state.cueModeLine = -1;
    } else if (state.cueModeLine !== idx) {
      state.cueModeLine = idx;
    } else {
      state.cueModeLine = -1;
      insertText('INT. ', info.start, info.end);
    }
    refresh();
    updateSuggestions(true);
    return;
  }
  if (/^INT\.\s?$/i.test(text)) {
    if (shift) {
      insertText('', info.start, info.end);
      state.cueModeLine = idx;
    } else insertText('EXT. ', info.start, info.end);
    refresh();
    updateSuggestions(true);
    return;
  }
  if (/^EXT\.\s?$/i.test(text)) {
    insertText(shift ? 'INT. ' : '', info.start, info.end);
    refresh();
    updateSuggestions(true);
    return;
  }
  if (!shift && prevBlank(idx) && types[idx] === 'action' && !SPECIAL_START.test(t) && !isSceneHeadingText(t) && !isCueText(t)) {
    // Turn this line into a character cue.
    insertText(text.toUpperCase(), info.start, info.end);
    state.cueModeLine = idx;
    refresh();
  }
}

// Safari freezes when the Left arrow (or Option-Left) moves the cursor through a line
// with Arabic or Urdu in it while lines choose their own direction (which the editor
// needs so right-to-left lines read correctly). On those lines Qalam moves the cursor
// itself, in reading order: Left goes back a letter (Option: a word), Right goes forward,
// across lines too, so you can never get stuck.
const graphemeSeg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const wordSeg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;
const RTL_ANY = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
function stepBack(text, col, byWord) {
  if (col <= 0) return -1; // into the previous line
  if (byWord && wordSeg) {
    let start = 0;
    for (const sg of wordSeg.segment(text)) {
      if (sg.index >= col) break;
      if (sg.isWordLike) start = sg.index;
    }
    return start;
  }
  if (!graphemeSeg) return col - 1;
  let last = 0;
  for (const sg of graphemeSeg.segment(text)) {
    if (sg.index >= col) break;
    last = sg.index;
  }
  return last;
}
function stepForward(text, col, byWord) {
  if (col >= text.length) return -1; // into the next line
  if (byWord && wordSeg) {
    for (const sg of wordSeg.segment(text)) {
      const end = sg.index + sg.segment.length;
      if (sg.isWordLike && end > col) return end;
    }
    return text.length;
  }
  if (!graphemeSeg) return col + 1;
  for (const sg of graphemeSeg.segment(text)) if (sg.index > col) return sg.index;
  return text.length;
}
function moveSafely(dir, byWord) {
  const { selectionStart: a, selectionEnd: b } = editor;
  // Any Arabic or Urdu in the script: Qalam moves the cursor on every line (moving into or
  // out of such a line can freeze too). Scripts without any keep Safari's own movement.
  if (!RTL_ANY.test(editor.value)) return false;
  const info = lineInfo(dir < 0 ? a : b);
  if (a !== b) {
    const p = dir < 0 ? a : b; // a selection collapses to its start (Left) or end (Right)
    editor.setSelectionRange(p, p);
    return true;
  }
  const col = a - info.start;
  let pos;
  if (dir > 0) {
    const c = stepForward(info.text, col, byWord);
    pos = c < 0 ? Math.min(editor.value.length, info.end + 1) : info.start + c;
  } else {
    const c = stepBack(info.text, col, byWord);
    pos = c < 0 ? Math.max(0, info.start - 1) : info.start + c;
  }
  editor.setSelectionRange(pos, pos);
  return true;
}

function wrapSelection(marker) {
  const { selectionStart: a, selectionEnd: b, value } = editor;
  const sel = value.slice(a, b);
  insertText(marker + sel + marker, a, b);
  if (!sel) editor.setSelectionRange(a + marker.length, a + marker.length);
  else editor.setSelectionRange(a + marker.length, b + marker.length);
}

onEditor('keydown', (e) => {
  if (e.isComposing) return;
  const mod = e.metaKey || e.ctrlKey;
  if (state.sugs.length) {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !suggestEl.hidden) {
      e.preventDefault();
      const n = state.sugs.length;
      state.sugIdx = (state.sugIdx + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      state.sugExplicit = true;
      renderSuggestions();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      dismissSuggestions();
      return;
    }
    if (e.key === 'ArrowRight' && !e.shiftKey && !mod && !ghostEl.hidden && editor.selectionStart === lineInfo().end) {
      e.preventDefault();
      acceptSuggestion(state.sugs[state.sugIdx]);
      return;
    }
  }
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.shiftKey && !mod && moveSafely(e.key === 'ArrowLeft' ? -1 : 1, e.altKey)) {
    e.preventDefault();
    return;
  }
  if (e.key === 'Tab' && !mod && !e.altKey) {
    e.preventDefault();
    handleTab(e.shiftKey);
    return;
  }
  if (e.key === 'Enter') {
    if (handleEnter(e)) e.preventDefault();
    return;
  }
  if (mod && !e.shiftKey && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'b') { e.preventDefault(); wrapSelection('**'); }
    else if (k === 'i') { e.preventDefault(); wrapSelection('*'); }
    else if (k === 'u') { e.preventDefault(); wrapSelection('_'); }
  }
});

onEditor('focus', () => {
  updateElementTag();
  watchScroll();
  if (isTouch) {
    app.classList.add('has-kbbar');
    $('#kbbar').hidden = false;
  }
});
function editorLeft() {
  if (document.activeElement === editor) return;
  updateElementTag();
  app.classList.remove('has-kbbar');
  $('#kbbar').hidden = true;
  hideSuggestions();
}
onEditor('blur', () => setTimeout(editorLeft, 150));

// ---------------------------------------------------------------------------
// Autocomplete: character names, locations, times of day
// ---------------------------------------------------------------------------
const SCENE_PREFIX_RE = /^(\.(?=[^.\s])|(?:INT\.?\/EXT|INT\/EXT|EXT\.?\/INT|I\/E|INT|EXT|EST)(?:\.\s*|\s+))/i;

// Qalam draws its own predictions (the grey text after the cursor, the list, and the
// buttons above the iPad keyboard), so they always line up with the coloured text.
const TRANSITIONS = ['CUT TO:', 'FADE OUT.', 'FADE TO BLACK.', 'DISSOLVE TO:', 'SMASH CUT TO:', 'MATCH CUT TO:', 'JUMP CUT TO:', 'FADE IN:'];
const EXTENSIONS = ['(V.O.)', '(O.S.)', "(CONT'D)", '(O.C.)', '(ON PHONE)'];
const LETTER = /[\p{L}\p{M}'’-]/u;

function titleCase(s) {
  return s.toLowerCase().replace(/(^|[\s\-(/])(\p{Ll})/gu, (m, a, b) => a + b.toUpperCase());
}
// Give a candidate the same capitalisation as what you've typed so far.
function matchCase(candidate, typed) {
  if (typed.length >= 2 && typed === typed.toUpperCase() && /\p{Lu}/u.test(typed)) return candidate.toUpperCase();
  if (/^\p{Lu}/u.test(typed)) return /\p{Ll}/u.test(candidate) ? candidate : titleCase(candidate);
  return candidate;
}
// Words you've used in this script (4+ letters), for completing longer words.
function buildVocab(text) {
  const counts = new Map();
  for (const m of text.matchAll(/\p{L}[\p{L}\p{M}'’-]{3,}/gu)) {
    const w = m[0];
    const key = w.toLowerCase();
    const e = counts.get(key);
    if (e) {
      e.count++;
      e.forms.set(w, (e.forms.get(w) || 0) + 1);
    } else counts.set(key, { count: 1, forms: new Map([[w, 1]]) });
  }
  const out = [];
  for (const [key, e] of counts) {
    if (e.count < 2) continue;
    let form = key;
    let best = 0;
    for (const [f, c] of e.forms) if (c > best || (c === best && f < form)) { form = f; best = c; }
    out.push({ key, form, count: e.count });
  }
  return out.sort((a, b) => b.count - a.count);
}

function computeSuggestions() {
  if (!state.parsed || editor.selectionStart !== editor.selectionEnd) return [];
  const info = lineInfo();
  const caret = editor.selectionStart;
  if (isInTitlePage(info.idx)) return [];
  const v = editor.value;
  const atLineEnd = caret === info.end;
  const nextCh = v[caret] || '';
  if (nextCh && LETTER.test(nextCh)) return []; // only at the end of a word
  const before = v.slice(info.start, caret);
  const ranked = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  const pb = prevBlank(info.idx);
  const out = [];
  const add = (label, from, text, extra = {}) => {
    if (out.length < 6 && !out.some((o) => o.text === text)) out.push({ label, from, text, ...extra });
  };

  // 1. Scene headings: locations, then time of day after " - ".
  const m = atLineEnd && pb ? before.match(SCENE_PREFIX_RE) : null;
  if (m && state.cueModeLine !== info.idx) {
    const rest = before.slice(m[0].length);
    const dash = rest.search(/\s+[-–—]\s*[^-–—]*$/);
    if (dash >= 0) {
      const part = rest.slice(dash).replace(/^\s+[-–—]\s*/, '');
      const from = info.start + m[0].length + dash;
      const q = part.toUpperCase();
      for (const t of TIMES_OF_DAY) if (t.startsWith(q) && t !== q) add(t, from, ` - ${t}`);
      return out;
    }
    const q = rest.toUpperCase();
    for (const l of ranked(state.parsed.locations)) if (l.startsWith(q) && l !== q) add(l, info.start + m[0].length, `${l} - `, { chain: true });
    return out;
  }

  // 2. A line on its own after a blank line: character names, extensions, transitions.
  const cueMode = state.cueModeLine === info.idx;
  if (atLineEnd && (pb || cueMode) && !SPECIAL_START.test(before.replace(/^@/, ''))) {
    const ext = before.match(/^(@?[^()]*?\S)\s*(\([^()]*)$/);
    if (ext && state.parsed.characters.has(speakerNameOf(ext[1]))) {
      const typed = ext[2].toUpperCase();
      const from = info.start + before.length - ext[2].length;
      for (const e of EXTENSIONS) if (e.startsWith(typed) && e !== typed) add(e, from, e);
      if (out.length) return out;
    }
    const at = before.startsWith('@');
    const typed = at ? before.slice(1) : before;
    if ((typed || cueMode) && /^[\p{L}\p{M} .'’-]*$/u.test(typed)) {
      const q = typed.toUpperCase();
      for (const n of ranked(state.parsed.characters)) {
        if (n.startsWith(q) && n !== q) {
          const text = cueMode || at ? n : matchCase(n, typed);
          add(text, info.start + (at ? 1 : 0), text); // show exactly what will be filled in
        }
      }
      if (typed.length >= 2 && typed === q && !cueMode) {
        for (const t of TRANSITIONS) if (t.startsWith(q) && t !== q) add(t, info.start, t);
      }
      if (out.length || cueMode) return out;
    }
  }

  // 3. Any word: character names (when you type a capital), then words from this script.
  let ws = before.length;
  while (ws > 0 && LETTER.test(before[ws - 1])) ws--;
  const word = before.slice(ws);
  if (word.length < 2 || !/^\p{L}/u.test(word)) return out;
  const from = info.start + ws;
  const lw = word.toLowerCase();
  if (/^\p{Lu}/u.test(word)) {
    const names = new Set();
    for (const n of ranked(state.parsed.characters)) for (const part of n.split(/\s+/)) if (part.length > 2) names.add(part);
    for (const n of names) if (n.toLowerCase().startsWith(lw) && n.length > word.length) add(matchCase(n, word), from, matchCase(n, word));
  }
  if (word.length >= 3) {
    for (const e of state.vocab || []) {
      if (e.key.length >= 6 && e.key.length >= word.length + 2 && e.key.startsWith(lw)) {
        const text = /^\p{Lu}/u.test(e.form) && !/^\p{Lu}/u.test(word) ? e.form : matchCase(e.form, word);
        add(text, from, text);
      }
    }
  }
  return out.slice(0, 4);
}
const speakerNameOf = (cue) => cue.replace(/^@/, '').replace(/\(.*?\)/g, '').replace(/\^\s*$/, '').trim().toUpperCase();

// The part of a suggestion still to come (shown in grey after the cursor).
function ghostOf(s) {
  if (!s) return '';
  const typed = editor.value.slice(s.from, editor.selectionStart);
  return s.text.toLowerCase().startsWith(typed.toLowerCase()) ? s.text.slice(typed.length) : '';
}
// With colour-coding off, Safari shows its own grey predictions; don't draw a second set.
const showGhost = () => state.settings.colors;

function updateSuggestions(force = false) {
  if (document.activeElement !== editor) return hideSuggestions();
  const key = `${state.caretLine}:${lineInfo().text}`;
  if (!force && state.sugDismissed === key) return hideSuggestions();
  if (force) state.sugDismissed = '';
  const list = computeSuggestions();
  const same = list.length === state.sugs.length && list.every((s, i) => s.text === state.sugs[i].text);
  state.sugs = list;
  if (!same) {
    state.sugIdx = 0;
    state.sugExplicit = false;
  }
  if (!list.length) return hideSuggestions();
  renderSuggestions();
}

const ghostEl = h('span', { class: 'ghost', 'aria-hidden': 'true' });
$('#hl').append(ghostEl);
const kbSugs = $('#kbSugs');

function renderSuggestions() {
  const pickHandler = (s) => (e) => {
    e.preventDefault();
    acceptSuggestion(s);
  };
  if (isTouch) {
    // iPad: big buttons in the bar above the keyboard.
    kbSugs.replaceChildren(...state.sugs.slice(0, 3).map((s) => {
      const b = h('button', { text: s.label });
      b.addEventListener('touchstart', pickHandler(s), { passive: false });
      b.addEventListener('mousedown', pickHandler(s));
      return b;
    }));
    kbSugs.hidden = false;
    $('#kbTag').hidden = true;
    suggestEl.hidden = true;
  } else if (state.sugs.length > 1 || !showGhost() || !ghostOf(state.sugs[0])) {
    // Mac: a short list when there's a choice; a single match is just the grey text.
    suggestEl.replaceChildren(
      ...state.sugs.map((s, i) => {
        const b = h('button', { class: i === state.sugIdx ? 'sel' : '', role: 'option', 'aria-selected': String(i === state.sugIdx) },
          h('span', { text: s.label }), i === state.sugIdx ? h('span', { class: 'hint', text: 'Tab' }) : null);
        b.addEventListener('mousedown', pickHandler(s));
        b.addEventListener('touchstart', pickHandler(s), { passive: false });
        return b;
      }),
    );
    suggestEl.hidden = false;
  } else {
    suggestEl.hidden = true;
  }
  positionSuggestions();
}
function caretRect() {
  const info = lineInfo();
  const span = hlInner.children[info.idx];
  if (!span) return null;
  let col = editor.selectionStart - info.start;
  const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
  let node;
  let rect = null;
  while ((node = walker.nextNode())) {
    if (col <= node.length) {
      const r = document.createRange();
      r.setStart(node, col);
      r.collapse(true);
      const rects = r.getClientRects();
      rect = rects.length ? rects[rects.length - 1] : r.getBoundingClientRect();
      break;
    }
    col -= node.length;
  }
  if (!rect || (!rect.height && !rect.top)) rect = span.getBoundingClientRect();
  return rect;
}
function positionSuggestions() {
  const r = caretRect();
  if (!r) return hideSuggestions();
  // Grey text right after the cursor. It floats above the text, so it never changes how lines wrap.
  const ghost = showGhost() ? ghostOf(state.sugs[state.sugIdx]) : '';
  const line = hlInner.children[lineInfo().idx];
  if (ghost && line && !/[֐-ࣿיִ-﷿ﹰ-﻿]/.test(line.textContent)) {
    const box = $('#hl').getBoundingClientRect();
    ghostEl.textContent = ghost;
    ghostEl.style.fontWeight = getComputedStyle(line).fontWeight;
    ghostEl.style.left = `${r.left - box.left}px`;
    ghostEl.style.top = `${r.top - box.top}px`;
    ghostEl.style.lineHeight = `${r.height}px`;
    ghostEl.hidden = false;
  } else {
    ghostEl.hidden = true;
  }
  if (suggestEl.hidden) return;
  const pop = suggestEl.getBoundingClientRect();
  const vvH = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  const kb = app.classList.contains('has-kbbar') ? 50 : 0;
  let top = r.bottom + 6;
  if (top + pop.height > vvH - kb - 8) top = Math.max(8, r.top - pop.height - 6);
  const left = Math.min(Math.max(8, r.left - 10), window.innerWidth - pop.width - 8);
  suggestEl.style.top = `${top}px`;
  suggestEl.style.left = `${left}px`;
}
function hideSuggestions() {
  suggestEl.hidden = true;
  ghostEl.hidden = true;
  if (!kbSugs.hidden) {
    kbSugs.hidden = true;
    kbSugs.replaceChildren();
    $('#kbTag').hidden = false;
  }
  state.sugs = [];
}
function dismissSuggestions() {
  state.sugDismissed = `${state.caretLine}:${lineInfo().text}`;
  hideSuggestions();
}
function acceptSuggestion(s) {
  if (!s) return;
  const caret = editor.selectionStart;
  insertText(s.text, s.from, caret);
  if (state.cueModeLine !== -1) state.cueModeLine = lineInfo().idx;
  hideSuggestions();
  refresh();
  if (s.chain) updateSuggestions(true);
}

// ---------------------------------------------------------------------------
// Pages (live preview)
// ---------------------------------------------------------------------------
const PX = 96; // CSS pixels per inch
function runHTML(r) {
  let t = esc(r.t);
  if (r.u) t = `<u>${t}</u>`;
  if (r.i) t = `<i>${t}</i>`;
  if (r.b) t = `<b>${t}</b>`;
  return t;
}
function lineHTML(l, topIn) {
  const top = (topIn * PX).toFixed(2);
  let style = `top:${top}px;`;
  let cls = `ln t-${l.type}`;
  let extra = '';
  if (l.rtl && l.box) {
    style += `left:${(l.box.left * PX).toFixed(2)}px;width:${(l.box.width * PX).toFixed(2)}px;text-align:${l.box.align};`;
    cls += ' rtl';
    extra = ' dir="rtl"';
  } else {
    style += `left:${(l.x * PX).toFixed(2)}px;`;
  }
  let out = `<div class="${cls}" style="${style}" data-src="${l.src}"${extra}>${l.runs.map(runHTML).join('')}</div>`;
  if (l.sceneNumber) {
    const n = esc(l.sceneNumber);
    const leftX = (PAGE.left - 0.4) * PX - l.sceneNumber.length * 9.6;
    const rightX = (PAGE.width - PAGE.right + 0.4) * PX;
    out += `<div class="ln pnum" style="top:${top}px;left:${leftX.toFixed(2)}px">${n}</div><div class="ln pnum" style="top:${top}px;left:${rightX.toFixed(2)}px">${n}</div>`;
  }
  return out;
}
function renderPages() {
  const ts = state.ts;
  if (!ts) return;
  const items = [];
  if (state.settings.titlePage && ts.titlePage) items.push({ key: 'title', html: ts.titlePage.lines.map((l) => lineHTML(l, l.yIn)).join('') });
  for (const p of ts.pages) {
    let html = '';
    if (p.number > 1) {
      const label = `${p.number}.`;
      html += `<div class="ln pnum" style="top:${PAGE.pageNumberY * PX}px;left:${((PAGE.width - PAGE.right) * PX - label.length * 9.6).toFixed(2)}px">${label}</div>`;
    }
    html += p.lines.map((l) => lineHTML(l, lineTop(l.y))).join('');
    items.push({ key: String(p.number), html });
  }
  if (!items.length) {
    pagesEl.innerHTML = '<div class="preview-empty">Your pages appear here as you write.</div>';
    return;
  }
  const empty = pagesEl.querySelector('.preview-empty');
  if (empty) empty.remove();
  items.forEach((it, i) => {
    let node = pagesEl.children[i];
    if (!node) {
      node = h('div', { class: 'page' });
      pagesEl.append(node);
    }
    if (node._html !== it.html) {
      node.innerHTML = it.html;
      node._html = it.html;
    }
    node.dataset.page = it.key;
  });
  while (pagesEl.children.length > items.length) pagesEl.lastElementChild.remove();
  updateZoom();
}
let shownZoom = '';
function updateZoom() {
  if (!state.preview) return;
  const w = previewPane.clientWidth - 32;
  const z = Math.max(0.3, Math.min(1, w / 816)).toFixed(4);
  if (z !== shownZoom) {
    shownZoom = z;
    pagesEl.style.setProperty('--zoom', z);
  }
}
function revealInPreview(lineIdx) {
  if (!state.preview || !state.ts) return;
  const pages = state.ts.pages;
  let page = null;
  for (const p of pages) {
    if (p.srcMin <= lineIdx) page = p;
    else break;
  }
  if (!page) return;
  const node = pagesEl.querySelector(`.page[data-page="${page.number}"]`);
  if (!node) return;
  let best = null;
  let bestSrc = -1;
  for (const el of node.querySelectorAll('.ln[data-src]')) {
    const src = +el.dataset.src;
    if (src <= lineIdx && src >= bestSrc) {
      best = el;
      bestSrc = src;
    }
  }
  const target = best || node;
  const pr = previewPane.getBoundingClientRect();
  const r = target.getBoundingClientRect();
  if (r.top < pr.top + 40 || r.bottom > pr.bottom - 40) {
    previewPane.scrollTop += r.top - pr.top - pr.height / 3;
  }
}
// Tapping the pages puts the cursor on the letter you tapped, in the editor.
pagesEl.addEventListener('click', (e) => {
  const ln = e.target.closest('.ln[data-src]');
  if (!ln) return;
  const src = +ln.dataset.src;
  if (src < 0) return;
  const offset = textOffsetAtPoint(ln, e.clientX, e.clientY);
  jumpToLine(src, { focus: true, col: offset == null ? 0 : sourceColumn(src, ln, offset) });
});

// Character offset inside `el` at a screen point (or null).
function textOffsetAtPoint(el, x, y) {
  let node = null;
  let offset = 0;
  if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    if (p) { node = p.offsetNode; offset = p.offset; }
  } else if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(x, y);
    if (r) { node = r.startContainer; offset = r.startOffset; }
  }
  if (!node || !el.contains(node)) return null;
  if (node.nodeType !== Node.TEXT_NODE) return node === el && offset > 0 ? el.textContent.length : 0;
  let total = 0;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    if (t === node) return total + offset;
    total += t.length;
  }
  return null;
}

// Map an offset in a printed line back to a column in the source line. The printed
// line is part of the source line with markup removed (and maybe capitalised or
// wrapped), so find it in the marked-up source and translate the position.
function sourceColumn(src, ln, offset) {
  const raw = allLines()[src] || '';
  const { plain, map } = parseInline(raw);
  const hay = plain.toUpperCase();
  const needle = ln.textContent.toUpperCase();
  if (!needle.trim()) return 0;
  // Where this printed line should start: after the earlier printed lines of the same source line.
  let expected = 0;
  for (const p of pagesEl.querySelectorAll(`.ln[data-src="${src}"]`)) {
    if (p === ln) break;
    if (hay.includes(p.textContent.toUpperCase())) expected += p.textContent.length;
  }
  let best = -1;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    if (best === -1 || Math.abs(i - expected) < Math.abs(best - expected)) best = i;
  }
  if (best === -1) return Math.min(offset, raw.length); // e.g. an added (CONT'D)
  const k = best + offset;
  return k >= plain.length ? raw.length : map[k];
}

function setPreview(on, { remember = true } = {}) {
  state.preview = on;
  if (remember) db.setMeta('preview', on);
  app.dataset.preview = on ? 'on' : 'off';
  $('#previewBtn').setAttribute('aria-pressed', String(on));
  if (on) {
    if (window.innerWidth >= 1000 && window.innerWidth < 1400) setSidebar(false);
    runTypeset();
  }
}
function jumpToLine(idx, { focus = !isTouch, col = 0 } = {}) {
  const v = editor.value;
  let pos = 0;
  for (let i = 0; i < idx; i++) {
    const n = v.indexOf('\n', pos);
    if (n === -1) break;
    pos = n + 1;
  }
  const lineEnd = v.indexOf('\n', pos);
  pos = Math.min(pos + Math.max(0, col), lineEnd === -1 ? v.length : lineEnd);
  if (state.preview && window.innerWidth < 1000) setPreview(false);
  if (focus) editor.focus({ preventScroll: true });
  setSelection(pos, pos);
  requestAnimationFrame(() => scrollEditorToLine(idx));
}
function scrollEditorToLine(idx) {
  const span = hlInner.children[idx];
  if (!span) return;
  editor.scrollTop = Math.max(0, span.offsetTop - editor.clientHeight * 0.3);
  syncOverlayScroll();
}

// ---------------------------------------------------------------------------
// Sidebar visibility
// ---------------------------------------------------------------------------
function setSidebar(open) {
  app.dataset.sidebar = open ? 'open' : 'closed';
  requestAnimationFrame(() => {
    syncOverlayWidth();
    updateZoom();
  });
}
$('#sidebarBtn').addEventListener('click', () => setSidebar(app.dataset.sidebar !== 'open'));
$('#scrim').addEventListener('click', () => setSidebar(false));
$('#newScriptBtn').addEventListener('click', () => newScript({ focus: true }));
$('#newFolderBtn').addEventListener('click', () => newFolder());
$('#settingsBtn').addEventListener('click', () => openSettings());
$('#search').addEventListener('input', (e) => {
  state.query = e.target.value;
  renderList();
});
$('#docTitle').addEventListener('click', () => state.current && renameScript(state.current));
$('#previewBtn').addEventListener('click', () => setPreview(!state.preview));
$('#shareBtn').addEventListener('click', () => openExport());
$('#scenesBtn').addEventListener('click', () => openNavigator());
$('#moreBtn').addEventListener('click', (e) => moreMenu(e.currentTarget));
$('#syncBtn').addEventListener('click', () => runSync({ manual: true }));

function moreMenu(anchor) {
  const s = state.current;
  menu(anchor, [
    { label: 'Title Page…', action: () => openTitlePage() },
    { label: 'Find & Replace', action: () => openFind() },
    { label: 'Versions…', action: () => openVersions() },
    'sep',
    { label: 'Duplicate', action: () => s && duplicateScript(s) },
    { label: 'Move to Folder…', action: () => s && moveToFolder(s) },
    { label: 'Delete Script', danger: true, action: () => s && deleteScript(s) },
    'sep',
    { label: 'Settings', action: () => openSettings() },
    { label: 'Help & Fountain Guide', action: () => openHelp() },
  ]);
}

// ---------------------------------------------------------------------------
// Find & replace
// ---------------------------------------------------------------------------
const findInput = $('#findInput');
const replaceInput = $('#replaceInput');
function openFind(q) {
  $('#findbar').hidden = false;
  state.find = state.find || { q: '', matches: [], cur: 0 };
  const sel = editor.value.slice(editor.selectionStart, editor.selectionEnd);
  if (q != null) findInput.value = q;
  else if (sel && !sel.includes('\n')) findInput.value = sel;
  findInput.focus();
  findInput.select();
  updateFindMatches(true);
}
function closeFind() {
  if (!state.find) return;
  state.find = null;
  $('#findbar').hidden = true;
  renderOverlay(currentTypes()); // the layer redraws itself without highlights
}
function updateFindMatches(jump) {
  const f = state.find;
  if (!f) return;
  f.q = findInput.value;
  f.matches = [];
  if (f.q) {
    const v = editor.value.toLowerCase();
    const q = f.q.toLowerCase();
    for (let i = v.indexOf(q); i !== -1; i = v.indexOf(q, i + q.length)) f.matches.push(i);
  }
  if (jump) {
    const caret = editor.selectionStart;
    f.cur = Math.max(0, f.matches.findIndex((m) => m >= caret));
  }
  f.cur = Math.min(f.cur, Math.max(0, f.matches.length - 1));
  showFindCount();
  renderOverlay(currentTypes()); // redraws everything only when the search text changed
  if (jump) revealMatch();
}
function showFindCount() {
  const f = state.find;
  if (f) $('#findCount').textContent = f.q ? (f.matches.length ? `${f.cur + 1} of ${f.matches.length}` : 'None') : '';
}
function markCurrentFind() {
  const f = state.find;
  if (!f || !f.matches.length) return;
  const marks = hlInner.querySelectorAll('mark.h-find');
  marks.forEach((m, i) => m.classList.toggle('cur', i === f.cur));
}
function revealMatch() {
  const f = state.find;
  if (!f || !f.matches.length) return;
  const pos = f.matches[f.cur];
  setSelection(pos, pos + f.q.length);
  scrollEditorToLine(lineInfo(pos).idx);
  markCurrentFind();
}
function stepFind(d) {
  const f = state.find;
  if (!f || !f.matches.length) return;
  f.cur = (f.cur + d + f.matches.length) % f.matches.length;
  showFindCount();
  revealMatch();
}
findInput.addEventListener('input', () => updateFindMatches(true));
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    stepFind(e.shiftKey ? -1 : 1);
  } else if (e.key === 'Escape') {
    closeFind();
    editor.focus();
  }
});
replaceInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeFind();
    editor.focus();
  }
});
$('#findNext').addEventListener('click', () => stepFind(1));
$('#findPrev').addEventListener('click', () => stepFind(-1));
$('#findClose').addEventListener('click', () => closeFind());
$('#replaceOne').addEventListener('click', () => {
  const f = state.find;
  if (!f || !f.matches.length) return;
  const pos = f.matches[f.cur];
  const rep = replaceInput.value;
  insertText(rep, pos, pos + f.q.length);
  updateFindMatches(false);
  // Go on to the next match after this one. (The new text may contain the search text,
  // e.g. Yusuf → Yusuf Khan; replacing the same spot again would give “Yusuf Khan Khan”.)
  const next = f.matches.findIndex((m) => m >= pos + rep.length);
  f.cur = next === -1 ? 0 : next;
  showFindCount();
  markCurrentFind();
  revealMatch();
});
$('#replaceAll').addEventListener('click', () => {
  const f = state.find;
  if (!f || !f.matches.length) return;
  const n = f.matches.length;
  const rep = replaceInput.value;
  const v = editor.value;
  const { selectionStart: caret, scrollTop } = editor;
  // One edit from the first match to the end of the last (so Undo reverses it in one step),
  // keeping your place in the script instead of jumping to the end.
  const first = f.matches[0];
  const lastEnd = f.matches[n - 1] + f.q.length;
  let out = '';
  let k = first;
  let shift = 0;
  for (const m of f.matches) {
    out += v.slice(k, m) + rep;
    k = m + f.q.length;
    if (k <= caret) shift += rep.length - f.q.length;
  }
  insertText(out, first, lastEnd);
  const c = Math.max(0, Math.min(editor.value.length, caret + shift));
  editor.setSelectionRange(c, c);
  editor.scrollTop = scrollTop;
  syncOverlayScroll();
  updateFindMatches(false);
  toast(`Replaced ${plural(n, 'match', 'matches')}.`);
});

// ---------------------------------------------------------------------------
// Layers: menus, sheets, dialogs, toasts
// ---------------------------------------------------------------------------
const layersEl = $('#layers');
const layerStack = [];
function pushLayer(el, onClose) {
  const entry = { el, onClose };
  layerStack.push(entry);
  layersEl.append(el);
  return () => {
    const i = layerStack.indexOf(entry);
    if (i === -1) return;
    layerStack.splice(i, 1);
    el.remove();
    onClose && onClose();
  };
}
function closeTopLayer() {
  const top = layerStack[layerStack.length - 1];
  if (!top) return false;
  layerStack.pop();
  top.el.remove();
  top.onClose && top.onClose();
  return true;
}

function menu(anchor, items) {
  const box = h('div', { class: 'menu', role: 'menu' });
  const layer = h('div', { class: 'layer' }, box);
  const close = pushLayer(layer);
  layer.addEventListener('click', (e) => {
    if (e.target === layer) close();
  });
  for (const it of items) {
    if (it === 'sep') {
      box.append(h('hr'));
      continue;
    }
    const b = h('button', { class: it.danger ? 'danger' : '', role: 'menuitem', text: it.label });
    b.addEventListener('click', () => {
      close();
      it.action();
    });
    box.append(b);
  }
  const r = anchor.getBoundingClientRect();
  const bw = box.offsetWidth;
  const bh = box.offsetHeight;
  const vv = window.visualViewport;
  const visTop = vv ? vv.offsetTop : 0;
  const visBottom = visTop + (vv ? vv.height : window.innerHeight);
  let left = r.right - bw;
  if (left < 8) left = Math.min(r.left, window.innerWidth - bw - 8);
  let top = r.bottom + 6;
  if (top + bh > visBottom - 8) top = Math.max(visTop + 8, r.top - bh - 6);
  box.style.left = `${Math.max(8, left)}px`;
  box.style.top = `${top}px`;
  const first = box.querySelector('button');
  first && first.focus({ preventScroll: true });
  return close;
}

function sheet(title, body, { wide = false, done = 'Done', onClose } = {}) {
  const doneBtn = h('button', { class: 'text-btn done', text: done });
  const el = h('div', { class: `sheet${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'sheet-head' }, h('h2', { text: title }), doneBtn),
    h('div', { class: 'sheet-body' }, body));
  const layer = h('div', { class: 'layer dim' }, el);
  const close = pushLayer(layer, onClose);
  doneBtn.addEventListener('click', close);
  layer.addEventListener('click', (e) => {
    if (e.target === layer) close();
  });
  return { close, el };
}

function confirmDialog(message, { ok = 'OK', danger = false } = {}) {
  return new Promise((resolve) => {
    let result = false;
    const okBtn = h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, text: ok });
    const cancel = h('button', { class: 'btn', text: 'Cancel' });
    const body = h('div', {}, h('p', { text: message }), h('div', { class: 'btn-row' }, cancel, okBtn));
    const { close } = sheet('', body, { done: '', onClose: () => resolve(result) });
    okBtn.addEventListener('click', () => {
      result = true;
      close();
    });
    cancel.addEventListener('click', close);
    okBtn.focus();
  });
}
function promptDialog(title, value = '', { ok = 'Save', placeholder = '' } = {}) {
  return new Promise((resolve) => {
    let result = null;
    const input = h('input', { class: 'field', value, placeholder, autocomplete: 'off', spellcheck: 'false' });
    const okBtn = h('button', { class: 'btn primary', text: ok });
    const cancel = h('button', { class: 'btn', text: 'Cancel' });
    const body = h('div', {}, h('div', { class: 'group' }, h('div', { class: 'item' }, input)), h('div', { class: 'btn-row' }, cancel, okBtn));
    const { close } = sheet(title, body, { done: '', onClose: () => resolve(result) });
    const submit = () => {
      result = input.value;
      close();
    };
    okBtn.addEventListener('click', submit);
    cancel.addEventListener('click', close);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
    });
    setTimeout(() => {
      input.focus();
      input.select();
    }, 30);
  });
}

let toastTimer;
function toast(message, { error = false, action = null, onAction = null, duration = 3500 } = {}) {
  const el = $('#toast');
  el.className = `toast${error ? ' error' : ''}`;
  el.replaceChildren(h('span', { text: message }));
  if (action) {
    const b = h('button', { text: action });
    b.addEventListener('click', () => {
      el.hidden = true;
      onAction && onAction();
    });
    el.append(b);
  }
  if (duration === 0) {
    const x = h('button', { text: 'Dismiss' });
    x.addEventListener('click', () => (el.hidden = true));
    el.append(x);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  if (duration) toastTimer = setTimeout(() => (el.hidden = true), duration);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
function switchRow(label, sub, key) {
  const input = h('input', { type: 'checkbox', class: 'switch', 'aria-label': label });
  input.checked = !!state.settings[key];
  input.addEventListener('change', () => {
    state.settings[key] = input.checked;
    saveSettings();
  });
  return h('label', { class: 'item' }, h('span', { class: 'grow' }, label, sub ? h('span', { class: 'sub', text: sub }) : null), input);
}
function segmented(options, value, onChange) {
  const wrap = h('div', { class: 'segmented', role: 'group' });
  for (const [v, label] of options) {
    const b = h('button', { 'aria-pressed': String(v === value), text: label });
    b.addEventListener('click', () => {
      for (const x of wrap.children) x.setAttribute('aria-pressed', 'false');
      b.setAttribute('aria-pressed', 'true');
      onChange(v);
    });
    wrap.append(b);
  }
  return wrap;
}

async function openSettings() {
  const body = h('div');
  sheet('Settings', body);
  const s = state.settings;
  body.append(
    h('div', { class: 'group-label', text: 'Appearance' }),
    h('div', { class: 'group' },
      h('div', { class: 'item' }, h('span', { class: 'grow', text: 'Theme' }),
        segmented([['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']], s.theme, (v) => { s.theme = v; saveSettings(); })),
      h('div', { class: 'item' }, h('span', { class: 'grow', text: 'Text size' }),
        segmented([[15, 'S'], [17, 'M'], [19, 'L'], [22, 'XL']], s.fontSize, (v) => { s.fontSize = v; saveSettings(); requestAnimationFrame(syncOverlayWidth); })),
      switchRow('Color-code elements', 'Scene headings, characters and notes get their own colors. Turn this off to use Safari’s own predictive text instead of Qalam’s.', 'colors'),
    ),
    h('div', { class: 'group-label', text: 'Writing' }),
    h('div', { class: 'group' },
      switchRow('Smart Return', 'Return adds the right spacing after each element. Shift-Return adds a plain line.', 'smartEnter'),
      switchRow('Auto-capitalize', 'Scene headings and character names.', 'autoCaps'),
    ),
    h('div', { class: 'group-label', text: 'Pages' }),
    h('div', { class: 'group' },
      switchRow('Automatic (CONT’D)', 'When a character keeps talking after action.', 'autoContd'),
      switchRow('Scene numbers', null, 'sceneNumbers'),
      switchRow('Bold scene headings', null, 'boldScenes'),
      switchRow('Extra space before scenes', null, 'doubleSpaceScenes'),
      switchRow('Show title page', null, 'titlePage'),
    ),
  );

  // Sync
  const syncGroup = h('div', { class: 'group' });
  body.append(h('div', { class: 'group-label', text: 'Sync between Mac and iPad' }), syncGroup);
  const cfg = state.syncCfg;
  if (cfg && cfg.token) {
    const now = h('button', { class: 'item accent', text: 'Sync Now' });
    now.addEventListener('click', () => runSync({ manual: true }));
    const off = h('button', { class: 'item danger', text: 'Turn Off Sync on This Device' });
    off.addEventListener('click', async () => {
      if (!(await confirmDialog('Turn off sync on this device? Your scripts stay here and on GitHub.', { ok: 'Turn Off' }))) return;
      await sync.clearConfig();
      state.syncCfg = null;
      updateSyncButton();
      closeTopLayer();
      toast('Sync is off on this device.');
    });
    syncGroup.append(
      h('div', { class: 'item' }, h('span', { class: 'grow' }, `Connected to ${cfg.repo}`, h('span', { class: 'sub', text: cfg.lastSyncAt ? `Last synced ${ago(cfg.lastSyncAt)}.` : 'Not synced yet.' }))),
      now, off);
  } else {
    const set = h('button', { class: 'item accent', text: 'Set Up Sync…' });
    set.addEventListener('click', () => openSyncSetup());
    syncGroup.append(h('div', { class: 'item' }, h('span', { class: 'grow' }, 'Keep scripts the same on both devices', h('span', { class: 'sub', text: 'Free, through a private GitHub repository you own. Works whenever you’re online; you can keep writing offline.' }))), set);
  }

  // Data
  const persisted = state.persisted === 'granted';
  const offline = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
  const backupBtn = h('button', { class: 'item accent', text: 'Back Up Everything…' });
  backupBtn.addEventListener('click', () => exportBackup());
  const importBtn = h('button', { class: 'item accent', text: 'Import a File…' });
  importBtn.addEventListener('click', () => pickFile());
  body.append(
    h('div', { class: 'group-label', text: 'Your data' }),
    h('div', { class: 'group' },
      backupBtn,
      importBtn,
      h('div', { class: 'item' }, h('span', { class: 'grow', text: 'Last backup' }), h('span', { class: 'value', text: state.lastBackupAt ? longDate(state.lastBackupAt) : 'Never' })),
      h('div', { class: 'item' }, h('span', { class: 'grow', text: 'Works offline' }), h('span', { class: 'value', text: offline ? 'Yes' : 'After next launch' })),
      h('div', { class: 'item' }, h('span', { class: 'grow', text: 'Protected from clearing' }), h('span', { class: 'value', text: persisted ? 'Yes' : isIOS ? 'Use Home Screen app' : 'Not yet' })),
    ),
    h('p', { class: 'group-foot', text: 'Scripts are stored on this device. Import accepts .fountain, .fdx (Final Draft), .txt and Qalam backups. Importing never deletes anything.' }),
  );
  const help = h('button', { class: 'item accent', text: 'Help & Fountain Guide' });
  help.addEventListener('click', () => openHelp());
  body.append(h('div', { class: 'group-label', text: 'About' }), h('div', { class: 'group' }, help, h('div', { class: 'item' }, h('span', { class: 'grow', text: 'Version' }), h('span', { class: 'value', text: APP_VERSION }))));
}

function openSyncSetup() {
  const repo = h('input', { class: 'field', placeholder: 'owner/qalam-scripts', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', value: (state.syncCfg && state.syncCfg.repo) || '' });
  const token = h('input', { class: 'field', type: 'password', placeholder: 'github_pat_…', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
  const status = h('p', { class: 'group-foot' });
  const connect = h('button', { class: 'btn primary', text: 'Connect' });
  const body = h('div', {},
    h('p', { text: 'Sync keeps your scripts the same on your Mac and iPad. It uses a private GitHub repository, which is free. Your scripts never go anywhere else.' }),
    h('div', { class: 'group' },
      h('label', { class: 'item' }, h('span', { class: 'field-label', text: 'Repository' }), repo),
      h('label', { class: 'item' }, h('span', { class: 'field-label', text: 'Access key' }), token)),
    status,
    h('div', { class: 'btn-row' }, connect),
    h('div', { class: 'group-label', text: 'How to get these (once)' }),
    h('div', { class: 'group' }, h('div', { class: 'item' }, h('span', { class: 'grow', html:
      '1. On github.com, create a <b>private</b> repository, for example <span class="mono">qalam-scripts</span>.<br>' +
      '2. Open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">github.com › Settings › Developer settings › Fine-grained tokens</a> and generate a token. Under “Repository access” pick only that repository; under “Permissions” set <b>Contents</b> to <b>Read and write</b>.<br>' +
      '3. Paste the repository name and the token here. On your other device, do the same with the same token (copy on the Mac, paste on the iPad).' }))),
  );
  const { close } = sheet('Set Up Sync', body);
  connect.addEventListener('click', async () => {
    const cfg = { repo: repo.value, token: token.value.trim() };
    if (!cfg.token) {
      status.textContent = 'Paste the access key first.';
      return;
    }
    connect.disabled = true;
    status.textContent = 'Connecting…';
    try {
      const { repo: clean } = await sync.testConnection(cfg);
      cfg.repo = clean;
      await sync.saveConfig(cfg);
      state.syncCfg = cfg;
      close();
      closeTopLayer();
      updateSyncButton();
      await runSync({ manual: true });
    } catch (e) {
      status.textContent = e.message;
      connect.disabled = false;
    }
  });
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------
let syncing = false;
// Changes on this device that the other device hasn't got yet. They're sent 15 seconds
// after you pause, at least once a minute while you keep writing, and as soon as you
// leave Qalam (close the lid, switch apps), so the other device is up to date.
let unsynced = false;
let unsyncedSince = 0;
let editsSeen = 0;
let autoSyncTimer = 0;
let lastAutoSyncError = 0;
function updateSyncButton() {
  const on = !!(state.syncCfg && state.syncCfg.token);
  const b = $('#syncBtn');
  b.hidden = !on;
  b.classList.toggle('pending', on && unsynced);
  if (on) {
    const last = state.syncCfg.lastSyncAt ? `last synced ${ago(state.syncCfg.lastSyncAt)}` : 'not synced yet';
    b.title = unsynced ? `Sync now (new changes not sent yet; ${last})` : `Sync now (${last})`;
    b.setAttribute('aria-label', b.title);
  }
}
function armAutoSync() {
  clearTimeout(autoSyncTimer);
  const wait = Math.max(1000, Math.min(15000, unsyncedSince + 60000 - Date.now()));
  autoSyncTimer = setTimeout(() => runSync(), wait);
}
function scheduleAutoSync() {
  if (!state.syncCfg || !state.syncCfg.token) return;
  editsSeen++;
  if (!unsynced) {
    unsynced = true;
    unsyncedSince = Date.now();
    updateSyncButton();
  }
  armAutoSync();
}
async function runSync({ manual = false } = {}) {
  const cfg = state.syncCfg;
  if (!cfg || !cfg.token) {
    if (manual) openSyncSetup();
    return;
  }
  if (syncing) return;
  if (!navigator.onLine && !manual) return;
  syncing = true;
  clearTimeout(autoSyncTimer);
  $('#syncBtn').classList.add('spinning');
  let failed = false;
  try {
    await saveNow();
    const mark = editsSeen;
    const r = await sync.syncNow(cfg, { device: deviceName() });
    state.syncCfg = { ...cfg, lastSyncAt: r.at };
    await reloadFromDB();
    if (editsSeen === mark) unsynced = false; // otherwise you typed during the sync; send that next
    let msg = 'Synced.';
    if (r.fromRemote) msg = `Synced. ${plural(r.fromRemote, 'script')} updated from your other device.`;
    if (r.conflicts) msg += ` ${plural(r.conflicts, 'script')} changed on both devices; the other copy is in Versions.`;
    if (manual || r.fromRemote || r.conflicts) toast(msg, { duration: r.conflicts ? 8000 : 3500 });
  } catch (e) {
    failed = true;
    // Automatic syncs report a problem at most every 10 minutes instead of after every pause.
    const quiet = !manual && (e.offline || Date.now() - lastAutoSyncError < 600000);
    if (!manual && !e.offline) lastAutoSyncError = Date.now();
    if (!quiet) toast(e.message, { error: !e.offline, duration: 6000 });
  } finally {
    syncing = false;
    $('#syncBtn').classList.remove('spinning');
    updateSyncButton();
    if (unsynced && !failed) armAutoSync();
  }
}
window.addEventListener('online', () => runSync());

// ---------------------------------------------------------------------------
// Export & import
// ---------------------------------------------------------------------------
function deliverFile(blob, filename, { title = 'Ready', sheetBody = null, onSaved = null } = {}) {
  const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
  const canShare = !!(navigator.canShare && navigator.canShare({ files: [file] }));
  const body = sheetBody || h('div');
  body.replaceChildren();
  const share = h('button', { class: 'btn primary', text: isIOS ? 'Share or Save…' : 'Share…' });
  const save = h('button', { class: `btn${canShare && isIOS ? '' : ' primary'}`, text: isIOS ? 'Download' : 'Save to Downloads' });
  share.addEventListener('click', async () => {
    try {
      await navigator.share({ files: [file], title: filename });
      onSaved && onSaved();
    } catch (e) {
      if (e.name !== 'AbortError') toast('Sharing did not work here. Use Download instead.', { error: true });
    }
  });
  save.addEventListener('click', () => {
    const url = URL.createObjectURL(file);
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    onSaved && onSaved();
  });
  body.append(
    h('div', { class: 'group' }, h('div', { class: 'item' }, h('span', { class: 'grow' }, filename, h('span', { class: 'sub', text: `${Math.max(1, Math.round(blob.size / 1024))} KB` })))),
    h('p', { class: 'group-foot', text: isIOS ? 'Choose “Save to Files” to keep it in iCloud Drive, or AirDrop it to your Mac.' : 'AirDrop it to your iPad from the Share menu, or save it to iCloud Drive.' }),
    h('div', { class: 'btn-row' }, ...(canShare ? (isIOS ? [share, save] : [save, share]) : [save])),
  );
  if (!sheetBody) sheet(title, body);
}

function openExport() {
  const s = state.current;
  if (!s) return;
  const body = h('div');
  sheet('Export', body);
  const choice = (badge, label, sub, fn) => {
    const b = h('button', { class: 'item big-choice' }, h('span', { class: 'badge', text: badge }), h('span', { class: 'grow' }, label, h('span', { class: 'sub', text: sub })));
    b.addEventListener('click', fn);
    return b;
  };
  const base = safeFileName(scriptName(s));
  const busy = (msg) => body.replaceChildren(h('p', { class: 'group-foot', text: msg }));
  body.append(h('div', { class: 'group' },
    choice('PDF', 'Screenplay PDF', 'Formatted pages to print, submit or share.', async () => {
      busy('Preparing your PDF…');
      try {
        await saveNow();
        const ts = typeset(s.text, layoutOptions(false));
        const blob = await buildPDF(ts, { title: scriptName(s), includeTitlePage: state.settings.titlePage });
        deliverFile(blob, `${base}.pdf`, { sheetBody: body });
      } catch (e) {
        busy(`The PDF could not be made: ${e.message}`);
      }
    }),
    choice('FDX', 'Final Draft', 'Opens in Final Draft and most screenwriting apps. Your [[notes]] stay in Qalam.', () => {
      deliverFile(new Blob([toFDX(s.text)], { type: 'application/xml' }), `${base}.fdx`, { sheetBody: body });
    }),
    choice('TXT', 'Fountain', 'Plain text that any screenwriting app can read.', () => {
      deliverFile(new Blob([s.text], { type: 'text/plain' }), `${base}.fountain`, { sheetBody: body });
    }),
  ), h('div', { class: 'group-label', text: 'Everything' }), h('div', { class: 'group' },
    choice('ALL', 'Back up all scripts', 'Every script, folder and version in one file. Restore it on your Mac or iPad.', () => exportBackup(body)),
  ));
}

async function exportBackup(sheetBody = null) {
  await saveNow();
  const data = await db.exportAll();
  const stamp = new Date().toISOString().slice(0, 10);
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const onSaved = async () => {
    state.lastBackupAt = Date.now();
    await db.setMeta('lastBackupAt', state.lastBackupAt);
    renderList();
  };
  deliverFile(blob, `Qalam backup ${stamp}.json`, { title: 'Back Up', sheetBody, onSaved });
}

function pickFile() {
  const input = $('#fileInput');
  input.value = '';
  input.multiple = true;
  input.onchange = () => importFiles([...input.files]);
  input.click();
}
async function importFiles(files) {
  for (const f of files) {
    try {
      const text = await f.text();
      if (/\.json$/i.test(f.name) || /^\s*\{/.test(text)) {
        const data = JSON.parse(text);
        await saveNow();
        const r = await db.importAll(data);
        await reloadFromDB();
        scheduleAutoSync();
        toast(`Backup restored: ${r.added} added, ${r.updated} updated. Nothing was deleted.`, { duration: 6000 });
        continue;
      }
      if (/\.fdx$/i.test(f.name) || /<FinalDraft/i.test(text.slice(0, 3000))) {
        const fountain = fromFDX(text);
        await createScript(fountain, { name: /^\s*title\s*:/im.test(fountain) ? null : f.name.replace(/\.[^.]+$/, '') });
        toast(`Imported “${f.name}”.`);
        continue;
      }
      const clean = text.replace(/\r\n?/g, '\n').replace(/^﻿/, '');
      await createScript(clean, { name: /^\s*title\s*:/im.test(clean.slice(0, 500)) ? null : f.name.replace(/\.[^.]+$/, '') });
      toast(`Imported “${f.name}”.`);
    } catch (e) {
      toast(`Could not import “${f.name}”: ${e.message}`, { error: true, duration: 6000 });
    }
  }
}
const draggingFiles = (e) => !!(e.dataTransfer && [...e.dataTransfer.types].includes('Files'));
document.addEventListener('dragover', (e) => {
  if (draggingFiles(e)) e.preventDefault();
});
document.addEventListener('drop', (e) => {
  if (!draggingFiles(e)) return; // dragging text inside the editor stays normal
  e.preventDefault();
  if (e.dataTransfer.files.length) importFiles([...e.dataTransfer.files]);
});

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------
async function openVersions() {
  const s = state.current;
  if (!s) return;
  await saveNow();
  const body = h('div');
  const { close } = sheet('Versions', body);
  const render = async () => {
    const snaps = await db.snapshotsFor(s.id);
    const saveBtn = h('button', { class: 'item accent', text: 'Save a Version Now' });
    saveBtn.addEventListener('click', async () => {
      await saveNow();
      await db.addSnapshot(s, { label: 'Saved by you' });
      lastVersionText.set(s.id, s.text);
      toast('Version saved.');
      render();
    });
    const list = h('div', { class: 'group' });
    if (!snaps.length) list.append(h('div', { class: 'item' }, h('span', { class: 'grow sub', text: 'No versions yet. Qalam saves one automatically as you work, and before every restore.' })));
    for (const snap of snaps) {
      const b = h('button', { class: 'item' }, h('span', { class: 'grow' }, longDate(snap.createdAt), h('span', { class: 'sub', text: `${snap.label || (snap.auto ? 'Saved automatically' : 'Version')}, ${plural(wordCount(snap.text), 'word')}` })), icon('more'));
      b.querySelector('svg').style.color = 'var(--muted)';
      b.addEventListener('click', () => menu(b, [
        { label: 'Restore This Version', action: async () => {
          const ok = await confirmDialog('Replace the current text with this version? The current text is saved as a version first.', { ok: 'Restore' });
          if (!ok) return;
          await saveNow();
          await db.addSnapshot(s, { label: 'Before restoring' });
          insertText(snap.text, 0, editor.value.length);
          await saveNow();
          close();
          toast('Version restored. Undo is in Versions.');
        } },
        { label: 'Export as Fountain', action: () => deliverFile(new Blob([snap.text], { type: 'text/plain' }), `${safeFileName(scriptName(s))} ${new Date(snap.createdAt).toISOString().slice(0, 10)}.fountain`) },
        { label: 'Copy as New Script', action: async () => {
          close();
          await createScript(snap.text, { name: `${scriptName(s)} (${shortDate(snap.createdAt)})` });
        } },
        'sep',
        { label: 'Delete Version…', danger: true, action: async () => {
          if (!(await confirmDialog('Delete this version?', { ok: 'Delete', danger: true }))) return;
          await db.del('snapshots', snap.id);
          render();
        } },
      ]));
      list.append(b);
    }
    body.replaceChildren(h('div', { class: 'group' }, saveBtn), h('div', { class: 'group-label', text: 'Saved versions' }), list,
      h('p', { class: 'group-foot', text: 'Automatic versions: the newest 40 are kept. Versions you save are kept until you delete them.' }));
  };
  render();
}

// ---------------------------------------------------------------------------
// Scenes & characters navigator
// ---------------------------------------------------------------------------
function characterStats(parsed) {
  const stats = new Map();
  let scene = 0;
  const add = (tok) => {
    const st = stats.get(tok.name) || { name: tok.name, speeches: 0, words: 0, scenes: new Set(), first: tok.src };
    st.speeches++;
    for (const c of tok.content) if (c.type === 'dialogue') st.words += wordCount(c.text);
    st.scenes.add(scene);
    stats.set(tok.name, st);
  };
  for (const tok of parsed.tokens) {
    if (tok.type === 'scene') scene++;
    else if (tok.type === 'dialogue') add(tok);
    else if (tok.type === 'dual') {
      add(tok.left);
      add(tok.right);
    }
  }
  return [...stats.values()].sort((a, b) => b.words - a.words);
}

function openNavigator(tab = 'scenes') {
  refresh({ now: true });
  const body = h('div');
  const { close } = sheet('Navigator', body, { wide: true });
  const content = h('div');
  const pageOf = (src) => {
    let n = 1;
    for (const p of state.ts.pages) {
      if (p.srcMin <= src) n = p.number;
      else break;
    }
    return n;
  };
  const show = (which) => {
    const grp = h('div', { class: 'group' });
    if (which === 'scenes') {
      let n = 0;
      const items = state.parsed.scenes;
      if (!items.length) grp.append(h('div', { class: 'item' }, h('span', { class: 'grow sub', text: 'No scenes yet. Start a line with INT. or EXT. to add one.' })));
      const caret = state.caretLine;
      let currentIdx = -1;
      items.forEach((it, i) => {
        if (it.src <= caret) currentIdx = i;
      });
      items.forEach((it, i) => {
        const isScene = it.kind === 'scene';
        if (isScene) n++;
        const b = h('button', { class: `item scene-item${isScene ? '' : ' section'}${i === currentIdx ? ' current' : ''}` },
          h('span', { class: 'num', text: isScene ? (it.number || String(n)) : '' }),
          h('span', { class: 'txt', text: it.text || '(untitled section)' }),
          h('span', { class: 'value', text: `p. ${pageOf(it.src)}` }));
        b.addEventListener('click', () => {
          close();
          jumpToLine(it.src);
        });
        grp.append(b);
      });
    } else {
      const stats = characterStats(state.parsed);
      const max = Math.max(1, ...stats.map((s) => s.words));
      if (!stats.length) grp.append(h('div', { class: 'item' }, h('span', { class: 'grow sub', text: 'No characters yet. Type a name in capitals with dialogue under it.' })));
      for (const st of stats) {
        const b = h('button', { class: 'item' },
          h('span', { class: 'grow' }, h('span', { class: 'mono', text: st.name }),
            h('span', { class: 'sub', text: `${plural(st.speeches, 'speech', 'speeches')}, ${plural(st.words, 'word')}, in ${plural(st.scenes.size, 'scene')}` }),
            h('div', { class: 'bar', style: `width:${Math.max(4, (st.words / max) * 100)}%;margin-top:6px` })));
        b.addEventListener('click', () => {
          close();
          openFind(st.name);
        });
        grp.append(b);
      }
    }
    const st = state.ts.stats;
    content.replaceChildren(grp, h('p', { class: 'group-foot', text: `${plural(st.scenes, 'scene')}, ${plural(st.pages, 'page')}, ${plural(st.words, 'word')}. About ${plural(st.minutes, 'minute')} of screen time.` }));
  };
  body.append(h('div', { style: 'display:flex;justify-content:center;margin:4px 0 12px' },
    segmented([['scenes', 'Scenes'], ['characters', 'Characters']], tab, show)), content);
  show(tab);
}

// ---------------------------------------------------------------------------
// Title page form
// ---------------------------------------------------------------------------
function openTitlePage() {
  const parsed = parse(editor.value);
  const get = (...keys) => {
    const f = parsed.titlePage.find((x) => keys.includes(x.key));
    return f ? f.values.join('\n') : '';
  };
  const fields = [
    ['Title', 'title', get('title')],
    ['Credit', 'credit', get('credit') || 'Written by'],
    ['Author', 'author', get('author', 'authors')],
    ['Source', 'source', get('source')],
    ['Draft date', 'draft date', get('draft date', 'date')],
    ['Contact', 'contact', get('contact', 'contact info')],
  ];
  const inputs = {};
  const grp = h('div', { class: 'group' });
  for (const [label, key, val] of fields) {
    const multi = key === 'contact';
    const input = multi
      ? h('textarea', { class: 'field', rows: '3', placeholder: 'Email, phone', style: 'resize:none;font:inherit' })
      : h('input', { class: 'field', placeholder: key === 'source' ? 'Based on…' : key === 'draft date' ? draftDate() : '' });
    input.value = val;
    inputs[key] = input;
    grp.append(h('label', { class: 'item' }, h('span', { class: 'field-label', text: label }), input));
  }
  const save = h('button', { class: 'btn primary', text: 'Save Title Page' });
  const body = h('div', {}, grp, h('p', { class: 'group-foot', text: 'This writes the title page at the top of your script in Fountain, so it travels with the file.' }), h('div', { class: 'btn-row' }, save));
  const { close } = sheet('Title Page', body);
  save.addEventListener('click', () => {
    const lines = [];
    for (const [label, key] of fields) {
      const v = inputs[key].value.trim();
      if (!v) continue;
      const name = label === 'Draft date' ? 'Draft date' : label;
      const parts = v.split('\n').map((x) => x.trim()).filter(Boolean);
      if (parts.length > 1 || key === 'contact') lines.push(`${name}:`, ...parts.map((p) => `    ${p}`));
      else lines.push(`${name}: ${parts[0]}`);
    }
    const onlyCredit = lines.length === 1 && /^Credit:/.test(lines[0]);
    const block = lines.length && !onlyCredit ? `${lines.join('\n')}\n\n` : '';
    // Replace the existing title page (its lines, then the blank lines after it).
    const types = parse(editor.value).lineTypes;
    const all = editor.value.split('\n');
    let end = 0;
    if (types.includes('title')) {
      let i = 0;
      while (i < all.length && types[i] !== 'title') i++;
      while (i < all.length && types[i] === 'title') i++;
      while (i < all.length && all[i].trim() === '') i++;
      end = all.slice(0, i).join('\n').length + (i > 0 && i < all.length ? 1 : 0);
    }
    insertText(block, 0, end);
    close();
    toast('Title page saved.');
  });
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
function openHelp() {
  const row = (a, b) => `<tr><td>${a}</td><td>${b}</td></tr>`;
  const k = (s) => `<span class="kbd">${s}</span>`;
  const body = h('div', { html: `
    <p>Qalam uses <b>Fountain</b>: plain text that turns into a formatted screenplay as you type. Tap the page icon to see your pages.</p>
    <div class="group-label">Writing</div>
    <div class="group"><table class="cheat">
      ${row('Scene heading', '<code>INT. KITCHEN - NIGHT</code><br>Start a line with INT. or EXT.')}
      ${row('Action', 'Just type. Leave a blank line between paragraphs.')}
      ${row('Character', '<code>AMINA</code><br>A name in capitals, with dialogue on the next line.')}
      ${row('Dialogue', 'The lines right under the name.')}
      ${row('Parenthetical', '<code>(quietly)</code> on its own line under the name.')}
      ${row('Transition', '<code>CUT TO:</code><br>Capitals ending in TO:, or start with &gt;')}
      ${row('Centered', '<code>&gt; THE END &lt;</code>')}
      ${row('Two people at once', 'Add <code>^</code> after the second name: <code>YUSUF ^</code>')}
      ${row('Emphasis', '<code>**bold**</code> <code>*italic*</code> <code>_underline_</code>')}
      ${row('Note to self', '<code>[[check this]]</code> is never printed.')}
      ${row('Hide text', '<code>/* draft idea */</code> is never printed.')}
      ${row('Acts and outline', '<code># Act One</code> and <code>= summary</code> show in the Navigator only.')}
      ${row('New page', '<code>===</code> on its own line.')}
      ${row('Force an element', '<code>!</code> action, <code>@</code> character, <code>.</code> scene heading')}
      ${row('Title page', 'New scripts start with one: type the title, then press Return to start writing. Tab moves between its lines. Change it any time at the top, or in More › Title Page.')}
    </table></div>
    <div class="group-label">Predictive text</div>
    <div class="group"><div class="item"><span class="grow">As you type, Qalam suggests character names (in any case: “Am” → Amina), names in the middle of a sentence, locations and times of day, transitions, (V.O.) and (O.S.), and longer words you’ve already used. On iPad, tap a suggestion in the bar above the keyboard. Prefer Safari’s own predictive text? Turn off Color-code elements in Settings.</span></div></div>
    <div class="group-label">Arabic and Urdu</div>
    <div class="group"><div class="item"><span class="grow">Type Arabic or Urdu anywhere. Each line runs right to left on its own, in the editor, the pages and the PDF. Arabic script has no capitals, so start a character name with <code>@</code>: <code>@أمينة</code>. In a script with Arabic or Urdu, the ← and → keys move back and forward through the text in reading order.</span></div></div>
    <div class="group-label">Keys</div>
    <div class="group"><table class="cheat">
      ${row(k('Tab'), 'Accept the grey suggestion. Otherwise change element: empty line → character → INT. → EXT.; under a name, add a (parenthetical).')}
      ${row(k('→'), 'At the end of a line: accept the grey suggestion.')}
      ${row(k('Esc'), 'Hide suggestions.')}
      ${row(k('Return'), 'Adds the right spacing for the next element.')}
      ${row(`${k('Shift')} ${k('Return')}`, 'A plain new line.')}
      ${row(`${k('⌘')} ${k('B')} ${k('I')} ${k('U')}`, 'Bold, italic, underline.')}
      ${row(`${k('⌘')} ${k('F')}`, 'Find and replace.')}
      ${row(`${k('⌘')} ${k('⇧')} ${k('P')}`, 'Show or hide pages.')}
      ${row(`${k('⌘')} ${k('P')}`, 'Export a PDF.')}
      ${row(`${k('⌘')} ${k('⇧')} ${k('S')}`, 'Save a version.')}
      ${row(`${k('⌘')} ${k('\\')}`, 'Show or hide the script list.')}
    </table></div>
    <div class="group-label">Offline and your data</div>
    <div class="group"><div class="item"><span class="grow">
      Install Qalam: on iPad, open it in Safari, tap Share › <b>Add to Home Screen</b>. On Mac, in Safari choose File › <b>Add to Dock</b>.<br><br>
      Always write in the installed app. Safari tabs keep separate storage. Deleting the Home Screen icon deletes its scripts, so back up or sync first.<br><br>
      Before a trip, open the app once with internet, then test it in Airplane Mode.
    </span></div></div>
  ` });
  sheet('Help', body, { wide: true });
}

// ---------------------------------------------------------------------------
// Keyboard bar (iPad) and the visible viewport
// ---------------------------------------------------------------------------
function insertScenePrefix(prefix) {
  const info = lineInfo();
  if (info.text.trim() === '') {
    const needBlank = info.idx > 0 && !isBlankLine(info.idx - 1);
    insertText((needBlank ? '\n' : '') + prefix, info.start, info.end);
  } else {
    insertText(prefix);
  }
  updateSuggestions(true);
}
function kbAction(key) {
  if (key === 'hide') return editor.blur();
  if (key === 'tab') return handleTab(false);
  if (key === 'INT. ' || key === 'EXT. ') return insertScenePrefix(key);
  insertText(key);
}
for (const b of document.querySelectorAll('#kbbar button[data-key]')) {
  const fire = (e) => {
    e.preventDefault();
    kbAction(b.dataset.key);
  };
  b.addEventListener('touchstart', fire, { passive: false });
  b.addEventListener('mousedown', fire);
}

function setupViewport() {
  const vv = window.visualViewport;
  const root = document.documentElement.style;
  let shownH = -1;
  let shownTop = -1;
  // Only touch the layout when the visible area really changed: Safari fires these
  // events often while you type, and restyling the page each time causes lag.
  const place = () => {
    if (!vv) return false;
    const h = Math.round(vv.height);
    const top = Math.max(0, Math.round(vv.offsetTop));
    let changed = false;
    if (h !== shownH) { root.setProperty('--vvh', `${h}px`); shownH = h; changed = true; }
    if (top !== shownTop) { root.setProperty('--vvtop', `${top}px`); shownTop = top; changed = true; }
    return changed;
  };
  const update = () => {
    place();
    syncOverlayWidth();
    updateZoom();
    if (state.sugs.length) positionSuggestions();
  };
  if (vv) {
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', () => {
      if (place() && state.sugs.length) positionSuggestions();
    });
  }
  window.addEventListener('resize', update);
  editorRO = new ResizeObserver(() => {
    syncOverlayWidth();
    updateZoom();
  });
  editorRO.observe(editor);
  update();
}

// ---------------------------------------------------------------------------
// Global shortcuts
// ---------------------------------------------------------------------------
document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (e.key === 'Escape') {
    if (e.defaultPrevented) return; // already used, e.g. to hide a suggestion
    if (closeTopLayer()) return e.preventDefault();
    if (state.find) {
      closeFind();
      editor.focus();
      return;
    }
  }
  if (!mod) return;
  const k = e.key.toLowerCase();
  if (k === '\\') { e.preventDefault(); setSidebar(app.dataset.sidebar !== 'open'); }
  else if (k === 'f' && !e.shiftKey) { e.preventDefault(); openFind(); }
  else if (k === 'g') { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
  else if (k === 'p' && e.shiftKey) { e.preventDefault(); setPreview(!state.preview); }
  else if (k === 'p') { e.preventDefault(); openExport(); }
  else if (k === 's' && e.shiftKey) {
    e.preventDefault();
    const s = state.current;
    if (s) saveNow().then(() => db.addSnapshot(s, { label: 'Saved by you' })).then(() => toast('Version saved.'));
  } else if (k === 's') { e.preventDefault(); saveNow().then(() => toast('Saved on this device.')); }
});

// ---------------------------------------------------------------------------
// Lifecycle: save when leaving, versions, service worker
// ---------------------------------------------------------------------------
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    rememberView();
    saveNow().then(() => {
      if (unsynced) runSync(); // leaving Qalam: send your latest changes now
    });
    maybeAutoVersion(state.current);
  } else if (state.syncCfg && state.syncCfg.token && Date.now() - (state.syncCfg.lastSyncAt || 0) > 60000) {
    runSync();
  }
});
window.addEventListener('pagehide', () => saveNow());
setInterval(() => {
  if (state.current && document.visibilityState === 'visible') maybeAutoVersion(state.current);
}, 10 * 60 * 1000);

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    const onWaiting = (worker) => {
      toast('A new version of Qalam is ready.', {
        action: 'Update', duration: 0,
        onAction: async () => {
          await saveNow();
          worker.postMessage('skipWaiting');
        },
      });
    };
    if (reg.waiting && hadController) onWaiting(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (!w) return;
      w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) onWaiting(w);
      });
    });
    setInterval(() => navigator.onLine && reg.update().catch(() => {}), 60 * 60 * 1000);
  }).catch(() => {});
  navigator.serviceWorker.ready.then(async () => {
    if (!hadController && !(await db.getMeta('offlineReadyShown', false))) {
      toast('Qalam is ready to use offline.');
      db.setMeta('offlineReadyShown', true);
    }
  });
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || !hadController) return;
    reloading = true;
    location.reload();
  });
}

// ---------------------------------------------------------------------------
// Sample script (first launch)
// ---------------------------------------------------------------------------
const SAMPLE = `Title: The Window Seat
Credit: Written by
Author: Your Name
Draft date: December 2026

[[Welcome to Qalam. This sample shows how Fountain works. Tap the page icon to see it formatted, or delete it and write your own. Help is in the ••• menu.]]

FADE IN:

INT. AIRPLANE CABIN - NIGHT

Rows of sleeping passengers. Every reading light is off but one.

AMINA (20s), hoodie up, types on an iPad propped against the tray table. A half-eaten bag of pretzels balances on her knee.

The plane DIPS. Pretzels scatter across the aisle.

AMINA
(under her breath)
Not the pretzels.

Across the aisle, YUSUF (70s) opens one eye.

YUSUF
Writing something?

AMINA
Trying to. My film class wants a short script.

She looks at the screen. A blinking cursor. Nothing else.

AMINA
I have a title. That's it.

YUSUF
A title is a door. Now you walk through it.

He closes his eye, satisfied.

INT. AIRPLANE CABIN - LATER

Amina types steadily now. Yusuf snores softly.

A FLIGHT ATTENDANT stops at their row.

FLIGHT ATTENDANT
Tea or coffee?

AMINA
Tea, please.

YUSUF ^
Tea. Always tea.

Amina laughs, then leans toward Yusuf.

AMINA
(in Urdu)
شکریہ، انکل۔

YUSUF
You will finish it before we land, إن شاء الله.

CUT TO:

EXT. SKY ABOVE THE CLOUDS - DAWN

The plane glides into gold light.

> THE BEGINNING <
`;

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function init() {
  try {
    await loadData();
  } catch (e) {
    document.body.innerHTML = `<p style="padding:40px;font:16px -apple-system,sans-serif">Qalam could not open its storage: ${esc(e.message)}. If you are in a private window, open Qalam in a normal window.</p>`;
    return;
  }
  app.dataset.sidebar = window.innerWidth >= 900 ? 'open' : 'closed';
  app.dataset.preview = 'off';
  setupViewport();
  const id = await db.getMeta('currentId', null);
  const target = state.scripts.get(id) && !state.scripts.get(id).deletedAt ? id : (aliveScripts()[0] || {}).id;
  if (target) await openScript(target, { focus: !isTouch });
  else await newScript();
  const savedPreview = await db.getMeta('preview', null);
  if ((savedPreview === true && window.innerWidth >= 1000) || (savedPreview === null && window.innerWidth >= 1400)) setPreview(true, { remember: false });
  renderList();
  updateSyncButton();
  registerServiceWorker();
  db.requestPersistence().then((s) => (state.persisted = s));
  setTimeout(warmUp, 2500);
  if (state.syncCfg && state.syncCfg.token) runSync();
}
init();
