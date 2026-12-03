import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { desktopArg, findBrowser, places, writeMacApp } from '../launcher.mjs';
import { createServer } from '../serve.mjs';

const CLI = path.resolve(import.meta.dirname, '..', 'wiki.mjs');
const tmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('the icon goes where each system looks for it', () => {
  const linux = places({ platform: 'linux', env: {}, home: '/home/a' });
  assert.equal(linux.shortcut, path.join('/home/a', '.local/share/applications/atomic-docs.desktop'));
  assert.equal(places({ platform: 'darwin', env: {}, home: '/Users/a' }).shortcut, path.join('/Users/a', 'Applications/Atomic Docs.app'));
  assert.match(places({ platform: 'win32', env: { APPDATA: 'R' }, home: 'C' }).shortcut, /Start Menu.Programs.Atomic Docs\.lnk$/);
});

test('strange paths are quoted', () => {
  assert.equal(desktopArg('/a b/c'), '"/a b/c"');
  assert.equal(desktopArg('/a$x`"%'), '"/a\\\\$x\\\\`\\\\"%%"');
});

test('the Mac application runs the command', { skip: process.platform === 'win32' }, (t) => {
  const dir = tmp(t);
  const cli = path.join(dir, "it's here.mjs");
  fs.writeFileSync(cli, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const app = path.join(dir, 'Atomic Docs.app');
  writeMacApp(app, process.execPath, cli, path.resolve(import.meta.dirname, '../icons/atomic-docs.icns'));
  assert.equal(execFileSync(path.join(app, 'Contents/MacOS/atomic-docs'), { encoding: 'utf8' }), '["open"]\n');
});

test('Chrome is preferred to Edge, and other browsers are not used', { skip: process.platform === 'win32' }, (t) => {
  const dir = tmp(t);
  const find = () => findBrowser({ platform: 'linux', env: { PATH: dir } });
  fs.writeFileSync(path.join(dir, 'firefox'), '');
  assert.equal(find(), null);
  fs.writeFileSync(path.join(dir, 'microsoft-edge'), '');
  assert.equal(find(), path.join(dir, 'microsoft-edge'));
  fs.writeFileSync(path.join(dir, 'google-chrome'), '');
  assert.equal(find(), path.join(dir, 'google-chrome'));
});

test('install, open, stop and uninstall', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = tmp(t);
  const port = 18793;
  const opened = path.join(dir, 'opened');
  const browser = path.join(dir, 'browser');
  fs.writeFileSync(browser, `#!/bin/sh\necho "$@" >> '${opened}'\n`, { mode: 0o755 });
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_DATA_HOME: path.join(dir, 'data'), ATOMIC_DOCS_BROWSER: browser };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, cwd: dir });
  const pages = async (n) => { // The browser starts by itself
    for (let i = 0; i < 50; i++) {
      const lines = fs.existsSync(opened) ? fs.readFileSync(opened, 'utf8').trim().split('\n') : [];
      if (lines.length >= n) return lines;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('the browser was not opened');
  };
  const api = (action) => fetch(`http://localhost:${port}/api/${action}`, {
    method: 'POST', headers: { origin: `http://localhost:${port}`, 'content-type': 'application/json' }, body: '{}',
  });
  t.after(() => api('stop').catch(() => {}));

  assert.equal(run('open').status, 1);
  assert.match((await pages(1))[0], /error\.html/, 'not set up yet');
  assert.equal(run('install', dir).status, 2, 'there is no wiki there');

  run('init', path.join(dir, 'my wiki'));
  const installed = run('install', 'my wiki', '--port', String(port));
  assert.equal(installed.status, 0, installed.stderr);
  const entry = fs.readFileSync(path.join(dir, 'data/applications/atomic-docs.desktop'), 'utf8');
  assert.ok(entry.includes(`"${CLI}" open`));
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config/atomic-docs/config.json'), 'utf8'));
  assert.deepEqual(config.dirs, [path.join(dir, 'my wiki')]);

  assert.equal(run('open').status, 0);
  assert.equal((await pages(2))[1], `--app=http://localhost:${port}/`);
  const status = async () => (await fetch(`http://localhost:${port}/api/status`)).json();
  assert.deepEqual((await status()).wikis.map(w => w.folder), ['my wiki']);
  assert.equal(run('open').status, 0, 'the second time it only opens the app');
  await pages(3);

  assert.equal((await api('stop')).status, 200);
  for (let i = 0; i < 50 && await status().catch(() => null); i++) await new Promise(resolve => setTimeout(resolve, 100));
  await assert.rejects(status());

  // The port is taken by another program
  const other = http.createServer((req, res) => res.end('other')).listen(port, '127.0.0.1');
  t.after(() => other.close());
  const { promise, resolve } = Promise.withResolvers();
  (await import('node:child_process')).execFile(process.execPath, [CLI, 'open'], { env }, (e) => resolve(e?.code));
  assert.equal(await promise, 1);
  assert.match((await pages(4))[3], /error\.html/);
  assert.match(fs.readFileSync(path.join(dir, 'config/atomic-docs/error.html'), 'utf8'), /is in use/);

  assert.equal(run('uninstall').status, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'data/applications/atomic-docs.desktop')) && !fs.existsSync(path.join(dir, 'config/atomic-docs')));
  assert.ok(fs.existsSync(path.join(dir, 'my wiki/wiki/index.md')));
});

test('the server knows when nobody uses it', async (t) => {
  const port = 18794;
  const server = createServer({ dirs: [], tools: {}, port, engines: {} });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(() => server.close());
  const minutes = (n) => Array.from({ length: n }, () => server.idleMinute()).some(Boolean);
  assert.equal(minutes(14), false);
  await fetch(`http://localhost:${port}/api/ping`, { method: 'POST', headers: { origin: `http://localhost:${port}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(minutes(14), false, 'a page is open');
  assert.equal(minutes(1), true);
});
