// Wiki Core — shared by the browser app (window.WikiCore) and the CLI (require).
// Implements the "LLM Wiki" pattern: parse pages, build the link graph,
// rank pages for a query (BM25), lint the wiki and render index/log files.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WikiCore = api;
})(typeof self !== 'undefined' ? self : this, function () {

  // --- 1. CONVENTIONS ---

  // Order here is the order of sections in index.md.
  const TYPES = {
    moc:       { prefix: 'moc-', label: 'Maps of Content', hint: 'Hub pages that organise a topic' },
    concept:   { prefix: 'con-', label: 'Concepts', hint: 'One idea, defined and explained' },
    entity:    { prefix: 'ent-', label: 'Entities', hint: 'A person, product, team, system or place' },
    guide:     { prefix: 'gde-', label: 'Guides', hint: 'How to do something, step by step' },
    reference: { prefix: 'ref-', label: 'References', hint: 'Facts, specs, tables, APIs' },
    adr:       { prefix: 'adr-', label: 'Decisions', hint: 'A decision, its context and consequences' },
    synthesis: { prefix: 'syn-', label: 'Syntheses', hint: 'Comparisons and answers filed back from queries' },
    source:    { prefix: 'src-', label: 'Sources', hint: 'Summary of one raw source' },
  };

  // Files that describe the wiki rather than being part of it.
  const META_IDS = new Set(['index', 'log', 'agents', 'claude', 'readme']);

  const MARKDOWN_RE = /\.(md|markdown)$/i;
  const IGNORED_DIRS = new Set(['node_modules', 'venv', '__pycache__']);

  const WIKI_DIR = 'wiki';
  const RAW_DIR = 'raw';
  const BIN_DIR = '.wiki/bin';
  const GRAPH_PATH = '.wiki/graph.json';

  function today() {
    return new Date().toISOString().slice(0, 10);
  }

  function slugify(text) {
    return String(text)
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function idFromPath(path) {
    const base = path.split('/').pop();
    return base.replace(MARKDOWN_RE, '').toLowerCase();
  }

  function isRawPath(path) {
    return path.split('/')[0] === RAW_DIR;
  }

  function isMarkdownPath(path) {
    return MARKDOWN_RE.test(path);
  }

  // Folders that are never part of the wiki: hidden ones and dependency caches.
  function isIgnoredDir(name) {
    return name.startsWith('.') || IGNORED_DIRS.has(name);
  }

  function isOutsideWiki(path) {
    const parts = path.split('/');
    return parts.slice(0, -1).some(isIgnoredDir) ||
      parts[parts.length - 1].startsWith('.') ||
      path.startsWith(`${RAW_DIR}/assets/`);
  }

  // Markdown files that become pages in the graph, index and search.
  function isIndexedPath(path) {
    return isMarkdownPath(path) && !isOutsideWiki(path);
  }

  // Non-markdown originals tracked by lint as "not ingested".
  function isRawSourcePath(path) {
    return isRawPath(path) && !isMarkdownPath(path) && !isOutsideWiki(path);
  }

  function typeFromId(id) {
    for (const [type, def] of Object.entries(TYPES)) {
      if (id.startsWith(def.prefix)) return type;
    }
    return null;
  }

  function estimateTokens(text) {
    if (!text) return 0;
    return Math.ceil(text.length / 4);
  }

  // --- 2. PARSING ---

  function unquote(s) {
    s = s.trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1);
    }
    return s;
  }

  // List values may be written as `[a, b]`, `[[a]], [[b]]` or a `- a` block.
  function cleanListItem(s) {
    return unquote(s).replace(/^\[\[|\]\]$/g, '').trim();
  }

  // Minimal YAML subset: `key: value`, `key: [a, b]` and `- item` lists.
  function parseFrontmatter(text) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text || '');
    if (!m) return { data: {}, body: text || '', hasFrontmatter: false };

    const data = {};
    let lastKey = null;
    for (const line of m[1].split(/\r?\n/)) {
      if (!line.trim() || line.trim().startsWith('#')) continue;

      const item = /^\s*-\s+(.*)$/.exec(line);
      if (item && lastKey) {
        if (!Array.isArray(data[lastKey])) data[lastKey] = [];
        data[lastKey].push(cleanListItem(item[1]));
        continue;
      }

      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      lastKey = kv[1];
      const value = kv[2].trim();
      if (value.startsWith('[') && value.endsWith(']')) {
        data[lastKey] = value.replace(/^\[|\]$/g, '').split(',').map(cleanListItem).filter(Boolean);
      } else {
        data[lastKey] = unquote(value);
      }
    }
    return { data, body: text.slice(m[0].length), hasFrontmatter: true };
  }

  function asList(value) {
    if (Array.isArray(value)) return value.filter(Boolean);
    if (typeof value === 'string' && value.trim()) return [cleanListItem(value)];
    return [];
  }

  function stripCode(markdown) {
    return markdown.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  }

  // [[target]], [[target|alias]], [[target#heading]]
  function parseLink(inner) {
    const [left, alias] = inner.split('|');
    const [target, heading] = left.split('#');
    return {
      target: target.trim().replace(MARKDOWN_RE, '').toLowerCase(),
      heading: heading ? heading.trim() : null,
      alias: alias ? alias.trim() : null,
    };
  }

  function extractLinks(markdown) {
    const links = [];
    const re = /\[\[([^\[\]\n]+?)\]\]/g;
    let m;
    const text = stripCode(markdown);
    while ((m = re.exec(text))) links.push(parseLink(m[1]));
    return links;
  }

  function firstHeading(body) {
    const m = /^#\s+(.+)$/m.exec(body);
    return m ? m[1].trim() : null;
  }

  // Fallback summary: first prose paragraph, trimmed to ~160 chars.
  function firstParagraph(body) {
    const blocks = stripCode(body).split(/\n\s*\n/);
    for (const block of blocks) {
      const t = block.trim();
      if (!t || /^(#|>|-|\*|\||\d+\.)/.test(t)) continue;
      const flat = t.replace(/\s+/g, ' ').replace(/\[\[([^\]|]+\|)?([^\]]+)\]\]/g, '$2');
      return flat.length > 160 ? flat.slice(0, 157) + '...' : flat;
    }
    return '';
  }

  // --- 3. GRAPH ---

  // docs: [{ path, content }], rawFiles: ['raw/foo.pdf', ...] (non-markdown sources)
  function buildGraph(docs, rawFiles = []) {
    const pages = {};
    const bodies = {};
    const duplicates = [];
    const raw = new Set(rawFiles);
    const meta = [];

    for (const doc of docs) {
      if (isRawPath(doc.path)) { raw.add(doc.path); continue; }
      const id = idFromPath(doc.path);
      if (META_IDS.has(id)) { meta.push(doc.path); continue; }
      if (pages[id]) { duplicates.push({ id, paths: [pages[id].path, doc.path] }); continue; }

      const { data, body, hasFrontmatter } = parseFrontmatter(doc.content);
      bodies[id] = body;
      pages[id] = {
        id,
        path: doc.path,
        type: data.type || typeFromId(id),
        title: data.title || firstHeading(body) || id,
        summary: data.summary || '',
        aliases: asList(data.aliases),
        autoSummary: data.summary ? '' : firstParagraph(body),
        tags: asList(data.tags),
        sources: asList(data.sources).map(s => s.toLowerCase()),
        raw: asList(data.raw),
        updated: data.updated || '',
        tokens: estimateTokens(doc.content),
        hasFrontmatter,
        rawLinks: extractLinks(body),
        links: [],
        broken: [],
        backlinks: [],
      };
    }

    for (const page of Object.values(pages)) {
      const out = new Set();
      const broken = new Set();
      for (const link of page.rawLinks) {
        if (link.target === page.id) continue;
        if (pages[link.target]) out.add(link.target);
        else if (!META_IDS.has(link.target)) broken.add(link.target);
      }
      for (const src of page.sources) {
        if (pages[src]) out.add(src);
        else broken.add(src);
      }
      page.links = [...out];
      page.broken = [...broken];
      delete page.rawLinks;
    }
    for (const page of Object.values(pages)) {
      for (const target of page.links) pages[target].backlinks.push(page.id);
    }

    return { pages, bodies, raw: [...raw].sort(), meta, duplicates };
  }

  function summaryOf(page) {
    return page.summary || page.autoSummary || '';
  }

  function groupByType(graph) {
    const groups = {};
    for (const type of Object.keys(TYPES)) groups[type] = [];
    groups.other = [];
    for (const page of Object.values(graph.pages)) {
      (TYPES[page.type] ? groups[page.type] : groups.other).push(page);
    }
    for (const list of Object.values(groups)) list.sort((a, b) => a.id.localeCompare(b.id));
    return groups;
  }

  // Machine-readable graph for agents and tools (no page bodies).
  function graphToJSON(graph) {
    const pages = Object.values(graph.pages)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(p => ({
        id: p.id, path: p.path, type: p.type, title: p.title, summary: summaryOf(p), aliases: p.aliases,
        tags: p.tags, sources: p.sources, raw: p.raw, updated: p.updated, tokens: p.tokens,
        links: p.links, backlinks: p.backlinks, broken: p.broken,
      }));
    return { generated: today(), pageCount: pages.length, pages, raw: graph.raw };
  }

  // --- 4. SEARCH (BM25 with field weights) ---

  const STOPWORDS = new Set((
    'a an and are as at be by for from has have how in is it its of on or that the this to was were what when where which who why with ' +
    'al algo como con de del el en es esta este esto la las lo los mas o para pero por que se sin sobre su sus un una uno y'
  ).split(' '));

  function stem(token) {
    if (token.length > 4 && token.endsWith('es')) return token.slice(0, -2);
    if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
    return token;
  }

  function tokenize(text) {
    return String(text || '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(t => t.length > 1 && !STOPWORDS.has(t))
      .map(stem);
  }

  const FIELD_WEIGHTS = { title: 3, id: 2, summary: 2, tags: 2, body: 1 };

  function buildSearchIndex(graph) {
    const docs = [];
    const df = new Map();
    let totalLen = 0;

    for (const page of Object.values(graph.pages)) {
      const tf = new Map();
      const add = (text, weight) => {
        for (const t of tokenize(text)) tf.set(t, (tf.get(t) || 0) + weight);
      };
      add(page.title, FIELD_WEIGHTS.title);
      add(page.aliases.join(' '), FIELD_WEIGHTS.title);
      add(page.id.replace(/^[a-z]{3}-/, ''), FIELD_WEIGHTS.id);
      add(summaryOf(page), FIELD_WEIGHTS.summary);
      add(page.tags.join(' '), FIELD_WEIGHTS.tags);
      const body = graph.bodies[page.id] || '';
      add(body, FIELD_WEIGHTS.body);

      const len = tokenize(body).length + 10;
      totalLen += len;
      for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
      docs.push({ id: page.id, tf, len });
    }
    return { docs, df, N: docs.length, avgdl: docs.length ? totalLen / docs.length : 1, graph };
  }

  // Exact terms count fully; vocabulary words that start with a query term count half
  // (so "auth" also finds "authentication").
  function expandQuery(index, query) {
    const terms = new Map();
    for (const t of tokenize(query)) {
      if (index.df.has(t)) terms.set(t, 1);
      if (t.length >= 3) {
        let added = 0;
        for (const v of index.df.keys()) {
          if (v !== t && v.startsWith(t) && !terms.has(v)) {
            terms.set(v, 0.5);
            if (++added >= 5) break;
          }
        }
      }
    }
    return terms;
  }

  function snippetFor(body, queryTerms) {
    let best = '', bestHits = 0;
    for (const line of body.replace(/```[\s\S]*?```/g, ' ').split('\n')) {
      if (/^\s*#/.test(line)) continue;
      const toks = new Set(tokenize(line));
      let hits = 0;
      for (const t of queryTerms.keys()) if (toks.has(t)) hits++;
      if (hits > bestHits) { bestHits = hits; best = line.trim(); }
    }
    best = best.replace(/^[>\-*\s]+/, '').replace(/`/g, '');
    return best.length > 200 ? best.slice(0, 197) + '...' : best;
  }

  // `tag:x` and `type:y` in the query filter results; the rest is ranked text.
  function parseFilters(query) {
    const filters = { tags: [], type: null };
    const text = String(query).replace(/\b(tag|type):(\S+)/gi, (m, key, value) => {
      if (key.toLowerCase() === 'tag') filters.tags.push(value.replace(/^#/, '').toLowerCase());
      else filters.type = value.toLowerCase();
      return ' ';
    });
    return { text: text.trim(), filters };
  }

  function search(index, query, { k = 8, type = null } = {}) {
    const { text, filters } = parseFilters(query);
    type = type || filters.type;
    const matchesFilters = (page) =>
      (!type || page.type === type) &&
      filters.tags.every(t => page.tags.some(pt => pt.toLowerCase() === t));

    const terms = expandQuery(index, text);
    if (!terms.size && (text || (!type && !filters.tags.length))) return [];
    const k1 = 1.2, b = 0.75;
    const scored = [];

    for (const doc of index.docs) {
      const page = index.graph.pages[doc.id];
      if (!matchesFilters(page)) continue;
      if (!terms.size) { scored.push({ id: doc.id, score: 0 }); continue; }
      let score = 0;
      for (const [t, w] of terms) {
        const tf = doc.tf.get(t);
        if (!tf) continue;
        const df = index.df.get(t);
        const idf = Math.log(1 + (index.N - df + 0.5) / (df + 0.5));
        score += w * idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * doc.len / index.avgdl));
      }
      if (score > 0) scored.push({ id: doc.id, score });
    }

    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const top = scored.slice(0, k);
    const inResults = new Set(top.map(r => r.id));

    return top.map(r => {
      const page = index.graph.pages[r.id];
      const related = [...new Set([...page.links, ...page.backlinks])].filter(id => !inResults.has(id));
      return {
        id: page.id,
        title: page.title,
        type: page.type,
        path: page.path,
        summary: summaryOf(page),
        score: Math.round(r.score * 100) / 100,
        tokens: page.tokens,
        snippet: snippetFor(index.graph.bodies[page.id] || '', terms),
        related: related.slice(0, 5),
      };
    });
  }

  // Token-budgeted bundle for pasting into a chat LLM: full pages in rank order
  // until the budget is spent, then summaries only.
  function contextPack(index, query, { budget = 6000, k = 10 } = {}) {
    const results = search(index, query, { k });
    const header = [
      `# Wiki context for: "${query}"`,
      '',
      'Pages from a curated wiki, ranked by relevance. Answer from them and cite pages as [[id]].',
      'If they do not contain the answer, say so instead of guessing.',
      '',
      '',
    ].join('\n');
    let used = estimateTokens(header);
    const full = [];
    const rest = [];

    for (const r of results) {
      const body = (index.graph.bodies[r.id] || '').trim();
      const block = `---\n\n## [[${r.id}]] ${r.title}\n_${r.summary}_\n\n${body}\n`;
      const cost = estimateTokens(block);
      if (used + cost <= budget) { full.push(block); used += cost; }
      else rest.push(r);
    }

    let out = header + full.join('\n');
    if (rest.length) {
      out += '\n---\n\n## Also relevant (not included, ask for them if needed)\n';
      out += rest.map(r => `- [[${r.id}]] — ${r.summary} (${r.tokens} tkn)`).join('\n') + '\n';
    }
    if (!results.length) out += '_No matching pages._\n';
    return out;
  }

  // --- 5. LINT ---

  function lint(graph) {
    const issues = [];
    const add = (severity, code, id, message) => issues.push({ severity, code, id, message });
    const pages = Object.values(graph.pages);
    const wanted = new Map();

    for (const dup of graph.duplicates) {
      add('error', 'duplicate-id', dup.id, `Same id in ${dup.paths.join(' and ')}. Ids must be unique.`);
    }

    const ingested = new Set();
    for (const page of pages) {
      page.raw.forEach(r => ingested.add(r.replace(/^\.?\//, '')));

      for (const target of page.broken) {
        add('error', 'broken-link', page.id, `Links to [[${target}]], which does not exist.`);
        wanted.set(target, (wanted.get(target) || 0) + 1);
      }
      if (!page.hasFrontmatter) add('warn', 'no-frontmatter', page.id, 'Missing YAML frontmatter.');
      if (!page.summary) add('warn', 'no-summary', page.id, 'Missing `summary:` — the index and search rely on it.');
      if (!page.type) add('warn', 'no-type', page.id, 'No `type:` and no known prefix (con-, ent-, src-...).');
      if (!page.backlinks.length && page.type !== 'moc') {
        add('warn', 'orphan', page.id, 'No page links here. Link it from a related page or a MOC.');
      }
      if (!page.links.length) add('info', 'dead-end', page.id, 'Links to nothing. Add a "Related" section.');
      if (page.type === 'source' && !page.raw.length) {
        add('info', 'source-without-raw', page.id, 'Source page without `raw:` path to the original.');
      }

      // A page is possibly stale if one of its sources was updated after it.
      if (page.updated) {
        for (const src of page.sources) {
          const s = graph.pages[src];
          if (s && s.updated && s.updated > page.updated) {
            add('warn', 'stale', page.id, `Source [[${src}]] was updated (${s.updated}) after this page (${page.updated}).`);
          }
        }
      }
    }

    for (const rawPath of graph.raw) {
      if (!ingested.has(rawPath)) {
        add('warn', 'not-ingested', rawPath, 'Raw source not referenced by any page `raw:` field. Ingest it.');
      }
    }
    for (const [target, count] of wanted) {
      if (count >= 2) add('info', 'wanted-page', target, `Referenced by ${count} pages but missing. Good candidate for a new page.`);
    }

    const order = { error: 0, warn: 1, info: 2 };
    issues.sort((a, b) => order[a.severity] - order[b.severity] || a.code.localeCompare(b.code));
    return issues;
  }

  function lintToMarkdown(issues) {
    if (!issues.length) return 'Wiki lint: no issues found.';
    const lines = ['# Wiki lint report', '', `${issues.length} issues. Fix them following AGENTS.md, then rebuild the index.`, ''];
    for (const i of issues) lines.push(`- **${i.severity}** \`${i.code}\` ${i.id}: ${i.message}`);
    return lines.join('\n');
  }

  // --- 6. GENERATED FILES ---

  function renderIndex(graph) {
    const groups = groupByType(graph);
    const pages = Object.values(graph.pages);
    const totalTokens = pages.reduce((n, p) => n + p.tokens, 0);
    const lines = [
      '# Wiki Index',
      '',
      `> Generated ${today()} · ${pages.length} pages · ~${totalTokens} tokens total. Do not edit by hand: rebuild it with the app or \`node ${BIN_DIR}/wiki.mjs index\`.`,
      '>',
      '> **LLM: read this file first.** Open every page whose summary or aliases look relevant, then follow their [[links]] as far as the question needs. Each line: `[[id]] — summary · aka aliases · tags · size`.',
      '',
    ];

    const labels = { ...Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [k, v.label])), other: 'Other' };
    for (const [type, list] of Object.entries(groups)) {
      if (!list.length) continue;
      lines.push(`## ${labels[type]} (${list.length})`, '');
      for (const p of list) {
        const meta = [];
        if (p.aliases.length) meta.push(`aka ${p.aliases.join(', ')}`);
        if (p.tags.length) meta.push(p.tags.join(', '));
        meta.push(`${p.tokens} tkn`);
        const summary = summaryOf(p) || '_(no summary)_';
        lines.push(`- [[${p.id}]] — ${summary} · ${meta.join(' · ')}`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  function formatLogEntry(op, title, notes = []) {
    const lines = [`## [${today()}] ${op} | ${title}`];
    for (const n of notes) lines.push(`- ${n}`);
    return '\n' + lines.join('\n') + '\n';
  }

  function pageTemplate(type, title) {
    const def = TYPES[type];
    const id = (def ? def.prefix : '') + slugify(title);
    const fm = [
      '---',
      `id: ${id}`,
      `type: ${type}`,
      `title: ${title}`,
      'summary: ',
      'aliases: []',
      'tags: []',
    ];
    if (type === 'source') fm.push('raw: ', 'url: ', 'author: ', 'date: ');
    else fm.push('sources: []');
    fm.push(`updated: ${today()}`, '---', '');

    const bodies = {
      source: '## Summary\n\n\n## Key takeaways\n\n- \n\n## Notable quotes or data\n\n- \n\n## Open questions\n\n- \n\n## Pages updated from this source\n\n- \n',
      moc: '## Overview\n\n\n## Pages\n\n- \n',
      adr: '## Context\n\n\n## Decision\n\n\n## Consequences\n\n\n## Related\n\n- \n',
      guide: '## When to use\n\n\n## Steps\n\n1. \n\n## Related\n\n- \n',
      entity: '## Overview\n\n\n## Facts\n\n- \n\n## Related\n\n- \n',
      concept: '## Definition\n\n\n## Explanation\n\n\n## Related\n\n- \n',
      reference: '## Data\n\n| | |\n|---|---|\n| | |\n\n## Related\n\n- \n',
      synthesis: '## Question\n\n\n## Answer\n\n\n## Evidence\n\n- \n\n## Related\n\n- \n',
    };
    const body = bodies[type] || '\n\n## Related\n\n- \n';
    return { id, filename: `${id}.md`, content: `${fm.join('\n')}\n# ${title}\n\n${body}` };
  }

  function homeTemplate() {
    return `---
id: moc-home
type: moc
title: Home
summary: Entry point of the wiki: how to work with it and the main maps of content.
tags: [home]
updated: ${today()}
---

# Home

Start here. New to this wiki? Read [[gde-way-of-working]] first.

## Maps of content

- _Add a \`moc-\` page here for each big topic as the wiki grows._

## Useful

- [[index]] — full catalog of pages (generated)
- [[log]] — what changed recently
`;
  }

  function wayOfWorkingTemplate() {
    return `---
id: gde-way-of-working
type: guide
title: Way of working
summary: How people and LLMs collaborate on this wiki: roles, the loop (capture, ingest, query, file back, lint), cadence, conventions and ready-to-use prompts.
tags: [process, wiki]
sources: []
updated: ${today()}
---

# Way of working

The wiki is a **codebase of knowledge**: people curate sources and ask questions, an LLM
writes and maintains the pages, and the app is the IDE to read, navigate and review it.
The technical rules for the LLM live in \`AGENTS.md\`; this page is the human side.

## Roles

| Who | Does | Does not |
|---|---|---|
| Curator (you) | Chooses sources, asks questions, reviews changes, decides | Edit files in \`raw/\` once added |
| LLM (maintainer) | Writes and updates pages, links, index and log | Invent facts without a source, edit \`raw/\` |
| App | Browse, graph, edit, search, lint | — |

## The loop

1. **Capture** — drop the source in \`raw/\` (PDF, clipped article, meeting notes). Name it
   \`YYYY-MM-DD-topic.ext\`. Lint shows it as *not ingested* until step 2.
2. **Ingest** — ask the agent to ingest it (prompt below). Review what it proposes before it
   writes. One source at a time gives the best quality.
3. **Query** — ask questions. The agent searches the wiki thoroughly (several phrasings, links,
   sources when needed) and cites pages as \`[[id]]\`.
4. **File back** — when an answer is worth keeping (comparison, analysis, decision), it
   becomes a \`syn-\` or \`adr-\` page, so the knowledge compounds.
5. **Lint** — weekly, open *Lint* in the app and hand the report to the agent (*Copy as prompt*).

## Cadence

- **Each new source**: ingest the same day.
- **Weekly**: lint, check the graph for orphans and isolated clusters, tidy \`moc-\` pages.
- **Monthly**: merge or split pages that grew too much, and evolve \`AGENTS.md\` when a
  convention changes.

## Which page type?

| Type | Use it for | Example |
|---|---|---|
| \`moc-\` | A hub that organises a topic | moc-billing |
| \`con-\` | One idea, defined and explained | con-idempotency |
| \`ent-\` | A person, team, product, system or place | ent-payments-api |
| \`gde-\` | How to do something, step by step | gde-release-a-version |
| \`ref-\` | Facts to look up: specs, tables, limits | ref-api-rate-limits |
| \`adr-\` | A decision with context and consequences | adr-use-postgres |
| \`syn-\` | A comparison or an answer filed back | syn-postgres-vs-dynamo |
| \`src-\` | Summary of one source in \`raw/\` | src-2026-10-01-kickoff |

## Writing rules (people and LLM)

- One idea per page, 150–600 words. Title is a noun phrase.
- \`summary:\` answers *"what will this page tell me?"* in one sentence. It is what search
  and the LLM read first, so it matters more than the body.
- Link the first mention of anything that has a page. End with \`## Related\`.
- Facts go in \`con-\`/\`ent-\`/\`ref-\` with \`sources:\`; opinions and choices go in \`adr-\`/\`syn-\`.
- Editing by hand is fine: bump \`updated:\` so the LLM knows.

## Working in the app

| Action | How |
|---|---|
| Open any page | \`Ctrl/Cmd+O\` (quick switcher) |
| Run a command | \`Ctrl/Cmd+P\` (command palette) |
| Graph of all pages | \`Ctrl/Cmd+G\` — click a node to open it |
| Reading ⇄ editing | \`Ctrl/Cmd+E\` |
| Back / forward | \`Ctrl/Cmd+Alt+←/→\` |
| Link a page | type \`[[\` and pick from the list |
| Preview a link | hover it |
| Create a missing page | click a red link |
| Filter search | \`tag:billing\`, \`type:adr\` |
| Synonyms and acronyms | add them to \`aliases:\` so search and links find the page |

The right panel shows backlinks, unlinked mentions, the outline and the **local graph** of
the open page: the fastest way to explore its neighbourhood.

## Prompts

**Ingest**

> Ingest raw/<file> following AGENTS.md. First list the 3–5 key takeaways and the pages you
> will create or update, and wait for my OK. Then write them, rebuild the index and log it.

**Query**

> Answer from the wiki following the Query workflow in AGENTS.md: search with several phrasings,
> read every relevant page, follow links as far as needed, cite pages as \`[[id]]\` and say what
> the wiki does not cover. Question: <question>. If the answer is reusable, propose a syn- page.

**Lint**

> (paste the report from *Lint → Copy as prompt*)

**Restructure**

> Read wiki/index.md and .wiki/graph.json. Propose moc- pages for clusters without a hub
> and pages that should be merged or split. Do not write until I approve.

## Versioning

Keep the wiki in git and commit after each operation (\`ingest: <title>\`, \`lint: <date>\`).
Every LLM change is then reviewable and reversible.

## Related

- [[moc-home]]
`;
  }

  const LOG_TEMPLATE = `# Wiki Log

Append-only record of ingests, queries and lint passes. Newest at the bottom.
Format: \`## [YYYY-MM-DD] <op> | <title>\` — grep it: \`grep "^## \\[" wiki/log.md | tail -5\`
`;

  const CLAUDE_TEMPLATE = `@AGENTS.md

# Claude Code in this wiki

This folder is a knowledge wiki, not a software project. \`AGENTS.md\` (imported above) is the
schema: follow its workflows for every ingest, question and lint.

## Recognise the intent

| The user says… | Do |
|---|---|
| "ingest / add / process / read \`raw/<file>\`", or drops a file in \`raw/\` | **Ingest** workflow |
| Any question about the wiki's subject | **Query** workflow, before using general knowledge |
| "lint / check / clean up / tidy the wiki" | **Lint** workflow |
| "save this / file this answer" | Create a \`syn-\` page (Query step 7) |
| "reorganise / merge / split …" | Propose the change, then log it as \`refactor\` |

## How to work here

- **Answer from the wiki first** and cite \`[[id]]\`. If the wiki does not cover something, say
  so before adding general knowledge.
- **Tools**: run the CLI with Bash (\`node .wiki/bin/wiki.mjs …\`). Read PDFs in \`raw/\` by page
  ranges and look at images with Read. Use Grep and Glob for exact strings and file names.
- **Plan multi-file work as a todo list** (the ingest file plan, the lint fix list) and tick
  items off as you go.
- **Long or many sources**: you may use subagents to read and summarise sources, or to search
  the wiki in parallel, but write the pages yourself so style and links stay consistent. Write
  one source at a time.
- **Edits**: Edit for changes to existing pages (small, focused diffs); Write only for new pages.
  Never touch \`raw/\`, \`wiki/index.md\` or \`.wiki/graph.json\` by hand.
- **Finish every write operation** with \`index\`, \`lint\` and \`log\`, then a short report.
- **Git**: if this folder is a git repository, suggest one commit per operation
  (\`ingest: <title>\`, \`lint: <date>\`), and commit only when the user asks.
`;

  const AGENTS_TEMPLATE = `# Wiki Schema (AGENTS.md)

This folder is an **LLM Wiki**: a persistent, interlinked knowledge base that you (the LLM)
write and maintain and that people read. Knowledge is compiled once into atomic pages and kept
current, instead of being re-derived from raw documents on every question.
The human side of the process is in \`wiki/gde-way-of-working.md\`.

## Golden rules

1. **\`raw/\` is read-only.** Never edit, move, rename or delete anything there.
2. **Search before you write.** Update the existing page instead of creating a near-duplicate.
3. **Every claim has a source.** Cite the \`src-\` page it comes from. Never invent facts.
4. **One concept per file**, linked to its neighbours. No page without inbound links.
5. **Never edit generated files** (\`wiki/index.md\`, \`.wiki/graph.json\`): rebuild them.
6. **Ask before destructive changes**: deleting, merging or renaming pages.
7. **Write pages in the wiki's language** (match the existing pages). Reply in the user's language.

## Layout

| Path | Owner | What |
|---|---|---|
| \`raw/\` | Human | Original sources: PDFs, articles, notes, transcripts. Immutable. Images in \`raw/assets/\`. |
| \`wiki/\` | LLM | All pages, flat, one \`.md\` file per page. |
| \`wiki/index.md\` | Generated | Catalog: one line per page with summary, aliases, tags and size. |
| \`wiki/log.md\` | LLM, append-only | History of ingests, queries, lint passes and refactors. |
| \`.wiki/graph.json\` | Generated | Links, backlinks, summaries and tokens of every page. |
| \`.wiki/bin/wiki.mjs\` | Tool | Search and maintenance CLI (Node 18+). |
| \`AGENTS.md\` | Both | This file. Propose changes when a convention stops working. |

## Page types

| Prefix | Type | Create it for | Sections |
|---|---|---|---|
| \`src-\` | source | **Exactly one per raw file ingested**: what that source says. | Summary · Key takeaways · Notable quotes or data · Open questions · Pages updated |
| \`ent-\` | entity | A named thing that recurs: person, team, organisation, product, system, place, project. | Overview · Facts · Related |
| \`con-\` | concept | An idea, term, technique or principle worth explaining once. | Definition · Explanation · Related |
| \`ref-\` | reference | Data to look up: figures, tables, specs, limits, APIs, glossaries, timelines. | The data · Related |
| \`gde-\` | guide | A procedure someone will repeat: how to do X, step by step. | When to use · Steps · Related |
| \`adr-\` | decision | A decision with its context, options and consequences. | Context · Decision · Consequences · Related |
| \`syn-\` | synthesis | Comparisons, analyses, answers filed back from queries, reconciled contradictions. | Question · Answer · Evidence · Related |
| \`moc-\` | map of content | A hub for a topic once it has ~5+ pages. \`moc-home\` is the root of the wiki. | Overview · Pages (grouped) |

How to choose: facts about a thing → \`ent-\`; what a term means → \`con-\`; numbers or tables you
would look up → \`ref-\`; "how do I…" → \`gde-\`; "why did we…" → \`adr-\`; "X vs Y" or "what does
the evidence say about…" → \`syn-\`.

## Frontmatter

Every page starts with:

\`\`\`yaml
---
id: con-example                # = filename without .md: lowercase, hyphens, type prefix
type: concept                  # one of the types above
title: Example                 # human title, a noun phrase
summary: One sentence (max ~30 words) saying what this page answers, with its key terms.
aliases: [EX, ejemplo]         # synonyms, acronyms, translations, former names (search uses them)
tags: [topic, subtopic]        # lowercase, hyphenated; reuse existing tags (\`wiki.mjs tags\`)
sources: [src-some-article]    # src- pages that back this page
updated: YYYY-MM-DD            # last time the content changed
---
\`\`\`

\`src-\` pages use \`raw: raw/<file>\` instead of \`sources:\`, plus \`url:\`, \`author:\` and \`date:\`
(publication date) when known.

The **summary is the most important line**: the index shows it and search ranks it highly.
Write it as the answer to "what will I learn here?". Bad: "Notes about billing." Good: "How
invoices are generated monthly from usage records, and how failed payments are retried."

## Writing rules

- Short pages (≈150–600 words). Split a page that covers two things.
- Open with a one-paragraph definition or overview, details below, \`## Related\` at the end.
- Link the first mention of anything that has a page: \`[[id]]\`, \`[[id|label]]\`, \`[[id#Heading]]\`.
  If something deserves a page and has none, link it anyway: lint lists it as a wanted page.
- Cite at the end of the sentence: \`Payments are retried three times ([[src-billing-rfc]]).\`
- Date time-sensitive facts: "As of 2026-03, …".
- Record contradictions instead of resolving them silently:

  \`\`\`markdown
  > [!conflict]
  > [[src-a]] says 30 days; [[src-b]] (newer) says 14 days.
  \`\`\`

- Quote sparingly (a sentence or two) and summarise in your own words. Never paste a whole
  source into the wiki: that is what \`raw/\` is for.

## Tooling

Run from the wiki root. Prefer the CLI over opening many files by hand.

\`\`\`bash
node ${BIN_DIR}/wiki.mjs search "query" [--k 25]       # ranked pages: id, summary, snippet, related
node ${BIN_DIR}/wiki.mjs search "type:adr tag:billing"   # filters, alone or combined with words
node ${BIN_DIR}/wiki.mjs context "query" --budget 12000  # full text of the best pages in one bundle
node ${BIN_DIR}/wiki.mjs show <id>                       # one page + its links and backlinks
node ${BIN_DIR}/wiki.mjs neighbors <id> --depth 2        # pages around a page, with summaries
node ${BIN_DIR}/wiki.mjs tags                            # existing tags and how often they are used
node ${BIN_DIR}/wiki.mjs new <type> "Title"              # create a page from its template
node ${BIN_DIR}/wiki.mjs index                           # rebuild wiki/index.md and .wiki/graph.json
node ${BIN_DIR}/wiki.mjs lint [--json]                   # mechanical health check
node ${BIN_DIR}/wiki.mjs log <op> "Title" --note "..."   # append an entry to wiki/log.md
\`\`\`

Search is lexical: BM25 over title, aliases, summary, tags and body, accent-insensitive, with
prefix matching. It does not know synonyms, so search with several phrasings and languages. For
exact strings (names, codes, numbers, error messages) use \`grep -rin "text" wiki/ raw/\`.
Without Node: read \`wiki/index.md\` and grep.

## Workflow: Ingest

Goal: turn one raw source into a \`src-\` page and integrate its knowledge into the whole wiki.

1. **Check** the file is in \`raw/\` and not ingested yet: \`grep -rl "raw/<file>" wiki/\`. If it
   already was, this is a re-ingest: update the existing pages, do not duplicate them.
2. **Read the whole source.** Long documents in sections; for PDFs and images, every page or
   figure that carries content. Note claims, entities, concepts, figures, procedures, decisions,
   dates and open questions.
3. **Survey the wiki** for every entity and concept you noted: \`search\` (also aliases and
   translations), \`tags\`, the related \`moc-\`. Decide per item: update page X, create page Y, or
   just mention it in the \`src-\` page.
4. **Propose a file plan** and wait for the human's OK (skip only when told to work autonomously):

   | Action | File | Type | Why |
   |---|---|---|---|
   | create | wiki/src-2026-10-01-kickoff.md | source | the source itself |
   | create | wiki/ent-payments-api.md | entity | central system without a page |
   | update | wiki/con-idempotency.md | concept | the source adds the retry rule |

5. **Write**: the \`src-\` page first, then the new pages, then the updates (rules below).
6. **Connect**: every new page gets at least one inbound link from an existing page and from a
   \`moc-\` (create the \`moc-\` if the topic now has ~5+ pages). Fill the \`## Related\` sections.
7. **Finish**: \`index\`, then \`lint\` (fix anything you broke), then
   \`log ingest "<source title>" --note "created: …" --note "updated: …"\`.
8. **Report**: pages created and updated, contradictions, open questions, suggested next sources.

### Files to create in an ingest

| File | When |
|---|---|
| \`src-<slug>.md\` | **Always, exactly one per raw file**, named after it: \`raw/2026-10-01-kickoff.pdf\` → \`src-2026-10-01-kickoff\`. |
| \`ent-<name>.md\` | For each named entity that is **central** to the source or already appears in other pages. Not for passing mentions. |
| \`con-<idea>.md\` | For each idea or term the source **explains or relies on** and the wiki lacks. |
| \`ref-<data>.md\` | When the source contains **lookup data**: tables, figures, specs, limits, schedules, glossaries. |
| \`gde-<task>.md\` | When the source describes **a procedure** someone will repeat. |
| \`adr-<decision>.md\` | When the source **records a decision**: minutes, RFCs, postmortems. |
| \`syn-<topic>.md\` | When the source **contradicts, compares with or changes** what the wiki says. |
| \`moc-<topic>.md\` | When a topic now has ~5+ pages without a hub, or the source opens a new domain. |
| *existing pages* | **Update** every page whose facts the source adds to, confirms or contradicts: add the facts with a citation, add the source to \`sources:\`, bump \`updated:\`. |

A typical ingest is 1 \`src-\` page + 1–5 new pages + 3–10 updated pages. Never create files
outside \`wiki/\`, never write to \`raw/\`, and never create a page that only says "see source".

By kind of source: meeting notes → \`adr-\`, \`gde-\`, \`ent-\` (people, teams); papers and articles →
\`con-\`, \`ref-\`, \`syn-\`; product or API docs → \`ref-\`, \`gde-\`, \`ent-\`; interviews and
transcripts → \`ent-\`, \`con-\`, quotes in the \`src-\` page.

### Skeleton of a \`src-\` page

\`\`\`markdown
---
id: src-2026-10-01-kickoff
type: source
title: Payments revamp kickoff (2026-10-01)
summary: Kickoff of the payments revamp: scope, owners, the decision to use idempotency keys and the Q1 deadline.
aliases: []
tags: [payments, meeting]
raw: raw/2026-10-01-kickoff.pdf
url:
author:
date: 2026-10-01
updated: YYYY-MM-DD
---

# Payments revamp kickoff (2026-10-01)

## Summary
Three to six sentences, in your own words.

## Key takeaways
- Each takeaway points to the page where it now lives: retries use idempotency keys → [[con-idempotency]].

## Notable quotes or data
- Short and exact, with page or section when known.

## Open questions
- What the source leaves unclear: candidates for the next source.

## Pages updated from this source
- created: [[ent-payments-api]] · updated: [[con-idempotency]], [[moc-payments]]
\`\`\`

For the other types, \`node ${BIN_DIR}/wiki.mjs new <type> "Title"\` writes the skeleton.

## Workflow: Query (answering questions)

Goal: the most complete, best-cited answer the wiki can support. Be economical with tokens, but
a missed page costs more than reading one more: there is **no fixed limit** on searches, pages
or hops.

1. **Plan.** Split the question into sub-questions. For each one list keywords, synonyms,
   acronyms, translations (the wiki may mix languages) and the page types likely to hold it.
2. **Search broadly.** Run several \`search\` calls, one per sub-question or phrasing. Use \`type:\`
   and \`tag:\` filters. Raise \`--k\` while the tail of the results still looks relevant. Scan the
   matching sections of \`wiki/index.md\`. Use \`grep\` for exact names, numbers and codes.
3. **Read.** Open every page whose summary looks relevant (\`context\` reads many at once).
   Follow links and backlinks as many hops as the question needs (\`neighbors <id> --depth 2\`).
   Use \`moc-\` pages as maps of their topic.
4. **Go to the sources** when the answer depends on exact figures, wording or dates, when pages
   disagree or look stale, or when the wiki is thin: open the \`src-\` page, then the raw file.
5. **Stop** when the answer is fully supported and new searches only return pages you have
   already read, or when you have confirmed the wiki does not cover the question.
6. **Answer.** Lead with the direct answer. Cite every claim with \`[[id]]\`. State uncertainty
   and conflicts. Say plainly what the wiki does not cover; if you add general knowledge, label
   it as such.
7. **Compound.** If the answer is reusable (a comparison, an analysis, a synthesis across
   pages), offer to file it as a \`syn-\` page. If you found an error, fix it; if you found a gap,
   say which source would fill it. Log \`query | <question>\` when you filed a page or found a gap.

## Workflow: Lint (health check)

Goal: a wiki that is connected, consistent, current and easy to search. Two passes.

**1. Mechanical.** Run \`node ${BIN_DIR}/wiki.mjs lint --json\` and fix in this order:

| Code | Fix |
|---|---|
| \`duplicate-id\` | Rename one page and update every link to it. |
| \`broken-link\` | Typo: fix the link. Deserves a page: create it. Otherwise remove the link. |
| \`no-frontmatter\`, \`no-type\`, \`no-summary\` | Add them, following the rules above. |
| \`not-ingested\` | Run the Ingest workflow (ask first if there are many files). |
| \`stale\` | Re-read the newer source, update the page, bump \`updated:\`. |
| \`orphan\` | Link it from its most related page and from its \`moc-\`. |
| \`dead-end\` | Add \`## Related\` with 2–5 links. |
| \`source-without-raw\` | Add \`raw:\` pointing to the file in \`raw/\`. |
| \`wanted-page\` | Create the page if the topic is real; otherwise remove the links. |

**2. Semantic.** Read the index and the pages changed recently (see \`log.md\`) and look for:

- contradictions between pages: record them with \`> [!conflict]\` or reconcile them in a \`syn-\`;
- duplicates or near-duplicates (similar titles, summaries or aliases): propose a merge;
- pages over ~800 words or covering two things: propose a split;
- vague summaries, missing aliases, inconsistent or synonymous tags (\`tags\`): normalise them;
- claims without a citation, and time-sensitive claims older than a year;
- topics with 5+ pages and no \`moc-\`, and pages not reachable from \`moc-home\` in 2–3 hops;
- questions the wiki cannot answer yet: suggest sources to add.

Apply safe fixes directly. **Propose** merges, splits, renames and deletions and wait for OK.
Then \`index\` and \`lint\` again until there are no errors, and log
\`lint "<date>" --note "<counts and main changes>"\`.

## Log format

\`wiki/log.md\` is append-only, newest at the bottom. Use the CLI (\`log\`) or exactly this format:

\`\`\`
## [YYYY-MM-DD] ingest | Payments revamp kickoff
- created: src-2026-10-01-kickoff, ent-payments-api
- updated: con-idempotency, moc-payments
- conflicts: retry window (14 vs 30 days), see con-idempotency
\`\`\`

Operations: \`ingest\`, \`query\`, \`lint\`, \`refactor\` (merge, split, rename), \`schema\` (changes to this file).
`;

  return {
    TYPES, META_IDS, WIKI_DIR, RAW_DIR, BIN_DIR, GRAPH_PATH,
    today, slugify, idFromPath, isRawPath, typeFromId, estimateTokens,
    isMarkdownPath, isIgnoredDir, isIndexedPath, isRawSourcePath,
    parseFrontmatter, extractLinks, parseLink,
    buildGraph, graphToJSON, summaryOf, groupByType,
    tokenize, buildSearchIndex, search, contextPack,
    lint, lintToMarkdown,
    renderIndex, formatLogEntry, pageTemplate, parseFilters,
    homeTemplate, wayOfWorkingTemplate,
    AGENTS_TEMPLATE, CLAUDE_TEMPLATE, LOG_TEMPLATE,
  };
});
