import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = path.resolve(import.meta.dirname, '..', 'wiki.mjs');

function newWiki(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const wiki = (...args) => run('node', CLI, ...args, '--root', dir);
  const git = (...args) => run('git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args);
  return { dir, wiki, git, read: (p) => fs.readFileSync(path.join(dir, p), 'utf8'), exists: (p) => fs.existsSync(path.join(dir, p)) };
}

test('a new wiki is healthy and starts at index.md', (t) => {
  const { wiki, read, exists } = newWiki(t);
  wiki('init');
  assert.match(wiki('lint'), /no issues/);
  assert.match(read('wiki/index.md'), /\[\[gde-way-of-working\]\]/);
  assert.ok(exists('wiki/guides/gde-way-of-working.md'));
});

test('two people adding pages merge without conflicts', (t) => {
  const { wiki, git, read } = newWiki(t);
  wiki('init');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  for (const name of ['ana', 'berta']) {
    git('switch', '-qc', name, 'main');
    wiki('new', 'concept', `Idea ${name}`);
    wiki('index');
    wiki('log', 'ingest', `Source ${name}`, '--note', 'created: 1');
    git('add', '-A');
    git('commit', '-qm', name);
  }
  git('merge', '-q', '-m', 'merge', 'ana'); // Throws on conflict
  for (const name of ['ana', 'berta']) {
    assert.ok(read('wiki/index.md').includes(`[[con-idea-${name}]]`));
    assert.ok(read('wiki/log.md').includes(`Source ${name}`));
  }
  wiki('index');
  assert.doesNotMatch(wiki('lint'), /outdated-index/);
});

test('upgrade migrates a flat wiki and backs up what it replaces', (t) => {
  const { dir, wiki, read, exists } = newWiki(t);
  fs.mkdirSync(path.join(dir, 'wiki'));
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'old schema');
  fs.writeFileSync(path.join(dir, 'wiki/con-a.md'), '---\ntype: concept\nsummary: s\n---\n[[moc-home]]\n');
  fs.writeFileSync(path.join(dir, 'wiki/moc-home.md'), '---\ntype: moc\nsummary: s\n---\nHome\n');
  wiki('init', '--upgrade');
  assert.match(read('wiki/concepts/con-a.md'), /\[\[index\]\]/);
  assert.ok(!exists('wiki/con-a.md') && !exists('wiki/moc-home.md'));
  const backups = fs.readdirSync(path.join(dir, '.wiki/backup')).map(f => f.split('.md')[0]).sort();
  assert.deepEqual(backups, ['AGENTS', 'moc-home']);
});
