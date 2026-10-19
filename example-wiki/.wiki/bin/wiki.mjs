#!/usr/bin/env node
// Wiki CLI — lets any LLM agent search, read and maintain an LLM Wiki with few tokens.
// Usage: node wiki.mjs <command> [args] [--root DIR]
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const W = require('./wiki-core.js');
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const HELP = `Wiki CLI — LLM Wiki tooling

Usage: node wiki.mjs <command> [args] [--root DIR]

  init [dir] [--upgrade]        Scaffold a new wiki (raw/, wiki/, AGENTS.md, CLAUDE.md, index, log,
                                home, way of working, tooling). --upgrade rewrites AGENTS.md and
                                CLAUDE.md with the latest templates (old copies go to .wiki/backup/)
  search <query> [--k N] [--type T] [--json]
                                Rank pages for a query: id, summary, snippet, related pages.
                                Filters inside the query: tag:<tag> type:<type>
  context <query> [--budget TOKENS] [--k N]
                                Bundle of the best pages (full text) within a token budget
  show <id>                     Print a page plus its links and backlinks
  neighbors <id> [--depth N]    Pages linked to/from a page, up to N hops, with summaries
  tags                          Tags in use, with counts
  new <type> <title>            Create a page from template (${Object.keys(W.TYPES).join(', ')})
  index                         Rebuild wiki/index.md and ${W.GRAPH_PATH}
  lint [--json]                 Health check (exit code 1 if there are errors)
  log <op> <title> [--note TEXT ...]
                                Append an entry to wiki/log.md
  stats                         Page counts, tokens and health summary
`;

// --- ARGS ---

function parseArgs(argv) {
  const positional = [];
  const flags = { note: [] };
  const BOOLEAN = new Set(['json', 'upgrade', 'help']);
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
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (rel === `${W.RAW_DIR}/assets`) continue;
        walk(full);
      } else if (entry.name.toLowerCase().endsWith('.md')) {
        docs.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
      } else if (W.isRawPath(rel)) {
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

function rel(root, file) {
  return path.relative(root, file) || '.';
}

// --- COMMANDS ---

const commands = {
  init(root, [dir], flags) {
    const target = path.resolve(dir || root);
    fs.mkdirSync(path.join(target, W.RAW_DIR, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(target, W.WIKI_DIR), { recursive: true });

    const created = [];
    const files = {
      'AGENTS.md': W.AGENTS_TEMPLATE,
      'CLAUDE.md': W.CLAUDE_TEMPLATE,
      [`${W.WIKI_DIR}/log.md`]: W.LOG_TEMPLATE,
      [`${W.WIKI_DIR}/moc-home.md`]: W.homeTemplate(),
      [`${W.WIKI_DIR}/gde-way-of-working.md`]: W.wayOfWorkingTemplate(),
    };
    if (flags.upgrade) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      for (const name of ['AGENTS.md', 'CLAUDE.md']) {
        const file = path.join(target, name);
        if (!fs.existsSync(file)) continue;
        if (fs.readFileSync(file, 'utf8') === files[name]) continue;
        const backup = path.join(target, '.wiki', 'backup', `${name}.${stamp}`);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.renameSync(file, backup);
        created.push(`${name} (previous copy in ${path.relative(target, backup)})`);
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

    writeIndex(target, load(target));
    created.push(`${W.WIKI_DIR}/index.md`, W.GRAPH_PATH);

    console.log(`Wiki ready at ${target}`);
    for (const c of created) console.log(`  + ${c}`);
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
    const file = path.join(wikiDir(root), tpl.filename);
    if (!writeIfMissing(file, tpl.content)) return fail(`${rel(root, file)} already exists`);
    console.log(rel(root, file));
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
    const file = path.join(wikiDir(root), 'log.md');
    writeIfMissing(file, W.LOG_TEMPLATE);
    fs.appendFileSync(file, W.formatLogEntry(op, title, flags.note));
    console.log(`Logged to ${rel(root, file)}`);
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
