// --- 1. CONFIGURATION & STATE ---
let directoryHandle = null;
let currentFilePath = null;
let currentDoc = null; // Entry open in the main area
let documents = []; // Markdown pages in the graph: { id, name, path, handle, content, indexed: true }
let diskState = new Map(); // Fingerprint of the folder at the last scan, to notice outside changes
let fileIndex = new Map(); // Every file in the tree, by path (pages and everything else)
let openToken = 0; // Discards a slow file load when another file was opened meanwhile
let viewerUrl = null; // Object URL of the file in the viewer
let rawFiles = []; // Non-markdown files under raw/ (PDFs, images...), for ingest tracking
let graph = null; // WikiCore graph: pages, links, backlinks
let searchIndex = null;
let lintIssues = [];
let openFolders = new Set(); // Folder paths expanded in the tree, kept across rescans
let hasWikiDir = false;
let navHistory = []; // Visited paths, for back/forward
let navIndex = -1;
let viewMode = 'live'; // live, split, reading
let editor = null; // WikiEditor instance (CodeMirror Live Preview)
let graphView = null; // Global graph (GraphView)
let localGraph = null; // Local graph in the right panel
let autosaveTimeout = null;
let indexTimeout = null;
let searchTimeout = null;
let previewTimeout = null;

const colors = {
  moc: 'text-blue-400',
  concept: 'text-purple-400',
  entity: 'text-pink-400',
  guide: 'text-green-400',
  reference: 'text-red-400',
  adr: 'text-yellow-400',
  synthesis: 'text-cyan-400',
  source: 'text-orange-400',
  meta: 'text-gray-300',
  default: 'text-gray-400'
};

const icons = {
  moc: 'fa-sitemap',
  concept: 'fa-brain',
  entity: 'fa-cube',
  guide: 'fa-wrench',
  reference: 'fa-book',
  adr: 'fa-gavel',
  synthesis: 'fa-lightbulb',
  source: 'fa-file-import',
  meta: 'fa-gear',
  default: 'fa-file-lines'
};

function typeOf(fileName) {
  const id = WikiCore.idFromPath(fileName);
  if (WikiCore.META_IDS.has(id)) return 'meta';
  const page = graph && graph.pages[id];
  if (page && page.type && icons[page.type]) return page.type;
  return WikiCore.typeFromId(id) || 'default';
}

const FILE_KINDS = {
  image: WikiCore.IMAGE_RE,
  pdf: /\.pdf$/i,
  video: /\.(mp4|webm|mov|m4v|ogv)$/i,
  audio: /\.(mp3|wav|ogg|m4a|flac|aac)$/i,
};
const MAX_TEXT_BYTES = 20 * 1024 * 1024;
const MAX_HIGHLIGHT_CHARS = 200 * 1024;
const OS_JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
// Generated or dependency folders: listed, but loaded on demand and never edited.
const HEAVY_DIRS = new Set(['.git', '.venv', 'node_modules', 'venv', '__pycache__']);

function kindByName(name) {
  return Object.keys(FILE_KINDS).find(kind => FILE_KINDS[kind].test(name)) || null;
}

function getFileDecorations(fileName) {
  if (!WikiCore.isMarkdownPath(fileName)) {
    const kind = kindByName(fileName);
    const icon = { image: 'fa-file-image', pdf: 'fa-file-pdf', video: 'fa-file-video', audio: 'fa-file-audio' }[kind];
    return { icon: icon || 'fa-file-code', color: colors.default };
  }
  const type = typeOf(fileName);
  return { icon: icons[type], color: colors[type] };
}

function isProtectedPath(path) {
  return path.split('/').slice(0, -1).some(part => HEAVY_DIRS.has(part));
}

function isHiddenPath(path) {
  return path.split('/').some(part => part.startsWith('.') || HEAVY_DIRS.has(part));
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Id of the open file when it is a page of the graph (other files have no links).
function currentPageId() {
  return currentDoc && currentDoc.indexed ? WikiCore.idFromPath(currentDoc.path) : null;
}

const estimateTokens = WikiCore.estimateTokens;

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Pages live in wiki/ once the folder is a wiki; otherwise at the root.
function wikiPrefix() {
  return hasWikiDir ? WikiCore.WIKI_DIR + '/' : '';
}

// Entry point of the wiki.
function indexPath() {
  return `${wikiPrefix()}index.md`;
}

function findDoc(id) {
  id = String(id).toLowerCase();
  // Sources in raw/ may share a name with a page (raw/index.md): the wiki wins.
  const matches = documents.filter(d => d.id.toLowerCase() === id);
  return matches.find(d => d.path.toLowerCase() === `${wikiPrefix()}${id}.md`) ||
    matches.find(d => !WikiCore.isRawPath(d.path)) || matches[0];
}

// Per-viewer UI preferences; storage may be unavailable.
const prefs = {
  get(key, fallback) {
    try { const v = localStorage.getItem('atomicDocs.' + key); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('atomicDocs.' + key, JSON.stringify(value)); } catch { /* ignore */ }
  },
};

// --- 1.5 WIKIS (folders opened before, kept in IndexedDB) ---
const DB_NAME = 'AtomicDocsDB';
const STORE_NAME = 'handles';
let wikis = []; // { id, name, handle, opened }, the most recent first
let currentWikiId = null;
let switching = false;

function initDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = (e) => {
      e.target.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readStored(key) {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction([STORE_NAME], 'readonly').objectStore(STORE_NAME).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).finally(() => db.close());
}

async function loadWikis() {
  try {
    wikis = await readStored('wikis') || [];
    if (!wikis.length) { // Earlier versions only remembered the last folder
      const handle = await readStored('recentFolder');
      if (handle) wikis = [{ id: crypto.randomUUID(), name: handle.name, handle, opened: Date.now() }];
    }
  } catch (e) {
    console.warn('Could not load the list of wikis', e);
  }
  renderWikis();
}

// Another tab may have changed the list: read it and write it back in one transaction.
async function updateWikis(change) {
  try {
    const db = await initDB();
    await new Promise((resolve, reject) => {
      const transaction = db.transaction([STORE_NAME], 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      store.get('wikis').onsuccess = (e) => {
        wikis = change(e.target.result || wikis).sort((a, b) => b.opened - a.opened);
        store.put(wikis, 'wikis');
        store.delete('recentFolder');
      };
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    }).finally(() => db.close());
  } catch (e) {
    console.warn('Could not save the list of wikis', e);
  }
  renderWikis();
}

// Adds a folder to the list, or marks it as the last one used. Returns its entry.
async function rememberWiki(handle) {
  let entry = null;
  for (const wiki of wikis) {
    if (await handle.isSameEntry(wiki.handle).catch(() => false)) entry = wiki;
  }
  entry = { id: crypto.randomUUID(), name: handle.name, ...entry, handle, opened: Date.now() };
  await updateWikis(list => [entry, ...list.filter(w => w.id !== entry.id)]);
  return entry;
}

function renderWikis() {
  const rows = wikis.map(w => `
    <div class="flex items-center gap-2 rounded hover:bg-gray-700 ${w.id === currentWikiId ? 'bg-gray-700' : ''}">
      <button data-open-wiki="${escapeHtml(w.id)}" class="flex-1 min-w-0 flex items-center gap-2 p-2 text-left text-gray-200" title="Open ${escapeHtml(w.handle.name)}">
        <i class="fa-solid ${w.id === currentWikiId ? 'fa-check text-green-400' : 'fa-folder text-blue-400'} w-4"></i>
        <span class="truncate">${escapeHtml(w.name)}</span>
        ${w.name === w.handle.name ? '' : `<span class="truncate text-xs text-gray-500">${escapeHtml(w.handle.name)}</span>`}
      </button>
      <button data-rename-wiki="${escapeHtml(w.id)}" class="text-gray-500 hover:text-blue-300 p-1" title="Change the name shown here"><i class="fa-solid fa-pen text-xs"></i></button>
      <button data-forget-wiki="${escapeHtml(w.id)}" class="text-gray-500 hover:text-red-400 p-1 mr-1" title="Remove from this list (the folder is not deleted)"><i class="fa-solid fa-xmark"></i></button>
    </div>`).join('');
  document.getElementById('wikisList').innerHTML = rows || '<div class="text-gray-400 py-4 text-center">Folders you open will be listed here.</div>';
  document.getElementById('startWikis').innerHTML = rows;
  document.getElementById('recentFolderContainer').classList.toggle('hidden', !wikis.length || !!directoryHandle);
  const current = wikis.find(w => w.id === currentWikiId);
  if (current) document.getElementById('currentFolderName').innerText = current.name;
}

function openWikis() {
  document.getElementById('wikisModal').classList.remove('hidden');
}

function closeWikis() {
  document.getElementById('wikisModal').classList.add('hidden');
}

for (const id of ['wikisList', 'startWikis']) {
  document.getElementById(id).addEventListener('click', (e) => {
    const { openWiki: open, renameWiki, forgetWiki } = e.target.closest('button')?.dataset || {};
    if (open) return switchWiki(open);
    if (renameWiki) {
      const name = prompt('Name shown in the app (the folder is not renamed):', wikis.find(w => w.id === renameWiki).name)?.trim();
      if (name) updateWikis(list => list.map(w => (w.id === renameWiki ? { ...w, name } : w)));
    }
    if (forgetWiki) updateWikis(list => list.filter(w => w.id !== forgetWiki));
  });
}

async function switchWiki(id) {
  const wiki = wikis.find(w => w.id === id);
  if (!wiki) return;
  if (id === currentWikiId) return closeWikis();
  try {
    // The browser asks again for folders opened in an earlier visit
    if (await wiki.handle.queryPermission({ mode: 'readwrite' }) !== 'granted' &&
        await wiki.handle.requestPermission({ mode: 'readwrite' }) !== 'granted') return;
    await wiki.handle.values().next(); // Throws if the folder was moved or deleted
    closeWikis();
    await openWiki(wiki.handle);
  } catch (e) {
    console.error(e);
    showToast(e.name === 'NotFoundError' ? `"${wiki.name}" is no longer where it was. Open it again or remove it from the list.` : `Could not open "${wiki.name}".`);
  }
}

// Opens a folder chosen by the user and keeps it in the list.
async function openWiki(handle) {
  if (switching) return;
  switching = true;
  try {
    if (!await useDirectory(handle)) return;
    currentWikiId = (await rememberWiki(handle)).id;
    renderWikis();
    await restoreAi();
  } finally {
    switching = false;
  }
}


// --- 2. FILE SYSTEM ACCESS API ---

async function openFolder() {
  try {
    const handle = await window.showDirectoryPicker({
      mode: 'readwrite'
    });
    await openWiki(handle);
  } catch (error) {
    if (error.name !== 'AbortError') {
      console.error(error);
      showToast('Error opening folder. Check browser permissions.');
    }
  }
}

// Returns false if the open file has edits that could not be saved.
async function useDirectory(handle) {
  if (askRun) {
    if (!confirm('The AI is still working in this wiki. Stop it and open the other one?')) return false;
    if (askRun) askRun.controller.abort();
    while (askRun) await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!await leaveCurrentDoc()) return false;
  if (indexTimeout) await rebuildIndex(true); // Pending in the folder we are leaving
  stashAi();
  directoryHandle = handle;
  currentWikiId = null;

  document.getElementById('currentFolderName').innerText = directoryHandle.name;
  ['newFileBtn', 'searchInput', 'initWikiBtn', 'rebuildIndexBtn', 'lintBtn', 'graphBtn', 'quickSwitcherBtn'].forEach(id => {
    document.getElementById(id).disabled = false;
  });

  // Clear previous state
  imageUrls.forEach(({ url }) => URL.revokeObjectURL(url));
  imageUrls.clear();
  documents = [];
  fileIndex = new Map();
  openFolders = new Set([WikiCore.WIKI_DIR]);
  currentDoc = null;
  currentFilePath = null;
  navHistory = [];
  navIndex = -1;
  searchInput.value = '';
  showMain('empty');
  document.getElementById('shortcutsHint').classList.remove('hidden');
  document.getElementById('recentFolderContainer').classList.add('hidden');

  await scanAndRenderDirectory();

  // Like Obsidian's homepage: start on the wiki's entry point if there is one.
  const home = documents.find(d => d.path === indexPath());
  if (home) await selectFile(home.path);
  return true;
}

// Resolve "a/b/c.md" to a file handle, optionally creating folders and file.
async function getFileHandleByPath(path, create = false) {
  const parts = path.split('/');
  const name = parts.pop();
  let dir = directoryHandle;
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
  return dir.getFileHandle(name, { create });
}

async function getParentHandle(path) {
  const parts = path.split('/');
  parts.pop();
  let dir = directoryHandle;
  for (const part of parts) dir = await dir.getDirectoryHandle(part);
  return dir;
}

async function writeFile(path, content) {
  const handle = await getFileHandleByPath(path, true);
  const writable = await handle.createWritable();
  await writable.write(content);
  await writable.close();
  return handle;
}

async function fileExists(path) {
  try {
    await getFileHandleByPath(path);
    return true;
  } catch {
    return false;
  }
}

// Disk reads and writes run one after another: a scan must never see a half-finished save.
let diskQueue = Promise.resolve();
function enqueue(task) {
  const run = diskQueue.then(task);
  diskQueue = run.catch(() => {});
  return run;
}

// Current text of a file on disk, or null if it no longer exists.
async function readDisk(doc) {
  for (let attempt = 0; ; attempt++) {
    try {
      const decoded = decodeText(await (await doc.handle.getFile()).arrayBuffer());
      return decoded ? decoded.text : '';
    } catch (e) {
      if (e.name === 'NotFoundError') return null;
      if (attempt >= 2) throw e;
      await new Promise(resolve => setTimeout(resolve, 100)); // Another program is writing it
    }
  }
}

// Cheap fingerprint of the folder: names, plus date and size of pages and of the open file.
async function snapshotFolder(dirHandle, pathContext = '', map = new Map()) {
  const jobs = [];
  for await (const entry of dirHandle.values()) {
    if (OS_JUNK.has(entry.name) || WikiCore.isIgnoredDir(entry.name)) continue;
    const path = pathContext ? `${pathContext}/${entry.name}` : entry.name;
    if (entry.kind === 'directory') {
      map.set(path, 'dir');
      jobs.push(snapshotFolder(entry, path, map));
    } else if (WikiCore.isIndexedPath(path) || path === currentFilePath) {
      map.set(path, '');
      jobs.push(entry.getFile().then(f => map.set(path, `${f.lastModified}:${f.size}`)));
    } else {
      map.set(path, '');
    }
  }
  await Promise.all(jobs);
  return map;
}

// Our own writes are not news.
async function noteWrite(path, handle) {
  if (!diskState.has(path)) return;
  const f = await handle.getFile();
  diskState.set(path, `${f.lastModified}:${f.size}`);
}

// Picks up what an agent, git or another editor changed. Returns whether anything did.
async function refreshFromDisk() {
  const root = directoryHandle;
  if (!root) return false;
  let changed;
  try {
    changed = await enqueue(async () => {
      const now = await snapshotFolder(root);
      // A file opened after the scan has no fingerprint yet
      if (currentFilePath && diskState.get(currentFilePath) === '' && now.get(currentFilePath)) {
        diskState.set(currentFilePath, now.get(currentFilePath));
      }
      return now.size !== diskState.size || [...now].some(([path, stamp]) => diskState.get(path) !== stamp);
    });
  } catch (e) {
    return false; // Permission expired, or files moving right now: try again next time
  }
  if (!changed || root !== directoryHandle) return false;
  await scanAndRenderDirectory();
  return true;
}

// Agents work while the app is in view, so look every few seconds and when coming back.
let watchTimer = null;
async function watchDisk() {
  clearTimeout(watchTimer);
  if (document.hidden) return;
  const start = performance.now();
  try {
    await refreshFromDisk();
  } catch (e) {
    console.warn('Could not refresh from disk:', e);
  }
  // Big folders are checked less often
  clearTimeout(watchTimer);
  watchTimer = setTimeout(watchDisk, Math.max(3000, (performance.now() - start) * 20));
}
document.addEventListener('visibilitychange', watchDisk);
window.addEventListener('focus', watchDisk);

function scanAndRenderDirectory() {
  return enqueue(scanNow);
}

async function scanNow() {
  if (!directoryHandle) return;

  const listContainer = document.getElementById('fileList');
  if (!documents.length) listContainer.innerHTML = '<div class="text-xs text-gray-500 p-4">Scanning...</div>';

  const scan = { pages: [], files: new Map(), unreadable: [], rawFiles: [] };
  hasWikiDir = false;

  // Taken first: a change made during the scan will show up in the next check
  const snapshot = await snapshotFolder(directoryHandle).catch(() => new Map());
  const treeHTML = await buildTree(directoryHandle, '', scan);

  // The open file may have changed, moved or disappeared. The user may also switch files
  // while we look, hence the loop. From here on nothing waits, so no keystroke is lost.
  let prev, next;
  do {
    prev = currentDoc;
    next = prev ? locateAfterScan(prev, scan) : null;
    if (next && next !== prev && !next.indexed) await loadFile(next);
  } while (prev !== currentDoc);

  diskState = snapshot;
  documents = scan.pages;
  rawFiles = scan.rawFiles;
  fileIndex = scan.files;
  listContainer.innerHTML = treeHTML;
  if (prev && next !== prev) syncOpenDoc(prev, next);
  if (currentFilePath) revealInTree(currentFilePath);
  refreshGraph();
  renderConflict();

  if (scan.unreadable.length) {
    console.warn('Could not read:', scan.unreadable);
    showToast(`${scan.unreadable.length} item(s) could not be read (marked with a warning).`);
  }
}

// Entry of the open file in a new scan: the same path or, if a page was moved, wherever its
// id is now. Returns the same object when the scan says nothing about it.
function locateAfterScan(doc, scan) {
  const found = scan.files.get(doc.path);
  if (found) return found;
  const notScanned = isProtectedPath(doc.path) || (!scan.files.size && scan.unreadable.length) ||
    scan.unreadable.some(p => doc.path === p || doc.path.startsWith(`${p}/`));
  if (notScanned) return doc;
  if (!doc.indexed || WikiCore.isRawPath(doc.path)) return null;
  const sameId = scan.pages.filter(d => d.id.toLowerCase() === doc.id.toLowerCase() && !WikiCore.isRawPath(d.path));
  return sameId.length === 1 ? sameId[0] : null;
}

// Moves the open file to its new entry, keeping unsaved edits.
function syncOpenDoc(prev, next) {
  const dirty = isDirty(prev);
  if (!next) {
    if (dirty) { prev.conflict = 'gone'; return; } // Stays open until the user decides
    closeCurrentDoc();
    showToast(`${prev.path} was deleted or moved outside the app`);
    return;
  }

  const wasEditable = isEditable(prev);
  if (wasEditable && isEditable(next)) {
    const disk = next.content;
    const state = WikiCore.syncState(prev.saved, prev.content, disk);
    next.conflict = null;
    if (state === 'save' || state === 'conflict') {
      next.content = prev.content;
      next.saved = prev.saved;
      if (state === 'conflict') next.conflict = 'changed';
    } else if (state === 'reload') {
      showInEditor(disk);
      showToast(`Updated from disk: ${next.name}`);
    }
  } else if (dirty) {
    prev.conflict = 'changed';
    return;
  }

  currentDoc = next;
  if (next.path !== prev.path) {
    navHistory = navHistory.map(path => (path === prev.path ? next.path : path));
    currentFilePath = next.path;
    document.getElementById('currentFileName').innerText = next.path;
    document.getElementById('currentFileName').title = next.path;
  }
  if (!isEditable(next) && next.file && prev.file && next.file.lastModified !== prev.file.lastModified) renderViewer(next);
}

function showInEditor(text) {
  editor.replaceDoc(text);
  renderPreview(text);
  document.getElementById('fileTokenCount').innerText = `${estimateTokens(text)} tkn`;
}

function closeCurrentDoc() {
  clearTimeout(autosaveTimeout);
  autosaveTimeout = null;
  navHistory = navHistory.filter(p => p !== currentFilePath);
  navIndex = navHistory.length - 1;
  currentDoc = null;
  currentFilePath = null;
  if (!isGraphVisible()) showMain('empty');
  renderConflict();
}

// Lists every entry of a folder. A failure on one entry never stops the scan.
async function buildTree(dirHandle, pathContext, scan) {
  let html = '';
  const entries = [];
  try {
    for await (const entry of dirHandle.values()) {
      if (!OS_JUNK.has(entry.name)) entries.push(entry);
    }
  } catch (e) {
    scan.unreadable.push(pathContext || dirHandle.name);
    html += unreadableItem('Some items in this folder could not be listed');
  }

  // Sort directories first, then files alphabetically
  entries.sort((a, b) => {
      if (a.kind === b.kind) return a.name.localeCompare(b.name);
      return a.kind === 'directory' ? -1 : 1;
  });

  for (const entry of entries) {
    const fullPath = pathContext ? `${pathContext}/${entry.name}` : entry.name;
    const dim = isHiddenPath(fullPath) ? 'opacity-60' : '';

    if (entry.kind === 'directory') {
      if (fullPath === WikiCore.WIKI_DIR) hasWikiDir = true;
      const isOpen = openFolders.has(fullPath);
      const lazy = HEAVY_DIRS.has(entry.name) && !isOpen;
      const childrenHtml = lazy ? '' : await buildTree(entry, fullPath, scan);
      html += `
        <div>
          <div class="tree-item ${dim}" data-folder="${escapeHtml(fullPath)}" ${lazy ? 'data-lazy="1"' : ''}>
            <i class="fa-solid fa-chevron-right text-[10px] transition-transform duration-200" style="transform: rotate(${isOpen ? 90 : 0}deg)"></i>
            <i class="fa-solid fa-folder tree-folder ml-1"></i>
            <span class="truncate ml-1">${escapeHtml(entry.name)}</span>
          </div>
          <div class="tree-children ${isOpen ? '' : 'hidden'}">
            ${childrenHtml}
          </div>
        </div>
      `;
      continue;
    }

    const doc = { id: entry.name.replace(/\.(md|markdown)$/i, ''), name: entry.name, path: fullPath, handle: entry, content: null, indexed: false };

    // Pages are read up front for links and search; other files when opened.
    if (WikiCore.isIndexedPath(fullPath)) {
      try {
        const decoded = decodeText(await (await entry.getFile()).arrayBuffer()) || { text: '', readOnlyReason: 'Binary content' };
        doc.content = doc.saved = decoded.text;
        const readOnlyReason = decoded.readOnlyReason || '';
        Object.assign(doc, { indexed: true, kind: 'markdown', readOnly: !!readOnlyReason, readOnlyReason, eol: doc.content.includes('\r\n') ? '\r\n' : '\n' });
        scan.pages.push(doc);
      } catch (e) {
        scan.unreadable.push(fullPath);
        html += unreadableItem(entry.name);
        continue;
      }
    } else if (WikiCore.isRawSourcePath(fullPath)) {
      scan.rawFiles.push(fullPath);
    }
    scan.files.set(fullPath, doc);

    const dec = getFileDecorations(entry.name);
    html += `
      <div class="tree-item ${dim} ${currentFilePath === fullPath ? 'selected' : ''}" data-path="${escapeHtml(fullPath)}" title="${escapeHtml(fullPath)}">
        <i class="fa-solid ${dec.icon} ${dec.color} ml-3"></i>
        <span class="truncate ml-1">${escapeHtml(doc.indexed ? doc.id : entry.name)}</span>
      </div>
    `;
  }
  return html;
}

function unreadableItem(label) {
  return `
    <div class="tree-item opacity-60 cursor-default" title="Could not be read">
      <i class="fa-solid fa-triangle-exclamation text-yellow-500 ml-3"></i>
      <span class="truncate ml-1">${escapeHtml(label)}</span>
    </div>
  `;
}

// Heavy folders are only read when someone opens them.
async function loadLazyFolder(element) {
  delete element.dataset.lazy;
  const childrenBlock = element.nextElementSibling;
  childrenBlock.innerHTML = '<div class="text-xs text-gray-500 p-2">Loading...</div>';
  try {
    let dir = directoryHandle;
    for (const part of element.dataset.folder.split('/')) dir = await dir.getDirectoryHandle(part);
    const scan = { pages: [], files: fileIndex, unreadable: [], rawFiles: [] };
    childrenBlock.innerHTML = await buildTree(dir, element.dataset.folder, scan);
  } catch (e) {
    console.error(e);
    childrenBlock.innerHTML = unreadableItem('Could not read this folder');
  }
}

// While a rebuild is scheduled the index is expected to lag behind.
function currentLint() {
  return WikiCore.lint(graph).filter(i => i.code !== 'outdated-index' || !indexTimeout);
}

// Recompute links, backlinks, search index and lint after any content change.
function refreshGraph() {
  graph = WikiCore.buildGraph(documents.map(d => ({ path: d.path, content: d.content })), rawFiles);
  searchIndex = WikiCore.buildSearchIndex(graph);
  lintIssues = currentLint();

  const totalTokens = documents.reduce((n, d) => n + estimateTokens(d.content), 0);
  document.getElementById('projectTotalTokens').innerText = `${totalTokens} tokens`;

  const problems = lintIssues.filter(i => i.severity !== 'info').length;
  const badge = document.getElementById('lintBadge');
  badge.innerText = problems;
  badge.classList.toggle('hidden', problems === 0);

  const isWiki = documents.some(d => d.path === 'AGENTS.md');
  document.getElementById('initWikiBtn').classList.toggle('hidden', isWiki);

  renderInbox();
  if (!askMessages.length) renderAsk();

  if (editor) editor.refresh();
  renderRightPanel();
  if (isGraphVisible()) updateGraphView();
  runSearch();
}

document.getElementById('fileList').addEventListener('click', (e) => {
  const folder = e.target.closest('[data-folder]');
  if (folder) return toggleFolder(folder);
  const file = e.target.closest('[data-path]');
  if (file) selectFile(file.dataset.path);
});

function toggleFolder(element) {
    const childrenBlock = element.nextElementSibling;
    const chevron = element.querySelector('.fa-chevron-right');
    const path = element.dataset.folder;
    if (childrenBlock.classList.contains('hidden')) {
        childrenBlock.classList.remove('hidden');
        chevron.style.transform = 'rotate(90deg)';
        openFolders.add(path);
        if (element.dataset.lazy) return loadLazyFolder(element);
    } else {
        childrenBlock.classList.add('hidden');
        chevron.style.transform = 'rotate(0deg)';
        openFolders.delete(path);
    }
}

// --- 3. EDITOR & SELECTION ---

function initEditor() {
  editor = WikiEditor.create(document.getElementById('editorHost'), {
    exists: (target) => !!findDoc(target),
    imageKey: (src) => currentDoc && WikiCore.resolveFile(src, currentDoc.path, fileIndex),
    showImage: (img, src, alt) => showImage(img, src, alt, currentDoc ? currentDoc.path : ''),
    complete: completeLinks,
    renderProperties,
    onChange: handleEditorChange,
    onNavigate: (target) => tryNavigate(target),
    onTag: (tag) => searchFor(`tag:${tag}`),
    onScroll: () => syncScroll('editor'),
    lineNumbers: prefs.get('lineNumbers', true),
  });
}

function toggleLineNumbers() {
  const on = !prefs.get('lineNumbers', true);
  prefs.set('lineNumbers', on);
  editor.setLineNumbers(on);
}

// Ranked candidates for `[[`: id prefix, then id/title substring, then summary.
function completeLinks(query) {
  const q = query.trim().toLowerCase();
  const ranked = documents
    .filter(d => !WikiCore.isRawPath(d.path))
    .map(d => {
      const page = graph && graph.pages[d.id.toLowerCase()];
      const id = d.id.toLowerCase();
      const title = page ? page.title.toLowerCase() : id;
      const aliases = page ? page.aliases.map(a => a.toLowerCase()) : [];
      const summary = page ? WikiCore.summaryOf(page).toLowerCase() : '';
      const bare = id.replace(/^[a-z]{3}-/, '');
      let rank = -1;
      if (!q) rank = 2;
      else if (id.startsWith(q) || bare.startsWith(q) || title.startsWith(q) || aliases.some(a => a.startsWith(q))) rank = 0;
      else if (id.includes(q) || title.includes(q) || aliases.some(a => a.includes(q))) rank = 1;
      else if (summary.includes(q)) rank = 2;
      return { d, page, rank };
    })
    .filter(r => r.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.d.id.localeCompare(b.d.id))
    .slice(0, 20);
  return ranked.map(({ d, page }) => ({
    id: d.id,
    title: page ? page.title : d.id,
    summary: page ? WikiCore.summaryOf(page) : '',
  }));
}

function handleEditorChange(text) {
  document.getElementById('fileTokenCount').innerText = `${estimateTokens(text)} tkn`;

  // Keep the in-memory copy current so links and search see unsaved changes
  if (currentDoc) currentDoc.content = text;

  if (viewMode !== 'live') {
    clearTimeout(previewTimeout);
    previewTimeout = setTimeout(() => renderPreview(text), 150);
  }
  debounceAutosave();
}

// Reads a file that is not a page and decides how to show it.
async function loadFile(doc) {
  doc.note = '';
  try {
    const file = await doc.handle.getFile();
    doc.size = file.size;
    doc.file = file;
    const media = kindByName(doc.name);
    if (media) { doc.kind = media; return; }
    if (file.size > MAX_TEXT_BYTES) {
      doc.kind = 'binary';
      doc.note = 'Too large to open as text.';
      return;
    }
    const decoded = decodeText(await file.arrayBuffer());
    if (!decoded) {
      doc.kind = 'binary';
      doc.note = 'Binary file: no preview available.';
      return;
    }
    doc.kind = WikiCore.isMarkdownPath(doc.name) ? 'markdown' : 'text';
    doc.content = doc.saved = decoded.text;
    doc.eol = decoded.text.includes('\r\n') ? '\r\n' : '\n';
    const reason = isProtectedPath(doc.path) ? 'Generated folder' : decoded.readOnlyReason;
    doc.readOnly = !!reason;
    doc.readOnlyReason = reason || '';
  } catch (e) {
    console.error(e);
    doc.kind = 'binary';
    doc.note = 'This file could not be read.';
  }
}

// Text in any encoding we can display. Saving only UTF-8 back: others open read-only
// so an edit can never rewrite the file in a different encoding.
function decodeText(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) return { text: new TextDecoder('utf-16le').decode(bytes), readOnlyReason: 'UTF-16' };
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) return { text: new TextDecoder('utf-16be').decode(bytes), readOnlyReason: 'UTF-16' };
  if (bytes.subarray(0, 8192).includes(0)) return null;
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { text: new TextDecoder('windows-1252').decode(bytes), readOnlyReason: 'Not UTF-8' };
  }
}

function isEditable(doc) {
  return !!doc && (doc.kind === 'markdown' || doc.kind === 'text');
}

// Edits not written yet.
function isDirty(doc) {
  return isEditable(doc) && !doc.readOnly && !WikiCore.sameText(doc.content, doc.saved);
}

function revealInTree(path) {
  document.querySelectorAll('.tree-item').forEach(el => el.classList.remove('selected'));
  const selectedEl = document.querySelector(`.tree-item[data-path="${CSS.escape(path)}"]`);
  if (selectedEl) selectedEl.classList.add('selected');
  return selectedEl;
}

async function selectFile(fullPath, { fromHistory = false } = {}) {
    if (!fileIndex.has(fullPath)) return;
    const token = ++openToken;

    // Already open with edits: show it again, never reload it over them
    if (currentFilePath === fullPath && isDirty(currentDoc)) {
      showMain('editor');
      return;
    }
    if (!await leaveCurrentDoc()) return;

    // A scan may replace the entries while the file loads
    let doc;
    do {
      doc = fileIndex.get(fullPath);
      if (!doc || token !== openToken) return;
      if (!doc.indexed) await loadFile(doc);
    } while (fileIndex.get(fullPath) !== doc);
    if (token !== openToken) return;

    if (!fromHistory && navHistory[navIndex] !== fullPath) {
      navHistory = navHistory.slice(0, navIndex + 1);
      navHistory.push(fullPath);
      navIndex = navHistory.length - 1;
    }

    currentDoc = doc;
    currentFilePath = doc.path;

    // Update UI highlights, expanding the folders that contain the file
    const selectedEl = revealInTree(fullPath);
    if (selectedEl) {
      let block = selectedEl.closest('.tree-children');
      while (block) {
        if (block.classList.contains('hidden')) toggleFolder(block.previousElementSibling);
        block = block.parentElement.closest('.tree-children');
      }
    }

    showMain('editor');
    document.getElementById('currentFileName').innerText = fullPath;
    document.getElementById('currentFileName').title = fullPath;
    updateHistoryButtons();

    const editable = isEditable(doc);
    document.getElementById('splitViewContainer').style.display = editable ? 'flex' : 'none';
    document.getElementById('fileViewer').style.display = editable ? 'none' : 'block';
    document.getElementById('viewModeGroup').style.display = editable ? 'flex' : 'none';
    document.getElementById('readOnlyBadge').classList.toggle('hidden', !doc.readOnly);
    document.getElementById('readOnlyReason').innerText = doc.readOnly ? `Read-only: ${doc.readOnlyReason}` : '';
    document.getElementById('fileTokenCount').innerText = editable ? `${estimateTokens(doc.content)} tkn` : formatBytes(doc.size || 0);

    renderViewer(editable ? null : doc);
    editor.setDoc(editable ? doc.content : '', { plain: doc.kind === 'text', readOnly: !!doc.readOnly });
    if (editable) renderPreview(doc.content);
    renderRightPanel();
    renderConflict();
    if (viewMode === 'reading') document.getElementById('previewPane').scrollTop = 0;
}

// Images, PDF and media come from an object URL; nothing here runs the file's own
// scripts (an SVG in <img> is inert, and HTML files open as text).
function renderViewer(doc) {
  const viewer = document.getElementById('fileViewer');
  if (viewerUrl) URL.revokeObjectURL(viewerUrl);
  viewerUrl = null;
  viewer.innerHTML = '';
  if (!doc) return;

  if (doc.file && FILE_KINDS[doc.kind]) viewerUrl = URL.createObjectURL(doc.file);
  if (doc.kind === 'image') {
    viewer.innerHTML = `<div class="viewer-center"><img src="${viewerUrl}" alt="${escapeHtml(doc.name)}"></div>`;
  } else if (doc.kind === 'pdf') {
    viewer.innerHTML = `<iframe class="viewer-frame" src="${viewerUrl}" title="${escapeHtml(doc.name)}"></iframe>`;
  } else if (doc.kind === 'video') {
    viewer.innerHTML = `<div class="viewer-center"><video src="${viewerUrl}" controls></video></div>`;
  } else if (doc.kind === 'audio') {
    viewer.innerHTML = `<div class="viewer-center"><audio src="${viewerUrl}" controls></audio></div>`;
  } else {
    viewer.innerHTML = `
      <div class="viewer-center"><div class="viewer-info">
        <i class="fa-solid fa-file text-5xl text-gray-700 mb-4"></i>
        <div class="text-gray-200 font-mono text-sm break-all">${escapeHtml(doc.name)}</div>
        <div class="text-xs mt-1">${formatBytes(doc.size || 0)}${doc.file && doc.file.type ? ` · ${escapeHtml(doc.file.type)}` : ''}</div>
        <div class="text-sm mt-3">${escapeHtml(doc.note || 'No preview available.')}</div>
      </div></div>`;
  }
}

function navigateHistory(step) {
  const next = navIndex + step;
  if (next < 0 || next >= navHistory.length) return;
  navIndex = next;
  selectFile(navHistory[navIndex], { fromHistory: true });
}

function updateHistoryButtons() {
  document.getElementById('backBtn').disabled = navIndex <= 0;
  document.getElementById('forwardBtn').disabled = navIndex >= navHistory.length - 1;
}

// Which main area is visible: 'editor', 'graph' or 'empty'.
function showMain(which) {
  document.getElementById('editorContainer').style.display = which === 'editor' ? 'flex' : 'none';
  document.getElementById('graphView').style.display = which === 'graph' ? 'block' : 'none';
  document.getElementById('emptyState').style.display = which === 'empty' ? 'flex' : 'none';
  document.getElementById('graphBtn').classList.toggle('active-btn', which === 'graph');
  const rightOpen = prefs.get('rightPanel', true) && which === 'editor' && !isAskOpen();
  document.getElementById('rightPanel').classList.toggle('hidden', !rightOpen);
  document.getElementById('rightPanel').classList.toggle('flex', rightOpen);
}

// --- 4. SAVE & DELETE ---

const saveStates = {
  saving: ['fa-spinner fa-spin', 'Saving...', 'text-blue-400'],
  autosaved: ['fa-check', 'Autosaved', 'text-green-500'],
  failed: ['fa-circle-exclamation', 'Save Failed', 'text-red-500'],
  conflict: ['fa-code-merge', 'Not saved', 'text-yellow-500'],
};

function showSaveState(state) {
  const el = document.getElementById('unsavedIndicator');
  el.classList.remove('text-yellow-500', 'text-green-500', 'text-red-500', 'text-blue-400');
  el.classList.toggle('hidden', !state);
  if (!state) return;
  const [icon, label, color] = saveStates[state];
  el.innerHTML = `<i class="fa-solid ${icon} text-[8px]"></i> ${label}`;
  el.classList.add(color);
}

function debounceAutosave() {
  clearTimeout(autosaveTimeout);
  autosaveTimeout = null;
  if (currentDoc && currentDoc.conflict) return showSaveState('conflict'); // Waiting for the user's choice
  showSaveState('saving');
  autosaveTimeout = setTimeout(() => {
    autosaveTimeout = null;
    saveCurrentDoc(true);
  }, 1500);
}

async function writeDoc(doc, text) {
  // The editor works with \n internally; keep the file's own line endings on disk
  const writable = await doc.handle.createWritable();
  await writable.write(doc.eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text);
  await writable.close();
  doc.saved = text;
  await noteWrite(doc.path, doc.handle);
}

// Writes the open file only if nobody else changed it since it was read.
// Returns 'saved', 'conflict', 'gone' or 'failed'.
function saveOpenDoc() {
  return enqueue(async () => {
    const doc = currentDoc; // Read inside the queue: a scan may have replaced the entry
    if (!isEditable(doc) || doc.readOnly) return 'saved';
    try {
      const text = doc.content;
      const disk = await readDisk(doc);
      const state = WikiCore.syncState(doc.saved, text, disk);
      if (state === 'gone' || state === 'conflict') return state;
      if (state === 'save') await writeDoc(doc, text);
      else if (state === 'same') doc.saved = text;
      else if (WikiCore.sameText(doc.content, text)) {
        // No edits of ours, but newer on disk
        doc.content = doc.saved = disk;
        showInEditor(disk);
      }
      doc.conflict = null;
      return 'saved';
    } catch (e) {
      console.error(e);
      return 'failed';
    }
  });
}

async function saveCurrentDoc(isAutosave = false) {
  if (!isEditable(currentDoc)) return 'saved';
  if (currentDoc.readOnly) {
    showToast(`This file is read-only (${currentDoc.readOnlyReason}).`);
    return 'saved';
  }
  clearTimeout(autosaveTimeout);
  autosaveTimeout = null;

  let result = await saveOpenDoc();
  if (result === 'gone') {
    // Maybe an agent moved the page: the scan finds it and keeps the edits
    await scanAndRenderDirectory();
    if (currentDoc && !currentDoc.conflict) result = await saveOpenDoc();
  }
  const doc = currentDoc;
  if (!doc) return result;

  if (result === 'saved') {
    if (doc.indexed) {
      scheduleIndexRebuild();
      refreshGraph();
    }
    if (!autosaveTimeout) {
      if (isAutosave) {
        showSaveState('autosaved');
        setTimeout(() => { if (!autosaveTimeout && !(currentDoc && isDirty(currentDoc))) showSaveState(null); }, 2000);
      } else {
        showToast('Saved to disk');
        showSaveState(null);
      }
    }
  } else if (result === 'failed') {
    showSaveState('failed');
    showToast('Error saving. Browser permissions might be needed.');
  } else {
    doc.conflict = result === 'gone' ? 'gone' : 'changed';
    renderConflict();
  }
  return result;
}

function renderConflict() {
  const conflict = currentDoc && currentDoc.conflict;
  document.getElementById('conflictBanner').classList.toggle('hidden', !conflict);
  if (!conflict) {
    if (!currentDoc || !isDirty(currentDoc)) showSaveState(null);
    return;
  }
  clearTimeout(autosaveTimeout);
  autosaveTimeout = null;
  const gone = conflict === 'gone';
  document.getElementById('conflictText').innerText = gone
    ? 'This file was deleted outside the app and you have unsaved edits.'
    : 'This file changed on disk (an agent, git or another editor) while you were editing it.';
  document.getElementById('conflictDiskBtn').innerText = gone ? 'Discard my edits' : 'Use disk version';
  showSaveState('conflict');
}

// Either choice keeps a copy of the other version.
async function resolveConflict(choice) {
  try {
    await enqueue(async () => {
      const doc = currentDoc;
      if (!doc || !doc.conflict) return;
      const disk = await readDisk(doc);
      if (choice === 'mine') {
        if (disk === null) {
          doc.handle = await getFileHandleByPath(doc.path, true);
        } else {
          await writeFile(backupPath(doc.path), await doc.handle.getFile()); // Byte by byte
        }
        await writeDoc(doc, doc.content);
      } else {
        await writeFile(backupPath(doc.path), doc.content);
        doc.content = doc.saved = disk === null ? '' : disk;
        if (disk !== null) showInEditor(disk);
      }
      doc.conflict = null;
      if (choice === 'disk' && disk === null) closeCurrentDoc();
    });
    scheduleIndexRebuild();
    await scanAndRenderDirectory();
    showToast('Done. The other version is in .wiki/backup/');
  } catch (e) {
    console.error(e);
    showToast('Error resolving the conflict. Nothing was discarded.');
  }
}

// Before opening something else: save, or set the edits aside if they cannot be saved.
// Returns false when they are only in memory, so the file must stay open.
async function leaveCurrentDoc() {
  clearTimeout(autosaveTimeout);
  autosaveTimeout = null;
  if (!currentDoc || !isDirty(currentDoc)) return true;
  if (await saveCurrentDoc(true) === 'saved') return true;
  if (!currentDoc || !isDirty(currentDoc)) return true;
  const { name } = currentDoc;
  try {
    await enqueue(async () => {
      const doc = currentDoc;
      await writeFile(backupPath(doc.path), doc.content);
      const disk = await readDisk(doc);
      doc.content = doc.saved = disk === null ? '' : disk;
      doc.conflict = null;
    });
    showToast(`${name} changed on disk: your version is in .wiki/backup/`);
    refreshGraph();
    return true;
  } catch (e) {
    console.error(e);
    showToast(`${name} could not be saved. Copy your text before leaving it.`);
    return false;
  }
}

window.addEventListener('beforeunload', (e) => {
  if (currentDoc && isDirty(currentDoc)) e.preventDefault();
});

async function deleteCurrentDoc() {
  if (!currentFilePath) return;
  if (isProtectedPath(currentFilePath)) return showToast('Files in generated folders cannot be deleted from here.');
  const backlinks = graph?.pages[currentPageId()]?.backlinks || [];
  const warning = backlinks.length ? `\n\n${backlinks.length} page(s) link here and will have broken links.` : '';
  if (!confirm(`Delete ${currentFilePath} from disk?${warning}`)) return;

  try {
    clearTimeout(autosaveTimeout);
    autosaveTimeout = null;
    await enqueue(async () => {
      const parent = await getParentHandle(currentFilePath);
      await parent.removeEntry(currentFilePath.split('/').pop());
      showToast(`Deleted ${currentFilePath}`);
      closeCurrentDoc();
    });
    scheduleIndexRebuild();
    await scanAndRenderDirectory();
  } catch (e) {
    console.error(e);
    showToast('Error deleting file.');
  }
}


// --- 5. READING VIEW ---

marked.setOptions({
  breaks: true,
  gfm: true
});

// Pages can carry HTML written by others or clipped from the web, and this app can write to
// the user's folder: nothing in a page may run code, restyle the app or pose as its UI.
const purify = DOMPurify(window);
purify.addHook('afterSanitizeAttributes', (node) => {
  if (node.hasAttribute('class')) {
    const allowed = [...node.classList].filter(c => /^(language-[\w+#.-]+|wikilink|broken)$/.test(c));
    if (allowed.length) node.setAttribute('class', allowed.join(' '));
    else node.removeAttribute('class');
  }
  if (node.nodeName === 'IMG') {
    // The browser would ask the web server for `../raw/x.png`: loadImages() reads it instead
    const src = node.getAttribute('src') || '';
    node.removeAttribute('data-file');
    node.removeAttribute('srcset');
    if (src && !isRemoteImage(src)) {
      node.removeAttribute('src');
      node.setAttribute('data-file', src);
    }
  }
  if (node.nodeName === 'INPUT') node.setAttribute('type', 'checkbox'); // Only task lists
  if (node.nodeName === 'A' && node.hasAttribute('href')) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

// --- Images ---

const isRemoteImage = (src) => /^(https?:|data:image\/|\/\/)/i.test(src);
const imageUrls = new Map(); // path -> { url, modified }: object URLs of images in the folder

// Loads an image of a page, from the folder or from the web.
async function showImage(img, src, alt, fromPath) {
  const spec = WikiCore.parseImageAlt(alt);
  img.alt = spec.alt;
  if (spec.width) img.width = spec.width;
  if (isRemoteImage(src)) { img.src = src; return; }

  const path = WikiCore.resolveFile(src, fromPath, fileIndex);
  const doc = path && WikiCore.IMAGE_RE.test(path) && fileIndex.get(path);
  if (!doc) return imageMissing(img, src);
  const known = imageUrls.get(path);
  if (known) img.src = known.url; // At once, so the page does not jump on every keystroke
  try {
    const file = await doc.handle.getFile();
    let entry = imageUrls.get(path);
    if (!entry || entry.modified !== file.lastModified) {
      if (entry) URL.revokeObjectURL(entry.url);
      entry = { url: URL.createObjectURL(file), modified: file.lastModified };
      imageUrls.set(path, entry);
    }
    if (img.getAttribute('src') !== entry.url) img.src = entry.url;
  } catch (e) {
    imageMissing(img, src);
  }
}

function imageMissing(img, src) {
  const el = document.createElement('span');
  el.className = 'image-missing';
  el.textContent = `Image not found: ${src}`;
  if (img.parentNode) img.replaceWith(el);
}

// sanitizeHtml() leaves images of the folder without `src`; this fills them in.
function loadImages(container, fromPath) {
  container.querySelectorAll('img[data-file]').forEach(img => showImage(img, img.dataset.file, img.alt, fromPath));
}

function sanitizeHtml(html, { images = true } = {}) {
  return purify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'button', 'select', 'textarea', 'dialog', ...(images ? [] : ['img', 'picture', 'video', 'audio', 'source'])],
    FORBID_ATTR: ['style', 'popover', 'popovertarget'],
    SANITIZE_NAMED_PROPS: true,
  });
}

// Replace [[target|alias]] with clickable links, leaving code blocks untouched.
function renderWikiLinks(html) {
  return html.split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>)/).map((part, i) => {
    if (i % 2 === 1) return part;
    return part.replace(/(!?)\[\[([^\[\]]+?)\]\]/g, (match, embed, inner) => {
      if (embed && WikiCore.isFileEmbed(inner)) {
        const [target, ...alias] = inner.split('|');
        const src = target.split('#')[0].trim();
        if (!WikiCore.IMAGE_RE.test(src)) return match;
        return `<img src="${src.replace(/"/g, '&quot;')}" alt="${alias.join('|').trim().replace(/"/g, '&quot;')}">`;
      }
      const link = WikiCore.parseLink(inner);
      const exists = !!findDoc(link.target);
      const label = link.alias || (link.heading ? `${link.target} › ${link.heading}` : link.target);
      return `<a class="wikilink ${exists ? '' : 'broken'}" data-target="${escapeHtml(link.target)}">${label}</a>`;
    });
  }).join('');
}

// Frontmatter as an Obsidian-style "Properties" table (used by both views).
function renderProperties(data) {
  const rows = Object.entries(data).map(([key, value]) => {
    let html;
    const list = Array.isArray(value) ? value : (value ? [value] : []);
    if (key === 'tags') {
      html = list.map(t => `<span class="tag" data-tag="${escapeHtml(t)}">#${escapeHtml(t)}</span>`).join(' ');
    } else if (key === 'sources' || key === 'related') {
      html = list.map(s => {
        const exists = !!findDoc(s);
        return `<a class="wikilink ${exists ? '' : 'broken'}" data-target="${escapeHtml(s.toLowerCase())}">${escapeHtml(s)}</a>`;
      }).join(' ');
    } else if (key === 'url' && list[0] && WikiCore.isSafeUrl(list[0])) {
      html = `<a class="prop-url" href="${escapeHtml(list[0])}" target="_blank" rel="noopener">${escapeHtml(list[0])}</a>`;
    } else {
      html = escapeHtml(list.join(', '));
    }
    return `<div class="prop-row"><span class="prop-key">${escapeHtml(key)}</span><span class="prop-val">${html || '<span class="prop-empty">empty</span>'}</span></div>`;
  });
  return `<div class="prop-title"><i class="fa-solid fa-sliders"></i> Properties</div>${rows.join('')}`;
}

// Each top-level block is tagged with its first source line (data-line) so the
// reading view and the editor can scroll in sync.
function renderMarkdown(markdown) {
  const { data, body, hasFrontmatter } = WikiCore.parseFrontmatter(markdown);
  let html = hasFrontmatter ? `<div class="properties" data-line="1">${renderProperties(data)}</div>` : '';
  let line = markdown.slice(0, markdown.length - body.length).split('\n').length;
  for (const token of marked.lexer(body)) {
    if (token.type !== 'space') {
      html += `<div class="md-block" data-line="${line}">${sanitizeHtml(renderWikiLinks(marked.parser([token])))}</div>`;
    }
    line += (token.raw.match(/\n/g) || []).length;
  }
  return html;
}

// Reading view of code and other text files. A single anchor is enough for scroll
// sync: lines have the same height, so the position is proportional.
function renderPlainText(text, name) {
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  const language = text.length <= MAX_HIGHLIGHT_CHARS && hljs.getLanguage(ext) ? ext : null;
  const code = language ? hljs.highlight(text, { language }).value : escapeHtml(text);
  return `<div class="md-block" data-line="1"><pre><code class="hljs">${code}</code></pre></div>`;
}

function renderPreview(markdown) {
  if (viewMode === 'live') return;
  const output = document.getElementById('previewOutput');
  if (currentDoc && currentDoc.kind === 'text') {
    output.innerHTML = renderPlainText(markdown, currentDoc.name);
    return;
  }
  output.innerHTML = renderMarkdown(markdown);
  loadImages(output, currentDoc ? currentDoc.path : '');
  output.querySelectorAll('pre code').forEach(el => hljs.highlightElement(el));
  output.querySelectorAll('input[type=checkbox]').forEach(el => { el.disabled = true; });
}

// --- Scroll sync between editor and reading view ---

const previewPane = document.getElementById('previewPane');
let scrollLeader = null; // pane the user is scrolling; the other one follows
let scrollLeaderUntil = 0;
let scrollFrame = null;

// Block anchors of the reading view: [{ line, top }] in scroll coordinates.
function previewAnchors() {
  const paneTop = previewPane.getBoundingClientRect().top - previewPane.scrollTop;
  return [...document.querySelectorAll('#previewOutput [data-line]')].map(el => ({
    line: Number(el.dataset.line),
    top: el.getBoundingClientRect().top - paneTop,
  }));
}

function previewTopLine() {
  const anchors = previewAnchors();
  if (!anchors.length) return 1;
  const y = previewPane.scrollTop;
  let i = anchors.findIndex(a => a.top > y) - 1;
  if (i === -2) i = anchors.length - 1; // past the last anchor
  if (i < 0) return 1;
  const a = anchors[i];
  const b = anchors[i + 1] || { line: editor.view.state.doc.lines + 1, top: previewPane.scrollHeight };
  return a.line + (b.top > a.top ? (y - a.top) / (b.top - a.top) : 0) * (b.line - a.line);
}

function previewScrollToLine(line) {
  const anchors = previewAnchors();
  if (!anchors.length) return;
  let i = anchors.findIndex(a => a.line > line) - 1;
  if (i === -2) i = anchors.length - 1;
  if (i < 0) { previewPane.scrollTop = 0; return; }
  const a = anchors[i];
  const b = anchors[i + 1] || { line: editor.view.state.doc.lines + 1, top: previewPane.scrollHeight };
  previewPane.scrollTop = a.top + (b.line > a.line ? (line - a.line) / (b.line - a.line) : 0) * (b.top - a.top);
}

// Whichever pane the user scrolls leads for a moment; programmatic scrolls of the
// follower fire their own scroll events, which are ignored while the lock holds.
function syncScroll(source) {
  if (viewMode !== 'split' || !currentFilePath) return;
  const now = performance.now();
  if (scrollLeader && scrollLeader !== source && now < scrollLeaderUntil) return;
  scrollLeader = source;
  scrollLeaderUntil = now + 120;
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = null;
    if (scrollLeader === 'editor') previewScrollToLine(editor.topLine());
    else editor.scrollToLine(previewTopLine());
    scrollLeaderUntil = performance.now() + 120;
  });
}

previewPane.addEventListener('scroll', () => syncScroll('preview'), { passive: true });

// Clicks on links and tags anywhere in the reading view or right panel.
function handleLinkClick(e) {
  const tag = e.target.closest('[data-tag]');
  if (tag) { e.preventDefault(); return searchFor(`tag:${tag.dataset.tag}`); }
  const link = e.target.closest('[data-target]');
  if (link) { e.preventDefault(); hideHoverCard(); tryNavigate(link.dataset.target); }
}
document.getElementById('previewPane').addEventListener('click', handleLinkClick);
document.getElementById('rightPanel').addEventListener('click', handleLinkClick);
document.getElementById('hoverCard').addEventListener('click', handleLinkClick);


// --- 6. RIGHT PANEL (links, outline, local graph) ---

let rightTab = prefs.get('rightTab', 'links');

document.querySelectorAll('.right-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    rightTab = btn.dataset.tab;
    prefs.set('rightTab', rightTab);
    renderRightPanel();
  });
});

function toggleRightPanel() {
  prefs.set('rightPanel', !prefs.get('rightPanel', true));
  showMain(currentFilePath ? 'editor' : 'empty');
  renderRightPanel();
}

function renderRightPanel() {
  const panel = document.getElementById('rightPanel');
  document.querySelectorAll('.right-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === rightTab));
  document.getElementById('rightTabLinks').classList.toggle('hidden', rightTab !== 'links');
  document.getElementById('rightTabOutline').classList.toggle('hidden', rightTab !== 'outline');
  document.getElementById('rightTabGraph').classList.toggle('hidden', rightTab !== 'graph');
  if (panel.classList.contains('hidden') || !currentFilePath || !graph) return;

  if (rightTab === 'links') renderLinksTab();
  if (rightTab === 'outline') renderOutlineTab();
  if (rightTab === 'graph') renderLocalGraph();
}

function pageListHtml(ids, cls = '') {
  if (!ids.length) return '<li class="text-gray-600 text-xs">None</li>';
  return ids.map(id => {
    const p = graph.pages[id];
    const summary = p ? WikiCore.summaryOf(p) : 'Missing page: click to create it';
    return `<li class="panel-item"><a class="wikilink ${cls}" data-target="${escapeHtml(id)}">${escapeHtml(p ? p.title : id)}</a>
      <div class="text-gray-500 text-xs">${escapeHtml(summary)}</div></li>`;
  }).join('');
}

function renderLinksTab() {
  const box = document.getElementById('rightTabLinks');
  const page = graph.pages[currentPageId()];
  if (!page) {
    box.innerHTML = '<p class="text-xs text-gray-500">This file is not part of the link graph.</p>';
    return;
  }
  const mentions = unlinkedMentions(page);
  const pageIssues = lintIssues.filter(i => i.id === page.id && i.code !== 'broken-link');

  box.innerHTML = `
    <button onclick="copyPageContext()" class="w-full mb-4 bg-gray-700 hover:bg-gray-600 rounded py-1.5 text-xs text-gray-200"
      title="Copy this page plus the summaries of its neighbours, ready for an LLM">
      <i class="fa-solid fa-copy mr-1"></i> Copy page context for LLM</button>
    ${pageIssues.length ? `<div class="mb-4 text-xs text-yellow-400 space-y-1">
      ${pageIssues.map(i => `<div><i class="fa-solid fa-triangle-exclamation mr-1"></i>${escapeHtml(i.message)}</div>`).join('')}</div>` : ''}
    <h4 class="panel-heading">Backlinks (${page.backlinks.length})</h4>
    <ul class="space-y-2 mb-5">${pageListHtml(page.backlinks)}</ul>
    <h4 class="panel-heading">Outgoing links (${page.links.length + page.broken.length})</h4>
    <ul class="space-y-2 mb-5">${pageListHtml(page.links)}${page.broken.length ? pageListHtml(page.broken, 'broken') : ''}</ul>
    <h4 class="panel-heading" title="Pages that mention this page's title without linking to it">Unlinked mentions (${mentions.length})</h4>
    <ul class="space-y-2">${mentions.length ? mentions.map(m => `
      <li class="panel-item">
        <div class="flex items-center justify-between gap-2">
          <a class="wikilink" data-target="${escapeHtml(m.id)}">${escapeHtml(graph.pages[m.id].title)}</a>
          <button data-mention="${escapeHtml(m.id)}" class="text-[11px] text-blue-400 hover:text-blue-300 flex-shrink-0">Link</button>
        </div>
        <div class="text-gray-500 text-xs">…${escapeHtml(m.snippet)}…</div>
      </li>`).join('') : '<li class="text-gray-600 text-xs">None</li>'}</ul>
  `;
}

document.getElementById('rightTabLinks').addEventListener('click', (e) => {
  const button = e.target.closest('[data-mention]');
  if (button) linkMention(button.dataset.mention);
});

// Pages whose text mentions this page's title but do not link to it yet.
function mentionRegex(title) {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}\\[|])${escaped}(?![\\p{L}\\p{N}\\]|])`, 'iu');
}

function findMention(content, title) {
  const re = mentionRegex(title);
  const start = WikiEditor.frontmatterEnd(content);
  const body = content.slice(start);
  const linkRanges = [...body.matchAll(/\[\[[^\]]*\]\]|```[\s\S]*?```|`[^`\n]*`|^#.*$/gm)].map(m => [m.index, m.index + m[0].length]);
  let offset = 0;
  while (offset < body.length) {
    const m = re.exec(body.slice(offset));
    if (!m) return null;
    const from = offset + m.index, to = from + m[0].length;
    if (!linkRanges.some(([a, b]) => from < b && to > a)) return { from: start + from, to: start + to, text: m[0] };
    offset = to;
  }
  return null;
}

// Names a page goes by: its title and aliases (short ones are too ambiguous).
function mentionNames(page) {
  return [page.title, ...page.aliases].filter(n => n.length >= 4);
}

function findAnyMention(content, page) {
  for (const name of mentionNames(page)) {
    const hit = findMention(content, name);
    if (hit) return hit;
  }
  return null;
}

function unlinkedMentions(page) {
  const out = [];
  for (const other of Object.values(graph.pages)) {
    if (other.id === page.id || other.links.includes(page.id)) continue;
    const doc = findDoc(other.id);
    const hit = doc && findAnyMention(doc.content, page);
    if (hit) {
      const s = doc.content.slice(Math.max(0, hit.from - 40), hit.to + 40).replace(/\s+/g, ' ');
      out.push({ id: other.id, snippet: s });
    }
  }
  return out.slice(0, 20);
}

async function linkMention(otherId) {
  const page = graph.pages[currentPageId()];
  if (!page) return;
  try {
    const linked = await enqueue(async () => {
      const doc = findDoc(otherId);
      if (!doc || doc.readOnly) return false;
      const text = await readDisk(doc); // It may be newer than our copy
      const hit = text !== null && findAnyMention(text, page);
      if (!hit) return false;
      const link = hit.text.toLowerCase() === page.id ? `[[${page.id}]]` : `[[${page.id}|${hit.text}]]`;
      doc.content = text.slice(0, hit.from) + link + text.slice(hit.to);
      await writeDoc(doc, doc.content);
      return true;
    });
    if (!linked) {
      await refreshFromDisk();
      return showToast(`${otherId} changed and no longer mentions this page`);
    }
    showToast(`Linked from ${otherId}`);
    refreshGraph();
    scheduleIndexRebuild();
  } catch (e) {
    console.error(e);
    showToast('Error writing file.');
  }
}

function renderOutlineTab() {
  const box = document.getElementById('rightTabOutline');
  if (!currentDoc || currentDoc.kind !== 'markdown') {
    box.innerHTML = '<p class="text-xs text-gray-500">Outline is available for markdown files.</p>';
    return;
  }
  const text = editor.getDoc();
  const headings = [];
  let inFence = false;
  let pos = 0;
  for (const line of text.split('\n')) {
    if (/^```/.test(line)) inFence = !inFence;
    const m = !inFence && /^(#{1,6})\s+(.+)$/.exec(line);
    if (m && pos >= WikiEditor.frontmatterEnd(text)) headings.push({ level: m[1].length, text: m[2], pos });
    pos += line.length + 1;
  }
  box.innerHTML = headings.length
    ? headings.map((h, i) => `<div class="outline-item" style="padding-left:${(h.level - 1) * 12}px" data-index="${i}" data-pos="${h.pos}">${escapeHtml(h.text)}</div>`).join('')
    : '<p class="text-xs text-gray-500">No headings.</p>';
}

document.getElementById('rightTabOutline').addEventListener('click', (e) => {
  const item = e.target.closest('[data-pos]');
  if (!item) return;
  if (viewMode === 'reading') {
    const el = document.querySelectorAll('#previewOutput h1, #previewOutput h2, #previewOutput h3, #previewOutput h4, #previewOutput h5, #previewOutput h6')[Number(item.dataset.index)];
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else {
    editor.scrollToPos(Number(item.dataset.pos));
  }
});

function copyPageContext() {
  const page = graph.pages[currentPageId()];
  if (!page) return;
  const neighbours = [...new Set([...page.links, ...page.backlinks])];
  const text = [
    `# Wiki context: [[${page.id}]] ${page.title}`,
    '',
    'A page from a curated wiki and the summaries of the pages connected to it. Cite pages as [[id]].',
    '',
    '---',
    '',
    findDoc(page.id).content.trim(),
    '',
    '---',
    '',
    '## Connected pages (summaries only, ask for the full text if needed)',
    ...neighbours.map(id => `- [[${id}]] — ${WikiCore.summaryOf(graph.pages[id])}`),
    '',
  ].join('\n');
  copyToClipboard(text, `Copied ~${estimateTokens(text)} tokens of context`);
}


// --- 7. HOVER PREVIEW ---

let hoverTimer = null;
let hoverHideTimer = null;
let hoverTarget = null;
const hoverCard = document.getElementById('hoverCard');

document.addEventListener('mouseover', (e) => {
  const el = e.target.closest('[data-target]');
  if (!el || hoverCard.contains(el)) {
    if (hoverCard.contains(e.target)) clearTimeout(hoverHideTimer);
    return;
  }
  if (el === hoverTarget) return;
  hoverTarget = el;
  clearTimeout(hoverTimer);
  clearTimeout(hoverHideTimer);
  hoverTimer = setTimeout(() => showHoverCard(el), 450);
});

document.addEventListener('mouseout', (e) => {
  const el = e.target.closest('[data-target]');
  if (!el && !hoverCard.contains(e.target)) return;
  if (e.relatedTarget && (hoverCard.contains(e.relatedTarget) || (el && el.contains(e.relatedTarget)))) return;
  clearTimeout(hoverTimer);
  hoverTarget = null;
  hoverHideTimer = setTimeout(hideHoverCard, 250);
});

function showHoverCard(el) {
  if (!el.isConnected) return;
  const target = el.dataset.target;
  const doc = findDoc(target);
  const page = graph && graph.pages[target];
  if (!doc) {
    hoverCard.innerHTML = `<div class="text-gray-400"><i class="fa-solid fa-link-slash text-red-400 mr-1"></i> <b>${escapeHtml(target)}</b> does not exist yet. Click the link to create it.</div>`;
  } else {
    const body = WikiCore.parseFrontmatter(doc.content).body;
    const excerpt = body.length > 1200 ? body.slice(0, 1200) + '\n\n…' : body;
    const dec = getFileDecorations(doc.name);
    hoverCard.innerHTML = `
      <div class="flex items-center gap-2 mb-1 text-xs text-gray-500 font-mono">
        <i class="fa-solid ${dec.icon} ${dec.color}"></i> ${escapeHtml(doc.id)}${page ? ` · ${page.backlinks.length} backlinks · ${page.tokens} tkn` : ''}
      </div>
      ${page && WikiCore.summaryOf(page) ? `<div class="text-blue-200 text-xs mb-2 italic">${escapeHtml(WikiCore.summaryOf(page))}</div>` : ''}
      <div class="prose hover-prose">${sanitizeHtml(renderWikiLinks(marked.parse(excerpt)))}</div>`;
    loadImages(hoverCard, doc.path);
  }
  const r = el.getBoundingClientRect();
  hoverCard.classList.remove('hidden');
  const cardH = hoverCard.offsetHeight, cardW = hoverCard.offsetWidth;
  const top = r.bottom + 8 + cardH > window.innerHeight ? Math.max(8, r.top - cardH - 8) : r.bottom + 8;
  hoverCard.style.top = `${top}px`;
  hoverCard.style.left = `${Math.min(Math.max(8, r.left), window.innerWidth - cardW - 8)}px`;
}

function hideHoverCard() {
  clearTimeout(hoverTimer);
  hoverCard.classList.add('hidden');
}

hoverCard.addEventListener('mouseleave', () => { hoverHideTimer = setTimeout(hideHoverCard, 200); });


// --- 8. SEARCH ---

const searchInput = document.getElementById('searchInput');

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimeout);
  searchTimeout = setTimeout(runSearch, 120);
});

searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    searchInput.value = '';
    runSearch();
  }
});

function searchFor(query) {
  searchInput.value = query;
  runSearch();
  searchInput.focus();
}

function runSearch() {
  const query = searchInput.value.trim();
  const results = document.getElementById('searchResults');
  const tree = document.getElementById('fileList');

  if (!query || !searchIndex) {
    results.classList.add('hidden');
    tree.classList.remove('hidden');
    return;
  }
  tree.classList.add('hidden');
  results.classList.remove('hidden');

  const hits = WikiCore.search(searchIndex, query, { k: 30 });
  results.innerHTML = `
    <div class="flex items-center justify-between px-1 pb-2 mb-1 border-b border-gray-700">
      <span class="text-[11px] text-gray-500">${hits.length} result${hits.length === 1 ? '' : 's'}</span>
      ${hits.length ? `<button onclick="copySearchContext()" class="text-[11px] text-blue-400 hover:text-blue-300" title="Copy the top pages as a token-budgeted prompt for any LLM">
        <i class="fa-solid fa-copy mr-1"></i>Copy LLM context</button>` : ''}
    </div>
    ${hits.map(h => {
      const dec = getFileDecorations(h.id + '.md');
      return `
        <div class="search-hit" data-path="${escapeHtml(h.path)}">
          <div class="flex items-center gap-2">
            <i class="fa-solid ${dec.icon} ${dec.color} text-xs w-4"></i>
            <span class="truncate text-gray-200 text-sm">${escapeHtml(h.title)}</span>
          </div>
          <div class="text-[11px] text-gray-500 mt-0.5 line-clamp-2">${escapeHtml(h.summary || h.snippet)}</div>
          <div class="text-[10px] text-gray-600 font-mono mt-0.5">${escapeHtml(h.id)} · ${h.tokens} tkn</div>
        </div>`;
    }).join('') || '<div class="text-xs text-gray-500 p-2">No pages match. Try other words.</div>'}
  `;
}

document.getElementById('searchResults').addEventListener('click', (e) => {
  const hit = e.target.closest('[data-path]');
  if (hit) selectFile(hit.dataset.path);
});

async function copySearchContext() {
  const query = searchInput.value.trim();
  if (!query) return;
  const pack = WikiCore.contextPack(searchIndex, query, { budget: 6000 });
  await copyToClipboard(pack, `Copied ~${estimateTokens(pack)} tokens of context`);
}

async function copyToClipboard(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(message);
  } catch (e) {
    console.error(e);
    showToast('Could not access the clipboard.');
  }
}


// --- 9. GRAPH VIEW ---

const hiddenTypes = new Set(prefs.get('graphHiddenTypes', []));

function isGraphVisible() {
  return document.getElementById('graphView').style.display !== 'none';
}

function toggleGraphView(show = !isGraphVisible()) {
  if (!graph) return;
  if (!show) {
    showMain(currentFilePath ? 'editor' : 'empty');
    return;
  }
  showMain('graph');
  if (!graphView) {
    graphView = new GraphView(document.getElementById('graphCanvasHost'), {
      onOpen: (id, node) => node.missing ? tryNavigate(id) : openPage(id),
    });
    renderGraphTypeToggles();
  }
  updateGraphView();
}

function openPage(id) {
  const doc = findDoc(id);
  if (doc) selectFile(doc.path);
}

// Nodes and links for the whole wiki (or the neighbourhood of `focus`).
function buildGraphData({ focus = null, depth = 2, filter = '', showMissing = false, showOrphans = true, types = null } = {}) {
  const pages = graph.pages;
  let ids = Object.keys(pages);

  if (focus && pages[focus]) {
    const seen = new Set([focus]);
    let frontier = [focus];
    for (let d = 0; d < depth; d++) {
      const next = [];
      for (const id of frontier) {
        for (const n of [...pages[id].links, ...pages[id].backlinks]) {
          if (!seen.has(n)) { seen.add(n); next.push(n); }
        }
      }
      frontier = next;
    }
    ids = [...seen];
  }

  if (filter.trim()) {
    const matches = new Set(WikiCore.search(searchIndex, filter, { k: 10000 }).map(r => r.id));
    ids = ids.filter(id => matches.has(id));
  }
  if (types) ids = ids.filter(id => !types.has(pages[id].type || 'other'));
  if (!showOrphans) ids = ids.filter(id => pages[id].links.length || pages[id].backlinks.length);

  const included = new Set(ids);
  const nodes = ids.map(id => ({ id, title: pages[id].title, type: pages[id].type || 'other' }));
  const links = [];
  for (const id of ids) {
    for (const t of pages[id].links) if (included.has(t)) links.push({ source: id, target: t });
    if (showMissing || focus === id) {
      for (const t of pages[id].broken) {
        if (!included.has(t)) { included.add(t); nodes.push({ id: t, title: t, type: 'other', missing: true }); }
        links.push({ source: id, target: t });
      }
    }
  }
  return { nodes, links };
}

function updateGraphView() {
  if (!graphView) return;
  const data = buildGraphData({
    filter: document.getElementById('graphFilter').value,
    showMissing: document.getElementById('graphShowMissing').checked,
    showOrphans: document.getElementById('graphShowOrphans').checked,
    types: hiddenTypes,
  });
  graphView.setData(data, currentPageId());
  document.getElementById('graphStats').innerText = `${data.nodes.length} nodes · ${data.links.length} links`;
}

function renderGraphTypeToggles() {
  const box = document.getElementById('graphTypes');
  const types = [...Object.keys(WikiCore.TYPES), 'other'];
  box.innerHTML = types.map(t => `
    <button class="type-toggle ${hiddenTypes.has(t) ? 'off' : ''}" data-type="${t}" title="Show/hide ${t}">
      <span class="dot" style="background:${GraphView.TYPE_COLORS[t]}"></span>${t}</button>`).join('');
}

document.getElementById('graphTypes').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-type]');
  if (!btn) return;
  const t = btn.dataset.type;
  hiddenTypes.has(t) ? hiddenTypes.delete(t) : hiddenTypes.add(t);
  prefs.set('graphHiddenTypes', [...hiddenTypes]);
  renderGraphTypeToggles();
  updateGraphView();
});
['graphShowMissing', 'graphShowOrphans'].forEach(id => document.getElementById(id).addEventListener('change', updateGraphView));
document.getElementById('graphFilter').addEventListener('input', () => {
  clearTimeout(searchTimeout);
  searchTimeout = setTimeout(updateGraphView, 200);
});

function renderLocalGraph() {
  if (!localGraph) {
    localGraph = new GraphView(document.getElementById('localGraphHost'), {
      compact: true,
      onOpen: (id, node) => node.missing ? tryNavigate(id) : openPage(id),
    });
  }
  const focus = currentPageId();
  if (!graph.pages[focus]) { localGraph.setData({ nodes: [], links: [] }); return; }
  const depth = Number(document.getElementById('localGraphDepth').value);
  localGraph.setData(buildGraphData({ focus, depth }), focus);
}
document.getElementById('localGraphDepth').addEventListener('change', renderRightPanel);


// --- 10. QUICK SWITCHER & COMMAND PALETTE ---

let picker = null; // { items(query), onEmpty }
let pickerItems = [];
let pickerIndex = 0;
const pickerModal = document.getElementById('pickerModal');
const pickerInput = document.getElementById('pickerInput');

function openPicker(config) {
  picker = config;
  pickerInput.value = '';
  pickerInput.placeholder = config.placeholder;
  pickerModal.classList.remove('hidden');
  renderPicker();
  pickerInput.focus();
}

function closePicker() {
  picker = null;
  pickerModal.classList.add('hidden');
}

function renderPicker() {
  pickerItems = picker.items(pickerInput.value.trim());
  pickerIndex = Math.min(pickerIndex, Math.max(0, pickerItems.length - 1));
  document.getElementById('pickerList').innerHTML = pickerItems.map((it, i) => `
    <div class="picker-item ${i === pickerIndex ? 'active' : ''}" data-index="${i}">
      <i class="fa-solid ${it.icon || 'fa-file-lines'} ${it.color || 'text-gray-400'} w-4"></i>
      <div class="flex-1 min-w-0">
        <div class="truncate">${escapeHtml(it.label)}</div>
        ${it.detail ? `<div class="truncate text-[11px] ${i === pickerIndex ? 'text-blue-100' : 'text-gray-500'}">${escapeHtml(it.detail)}</div>` : ''}
      </div>
      ${it.hint ? `<kbd class="kbd">${escapeHtml(it.hint)}</kbd>` : ''}
    </div>`).join('') || '<div class="px-4 py-3 text-sm text-gray-500">No matches</div>';
  const active = document.querySelector('.picker-item.active');
  if (active) active.scrollIntoView({ block: 'nearest' });
}

pickerInput.addEventListener('input', () => { pickerIndex = 0; renderPicker(); });
pickerInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); pickerIndex = (pickerIndex + 1) % Math.max(1, pickerItems.length); renderPicker(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); pickerIndex = (pickerIndex - 1 + pickerItems.length) % Math.max(1, pickerItems.length); renderPicker(); }
  else if (e.key === 'Enter') { e.preventDefault(); runPickerItem(pickerItems[pickerIndex]); }
  else if (e.key === 'Escape') { e.preventDefault(); closePicker(); }
});
document.getElementById('pickerList').addEventListener('mousedown', (e) => {
  const item = e.target.closest('[data-index]');
  if (item) { e.preventDefault(); runPickerItem(pickerItems[Number(item.dataset.index)]); }
});
pickerModal.addEventListener('mousedown', (e) => { if (e.target === pickerModal) closePicker(); });

function runPickerItem(item) {
  if (!item) return;
  closePicker();
  item.run();
}

function openQuickSwitcher() {
  if (!directoryHandle) return;
  openPicker({
    placeholder: 'Find or create a page…',
    items(query) {
      const q = query.toLowerCase();
      let docs;
      if (!q) {
        const recent = [...navHistory].reverse().filter((p, i, a) => a.indexOf(p) === i);
        const rest = documents.filter(d => !recent.includes(d.path)).sort((a, b) => a.id.localeCompare(b.id));
        docs = [...recent.map(p => fileIndex.get(p)).filter(Boolean), ...rest];
      } else {
        const direct = completeLinks(query).map(c => findDoc(c.id));
        const meta = [...fileIndex.values()].filter(d => !(d.indexed && graph.pages[d.id.toLowerCase()]) && d.path.toLowerCase().includes(q));
        const ranked = WikiCore.search(searchIndex, query, { k: 15 }).map(r => findDoc(r.id));
        docs = [...new Set([...direct, ...meta, ...ranked].filter(Boolean))];
      }
      const items = docs.slice(0, 30).map(d => {
        const page = d.indexed ? graph.pages[d.id.toLowerCase()] : null;
        const dec = getFileDecorations(d.name);
        return {
          label: page ? page.title : d.id,
          detail: page ? `${d.id} — ${WikiCore.summaryOf(page)}` : d.path,
          icon: dec.icon, color: dec.color,
          run: () => selectFile(d.path),
        };
      });
      const exact = docs.some(d => d.indexed && (d.id.toLowerCase() === q || (graph.pages[d.id.toLowerCase()] || {}).title?.toLowerCase() === q));
      if (q && !exact) {
        const type = WikiCore.typeFromId(q) || 'concept';
        const title = WikiCore.typeFromId(q) ? query.replace(/^[a-z]{3}-/i, '').replace(/-/g, ' ') : query;
        items.push({ label: `Create "${title}"`, detail: `New ${type} page`, icon: 'fa-plus', color: 'text-green-400', run: () => openNewFileModal(title, type) });
      }
      return items;
    },
  });
}

const commands = [
  { label: 'Open page (quick switcher)', hint: '⌘O', icon: 'fa-magnifying-glass', run: () => openQuickSwitcher() },
  { label: 'New source in raw/', hint: '⌘⌥N', icon: 'fa-pen-to-square', run: () => openSourceModal() },
  { label: 'Change wiki…', hint: '⌘⌥W', icon: 'fa-folder-tree', run: () => openWikis() },
  { label: 'New page', icon: 'fa-plus', run: () => openNewFileModal() },
  { label: 'Open graph view', hint: '⌘G', icon: 'fa-diagram-project', run: () => toggleGraphView(true) },
  { label: 'Toggle reading / editing', hint: '⌘E', icon: 'fa-book-open', run: () => toggleReading() },
  { label: 'Toggle right panel', icon: 'fa-table-columns', run: () => toggleRightPanel() },
  { label: 'Toggle line numbers', icon: 'fa-list-ol', run: () => toggleLineNumbers() },
  { label: 'Show backlinks', icon: 'fa-link', run: () => showRightTab('links') },
  { label: 'Show outline', icon: 'fa-list', run: () => showRightTab('outline') },
  { label: 'Show local graph', icon: 'fa-diagram-project', run: () => showRightTab('graph') },
  { label: 'Navigate back', hint: '⌘⌥←', icon: 'fa-arrow-left', run: () => navigateHistory(-1) },
  { label: 'Navigate forward', hint: '⌘⌥→', icon: 'fa-arrow-right', run: () => navigateHistory(1) },
  { label: 'Search in all pages', hint: '⌘⇧F', icon: 'fa-magnifying-glass', run: () => searchFor(searchInput.value) },
  { label: 'Copy page context for LLM', icon: 'fa-copy', run: () => currentFilePath && copyPageContext() },
  { label: 'Open index (home)', icon: 'fa-house', run: () => openPage('index') },
  { label: 'Open way of working', icon: 'fa-route', run: () => openPage('gde-way-of-working') },
  { label: 'Open log', icon: 'fa-clock-rotate-left', run: () => openPage('log') },
  { label: 'Rebuild index', icon: 'fa-rotate', run: () => rebuildIndex() },
  { label: 'Ask the wiki', icon: 'fa-comments', run: () => openAi('ask') },
  { label: 'Change the wiki with AI', icon: 'fa-wand-magic-sparkles', run: () => openAi('change') },
  { label: 'Sources to ingest', icon: 'fa-inbox', run: () => openInbox() },
  { label: 'Add source files to raw/…', icon: 'fa-file-import', run: () => document.getElementById('sourceInput').click() },
  { label: 'Lint wiki', icon: 'fa-stethoscope', run: () => openLintModal() },
  { label: 'Init wiki in this folder', icon: 'fa-wand-magic-sparkles', run: () => initWiki() },
  { label: 'Organize pages into folders', icon: 'fa-folder-tree', run: () => organizePages() },
  { label: 'Update wiki to the latest layout (AGENTS.md, CLAUDE.md, folders)', icon: 'fa-file-arrow-up', run: () => updateSchema() },
  { label: 'Stop server', icon: 'fa-power-off', run: () => (bridge ? stopServer() : showToast('The server is not running.')) },
  { label: 'Save', hint: '⌘S', icon: 'fa-save', run: () => saveCurrentDoc() },
  { label: 'Delete current page', icon: 'fa-trash', run: () => deleteCurrentDoc() },
  { label: 'Open folder…', icon: 'fa-folder-open', run: () => openFolder() },
];

function openCommandPalette() {
  openPicker({
    placeholder: 'Type a command…',
    items(query) {
      const q = query.toLowerCase();
      return commands.filter(c => q.split(/\s+/).every(w => c.label.toLowerCase().includes(w)))
        .map(c => ({ ...c, color: 'text-gray-400' }));
    },
  });
}

function showRightTab(tab) {
  rightTab = tab;
  prefs.set('rightTab', tab);
  if (!prefs.get('rightPanel', true)) toggleRightPanel();
  else renderRightPanel();
}


// --- 11. WIKI OPERATIONS (init, index, lint) ---

async function initWiki() {
  if (!directoryHandle) return;
  try {
    const created = [];
    const files = {
      'AGENTS.md': WikiCore.AGENTS_TEMPLATE,
      'CLAUDE.md': WikiCore.CLAUDE_TEMPLATE,
      [`${WikiCore.WIKI_DIR}/log.md`]: WikiCore.LOG_TEMPLATE,
      ...WikiCore.GIT_FILES,
    };
    if (!findDoc(WikiCore.WAY_OF_WORKING_ID)) {
      files[WikiCore.pagePath('guide', WikiCore.WAY_OF_WORKING_ID)] = WikiCore.wayOfWorkingTemplate();
    }
    for (const [path, content] of Object.entries(files)) {
      if (await fileExists(path)) continue;
      await writeFile(path, content);
      created.push(path);
    }
    const raw = await directoryHandle.getDirectoryHandle(WikiCore.RAW_DIR, { create: true });
    await raw.getDirectoryHandle('assets', { create: true });
    const wiki = await directoryHandle.getDirectoryHandle(WikiCore.WIKI_DIR, { create: true });
    for (const { dir } of Object.values(WikiCore.TYPES)) await wiki.getDirectoryHandle(dir, { create: true });

    if (await installCli()) created.push(`${WikiCore.BIN_DIR}/`);

    hasWikiDir = true;
    openFolders.add(WikiCore.WIKI_DIR);
    await scanAndRenderDirectory();
    await rebuildIndex(true);
    showToast(`Wiki initialised: ${created.join(', ') || 'nothing new'}`);
    const start = findDoc('index');
    if (start) selectFile(start.path);
  } catch (e) {
    console.error(e);
    showToast('Error initialising wiki.');
  }
}

// Ship the CLI inside the wiki so agents can search it. Only possible when the
// app is served over http(s); from file:// the agent falls back to index.md + grep.
async function installCli() {
  try {
    const sources = [];
    for (const name of ['wiki.mjs', 'wiki-core.js']) {
      const res = await fetch(name);
      if (!res.ok) throw new Error(`${name}: ${res.status}`);
      sources.push([name, await res.text()]);
    }
    for (const [name, text] of sources) await writeFile(`${WikiCore.BIN_DIR}/${name}`, text);
    await writeFile(`${WikiCore.BIN_DIR}/package.json`, '{ "type": "commonjs" }\n');
    return true;
  } catch (e) {
    console.warn('CLI not installed (serve the app over http to enable it):', e);
    return false;
  }
}

function backupPath(name) {
  return `.wiki/backup/${name}.${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)}`;
}

// Write pending edits and read the folder again, so bulk operations work on what is on disk.
// Returns false if the open file has a conflict to resolve first.
async function syncWithDisk() {
  clearTimeout(indexTimeout);
  indexTimeout = null;
  if (currentDoc && isDirty(currentDoc)) await saveCurrentDoc(true);
  clearTimeout(indexTimeout);
  indexTimeout = null;
  await scanAndRenderDirectory();
  if (!currentDoc || !isDirty(currentDoc)) return true;
  showToast('Resolve or save the open file first.');
  return false;
}

// Bring an older wiki up to date: schema templates (keeping the old copies), CLI and folders.
async function updateSchema() {
  if (!directoryHandle) return;
  if (!confirm('Update this wiki to the latest layout?\n\n' +
    '• AGENTS.md and CLAUDE.md are replaced with the latest templates (current versions saved in .wiki/backup/).\n' +
    '• Pages move to the folder of their type (wiki/concepts/, wiki/entities/…).\n' +
    '• index.md becomes the entry point and replaces moc-home.')) return;
  try {
    if (!await syncWithDisk()) return;
    const templates = { 'AGENTS.md': WikiCore.AGENTS_TEMPLATE, 'CLAUDE.md': WikiCore.CLAUDE_TEMPLATE };
    const changed = [];
    for (const [path, content] of Object.entries(templates)) {
      const doc = documents.find(d => d.path === path);
      if (doc && doc.content === content) continue;
      if (doc) await writeFile(backupPath(path), doc.content);
      await writeFile(path, content);
      changed.push(path);
    }
    for (const [path, content] of Object.entries(WikiCore.GIT_FILES)) {
      if (!await fileExists(path)) await writeFile(path, content);
    }
    await installCli();
    await scanAndRenderDirectory();
    if (currentFilePath && changed.includes(currentFilePath)) await selectFile(currentFilePath, { fromHistory: true });

    const plan = WikiCore.planOrganize(documents, graph);
    await applyOrganize(plan);
    await rebuildIndex(true);
    const done = [...changed, ...WikiCore.organizeNotes(plan)];
    showToast(done.length ? `Updated: ${done.join(' · ')}` : 'Already up to date');
  } catch (e) {
    console.error(e);
    await scanAndRenderDirectory();
    showToast('Error updating the wiki.');
  }
}

async function organizePages() {
  if (!directoryHandle) return;
  if (!hasWikiDir) return showToast('This folder is not a wiki yet: run Init Wiki first.');
  try {
    if (!await syncWithDisk()) return;
    const plan = WikiCore.planOrganize(documents, graph);
    const moves = plan.files.filter(f => f.from !== f.to);
    const skipped = plan.conflicts.length ? `${plan.conflicts.length} page(s) skipped: the destination already exists` : '';
    if (!plan.files.length && !plan.retired) return showToast(skipped || 'Every page is already in its folder');

    const lines = moves.slice(0, 12).map(f => `${f.from} → ${f.to}`);
    if (moves.length > 12) lines.push(`…and ${moves.length - 12} more`);
    if (plan.retired) lines.push(`${plan.retired} → replaced by index.md (copy in .wiki/backup/)`);
    if (skipped) lines.push(skipped);
    if (!confirm(`Organize pages into folders?\n\n${lines.join('\n')}`)) return;

    await applyOrganize(plan);
    await rebuildIndex(true);
    showToast(WikiCore.organizeNotes(plan).join(' · ') || 'Links updated');
  } catch (e) {
    console.error(e);
    await scanAndRenderDirectory();
    showToast('Error organizing pages.');
  }
}

// Each page is written in its new folder before the old file is removed.
async function applyOrganize({ files, retired }) {
  if (!files.length && !retired) return;
  const openPath = currentFilePath;
  const moved = new Map();
  await enqueue(async () => {
    for (const { from, to, content, changed } of files) {
      // Unchanged pages are copied byte by byte
      const readOnly = fileIndex.get(from)?.readOnly; // Not UTF-8: move it, never rewrite it
      await writeFile(to, changed && !readOnly ? content : await (await getFileHandleByPath(from)).getFile());
      if (from === to) continue;
      moved.set(from, to);
      await removeFile(from);
    }
    if (retired) {
      await writeFile(backupPath('moc-home.md'), await (await getFileHandleByPath(retired)).getFile());
      await removeFile(retired);
      moved.set(retired, indexPath());
    }

    const notes = WikiCore.organizeNotes({ files, retired });
    if (notes.length) {
      const logPath = `${WikiCore.WIKI_DIR}/log.md`;
      const log = await fileExists(logPath) ? await (await (await getFileHandleByPath(logPath)).getFile()).text() : WikiCore.LOG_TEMPLATE;
      await writeFile(logPath, log + WikiCore.formatLogEntry('refactor', 'Organize pages into folders', notes));
    }

    navHistory = navHistory.map(path => moved.get(path) || path);
    currentDoc = null;
    currentFilePath = null;
  });
  await scanAndRenderDirectory();
  const reopen = openPath && (moved.get(openPath) || openPath);
  if (reopen && fileIndex.has(reopen)) await selectFile(reopen, { fromHistory: true });
  else showMain('empty');
}

// Deletes a file and the folders it leaves empty, up to wiki/.
async function removeFile(path) {
  const parts = path.split('/');
  await (await getParentHandle(path)).removeEntry(parts.pop());
  while (parts.length > 1) {
    const parent = await getParentHandle(parts.join('/'));
    try { await parent.removeEntry(parts.pop()); } catch { return; } // Not empty
  }
}

async function rebuildIndex(silent = false) {
  if (!directoryHandle || !graph) return;
  clearTimeout(indexTimeout);
  indexTimeout = null;
  try {
    await refreshFromDisk(); // Never drop pages an agent has just written
    const path = indexPath();
    const isNew = await enqueue(async () => {
      const indexContent = WikiCore.renderIndex(graph);
      const existing = documents.find(d => d.path === path);
      if (!existing || !WikiCore.sameText(existing.saved, indexContent)) {
        await noteWrite(path, await writeFile(path, indexContent));
      }
      await writeFile(WikiCore.GRAPH_PATH, JSON.stringify(WikiCore.graphToJSON(graph), null, 2) + '\n');
      if (!existing) return true;
      existing.content = existing.saved = indexContent;
      existing.conflict = null;
      if (currentFilePath === path) showInEditor(indexContent);
      return false;
    });
    if (isNew) await scanAndRenderDirectory();
    else refreshGraph();
    if (!silent) showToast(`Index rebuilt: ${Object.keys(graph.pages).length} pages`);
  } catch (e) {
    console.error(e);
    showToast('Error writing index.');
  }
}

// Keep index.md fresh while editing, but only in folders that already have one.
function scheduleIndexRebuild() {
  if (!documents.some(d => d.path === indexPath())) return;
  clearTimeout(indexTimeout);
  indexTimeout = setTimeout(() => rebuildIndex(true), 3000);
}

const severityStyle = {
  error: 'text-red-400 fa-circle-xmark',
  warn: 'text-yellow-400 fa-triangle-exclamation',
  info: 'text-blue-400 fa-circle-info',
};

function openLintModal() {
  if (!graph) return;
  const list = document.getElementById('lintList');
  list.innerHTML = lintIssues.length
    ? lintIssues.map(i => {
        const [color, icon] = severityStyle[i.severity].split(' ');
        const isPage = !!graph.pages[i.id] || i.code === 'wanted-page';
        return `
          <div class="flex items-start gap-2 p-2 rounded hover:bg-gray-700">
            <i class="fa-solid ${icon} ${color} mt-1 w-4"></i>
            <div class="min-w-0">
              <div>
                ${isPage ? `<a class="wikilink ${graph.pages[i.id] ? '' : 'broken'}" data-target="${escapeHtml(i.id)}">${escapeHtml(i.id)}</a>`
                         : `<span class="font-mono text-gray-300">${escapeHtml(i.id)}</span>`}
                <span class="text-[10px] font-mono text-gray-500 ml-2">${escapeHtml(i.code)}</span>
              </div>
              <div class="text-xs text-gray-400">${escapeHtml(i.message)}</div>
            </div>
          </div>`;
      }).join('')
    : '<div class="text-center text-green-400 py-8"><i class="fa-solid fa-circle-check text-3xl mb-2"></i><div>No issues. The wiki is healthy.</div></div>';
  document.getElementById('lintModal').classList.remove('hidden');
}

function closeLintModal() {
  document.getElementById('lintModal').classList.add('hidden');
}

document.getElementById('lintList').addEventListener('click', (e) => {
  const link = e.target.closest('[data-target]');
  if (!link) return;
  closeLintModal();
  hideHoverCard();
  tryNavigate(link.dataset.target);
});

function copyLintPrompt() {
  const prompt = `${WikiCore.lintToMarkdown(lintIssues)}\n\nPlease fix these issues following the Lint workflow in AGENTS.md, rebuild the index and log the lint pass.`;
  copyToClipboard(prompt, 'Lint report copied as prompt');
}


// --- 11.5 SOURCES (inbox of raw/) ---

const inboxModal = document.getElementById('inboxModal');

function pendingSources() {
  return graph ? WikiCore.pendingSources(graph) : [];
}

function renderInbox() {
  const pending = pendingSources();
  for (const id of ['inboxBtn', 'newSourceBtn']) document.getElementById(id).classList.toggle('hidden', !hasWikiDir);
  const badge = document.getElementById('inboxBadge');
  badge.innerText = pending.length;
  badge.classList.toggle('hidden', !pending.length);
  if (inboxModal.classList.contains('hidden')) return;

  document.getElementById('inboxCopyAll').classList.toggle('hidden', pending.length < 2);
  document.getElementById('inboxList').innerHTML = pending.length
    ? pending.map(path => {
        const dec = getFileDecorations(path);
        return `
          <div class="flex items-center gap-3 p-2 rounded hover:bg-gray-700">
            <i class="fa-solid ${dec.icon} ${dec.color} w-4"></i>
            <button data-open="${escapeHtml(path)}" class="flex-1 min-w-0 truncate text-left text-gray-200 hover:text-blue-300" title="Open ${escapeHtml(path)}">${escapeHtml(path.slice(WikiCore.RAW_DIR.length + 1))}</button>
            ${aiReady() ? `<button data-ingest="${escapeHtml(path)}" class="text-xs bg-blue-600 hover:bg-blue-500 text-white rounded px-2 py-1 flex-shrink-0">Ingest</button>` : ''}
            <button data-prompt="${escapeHtml(path)}" class="text-xs text-blue-400 hover:text-blue-300 flex-shrink-0"><i class="fa-solid fa-copy mr-1"></i>Copy prompt</button>
          </div>`;
      }).join('')
    : `<div class="text-center text-gray-400 py-8"><i class="fa-solid fa-circle-check text-3xl text-green-400 mb-2"></i>
        <div>Nothing pending: every source has its page.</div>
        <div class="text-xs text-gray-500 mt-1">Drop files anywhere in the window to add more.</div></div>`;
}

function openInbox() {
  if (!directoryHandle) return;
  if (!hasWikiDir) return showToast('This folder is not a wiki yet: run Init Wiki first.');
  inboxModal.classList.remove('hidden');
  renderInbox();
}

function closeInbox() {
  inboxModal.classList.add('hidden');
}

function copyIngestPrompt(paths) {
  if (!paths.length) return;
  return copyToClipboard(WikiCore.ingestPrompt(paths), 'Prompt copied: paste it in your agent');
}

document.getElementById('inboxList').addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  if (button.dataset.prompt) return copyIngestPrompt([button.dataset.prompt]);
  if (button.dataset.ingest) {
    closeInbox();
    return startJob({ type: 'ingest', path: button.dataset.ingest }, `Ingest ${button.dataset.ingest}`);
  }
  closeInbox();
  selectFile(button.dataset.open);
});

document.getElementById('sourceInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = ''; // So the same file can be chosen again
  await addSources(files);
});

// --- New document in raw/ ---

const sourceModal = document.getElementById('sourceModal');
const sourceFields = { title: 'sourceTitle', text: 'sourceText', url: 'sourceUrl', folder: 'sourceFolder' };
for (const key of Object.keys(sourceFields)) sourceFields[key] = document.getElementById(sourceFields[key]);

function sourceDraft() {
  return Object.fromEntries(Object.entries(sourceFields).map(([key, el]) => [key, el.value]));
}

function updateSourcePreview() {
  const draft = sourceDraft();
  document.getElementById('sourcePreview').innerText = draft.title.trim() || draft.text.trim()
    ? `${document.getElementById('currentFolderName').innerText} / ${WikiCore.sourceDoc(draft).path}` : '';
}

function openSourceModal() {
  if (!directoryHandle) return showToast('Open a folder first.');
  if (!hasWikiDir) return showToast('This folder is not a wiki yet: run Init Wiki first.');
  const draft = prefs.get('sourceDraft', {}); // Whatever was being written when it was closed
  for (const [key, el] of Object.entries(sourceFields)) el.value = draft[key] || '';

  const folders = new Set();
  for (const path of fileIndex.keys()) {
    const dirs = path.split('/').slice(1, -1);
    if (WikiCore.isRawPath(path) && dirs.length && dirs[0] !== 'assets') folders.add(dirs.join('/'));
  }
  document.getElementById('sourceFolders').innerHTML = [...folders].sort().map(f => `<option value="${escapeHtml(f)}"></option>`).join('');
  sourceModal.classList.remove('hidden');
  updateSourcePreview();
  sourceFields.text.focus();
}

function closeSourceModal() {
  sourceModal.classList.add('hidden');
}

document.getElementById('sourceForm').addEventListener('input', () => {
  prefs.set('sourceDraft', sourceDraft());
  updateSourcePreview();
});

document.getElementById('sourceForm').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    e.currentTarget.requestSubmit();
  }
});

let savingSource = false;
document.getElementById('sourceForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const draft = sourceDraft();
  if (savingSource) return;
  if (!draft.text.trim()) return showToast('Write or paste something first.');
  if (WikiCore.slugify(draft.folder.split('/')[0]) === 'assets') return showToast('raw/assets is for images: choose another folder.');
  savingSource = true;
  try {
    const doc = WikiCore.sourceDoc(draft);
    const path = await enqueue(async () => {
      let free = doc.path;
      for (let n = 2; await fileExists(free); n++) free = doc.path.replace(/\.md$/, `-${n}.md`);
      await writeFile(free, doc.content);
      return free;
    });
    prefs.set('sourceDraft', { folder: draft.folder }); // The next one often goes to the same place
    closeSourceModal();
    await scanAndRenderDirectory();
    showToast(`Saved ${path}`);
    if (e.submitter?.value === 'ingest') startJob({ type: 'ingest', path }, `Ingest ${path}`);
  } catch (error) {
    console.error(error);
    showToast('It could not be saved. Your text is still here.');
  } finally {
    savingSource = false;
  }
});

async function sameBytes(a, b) {
  if (a.size !== b.size) return false;
  const [x, y] = (await Promise.all([a.arrayBuffer(), b.arrayBuffer()])).map(buffer => new Uint8Array(buffer));
  return x.every((byte, i) => byte === y[i]);
}

// Copies files to raw/. Sources are immutable: an existing one is never replaced.
async function addSources(files) {
  if (!directoryHandle) return showToast('Open a folder first.');
  if (!hasWikiDir) return showToast('This folder is not a wiki yet: run Init Wiki first.');
  const added = [], repeated = [], failed = [];
  for (const file of files) {
    if (OS_JUNK.has(file.name) || file.name.startsWith('.')) continue;
    try {
      await enqueue(async () => {
        const dot = file.name.lastIndexOf('.');
        const [stem, ext] = dot > 0 ? [file.name.slice(0, dot), file.name.slice(dot)] : [file.name, ''];
        let path = `${WikiCore.RAW_DIR}/${file.name}`;
        for (let n = 2; await fileExists(path); n++) {
          if (await sameBytes(file, await (await getFileHandleByPath(path)).getFile())) { repeated.push(path); return; }
          path = `${WikiCore.RAW_DIR}/${stem}-${n}${ext}`;
        }
        await writeFile(path, file);
        added.push(path);
      });
    } catch (e) {
      console.error(e);
      failed.push(file.name);
    }
  }
  if (added.length) await scanAndRenderDirectory();
  const message = [
    added.length && `Added ${added.length} file(s) to raw/`,
    repeated.length && `${repeated.length} already there`,
    failed.length && `could not add ${failed.join(', ')}`,
  ].filter(Boolean).join(' · ');
  if (message) showToast(message);
  if (added.length || repeated.length) openInbox();
}

// Files dropped anywhere become sources. Capture phase: the editor would insert their text,
// and the browser would leave the app to open them.
const dropOverlay = document.getElementById('dropOverlay');
const hasFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');

window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  e.dataTransfer.dropEffect = hasWikiDir ? 'copy' : 'none';
  dropOverlay.classList.toggle('hidden', !hasWikiDir);
}, true);

window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) dropOverlay.classList.add('hidden');
}, true);

window.addEventListener('drop', (e) => {
  dropOverlay.classList.add('hidden');
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  const isFolder = (item) => item.webkitGetAsEntry && item.webkitGetAsEntry()?.isDirectory;
  const items = [...e.dataTransfer.items].filter(item => item.kind === 'file');
  const files = items.filter(item => !isFolder(item)).map(item => item.getAsFile()).filter(Boolean);
  if (files.length < items.length) showToast('Folders are skipped: drop the files inside, or copy the folder to raw/.');
  if (files.length) addSources(files);
}, true);


// --- 11.6 AI (agent CLIs of this computer, through serve.mjs) ---

let bridge = null; // { wikis: [{ id, folder, pages, job }], engines } when the app is served by `wiki.mjs serve`
let askMessages = []; // { role: 'user' | 'answer' | 'note' | 'error', text, question }
let askSession = null; // { id, engine } of the conversation, for follow-up questions
let askRun = null; // Turn in progress: { controller, status, text }
let askMode = 'ask';
let job = null; // Change being prepared: { id, type, title, engine, phase: 'plan' | 'review', text, changes, ignored, lint }
let rejected = new Set(); // Paths of changes the person has unticked
const aiStates = new Map(); // Conversations of the other wikis opened: id -> { askMessages, askSession, rejected }
const askPanel = document.getElementById('askPanel');
const askInput = document.getElementById('askInput');
const askEngine = document.getElementById('askEngine');
const askModel = document.getElementById('askModel');

async function checkBridge() {
  try {
    const res = await fetch('/api/status');
    bridge = res.ok ? await res.json() : null;
  } catch {
    bridge = null; // Plain static server: everything else works the same
  }
  for (const id of ['askBtn', 'stopServerBtn']) document.getElementById(id).classList.toggle('hidden', !bridge);
  document.querySelectorAll('[data-needs-ai]').forEach(el => el.classList.toggle('hidden', !aiReady()));
  if (!bridge) return;

  const wanted = askEngine.value || prefs.get('aiEngine', '');
  askEngine.innerHTML = bridge.engines.map(e => `<option value="${escapeHtml(e.id)}" ${e.version ? '' : 'disabled'}>${escapeHtml(e.label)}${e.version ? '' : ' (not installed)'}</option>`).join('');
  const ready = bridge.engines.filter(e => e.version);
  const chosen = ready.find(e => e.id === wanted) || ready[0];
  askEngine.value = chosen ? chosen.id : '';
  askModel.value = chosen ? prefs.get(`aiModel.${chosen.id}`, '') : '';
  if (!askRun) job = bridgeWiki()?.job || null; // Survives a page reload
}

// Tells the server that the app is in use (it turns itself off when nobody does), and notices
// when it stops or comes back. Never runs with a plain static server.
function keepServerAwake() {
  if (!bridge) return;
  setInterval(async () => {
    const alive = await post('ping', {}).then(() => true, () => false);
    if (alive === !!bridge || askRun) return;
    await checkBridge();
    renderAsk();
    if (graph) renderInbox();
  }, 60000);
}

async function stopServer() {
  const open = bridge?.wikis.some(w => w.job) || job;
  const warning = askRun ? '\n\nThe AI is still working: it will be stopped.' : open ? '\n\nThere is a change of the AI that you have not saved: it will be lost.' : '';
  if (!confirm(`Stop the server?\n\nYou can go on reading and editing in this window, without AI.${warning}`)) return;
  if (askRun) askRun.controller.abort();
  try {
    await post('stop', {});
  } catch (e) {
    console.error(e);
    return showToast('The server could not be stopped.');
  }
  bridge = null;
  job = null;
  closeWikis();
  toggleAsk(false);
  document.querySelectorAll('#askBtn, #stopServerBtn, [data-needs-ai]').forEach(el => el.classList.add('hidden'));
  if (graph) renderInbox();
  showToast('Server stopped. Open Atomic Docs again to use AI.');
}

// The server knows the wikis by their path, which the browser hides: find the one open here by
// its name and pages.
function bridgeWiki() {
  if (!bridge || !directoryHandle || !graph) return null;
  const mine = new Set(Object.values(graph.pages).map(p => p.path));
  const likeness = (wiki) => {
    const all = Math.max(mine.size, wiki.pages.length);
    return all ? wiki.pages.filter(p => mine.has(p)).length / all : 1;
  };
  return bridge.wikis
    .filter(w => w.folder === directoryHandle.name && likeness(w) >= 0.8)
    .sort((a, b) => likeness(b) - likeness(a))[0] || null;
}

// Each wiki keeps its own conversation while the app is open.
function stashAi() {
  if (currentWikiId) aiStates.set(currentWikiId, { askMessages, askSession, rejected });
  askMessages = [];
  askSession = null;
  rejected = new Set();
  job = null;
  closeChange();
  renderAsk();
}

async function restoreAi() {
  const state = aiStates.get(currentWikiId);
  if (state) ({ askMessages, askSession, rejected } = state);
  await checkBridge();
  if (job) toggleAsk(true); // A change left open
  renderAsk();
  renderInbox();
}

function aiReady() {
  return !!bridge && bridge.engines.some(e => e.version);
}

askEngine.addEventListener('change', () => {
  prefs.set('aiEngine', askEngine.value);
  askModel.value = prefs.get(`aiModel.${askEngine.value}`, '');
});
askModel.addEventListener('change', () => prefs.set(`aiModel.${askEngine.value}`, askModel.value.trim()));

function isAskOpen() {
  return !askPanel.classList.contains('hidden');
}

function toggleAsk(show = !isAskOpen()) {
  askPanel.classList.toggle('hidden', !show);
  document.getElementById('askBtn').classList.toggle('active-btn', show);
  if (document.getElementById('editorContainer').style.display !== 'none') showMain('editor'); // Right panel makes room
  if (!show) return;
  renderAsk();
  askInput.focus();
}

function openAi(mode) {
  if (!bridge) return showToast('AI needs the server: open Atomic Docs from its icon, or run "node wiki.mjs serve".');
  askMode = mode;
  toggleAsk(true);
}

function bridgeProblem() {
  if (!bridge) return 'The server is not running. Open Atomic Docs from its icon, or run "node wiki.mjs serve".';
  if (!aiReady()) {
    return `No AI engine was found. Install one, sign in and restart the server:\n${bridge.engines.map(e => `\n${e.label}: ${e.install}, then ${e.login}`).join('')}`;
  }
  const names = bridge.wikis.map(w => `"${w.folder}"`).join(', ');
  if (!directoryHandle || !graph) return `Open a wiki first. The server has: ${names}.`;
  if (!bridgeWiki()) {
    return `The server does not have the folder open here, "${directoryHandle.name}", or it has other pages. It has: ${names}.\n\nOpen one of those, or add the path of this one and start the server again:\nnode wiki.mjs serve <wiki> <another wiki>\n(with the icon: node wiki.mjs install <wiki> <another wiki>)`;
  }
  return '';
}

// Answers come from a model that has read pages and sources written by others. Images are left
// out because loading one from the web could send out what it has read.
function answerHtml(text) {
  return `<div class="prose ask-answer">${sanitizeHtml(renderWikiLinks(marked.parse(text)), { images: false })}</div>`;
}

function changeCounts(change) {
  const diff = WikiCore.diffLines(change.before, change.after);
  return { add: diff.filter(l => l.type === 'add').length, del: diff.filter(l => l.type === 'del').length };
}

function jobHtml() {
  if (job.phase === 'plan') {
    return `${answerHtml(job.text)}
      <div class="flex gap-2">
        <button data-job="approve" class="bg-blue-600 hover:bg-blue-500 text-white px-3 py-1.5 rounded text-sm font-semibold">Approve and write</button>
        <button data-job="discard" class="bg-gray-700 hover:bg-gray-600 text-gray-200 px-3 py-1.5 rounded text-sm">Discard</button>
      </div>`;
  }
  const chosen = job.changes.filter(c => !rejected.has(c.path)).length;
  const badge = { create: ['New', 'text-green-400'], update: ['Changed', 'text-blue-400'], delete: ['Deleted', 'text-red-400'] };
  const warnings = job.lint.introduced.map(i => `<li>${escapeHtml(i.id)}: ${escapeHtml(i.message)}</li>`).join('');
  return `${answerHtml(job.text)}
    ${job.changes.length ? `<div class="border border-gray-700 rounded divide-y divide-gray-700">${job.changes.map((c, i) => {
      const { add, del } = changeCounts(c);
      const [label, color] = badge[c.kind];
      return `<div class="flex items-center gap-2 px-2 py-1.5">
        <input type="checkbox" data-change="${i}" ${rejected.has(c.path) ? '' : 'checked'} title="Include this change">
        <button data-view-change="${i}" class="flex-1 min-w-0 text-left hover:text-blue-300" title="${escapeHtml(c.path)}">
          <span class="block truncate text-gray-200">${escapeHtml(WikiCore.idFromPath(c.path))}</span>
          <span class="text-[11px] ${color}">${label}</span>
          <span class="text-[11px] text-gray-500">+${add} −${del}</span>
          ${addsWebImage(c) ? '<span class="text-[11px] text-yellow-400">Loads images from the web</span>' : ''}
        </button>
      </div>`;
    }).join('')}</div>` : '<div class="text-gray-400">No page was changed.</div>'}
    ${job.lint.fixed ? `<div class="text-xs text-green-400"><i class="fa-solid fa-circle-check mr-1"></i>Fixes ${job.lint.fixed} problem(s) of the check</div>` : ''}
    ${warnings ? `<div class="text-xs text-yellow-400">New problems the check would report:<ul class="list-disc pl-5 mt-1">${warnings}</ul></div>` : ''}
    ${job.ignored.length ? `<div class="text-xs text-gray-400">Not allowed, left out: ${escapeHtml(job.ignored.join(', '))}</div>` : ''}
    <div class="flex gap-2">
      ${job.changes.length ? `<button data-job="apply" ${chosen ? '' : 'disabled'} class="bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white px-3 py-1.5 rounded text-sm font-semibold">Save ${chosen} change${chosen === 1 ? '' : 's'}</button>` : ''}
      <button data-job="discard" class="bg-gray-700 hover:bg-gray-600 text-gray-200 px-3 py-1.5 rounded text-sm">Discard</button>
    </div>`;
}

function renderAsk() {
  if (!isAskOpen()) return;
  const box = document.getElementById('askMessages');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const parts = askMessages.map((m, i) => {
    if (m.role === 'user') return `<div class="bg-gray-700 rounded-lg px-3 py-2 text-gray-100 whitespace-pre-wrap break-words">${escapeHtml(m.text)}</div>`;
    if (m.role === 'error') return `<div class="text-yellow-400 text-xs whitespace-pre-wrap break-words"><i class="fa-solid fa-triangle-exclamation mr-1"></i>${escapeHtml(m.text)}</div>`;
    if (m.role === 'note') return `<div class="text-green-400 text-xs whitespace-pre-wrap break-words"><i class="fa-solid fa-circle-check mr-1"></i>${escapeHtml(m.text)}</div>`;
    return `<div>${answerHtml(m.text)}
      <div class="flex gap-4 text-xs text-blue-400">
        <button data-copy="${i}" class="hover:text-blue-300"><i class="fa-solid fa-copy mr-1"></i>Copy</button>
        ${job || askRun || !m.question ? '' : `<button data-save="${i}" class="hover:text-blue-300" title="File this answer back into the wiki, so it is there next time"><i class="fa-solid fa-file-import mr-1"></i>Save in the wiki</button>`}
      </div></div>`;
  });
  if (askRun) {
    if (askRun.text) parts.push(answerHtml(askRun.text));
    parts.push(`<div class="text-xs text-gray-400"><i class="fa-solid fa-spinner fa-spin mr-1"></i>${escapeHtml(askRun.status)}</div>`);
  } else if (job) {
    parts.push(`<div class="space-y-3"><div class="text-[11px] uppercase tracking-wide text-gray-500">${job.phase === 'plan' ? 'Plan' : 'Proposed changes'} · ${escapeHtml(job.title)}</div>${jobHtml()}</div>`);
  }
  if (!parts.length) {
    const problem = bridgeProblem();
    parts.push(problem
      ? `<div class="text-yellow-400 text-xs whitespace-pre-wrap"><i class="fa-solid fa-triangle-exclamation mr-1"></i>${escapeHtml(problem)}</div>`
      : `<div class="text-gray-400 space-y-2">
          <p><b>Ask</b> anything the wiki covers. Answers cite their pages.</p>
          <p><b>Change the wiki</b>: describe what you want, such as “merge these two pages” or “create a map for billing”.</p>
          <p>To ingest a source, use <b>Sources</b>. To fix problems, use <b>Lint</b>.</p></div>`);
  }
  box.innerHTML = parts.join('');
  if (atBottom) box.scrollTop = box.scrollHeight;

  const label = bridge?.engines.find(e => e.id === (job ? job.engine : askEngine.value))?.label || 'The AI';
  document.getElementById('askModes').classList.toggle('hidden', !!job);
  document.querySelectorAll('#askModes button').forEach(b => b.classList.toggle('active', b.dataset.mode === askMode));
  askInput.placeholder = job ? (job.phase === 'plan' ? 'What to change in the plan…' : 'What to change in the pages…')
    : askMode === 'ask' ? 'Ask a question…' : 'Describe the change…';
  document.getElementById('askNote').innerText = job || askMode === 'change'
    ? `${label} works on a copy. Nothing is saved until you accept it.`
    : `${label} only reads the wiki. It uses your plan.`;
  document.getElementById('askSend').innerText = askRun ? 'Stop' : job ? 'Send' : askMode === 'ask' ? 'Ask' : 'Propose';
  askEngine.disabled = askModel.disabled = !!job || !!askRun;
}

async function newConversation() {
  if (askRun) askRun.controller.abort();
  else if (job && !await discardJob()) return;
  askRun = null;
  askMessages = [];
  askSession = null;
  renderAsk();
}

async function post(action, body, signal) {
  const res = await fetch(`/api/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  if (!res.ok) throw new Error((await res.json()).error);
  return res;
}

// Runs one turn of the AI, showing its progress. Returns the final event, or null if it failed.
async function runAi(action, body) {
  if (askRun) return null;
  const run = askRun = { controller: new AbortController(), status: 'Starting…', text: '' };
  renderAsk();
  document.getElementById('askMessages').scrollTop = 1e9;

  let result = null;
  let error = null;
  try {
    if (currentDoc && isDirty(currentDoc)) await saveCurrentDoc(true); // The AI reads from disk
    const res = await post(action, body, run.controller.signal);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (pending + value).split('\n');
      pending = lines.pop();
      for (const event of lines.map(line => JSON.parse(line))) {
        if (event.type === 'tool') run.status = `${event.text}…`;
        else if (event.type === 'start') { run.text = ''; run.status = 'Writing…'; }
        else if (event.type === 'delta') run.text += event.text;
        else if (event.type === 'error') { error = event.error; if (event.job) job = event.job; }
        else if (event.type === 'done') result = event;
      }
      if (askRun === run && !run.frame) run.frame = requestAnimationFrame(() => { run.frame = null; if (askRun === run) renderAsk(); });
    }
    if (!result && !error) error = 'The server closed the connection.';
  } catch (e) {
    error = e.name === 'AbortError' ? 'Stopped.' : e.message;
  }
  if (askRun !== run) return null; // A new conversation was started
  askRun = null;
  if (error) askMessages.push({ role: 'error', text: error });
  if (!isAskOpen()) showToast(error ? 'The AI stopped: open the AI panel' : 'The AI has finished: open the AI panel');
  return result;
}

// Shows what was asked and checks that the AI can work on the folder open here.
async function canRun(text) {
  if (askRun) { showToast('The AI is still working: wait or stop it first.'); return false; }
  if (!isAskOpen()) toggleAsk(true);
  await checkBridge();
  askMessages.push({ role: 'user', text });
  const problem = bridgeProblem();
  if (problem) askMessages.push({ role: 'error', text: problem });
  renderAsk();
  return !problem;
}

async function askWiki(question) {
  if (!await canRun(question)) return;
  const engine = askEngine.value;
  const session = askSession && askSession.engine === engine ? askSession.id : null;
  const result = await runAi('ask', { wiki: bridgeWiki().id, question, session, engine, model: askModel.value.trim() });
  if (result) {
    askSession = { id: result.session, engine };
    askMessages.push({ role: 'answer', text: result.answer, question });
  }
  renderAsk();
}

async function startJob(input, label) {
  if (job) { toggleAsk(true); return showToast('Finish or discard the open change first.'); }
  if (!await canRun(label)) return;
  if (job) return renderAsk(); // One was open in the server
  rejected = new Set();
  const result = await runAi('job/start', { ...input, wiki: bridgeWiki().id, engine: askEngine.value, model: askModel.value.trim(), lang: navigator.language });
  if (result) job = result.job;
  renderAsk();
}

function startLintJob(type) {
  closeLintModal();
  startJob({ type }, type === 'lint' ? 'Fix the problems of the check' : 'Deep review of the wiki');
}

async function sendToJob({ text = '', approve = false }) {
  if (askRun || !job) return;
  askMessages.push({ role: 'answer', text: job.text }, { role: 'user', text: approve ? 'Approved: write it.' : text });
  const result = await runAi('job/message', { job: job.id, text, approve });
  if (result) job = result.job;
  renderAsk();
}

async function applyJob() {
  if (askRun || !job) return;
  const paths = job.changes.filter(c => !rejected.has(c.path)).map(c => c.path);
  try {
    if (currentDoc && isDirty(currentDoc)) await saveCurrentDoc(true); // So that edits here count as a conflict
    const { applied, conflicts } = await (await post('job/apply', { job: job.id, paths })).json();
    if (conflicts.length) {
      askMessages.push({ role: 'error', text: `Nothing was saved, because these pages changed after the AI read them: ${conflicts.join(', ')}.\nUntick them to save the rest, or discard and start again.` });
    } else {
      askMessages.push({ role: 'answer', text: job.text }, { role: 'note', text: `Saved ${applied.length} page(s). The index and the log are up to date; previous versions are in .wiki/backup/.` });
      job = null;
      await refreshFromDisk();
      const pending = pendingSources().length;
      if (pending) askMessages.push({ role: 'note', text: `${pending} source(s) left to ingest: see Sources.` });
    }
  } catch (e) {
    askMessages.push({ role: 'error', text: e.message });
  }
  renderAsk();
}

// Returns false if the change stays open.
async function discardJob() {
  if (!job) return true;
  if (!confirm('Discard this change? Nothing of it is saved in the wiki.')) return false;
  try { await post('job/discard', { job: job.id }); } catch (e) { console.warn(e); }
  job = null;
  closeChange();
  askMessages.push({ role: 'note', text: 'Discarded. The wiki has not changed.' });
  renderAsk();
  return true;
}

document.getElementById('askForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (askRun) return askRun.controller.abort();
  const text = askInput.value.trim();
  if (!text) return;
  askInput.value = '';
  if (job) sendToJob({ text });
  else if (askMode === 'ask') askWiki(text);
  else startJob({ type: 'change', instruction: text }, text);
});

askInput.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (!askRun) document.getElementById('askForm').requestSubmit();
});

document.getElementById('askModes').addEventListener('click', (e) => {
  const button = e.target.closest('[data-mode]');
  if (!button) return;
  askMode = button.dataset.mode;
  renderAsk();
  askInput.focus();
});

document.getElementById('askMessages').addEventListener('click', (e) => {
  const button = e.target.closest('button, input');
  if (!button) return handleLinkClick(e);
  const { copy, save, change, viewChange } = button.dataset;
  if (copy) copyToClipboard(askMessages[Number(copy)].text, 'Answer copied');
  else if (save) startJob({ type: 'save', question: askMessages[Number(save)].question, answer: askMessages[Number(save)].text }, 'Save this answer in the wiki');
  else if (change) {
    const { path } = job.changes[Number(change)];
    if (button.checked) rejected.delete(path); else rejected.add(path);
    renderAsk();
  } else if (viewChange) showChange(Number(viewChange));
  else if (button.dataset.job === 'approve') sendToJob({ approve: true });
  else if (button.dataset.job === 'apply') applyJob();
  else if (button.dataset.job === 'discard') discardJob();
});

// --- One proposed change ---

const changeModal = document.getElementById('changeModal');
let changeIndex = 0;
let changeView = 'diff';

function showChange(index) {
  changeIndex = index;
  const change = job.changes[index];
  document.getElementById('changeTitle').innerText = `${index + 1}/${job.changes.length} · ${change.path}`;
  changeModal.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === changeView));
  const body = document.getElementById('changeBody');
  if (changeView === 'result') {
    body.innerHTML = change.kind === 'delete' ? '<p class="p-5 text-gray-400">This page is deleted.</p>'
      : `<div class="prose max-w-[780px] mx-auto px-8 py-6">${withoutWebImages(renderMarkdown(change.after))}</div>`;
    loadImages(body, change.path);
  } else {
    body.innerHTML = `<div class="diff">${diffHtml(WikiCore.diffLines(change.before, change.after))}</div>`;
  }
  body.scrollTop = 0;
  changeModal.classList.remove('hidden');
}

// Not accepted yet: an image from the web could send out what the AI has read.
function withoutWebImages(html) {
  const template = document.createElement('template'); // Loads nothing
  template.innerHTML = html;
  template.content.querySelectorAll('img[src]').forEach((img) => {
    const el = document.createElement('span');
    el.className = 'image-missing';
    el.textContent = `Image from the web: ${img.getAttribute('src')}`;
    img.replaceWith(el);
  });
  return template.innerHTML;
}

function addsWebImage(change) {
  return WikiCore.diffLines(change.before, change.after)
    .some(l => l.type === 'add' && /!\[[^\]]*\]\(\s*<?(https?:|\/\/)|<img\b[^>]*\bsrc\s*=\s*["']?(https?:|\/\/)|!?\[[^\]]+\]:\s*<?https?:/i.test(l.text));
}

// Unchanged stretches are folded, leaving some lines around each change.
function diffHtml(lines) {
  const CONTEXT = 3;
  const near = new Array(lines.length).fill(false);
  lines.forEach((line, i) => {
    if (line.type !== 'same') near.fill(true, Math.max(0, i - CONTEXT), i + CONTEXT + 1);
  });
  let html = '';
  for (let i = 0; i < lines.length; i++) {
    if (near[i]) { html += `<div class="diff-line diff-${lines[i].type}">${escapeHtml(lines[i].text)}</div>`; continue; }
    const from = i;
    while (i + 1 < lines.length && !near[i + 1]) i++;
    html += `<div class="diff-gap">${i - from + 1} unchanged line(s)</div>`;
  }
  return html;
}

function stepChange(step) {
  if (job) showChange((changeIndex + step + job.changes.length) % job.changes.length);
}

function closeChange() {
  changeModal.classList.add('hidden');
}

changeModal.addEventListener('click', (e) => {
  const view = e.target.closest('[data-view]');
  if (!view) return;
  changeView = view.dataset.view;
  showChange(changeIndex);
});


// --- 12. FILE CREATION & UTILS ---

const modal = document.getElementById('newFileModal');
const typeSelect = document.getElementById('newFileType');

typeSelect.innerHTML = Object.entries(WikiCore.TYPES)
  .map(([type, def]) => `<option value="${type}">${def.label.replace(/s$/, '')} (${def.prefix})</option>`)
  .join('') + '<option value="">Plain file (no template)</option>';
typeSelect.value = 'concept';

function updateNewFilePreview() {
  const type = typeSelect.value;
  const title = document.getElementById('newFileName').value.trim() || 'title';
  const def = WikiCore.TYPES[type];
  document.getElementById('newFileTypeHint').innerText = def ? def.hint : 'A markdown file without frontmatter.';
  document.getElementById('newFilePreview').innerText =
    def ? WikiCore.pagePath(type, WikiCore.pageTemplate(type, title).id, hasWikiDir) : `${wikiPrefix()}${WikiCore.slugify(title)}.md`;
}
typeSelect.addEventListener('change', updateNewFilePreview);
document.getElementById('newFileName').addEventListener('input', updateNewFilePreview);
document.getElementById('newFileName').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') createNewFile();
  if (e.key === 'Escape') closeModal();
});

function openNewFileModal(title = '', type = null) {
  if(!directoryHandle) return;
  modal.classList.remove('hidden');
  if (type !== null) typeSelect.value = type;
  document.getElementById('newFileName').value = title;
  document.getElementById('newFileName').focus();
  document.getElementById('modalFolderName').innerText = directoryHandle.name + '/';
  updateNewFilePreview();
}

function closeModal() {
  modal.classList.add('hidden');
}

async function createNewFile() {
  if(!directoryHandle) return;
  const title = document.getElementById('newFileName').value.trim();
  if (!title) return showToast("Title is required");

  const type = typeSelect.value;
  const tpl = WikiCore.TYPES[type]
    ? WikiCore.pageTemplate(type, title)
    : { id: WikiCore.slugify(title), content: `# ${title}\n\n` };
  const path = WikiCore.TYPES[type] ? WikiCore.pagePath(type, tpl.id, hasWikiDir) : `${wikiPrefix()}${tpl.id}.md`;
  const duplicate = graph && graph.pages[tpl.id];
  if (duplicate) return showToast(`${tpl.id} already exists in ${duplicate.path}`);

  try {
      if (await fileExists(path)) return showToast(`${path} already exists.`);
      await writeFile(path, tpl.content);

      closeModal();
      showToast(`Created ${path}`);

      // Re-scan to update the sidebar, then open the new page
      if (path.includes('/')) openFolders.add(path.split('/').slice(0, -1).join('/'));
      scheduleIndexRebuild();
      await scanAndRenderDirectory();
      await selectFile(path);
      setViewMode(viewMode === 'reading' ? 'live' : viewMode);
      editor.focus();

  } catch (e) {
      console.error(e);
      showToast("Error creating file.");
  }
}

// Navigation for internal links. Missing targets open the "New Page" dialog.
function tryNavigate(linkText) {
  const targetId = WikiCore.parseLink(linkText).target;
  const target = findDoc(targetId);
  if (target) {
    selectFile(target.path);
    return;
  }
  const type = WikiCore.typeFromId(targetId);
  const title = targetId.replace(/^[a-z]{3}-/, '').replace(/-/g, ' ');
  if (type && confirm(`[[${targetId}]] does not exist yet. Create it?`)) {
    openNewFileModal(title.charAt(0).toUpperCase() + title.slice(1), type);
  } else if (!type) {
    showToast(`Document ${targetId} not found in this folder.`);
  }
}

function showToast(msg) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  document.getElementById('toastMsg').innerText = msg;
  toast.classList.remove('translate-y-20');
  setTimeout(() => {
    toast.classList.add('translate-y-20');
  }, 3000);
}

// On Load
window.addEventListener('DOMContentLoaded', async () => {
   // Clear File tree
   document.getElementById('fileList').innerHTML = '';
   initEditor();
   setViewMode(prefs.get('viewMode', 'live'));
   checkBridge().then(keepServerAwake);
   await loadWikis();
   watchDisk();
});


// --- 13. VIEW MODES, SHORTCUTS & RESIZER ---

function setViewMode(mode) {
  // Remember the line at the top of the visible pane to restore it after the switch
  const keepLine = editor && isEditable(currentDoc)
    ? (viewMode === 'reading' ? previewTopLine() : editor.topLine())
    : null;
  viewMode = mode;
  prefs.set('viewMode', mode);

  const previewPane = document.getElementById('previewPane');
  const resizer = document.getElementById('resizer');
  const editorPane = document.getElementById('editorPane');

  const buttons = { live: 'viewModeLiveBtn', split: 'viewModeSplitBtn', reading: 'viewModeReadingBtn' };
  for (const [m, id] of Object.entries(buttons)) {
    document.getElementById(id).classList.toggle('active', m === mode);
  }

  editorPane.style.flex = '';
  if (mode === 'live') {
    previewPane.style.display = 'none';
    resizer.style.display = 'none';
    editorPane.style.display = 'flex';
    editorPane.style.width = '100%';
  } else if (mode === 'split') {
    previewPane.style.display = 'block';
    resizer.style.display = 'block';
    editorPane.style.display = 'flex';
    editorPane.style.width = '50%';
  } else if (mode === 'reading') {
    editorPane.style.display = 'none';
    resizer.style.display = 'none';
    previewPane.style.display = 'block';
  }
  if (mode !== 'live' && editor) renderPreview(editor.getDoc());
  if (mode !== 'reading' && editor) editor.view.requestMeasure();
  if (keepLine !== null) {
    requestAnimationFrame(() => {
      scrollLeaderUntil = performance.now() + 200;
      if (mode !== 'reading') editor.scrollToLine(keepLine);
      if (mode !== 'live') previewScrollToLine(keepLine);
    });
  }
}

function toggleReading() {
  setViewMode(viewMode === 'reading' ? 'live' : 'reading');
  if (viewMode === 'live' && editor) editor.focus();
}

// Obsidian-style shortcuts. Capture phase so the editor and browser don't take them.
document.addEventListener('keydown', function (e) {
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === 'Escape') {
    if (!pickerModal.classList.contains('hidden')) return closePicker();
    hideHoverCard();
    closeLintModal();
    closeInbox();
    closeChange();
    closeSourceModal();
    closeWikis();
    return;
  }
  if (!mod) return;
  const key = e.key.toLowerCase();
  let handled = true;
  // With Alt the character changes on some keyboards: use the key itself. AltGr types characters
  const alt = e.altKey && !e.getModifierState('AltGraph');
  if (alt && e.code === 'KeyN') openSourceModal();
  else if (alt && e.code === 'KeyW') openWikis();
  else if (key === 's') saveCurrentDoc();
  else if (key === 'o' && !e.shiftKey) openQuickSwitcher();
  else if (key === 'p' && !e.shiftKey) { if (directoryHandle) openCommandPalette(); }
  else if (key === 'g' && !e.shiftKey) toggleGraphView();
  else if (key === 'e' && !e.shiftKey) { if (isEditable(currentDoc)) toggleReading(); }
  else if (key === 'f' && e.shiftKey) searchFor(searchInput.value);
  else if (e.altKey && e.key === 'ArrowLeft') navigateHistory(-1);
  else if (e.altKey && e.key === 'ArrowRight') navigateHistory(1);
  else handled = false;
  if (handled) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

// Mouse back/forward buttons navigate history too.
window.addEventListener('mouseup', (e) => {
  if (e.button === 3) navigateHistory(-1);
  if (e.button === 4) navigateHistory(1);
});

// Resizer Logic
const resizer = document.getElementById('resizer');
const editorPane = document.getElementById('editorPane');
const splitViewContainer = document.getElementById('splitViewContainer');

let isResizing = false;

if (resizer) {
  resizer.addEventListener('mousedown', (e) => {
    isResizing = true;
    document.body.style.cursor = 'col-resize';
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!isResizing) return;

    const containerRect = splitViewContainer.getBoundingClientRect();
    let newWidth = e.clientX - containerRect.left;

    // Bounds checking
    if (newWidth < 200) newWidth = 200;
    if (newWidth > containerRect.width - 200) newWidth = containerRect.width - 200;

    editorPane.style.width = `${newWidth}px`;
    editorPane.style.flex = 'none'; // Override flex sizing
  });

  document.addEventListener('mouseup', () => {
    if (isResizing) {
      isResizing = false;
      document.body.style.cursor = 'default';
    }
  });
}
