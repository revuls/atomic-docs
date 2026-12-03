#!/usr/bin/env node
// Wiki CLI — lets any LLM agent search, read and maintain an LLM Wiki with few tokens.
// Usage: node wiki.mjs <command> [args] [--root DIR]
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const W = require('./wiki-core.js');
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const HELP = `Wiki CLI — LLM Wiki tooling

Usage: node wiki.mjs <command> [args] [--root DIR]

  init [dir] [--upgrade]        Scaffold a new wiki (raw/, wiki/ with one folder per page type,
                                AGENTS.md, CLAUDE.md, index, log, way of working, tooling).
                                --upgrade rewrites AGENTS.md and CLAUDE.md with the latest templates
                                (old copies go to .wiki/backup/) and runs organize
  search <query> [--k N] [--type T] [--json]
                                Rank pages for a query: id, summary, snippet, related pages.
                                Filters inside the query: tag:<tag> type:<type>
  context <query> [--budget TOKENS] [--k N]
                                Bundle of the best pages (full text) within a token budget
  show <id>                     Print a page plus its links and backlinks
  neighbors <id> [--depth N]    Pages linked to/from a page, up to N hops, with summaries
  tags                          Tags in use, with counts
  new <type> <title>            Create a page in its folder, from template (${Object.keys(W.TYPES).join(', ')})
  organize [--dry-run]          Move every page to the folder of its type (wiki/concepts/, ...), fix
                                relative links and replace the old moc-home page with index.md
  index                         Rebuild wiki/index.md and ${W.GRAPH_PATH}
  lint [--json]                 Health check (exit code 1 if there are errors)
  log <op> <title> [--note TEXT ...]
                                Append an entry to wiki/log.md
  serve [dir ...] [--port N] [--copilot-bin PATH] [--claude-bin PATH] [--codex-bin PATH] [--use-api-keys]
                                Open the app at http://localhost:8791 with AI: your GitHub Copilot,
                                Claude Code or Codex (run it from the Atomic Docs folder).
                                Pass one wiki, several, or a folder that holds wikis
  install [dir ...] [--port N]  Create an icon that starts the server for those wikis and opens the app
  uninstall                     Remove that icon and its settings
  open                          What the icon does
  stats                         Page counts, tokens and health summary
`;

// --- ARGS ---

function parseArgs(argv) {
  const positional = [];
  const flags = { note: [] };
  const BOOLEAN = new Set(['json', 'upgrade', 'help', 'dry-run', 'use-api-keys', 'idle-exit']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      const value = BOOLEAN.has(key) || next === undefined || next.startsWith('--') ? true : (i++, next);
      if (key === 'note') flags.note.push(value);
      else flags[key] = value;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

// --- FILESYSTEM ---

function findRoot(explicit) {
  if (explicit) return path.resolve(explicit);
  // When installed inside a wiki at .wiki/bin/, the wiki is two levels up.
  if (SCRIPT_DIR.split(path.sep).slice(-2).join('/') === W.BIN_DIR) {
    return path.resolve(SCRIPT_DIR, '..', '..');
  }
  let dir = process.cwd();
  while (true) {
    if (fs.existsSync(path.join(dir, 'AGENTS.md')) || fs.existsSync(path.join(dir, W.WIKI_DIR))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

function wikiDir(root) {
  const dir = path.join(root, W.WIKI_DIR);
  return fs.existsSync(dir) ? dir : root;
}

function scan(root) {
  const docs = [];
  const rawFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (W.isIgnoredDir(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (rel === `${W.RAW_DIR}/assets`) continue;
        walk(full);
      } else if (W.isMarkdownPath(entry.name)) {
        docs.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
      } else if (W.isRawSourcePath(rel)) {
        rawFiles.push(rel);
      }
    }
  };
  walk(root);
  return { docs, rawFiles };
}

function load(root) {
  const { docs, rawFiles } = scan(root);
  return W.buildGraph(docs, rawFiles);
}

function writeIfMissing(file, content) {
  if (fs.existsSync(file)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return true;
}

function writeIndex(root, graph) {
  const indexFile = path.join(wikiDir(root), 'index.md');
  const graphFile = path.join(root, W.GRAPH_PATH);
  fs.mkdirSync(path.dirname(graphFile), { recursive: true });
  fs.writeFileSync(indexFile, W.renderIndex(graph));
  fs.writeFileSync(graphFile, JSON.stringify(W.graphToJSON(graph), null, 2) + '\n');
  return { indexFile, graphFile };
}

function backup(root, file, name) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = path.join(root, '.wiki', 'backup', `${name}.${stamp}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(file, target);
  return rel(root, target);
}

function appendLog(root, op, title, notes) {
  const file = path.join(wikiDir(root), 'log.md');
  writeIfMissing(file, W.LOG_TEMPLATE);
  fs.appendFileSync(file, W.formatLogEntry(op, title, notes));
  return file;
}

function organize(root, dryRun) {
  const { docs, rawFiles } = scan(root);
  const plan = W.planOrganize(docs, W.buildGraph(docs, rawFiles));
  const verb = dryRun ? 'would ' : '';

  for (const { from, to, content, changed } of plan.files) {
    if (from !== to) console.log(`  ${verb}move ${from} -> ${to}`);
    else console.log(`  ${verb}update links in ${from}`);
    if (dryRun) continue;
    const target = path.join(root, to);
    if (from !== to) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(path.join(root, from), target);
      // Drop the folders the move left empty, up to wiki/.
      for (let dir = path.dirname(path.join(root, from)); dir.startsWith(wikiDir(root) + path.sep); dir = path.dirname(dir)) {
        if (fs.readdirSync(dir).length) break;
        fs.rmdirSync(dir);
      }
    }
    if (changed) fs.writeFileSync(target, content);
  }
  if (plan.retired) {
    const saved = dryRun ? '.wiki/backup/' : backup(root, path.join(root, plan.retired), 'moc-home.md');
    console.log(`  ${verb}retire ${plan.retired}, index.md is the entry point (copy in ${saved})`);
  }
  for (const c of plan.conflicts) console.log(`  skipped ${c.from}: ${c.to} already exists`);

  const notes = W.organizeNotes(plan);
  if (notes.length && !dryRun) appendLog(root, 'refactor', 'Organize pages into folders', notes);
  return plan.files.length + plan.conflicts.length + (plan.retired ? 1 : 0);
}

function rel(root, file) {
  return path.relative(root, file) || '.';
}

// --- COMMANDS ---

const commands = {
  init(root, [dir], flags) {
    const target = path.resolve(dir || root);
    fs.mkdirSync(path.join(target, W.RAW_DIR, 'assets'), { recursive: true });
    for (const type of Object.keys(W.TYPES)) fs.mkdirSync(path.join(target, W.typeDir(type)), { recursive: true });

    const created = [];
    const files = {
      'AGENTS.md': W.AGENTS_TEMPLATE,
      'CLAUDE.md': W.CLAUDE_TEMPLATE,
      [`${W.WIKI_DIR}/log.md`]: W.LOG_TEMPLATE,
      ...W.GIT_FILES,
    };
    // It may already exist in another folder (older wikis were flat).
    if (!load(target).pages[W.WAY_OF_WORKING_ID]) {
      files[W.pagePath('guide', W.WAY_OF_WORKING_ID)] = W.wayOfWorkingTemplate();
    }
    if (flags.upgrade) {
      for (const name of ['AGENTS.md', 'CLAUDE.md']) {
        const file = path.join(target, name);
        if (!fs.existsSync(file)) continue;
        if (fs.readFileSync(file, 'utf8') === files[name]) continue;
        created.push(`${name} (previous copy in ${backup(target, file, name)})`);
      }
    }
    for (const [name, content] of Object.entries(files)) {
      if (writeIfMissing(path.join(target, name), content) && !created.some(c => c.startsWith(name))) created.push(name);
    }

    // Install the tooling inside the wiki so agents can run it from there.
    const bin = path.join(target, W.BIN_DIR);
    fs.mkdirSync(bin, { recursive: true });
    if (path.resolve(bin) !== SCRIPT_DIR) {
      fs.copyFileSync(path.join(SCRIPT_DIR, 'wiki.mjs'), path.join(bin, 'wiki.mjs'));
      fs.copyFileSync(path.join(SCRIPT_DIR, 'wiki-core.js'), path.join(bin, 'wiki-core.js'));
    }
    fs.writeFileSync(path.join(bin, 'package.json'), '{ "type": "commonjs" }\n');
    created.push(`${W.BIN_DIR}/`);

    if (flags.upgrade) organize(target, false);
    writeIndex(target, load(target));
    created.push(`${W.WIKI_DIR}/index.md`, W.GRAPH_PATH);

    console.log(`Wiki ready at ${target}`);
    for (const c of created) console.log(`  + ${c}`);
    const tracked = spawnSync('git', ['ls-files', W.GRAPH_PATH], { cwd: target, encoding: 'utf8' });
    if (tracked.status === 0 && tracked.stdout.trim()) {
      console.log(`\n${W.GRAPH_PATH} is generated and no longer belongs in git. Stop tracking it with:\n  git rm --cached ${W.GRAPH_PATH}`);
    }
    console.log(`\nNext: drop sources into raw/ and ask your agent to "ingest raw/<file> following AGENTS.md".`);
  },

  search(root, args, flags) {
    const query = args.join(' ');
    if (!query) return fail('search needs a query');
    const index = W.buildSearchIndex(load(root));
    const k = Number(flags.k) || 15;
    const all = W.search(index, query, { k: 100000, type: flags.type || null });
    const results = all.slice(0, k);
    if (flags.json) return console.log(JSON.stringify(results, null, 2));
    if (!results.length) return console.log(`No pages match "${query}". Try other words or read wiki/index.md.`);
    results.forEach((r, i) => {
      console.log(`${i + 1}. [[${r.id}]] ${r.title}  (${r.type || '?'}, ${r.tokens} tkn, score ${r.score})`);
      console.log(`   path: ${r.path}`);
      if (r.summary) console.log(`   ${r.summary}`);
      if (r.snippet && r.snippet !== r.summary) console.log(`   > ${r.snippet}`);
      if (r.related.length) console.log(`   related: ${r.related.join(', ')}`);
    });
    if (all.length > k) console.log(`\n+${all.length - k} more matching pages (use --k ${all.length} to see them all).`);
  },

  context(root, args, flags) {
    const query = args.join(' ');
    if (!query) return fail('context needs a query');
    const index = W.buildSearchIndex(load(root));
    process.stdout.write(W.contextPack(index, query, {
      budget: Number(flags.budget) || 10000,
      k: Number(flags.k) || 20,
    }));
  },

  show(root, [id]) {
    if (!id) return fail('show needs a page id');
    const graph = load(root);
    const page = graph.pages[id.toLowerCase().replace(/\.md$/, '')];
    if (!page) return fail(`No page "${id}". Try: node wiki.mjs search "${id}"`);
    process.stdout.write(fs.readFileSync(path.join(root, page.path), 'utf8').trimEnd() + '\n\n');
    console.log('---');
    console.log(`path:      ${page.path}`);
    console.log(`links:     ${page.links.join(', ') || '(none)'}`);
    console.log(`backlinks: ${page.backlinks.join(', ') || '(none)'}`);
    if (page.broken.length) console.log(`broken:    ${page.broken.join(', ')}`);
  },

  neighbors(root, [id], flags) {
    if (!id) return fail('neighbors needs a page id');
    const graph = load(root);
    const start = id.toLowerCase().replace(/\.md$/, '');
    if (!graph.pages[start]) return fail(`No page "${id}". Try: node wiki.mjs search "${id}"`);
    const depth = Number(flags.depth) || 1;
    const seen = new Set([start]);
    let frontier = [start];
    for (let d = 1; d <= depth && frontier.length; d++) {
      const next = [];
      for (const from of frontier) {
        const p = graph.pages[from];
        for (const n of new Set([...p.links, ...p.backlinks])) {
          if (!seen.has(n)) { seen.add(n); next.push(n); }
        }
      }
      if (!next.length) break;
      console.log(`${d === 1 ? 'Directly connected' : `${d} hops away`} (${next.length}):`);
      for (const n of next.sort()) {
        const p = graph.pages[n];
        const dir = d === 1 ? (graph.pages[start].links.includes(n) ? (p.links.includes(start) ? '<->' : '-> ') : '<- ') : '   ';
        console.log(`  ${dir} [[${n}]] (${p.type || '?'}, ${p.tokens} tkn) — ${W.summaryOf(p)}`);
      }
      frontier = next;
    }
    if (seen.size === 1) console.log('No connected pages.');
  },

  tags(root) {
    const counts = new Map();
    for (const p of Object.values(load(root).pages)) {
      for (const t of p.tags) counts.set(t.toLowerCase(), (counts.get(t.toLowerCase()) || 0) + 1);
    }
    if (!counts.size) return console.log('No tags yet.');
    for (const [t, n] of [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      console.log(`${String(n).padStart(4)}  ${t}`);
    }
  },

  new(root, [type, ...titleParts]) {
    const title = titleParts.join(' ');
    if (!W.TYPES[type] || !title) return fail(`usage: new <${Object.keys(W.TYPES).join('|')}> <title>`);
    const tpl = W.pageTemplate(type, title);
    const existing = load(root).pages[tpl.id];
    if (existing) return fail(`[[${tpl.id}]] already exists in ${existing.path}`);
    const file = path.join(root, W.pagePath(type, tpl.id, fs.existsSync(path.join(root, W.WIKI_DIR))));
    if (!writeIfMissing(file, tpl.content)) return fail(`${rel(root, file)} already exists`);
    console.log(rel(root, file));
  },

  organize(root, args, flags) {
    const dryRun = !!flags['dry-run'];
    if (!organize(root, dryRun)) return console.log('Nothing to organize: every page is in its folder.');
    if (!dryRun) writeIndex(root, load(root));
  },

  index(root) {
    const graph = load(root);
    const { indexFile, graphFile } = writeIndex(root, graph);
    console.log(`Indexed ${Object.keys(graph.pages).length} pages, ${graph.raw.length} raw sources.`);
    console.log(`  ${rel(root, indexFile)}\n  ${rel(root, graphFile)}`);
  },

  lint(root, args, flags) {
    const issues = W.lint(load(root));
    if (flags.json) console.log(JSON.stringify(issues, null, 2));
    else console.log(W.lintToMarkdown(issues));
    if (issues.some(i => i.severity === 'error')) process.exitCode = 1;
  },

  log(root, [op, ...titleParts], flags) {
    const title = titleParts.join(' ');
    if (!op || !title) return fail('usage: log <op> <title> [--note TEXT ...]');
    const file = appendLog(root, op, title, flags.note);
    console.log(`Logged to ${rel(root, file)}`);
  },

  async serve(root, args, flags) {
    const dirs = (args.length ? args : [root]).map(dir => path.resolve(dir));
    const missing = dirs.find(dir => !fs.existsSync(dir));
    if (missing) return fail(`${missing} does not exist`);
    if (!fs.existsSync(path.join(SCRIPT_DIR, 'serve.mjs'))) return fail(`run it from the Atomic Docs folder: node wiki.mjs serve "${dirs[0]}"`);
    const { serve, findWikis } = await import('./serve.mjs');
    if (!findWikis(dirs).length) return fail(`there is no wiki in ${dirs.join(', ')}. Pass its folder: node wiki.mjs serve ~/my-wiki`);
    const text = (value) => (typeof value === 'string' ? value : undefined);
    await serve({
      dirs,
      tools: { load, writeIndex, appendLog },
      port: Number(flags.port) || 8791,
      bins: { copilot: text(flags['copilot-bin']), claude: text(flags['claude-bin']), codex: text(flags['codex-bin']) },
      useApiKeys: !!flags['use-api-keys'],
      idleExit: !!flags['idle-exit'],
    });
  },

  async install(root, args, flags) {
    const launcher = await appModule('launcher.mjs');
    if (!launcher) return;
    const before = launcher.readConfig();
    const dirs = args.length ? args.map(dir => path.resolve(dir)) : before?.dirs;
    const { findWikis } = await import('./serve.mjs');
    if (!dirs || !findWikis(dirs).length) return fail('pass the folders of your wikis: node wiki.mjs install ~/my-wiki');
    const shortcut = launcher.install({ dirs, port: Number(flags.port) || before?.port || 8791 });
    console.log(`Created ${shortcut}\n\nOpen "Atomic Docs" from the applications of your computer. It starts the server for:`);
    for (const { root: wiki } of findWikis(dirs)) console.log(`  ${wiki}`);
    console.log('\nRun install again to change the wikis, or if you move this folder or update Node.');
  },

  async uninstall() {
    const launcher = await appModule('launcher.mjs');
    if (!launcher) return;
    const removed = launcher.uninstall();
    console.log(removed.length ? `Removed:\n${removed.map(f => `  ${f}`).join('\n')}\n\nYour wikis have not been touched.` : 'It was not installed.');
  },

  async open() {
    const launcher = await appModule('launcher.mjs');
    if (launcher && !await launcher.open()) process.exitCode = 1;
  },

  stats(root) {
    const graph = load(root);
    const groups = W.groupByType(graph);
    const pages = Object.values(graph.pages);
    const issues = W.lint(graph);
    const count = (code) => issues.filter(i => i.code === code).length;
    console.log(`Root: ${root}`);
    console.log(`Pages: ${pages.length} (~${pages.reduce((n, p) => n + p.tokens, 0)} tokens)`);
    for (const [type, list] of Object.entries(groups)) if (list.length) console.log(`  ${type.padEnd(10)} ${list.length}`);
    console.log(`Raw sources: ${graph.raw.length} (${count('not-ingested')} not ingested)`);
    console.log(`Links: ${pages.reduce((n, p) => n + p.links.length, 0)} · broken ${count('broken-link')} · orphans ${count('orphan')}`);
  },
};

// Parts that are only in the Atomic Docs folder, not in the copy inside each wiki.
async function appModule(name) {
  if (fs.existsSync(path.join(SCRIPT_DIR, name))) return import(`./${name}`);
  fail('run this from the Atomic Docs folder');
}

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exitCode = 2;
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const [command, ...args] = positional;
if (!command || flags.help || !commands[command]) {
  console.log(HELP);
  if (command && !commands[command]) process.exitCode = 2;
} else {
  commands[command](findRoot(flags.root), args, flags);
}
