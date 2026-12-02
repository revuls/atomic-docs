import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('the app loads nothing from other servers', () => {
  const urls = [...read('index.html').matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)].map(m => m[1]);
  assert.ok(urls.length > 8);
  for (const url of urls.filter(u => !u.startsWith('data:'))) {
    assert.doesNotMatch(url, /^(https?:)?\/\//);
    assert.ok(fs.existsSync(path.join(root, url)), url);
    if (!url.endsWith('.css')) continue;
    for (const [, ref] of read(url).matchAll(/url\(["']?([^"')]+)/g)) {
      if (!ref.startsWith('data:')) assert.ok(fs.existsSync(path.join(root, path.dirname(url), ref)), `${url}: ${ref}`);
    }
  }
});

// vendor/tailwind.css only has the classes in use when it was built.
test('every class of the interface has its styles', () => {
  const css = ['style.css', 'vendor/tailwind.css', 'vendor/fontawesome/css/solid.css'].map(read).join('\n');
  const known = new Set([...css.matchAll(/\.((?:\\.|[\w-])+)/g)].map(m => m[1].replace(/\\/g, '')));
  const noStyles = new Set(['md-block', 'right-tab-body', 'hljs']); // Only hooks for code
  const missing = new Set();
  for (const file of ['index.html', 'app.js', 'graph.js']) {
    for (const [, value] of read(file).matchAll(/\bclass="([^"]*)"/g)) {
      const tokens = value.replace(/\$\{[^}]*\}/g, '\0').split(/\s+/).filter(c => c && !c.includes('\0'));
      for (const c of tokens) if (!known.has(c) && !noStyles.has(c)) missing.add(c);
    }
  }
  assert.deepEqual([...missing], [], 'rebuild vendor/tailwind.css, see vendor/README.md');
});
