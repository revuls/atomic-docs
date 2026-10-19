// --- 1. CONFIGURATION & STATE ---
let directoryHandle = null;
let currentFileHandle = null;
let currentFilePath = null;
let documents = []; // Array of { id, name, path, handle, content }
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

function getFileDecorations(fileName) {
  const type = typeOf(fileName);
  return { icon: icons[type], color: colors[type] };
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

function findDoc(id) {
  id = String(id).toLowerCase();
  return documents.find(d => d.id.toLowerCase() === id);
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

// --- 1.5 INDEXEDDB RECENT FOLDERS ---
const DB_NAME = 'AtomicDocsDB';
const STORE_NAME = 'handles';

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

async function saveHandle(handle) {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    store.put(handle, 'recentFolder');
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

async function loadHandle() {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get('recentFolder');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function checkRecentFolder() {
  try {
    const handle = await loadHandle();
    if (handle) {
      document.getElementById('recentFolderContainer').classList.remove('hidden');
      document.getElementById('recentFolderName').innerText = handle.name;
    }
  } catch (e) {
    console.warn("Could not load recent folder", e);
  }
}

async function loadRecentFolder() {
  try {
    const handle = await loadHandle();
    if (handle) {
      const permission = await handle.queryPermission({ mode: 'readwrite' });
      if (permission !== 'granted') {
        const request = await handle.requestPermission({ mode: 'readwrite' });
        if (request !== 'granted') return;
      }
      await useDirectory(handle);
    }
  } catch (e) {
    console.error(e);
    showToast("Error loading recent folder.");
  }
}


// --- 2. FILE SYSTEM ACCESS API ---

async function openFolder() {
  try {
    const handle = await window.showDirectoryPicker({
      mode: 'readwrite'
    });
    await saveHandle(handle);
    await useDirectory(handle);
  } catch (error) {
    if (error.name !== 'AbortError') {
      console.error(error);
      showToast('Error opening folder. Check browser permissions.');
    }
  }
}

async function useDirectory(handle) {
  directoryHandle = handle;

  document.getElementById('currentFolderName').innerText = directoryHandle.name;
  ['newFileBtn', 'searchInput', 'initWikiBtn', 'rebuildIndexBtn', 'lintBtn', 'graphBtn', 'quickSwitcherBtn'].forEach(id => {
    document.getElementById(id).disabled = false;
  });

  // Clear previous state
  documents = [];
  openFolders = new Set([WikiCore.WIKI_DIR]);
  currentFileHandle = null;
  currentFilePath = null;
  navHistory = [];
  navIndex = -1;
  showMain('empty');
  document.getElementById('shortcutsHint').classList.remove('hidden');
  document.getElementById('recentFolderContainer').classList.add('hidden');

  await scanAndRenderDirectory();

  // Like Obsidian's homepage: start on the wiki's entry point if there is one.
  const home = findDoc('moc-home') || findDoc('index');
  if (home) selectFile(home.path);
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

async function scanAndRenderDirectory() {
  if (!directoryHandle) return;

  const listContainer = document.getElementById('fileList');
  if (!documents.length) listContainer.innerHTML = '<div class="text-xs text-gray-500 p-4">Scanning...</div>';

  const scanned = [];
  rawFiles = [];
  hasWikiDir = false;

  const treeHTML = await buildTree(directoryHandle, '');
  documents = scanned;

  listContainer.innerHTML = treeHTML;
  refreshGraph();

  async function buildTree(dirHandle, pathContext) {
    let html = '';
    const entries = [];
    for await (const entry of dirHandle.values()) {
        entries.push(entry);
    }

    // Sort directories first, then files alphabetically
    entries.sort((a, b) => {
        if (a.kind === b.kind) return a.name.localeCompare(b.name);
        return a.kind === 'directory' ? -1 : 1;
    });

    for (const entry of entries) {
      // Ignore hidden files/folders (e.g. .git, .obsidian, .wiki)
      if (entry.name.startsWith('.')) continue;

      const fullPath = pathContext ? `${pathContext}/${entry.name}` : entry.name;

      if (entry.kind === 'directory') {
        if (fullPath === WikiCore.WIKI_DIR) hasWikiDir = true;
        if (fullPath === `${WikiCore.RAW_DIR}/assets`) continue;
        const childrenHtml = await buildTree(entry, fullPath);
        const isOpen = openFolders.has(fullPath);
        html += `
          <div>
            <div class="tree-item" data-folder="${escapeHtml(fullPath)}">
              <i class="fa-solid fa-chevron-right text-[10px] transition-transform duration-200" style="transform: rotate(${isOpen ? 90 : 0}deg)"></i>
              <i class="fa-solid fa-folder tree-folder ml-1"></i>
              <span class="truncate ml-1">${escapeHtml(entry.name)}</span>
            </div>
            <div class="tree-children ${isOpen ? '' : 'hidden'}">
              ${childrenHtml}
            </div>
          </div>
        `;
      } else if (entry.name.endsWith('.md')) {
        // Read file to get content and index it for links and search
        const file = await entry.getFile();
        const content = await file.text();

        const docId = entry.name.replace(/\.md$/, ''); // Without extension for linking

        scanned.push({
            id: docId,
            name: entry.name,
            path: fullPath,
            handle: entry,
            content: content
        });

        const dec = getFileDecorations(entry.name);

        html += `
          <div class="tree-item ${currentFilePath === fullPath ? 'selected' : ''}" data-path="${escapeHtml(fullPath)}">
            <i class="fa-solid ${dec.icon} ${dec.color} ml-3"></i>
            <span class="truncate ml-1">${escapeHtml(docId)}</span>
          </div>
        `;
      } else if (WikiCore.isRawPath(fullPath)) {
        rawFiles.push(fullPath);
        html += `
          <div class="tree-item opacity-60 cursor-default" title="Raw source (read-only for the LLM)">
            <i class="fa-solid fa-file-pdf text-gray-500 ml-3"></i>
            <span class="truncate ml-1">${escapeHtml(entry.name)}</span>
          </div>
        `;
      }
    }
    return html;
  }
}

// Recompute links, backlinks, search index and lint after any content change.
function refreshGraph() {
  graph = WikiCore.buildGraph(documents.map(d => ({ path: d.path, content: d.content })), rawFiles);
  searchIndex = WikiCore.buildSearchIndex(graph);
  lintIssues = WikiCore.lint(graph);

  const totalTokens = documents.reduce((n, d) => n + estimateTokens(d.content), 0);
  document.getElementById('projectTotalTokens').innerText = `${totalTokens} tokens`;

  const problems = lintIssues.filter(i => i.severity !== 'info').length;
  const badge = document.getElementById('lintBadge');
  badge.innerText = problems;
  badge.classList.toggle('hidden', problems === 0);

  const isWiki = documents.some(d => d.path === 'AGENTS.md');
  document.getElementById('initWikiBtn').classList.toggle('hidden', isWiki);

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
  const doc = documents.find(d => d.path === currentFilePath);
  if (doc) doc.content = text;

  if (viewMode !== 'live') {
    clearTimeout(previewTimeout);
    previewTimeout = setTimeout(() => renderPreview(text), 150);
  }
  debounceAutosave();
}

async function selectFile(fullPath, { fromHistory = false } = {}) {
    const doc = documents.find(d => d.path === fullPath);
    if (!doc) return;

    // Flush pending edits of the page we are leaving
    if (autosaveTimeout && currentFilePath && currentFilePath !== fullPath) {
      clearTimeout(autosaveTimeout);
      autosaveTimeout = null;
      await saveCurrentDoc(true);
    }

    if (!fromHistory && navHistory[navIndex] !== fullPath) {
      navHistory = navHistory.slice(0, navIndex + 1);
      navHistory.push(fullPath);
      navIndex = navHistory.length - 1;
    }

    currentFileHandle = doc.handle;
    currentFilePath = doc.path;

    // Update UI highlights, expanding the folders that contain the file
    document.querySelectorAll('.tree-item').forEach(el => el.classList.remove('selected'));
    const selectedEl = document.querySelector(`.tree-item[data-path="${CSS.escape(fullPath)}"]`);
    if (selectedEl) {
      selectedEl.classList.add('selected');
      let block = selectedEl.closest('.tree-children');
      while (block) {
        if (block.classList.contains('hidden')) toggleFolder(block.previousElementSibling);
        block = block.parentElement.closest('.tree-children');
      }
    }

    showMain('editor');
    document.getElementById('currentFileName').innerText = fullPath;
    document.getElementById('currentFileName').title = fullPath;
    document.getElementById('fileTokenCount').innerText = `${estimateTokens(doc.content)} tkn`;
    updateHistoryButtons();

    editor.setDoc(doc.content);
    renderPreview(doc.content);
    renderRightPanel();
    if (viewMode === 'reading') document.getElementById('previewPane').scrollTop = 0;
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
  const rightOpen = prefs.get('rightPanel', true) && which === 'editor';
  document.getElementById('rightPanel').classList.toggle('hidden', !rightOpen);
  document.getElementById('rightPanel').classList.toggle('flex', rightOpen);
}

// --- 4. SAVE & DELETE ---

function debounceAutosave() {
  const unsavedIndicator = document.getElementById('unsavedIndicator');
  unsavedIndicator.innerHTML = '<i class="fa-solid fa-spinner fa-spin text-[8px]"></i> Saving...';
  unsavedIndicator.classList.remove('hidden', 'text-yellow-500', 'text-green-500', 'text-red-500');
  unsavedIndicator.classList.add('text-blue-400');

  clearTimeout(autosaveTimeout);
  autosaveTimeout = setTimeout(() => {
    autosaveTimeout = null;
    saveCurrentDoc(true);
  }, 1500);
}

async function saveCurrentDoc(isAutosave = false) {
    if (!currentFileHandle) return;

    const doc = documents.find(d => d.path === currentFilePath);
    const content = doc ? doc.content : editor.getDoc();

    try {
        const writable = await currentFileHandle.createWritable();
        await writable.write(content);
        await writable.close();

        refreshGraph();
        scheduleIndexRebuild();

        const unsavedIndicator = document.getElementById('unsavedIndicator');
        if (isAutosave) {
            unsavedIndicator.innerHTML = '<i class="fa-solid fa-check text-[8px]"></i> Autosaved';
            unsavedIndicator.classList.remove('text-blue-400');
            unsavedIndicator.classList.add('text-green-500');
            setTimeout(() => {
                if (!autosaveTimeout) {
                    unsavedIndicator.classList.add('hidden');
                }
            }, 2000);
        } else {
            showToast('Saved to disk');
            unsavedIndicator.classList.add('hidden');
        }
    } catch (e) {
        console.error(e);
        const unsavedIndicator = document.getElementById('unsavedIndicator');
        unsavedIndicator.innerHTML = '<i class="fa-solid fa-circle-exclamation text-[8px]"></i> Save Failed';
        unsavedIndicator.classList.add('text-red-500');
        showToast("Error saving. Browser permissions might be needed.");
    }
}

async function deleteCurrentDoc() {
  if (!currentFilePath) return;
  const backlinks = graph?.pages[WikiCore.idFromPath(currentFilePath)]?.backlinks || [];
  const warning = backlinks.length ? `\n\n${backlinks.length} page(s) link here and will have broken links.` : '';
  if (!confirm(`Delete ${currentFilePath} from disk?${warning}`)) return;

  try {
    clearTimeout(autosaveTimeout);
    autosaveTimeout = null;
    const parent = await getParentHandle(currentFilePath);
    await parent.removeEntry(currentFilePath.split('/').pop());
    showToast(`Deleted ${currentFilePath}`);
    navHistory = navHistory.filter(p => p !== currentFilePath);
    navIndex = navHistory.length - 1;
    currentFileHandle = null;
    currentFilePath = null;
    showMain('empty');
    await scanAndRenderDirectory();
    scheduleIndexRebuild();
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

// Replace [[target|alias]] with clickable links, leaving code blocks untouched.
function renderWikiLinks(html) {
  return html.split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>)/).map((part, i) => {
    if (i % 2 === 1) return part;
    return part.replace(/\[\[([^\[\]]+?)\]\]/g, (match, inner) => {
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
    } else if (key === 'url' && list[0]) {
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
      html += `<div class="md-block" data-line="${line}">${renderWikiLinks(marked.parser([token]))}</div>`;
    }
    line += (token.raw.match(/\n/g) || []).length;
  }
  return html;
}

function renderPreview(markdown) {
  if (viewMode === 'live') return;
  const output = document.getElementById('previewOutput');
  output.innerHTML = renderMarkdown(markdown);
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
  const id = WikiCore.idFromPath(currentFilePath);
  const page = graph.pages[id];
  if (!page) {
    box.innerHTML = '<p class="text-xs text-gray-500">Meta file: not part of the link graph.</p>';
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
          <button onclick="linkMention('${escapeHtml(m.id)}')" class="text-[11px] text-blue-400 hover:text-blue-300 flex-shrink-0">Link</button>
        </div>
        <div class="text-gray-500 text-xs">…${escapeHtml(m.snippet)}…</div>
      </li>`).join('') : '<li class="text-gray-600 text-xs">None</li>'}</ul>
  `;
}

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
  const page = graph.pages[WikiCore.idFromPath(currentFilePath)];
  const doc = findDoc(otherId);
  const hit = doc && findAnyMention(doc.content, page);
  if (!hit) return;
  const link = hit.text.toLowerCase() === page.id ? `[[${page.id}]]` : `[[${page.id}|${hit.text}]]`;
  doc.content = doc.content.slice(0, hit.from) + link + doc.content.slice(hit.to);
  try {
    const writable = await doc.handle.createWritable();
    await writable.write(doc.content);
    await writable.close();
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
  const page = graph.pages[WikiCore.idFromPath(currentFilePath)];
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
      <div class="prose hover-prose">${renderWikiLinks(marked.parse(excerpt))}</div>`;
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
  const focus = currentFilePath ? WikiCore.idFromPath(currentFilePath) : null;
  graphView.setData(data, focus);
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
  const focus = WikiCore.idFromPath(currentFilePath);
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
        docs = [...recent.map(p => documents.find(d => d.path === p)).filter(Boolean), ...rest];
      } else {
        const direct = completeLinks(query).map(c => findDoc(c.id));
        const meta = documents.filter(d => !graph.pages[d.id.toLowerCase()] && d.path.toLowerCase().includes(q));
        const ranked = WikiCore.search(searchIndex, query, { k: 15 }).map(r => findDoc(r.id));
        docs = [...new Set([...direct, ...meta, ...ranked].filter(Boolean))];
      }
      const items = docs.slice(0, 30).map(d => {
        const page = graph.pages[d.id.toLowerCase()];
        const dec = getFileDecorations(d.name);
        return {
          label: page ? page.title : d.id,
          detail: page ? `${d.id} — ${WikiCore.summaryOf(page)}` : d.path,
          icon: dec.icon, color: dec.color,
          run: () => selectFile(d.path),
        };
      });
      const exact = docs.some(d => d.id.toLowerCase() === q || (graph.pages[d.id.toLowerCase()] || {}).title?.toLowerCase() === q);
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
  { label: 'Open home', icon: 'fa-house', run: () => openPage('moc-home') },
  { label: 'Open way of working', icon: 'fa-route', run: () => openPage('gde-way-of-working') },
  { label: 'Open index', icon: 'fa-list-ul', run: () => openPage('index') },
  { label: 'Open log', icon: 'fa-clock-rotate-left', run: () => openPage('log') },
  { label: 'Rebuild index', icon: 'fa-rotate', run: () => rebuildIndex() },
  { label: 'Lint wiki', icon: 'fa-stethoscope', run: () => openLintModal() },
  { label: 'Init wiki in this folder', icon: 'fa-wand-magic-sparkles', run: () => initWiki() },
  { label: 'Update AGENTS.md and CLAUDE.md to the latest template', icon: 'fa-file-arrow-up', run: () => updateSchema() },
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
      [`${WikiCore.WIKI_DIR}/moc-home.md`]: WikiCore.homeTemplate(),
      [`${WikiCore.WIKI_DIR}/gde-way-of-working.md`]: WikiCore.wayOfWorkingTemplate(),
    };
    for (const [path, content] of Object.entries(files)) {
      if (await fileExists(path)) continue;
      await writeFile(path, content);
      created.push(path);
    }
    const raw = await directoryHandle.getDirectoryHandle(WikiCore.RAW_DIR, { create: true });
    await raw.getDirectoryHandle('assets', { create: true });

    // Ship the CLI inside the wiki so agents can search it. Only possible when the
    // app is served over http(s); from file:// the agent falls back to index.md + grep.
    try {
      for (const name of ['wiki.mjs', 'wiki-core.js']) {
        const res = await fetch(name);
        if (!res.ok) throw new Error(`${name}: ${res.status}`);
        await writeFile(`${WikiCore.BIN_DIR}/${name}`, await res.text());
      }
      await writeFile(`${WikiCore.BIN_DIR}/package.json`, '{ "type": "commonjs" }\n');
      created.push(`${WikiCore.BIN_DIR}/`);
    } catch (e) {
      console.warn('CLI not installed (serve the app over http to enable it):', e);
    }

    hasWikiDir = true;
    openFolders.add(WikiCore.WIKI_DIR);
    await scanAndRenderDirectory();
    await rebuildIndex(true);
    showToast(`Wiki initialised: ${created.join(', ') || 'nothing new'}`);
    const start = findDoc('gde-way-of-working') || findDoc('moc-home') || findDoc('agents');
    if (start) selectFile(start.path);
  } catch (e) {
    console.error(e);
    showToast('Error initialising wiki.');
  }
}

// Rewrite AGENTS.md / CLAUDE.md with the current templates, keeping the old copies.
async function updateSchema() {
  if (!directoryHandle) return;
  if (!confirm('Replace AGENTS.md and CLAUDE.md with the latest templates?\n\nThe current versions are saved in .wiki/backup/.')) return;
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const templates = { 'AGENTS.md': WikiCore.AGENTS_TEMPLATE, 'CLAUDE.md': WikiCore.CLAUDE_TEMPLATE };
    const changed = [];
    for (const [path, content] of Object.entries(templates)) {
      const doc = documents.find(d => d.path === path);
      if (doc && doc.content === content) continue;
      if (doc) await writeFile(`.wiki/backup/${path}.${stamp}`, doc.content);
      await writeFile(path, content);
      changed.push(path);
    }
    await scanAndRenderDirectory();
    if (currentFilePath && changed.includes(currentFilePath)) selectFile(currentFilePath, { fromHistory: true });
    showToast(changed.length ? `Updated ${changed.join(' and ')} (old copies in .wiki/backup/)` : 'Already up to date');
  } catch (e) {
    console.error(e);
    showToast('Error updating the schema files.');
  }
}

async function rebuildIndex(silent = false) {
  if (!directoryHandle || !graph) return;
  try {
    const indexPath = `${wikiPrefix()}index.md`;
    const indexContent = WikiCore.renderIndex(graph);
    const handle = await writeFile(indexPath, indexContent);
    await writeFile(WikiCore.GRAPH_PATH, JSON.stringify(WikiCore.graphToJSON(graph), null, 2) + '\n');

    const existing = documents.find(d => d.path === indexPath);
    if (existing) {
      existing.content = indexContent;
      if (currentFilePath === indexPath) {
        editor.replaceDoc(indexContent);
        renderPreview(indexContent);
      }
    } else {
      documents.push({ id: 'index', name: 'index.md', path: indexPath, handle, content: indexContent });
      await scanAndRenderDirectory();
    }
    if (!silent) showToast(`Index rebuilt: ${Object.keys(graph.pages).length} pages`);
  } catch (e) {
    console.error(e);
    showToast('Error writing index.');
  }
}

// Keep index.md fresh while editing, but only in folders that already have one.
function scheduleIndexRebuild() {
  if (!findDoc('index')) return;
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
    wikiPrefix() + (def ? WikiCore.pageTemplate(type, title).filename : `${WikiCore.slugify(title)}.md`);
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
  document.getElementById('modalFolderName').innerText = directoryHandle.name + '/' + wikiPrefix();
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
    : { filename: `${WikiCore.slugify(title)}.md`, content: `# ${title}\n\n` };
  const path = wikiPrefix() + tpl.filename;

  try {
      if (await fileExists(path)) return showToast(`${path} already exists.`);
      await writeFile(path, tpl.content);

      closeModal();
      showToast(`Created ${path}`);

      // Re-scan to update the sidebar, then open the new page
      if (path.includes('/')) openFolders.add(path.split('/').slice(0, -1).join('/'));
      await scanAndRenderDirectory();
      scheduleIndexRebuild();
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
   await checkRecentFolder();
});


// --- 13. VIEW MODES, SHORTCUTS & RESIZER ---

function setViewMode(mode) {
  // Remember the line at the top of the visible pane to restore it after the switch
  const keepLine = editor && currentFilePath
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
    return;
  }
  if (!mod) return;
  const key = e.key.toLowerCase();
  let handled = true;
  if (key === 's') saveCurrentDoc();
  else if (key === 'o' && !e.shiftKey) openQuickSwitcher();
  else if (key === 'p' && !e.shiftKey) { if (directoryHandle) openCommandPalette(); }
  else if (key === 'g' && !e.shiftKey) toggleGraphView();
  else if (key === 'e' && !e.shiftKey) { if (currentFilePath) toggleReading(); }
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
