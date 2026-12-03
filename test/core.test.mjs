import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const W = createRequire(import.meta.url)('../wiki-core.js');

const page = (type, body = '', extra = '') => `---\ntype: ${type}\ntitle: T\nsummary: S\n${extra}---\n${body}\n`;
const codes = (docs) => W.lint(W.buildGraph(docs)).map(i => i.code);

test('syncState never saves over a change made outside', () => {
  assert.equal(W.syncState('a', 'a', 'a'), 'same');
  assert.equal(W.syncState('a', 'mine', 'a'), 'save');
  assert.equal(W.syncState('a', 'a', 'theirs'), 'reload');
  assert.equal(W.syncState('a', 'mine', 'theirs'), 'conflict');
  assert.equal(W.syncState('a', 'both', 'both'), 'same');
  assert.equal(W.syncState('a', 'mine', null), 'gone');
  assert.equal(W.syncState('a\r\nb', 'a\nb', 'a\r\nb'), 'same', 'line endings are not a change');
});

test('isSafeUrl rejects URLs that run code', () => {
  for (const url of ['https://x.y', 'HTTP://x.y', 'mailto:a@b.c']) assert.ok(W.isSafeUrl(url), url);
  for (const url of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'blob:x', '']) assert.ok(!W.isSafeUrl(url), url);
});

test('a page only changes its own line of the index', () => {
  const a = { path: 'wiki/concepts/con-a.md', content: page('concept') };
  const b = { path: 'wiki/concepts/con-b.md', content: page('concept') };
  const one = W.renderIndex(W.buildGraph([a])).split('\n');
  const two = W.renderIndex(W.buildGraph([b, a])).split('\n');
  assert.deepEqual(two.filter(l => !one.includes(l)).length, 1);
  assert.deepEqual(one.filter(l => !two.includes(l)), []);
});

test('lint reports an outdated index', () => {
  const doc = { path: 'wiki/concepts/con-a.md', content: page('concept') };
  const index = { path: 'wiki/index.md', content: W.renderIndex(W.buildGraph([doc])) };
  assert.ok(!codes([doc, index]).includes('outdated-index'));
  assert.ok(codes([doc, { ...index, content: 'old' }]).includes('outdated-index'));
});

test('planOrganize moves pages by type, keeps topics and fixes relative links', () => {
  const plan = W.planOrganize([
    { path: 'wiki/billing/con-a.md', content: page('concept', '![](../../raw/assets/x.png) [b](../ent-b.md#h) [w](https://x.y) `[c](../ent-b.md)`') },
    { path: 'wiki/ent-b.md', content: page('entity', '[[con-a]]') },
    { path: 'wiki/adr-c.md', content: page('decision') }, // Not a type: the prefix decides
    { path: 'raw/note.md', content: 'raw' },
  ]);
  const to = Object.fromEntries(plan.files.map(f => [f.from, f.to]));
  assert.deepEqual(to, {
    'wiki/billing/con-a.md': 'wiki/concepts/billing/con-a.md',
    'wiki/ent-b.md': 'wiki/entities/ent-b.md',
    'wiki/adr-c.md': 'wiki/decisions/adr-c.md',
  });
  assert.match(plan.files[0].content, /!\[\]\(\.\.\/\.\.\/\.\.\/raw\/assets\/x\.png\) \[b\]\(\.\.\/\.\.\/entities\/ent-b\.md#h\) \[w\]\(https:\/\/x\.y\) `\[c\]\(\.\.\/ent-b\.md\)`/);
});

test('planOrganize never takes an existing path', () => {
  const plan = W.planOrganize([
    { path: 'wiki/con-a.md', content: page('concept') },
    { path: 'wiki/concepts/con-A.md', content: page('concept') },
  ]);
  assert.equal(plan.files.length, 0);
  assert.equal(plan.conflicts.length, 1);
});

test('planOrganize retires moc-home only when it is just a list of maps', () => {
  const map = { path: 'wiki/maps/moc-x.md', content: page('moc', '[[moc-home|Home]]') };
  const concept = { path: 'wiki/concepts/con-a.md', content: page('concept') };
  const plain = W.planOrganize([{ path: 'wiki/moc-home.md', content: page('moc', '[[moc-x]]') }, map]);
  assert.equal(plain.retired, 'wiki/moc-home.md');
  assert.match(plain.files[0].content, /\[\[index\|Home\]\]/);
  const custom = W.planOrganize([{ path: 'wiki/moc-home.md', content: page('moc', '[[con-a]]') }, map, concept]);
  assert.equal(custom.retired, null);
  assert.equal(custom.files[0].to, 'wiki/maps/moc-home.md');
});

test('resolveFile finds images however the page refers to them', () => {
  const files = new Set(['raw/assets/my photo.png', 'raw/assets/a.png', 'wiki/concepts/a.png', '.git/hidden.png', 'index.md']);
  const from = 'wiki/concepts/con-x.md';
  const find = (url) => W.resolveFile(url, from, files);
  assert.equal(find('../../raw/assets/my%20photo.png'), 'raw/assets/my photo.png');
  assert.equal(find('raw/assets/a.png'), 'raw/assets/a.png');
  assert.equal(find('/raw/assets/a.png'), 'raw/assets/a.png');
  assert.equal(find('a.png'), 'wiki/concepts/a.png', 'next to the page first');
  assert.equal(find('My Photo.png'), 'raw/assets/my photo.png', 'by name, like Obsidian');
  for (const url of ['https://x.y/a.png', '//x.y/a.png', 'nope.png', 'hidden.png', '../../../../etc/passwd', '']) assert.equal(find(url), null, url);
});

test('image embeds are not links to pages', () => {
  const links = W.extractLinks('![[photo.png|300]] ![[con-a]] [[con-b]]').map(l => l.target);
  assert.deepEqual(links, ['con-a', 'con-b']);
  assert.deepEqual(W.parseImageAlt('A cat|300'), { alt: 'A cat', width: 300 });
  assert.deepEqual(W.parseImageAlt('300'), { alt: '', width: 300 });
  assert.deepEqual(W.parseImageAlt('A cat'), { alt: 'A cat', width: null });
});

test('pending sources are those no page cites', () => {
  const graph = W.buildGraph([
    { path: 'raw/a.md', content: '' }, { path: 'raw/b.md', content: '' },
    { path: 'wiki/sources/src-a.md', content: page('source', '', 'raw: raw/a.md\n') },
  ], ['raw/talks/c.pdf']);
  assert.deepEqual(W.pendingSources(graph), ['raw/b.md', 'raw/talks/c.pdf']);
  assert.match(W.ingestPrompt(['raw/b.md']), /^Ingest raw\/b\.md following/);
  assert.match(W.ingestPrompt(['raw/b.md', 'raw/talks/c.pdf']), /- raw\/b\.md\n- raw\/talks\/c\.pdf/);
});

test('diffLines finds what changed', () => {
  const show = (a, b) => W.diffLines(a, b).map(l => ({ same: ' ', add: '+', del: '-' })[l.type] + l.text).join('\n');
  assert.equal(show('a\nb\nc\nd\n', 'a\nx\nc\nd\ne\n'), ' a\n-b\n+x\n c\n d\n+e');
  assert.equal(show('', 'a\nb'), '+a\n+b');
  assert.equal(show('a\r\nb\r\n', 'a\nb\n'), ' a\n b');
  assert.equal(show('a\na\n', 'a\n'), ' a\n-a');
});

test('sourceDoc turns any text into a document of raw/', () => {
  const day = W.today();
  const doc = W.sourceDoc({ title: 'Reunión: búsqueda', text: 'Hola\r\nadiós  ', url: ' https://x.y/a ', folder: 'Reuniones/Equipo A' });
  assert.equal(doc.path, `raw/reuniones/equipo-a/${day}-reunion-busqueda.md`);
  assert.equal(doc.content, `---\ntitle: "Reunión: búsqueda"\nurl: https://x.y/a\ndate: ${day}\n---\n\n# Reunión: búsqueda\n\nHola\nadiós\n`);
  assert.equal(W.parseFrontmatter(doc.content).data.title, 'Reunión: búsqueda');

  assert.equal(W.sourceDoc({ text: '\n## Plan de hoy\ntexto' }).title, 'Plan de hoy');
  assert.equal(W.sourceDoc({ text: '日本語' }).path, `raw/${day}-note.md`);
  assert.equal(W.sourceDoc({ text: 'x', folder: '../../etc' }).path, `raw/etc/${day}-x.md`);
  assert.equal(W.sourceDoc({ text: '---\ntitle: Mine\n---\nbody' }).content, '---\ntitle: Mine\n---\nbody\n');
  const noTitle = (text) => W.sourceDoc({ text }).content.split('---\n').pop();
  assert.equal(noTitle('# Title\nbody'), '\n# Title\n\nbody\n');
  assert.equal(noTitle('First line\n\nbody'), '\n# First line\n\nbody\n');
  assert.equal(noTitle('x'.repeat(200)), `\n# ${'x'.repeat(120)}\n\n${'x'.repeat(200)}\n`, 'a long paragraph is kept whole');
});
