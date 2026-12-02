import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { copilotArgs, createServer, findCopilot } from '../serve.mjs';
const W = createRequire(import.meta.url)('../wiki-core.js');

const PORT = 18791;
const ORIGIN = `http://localhost:${PORT}`;
const docs = [{ path: 'wiki/concepts/con-cache.md', content: '---\ntype: concept\ntitle: Cache\nsummary: How the cache works\n---\nBody' }];

// Stands in for Copilot CLI: answers with the arguments it got.
const FAKE = `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Fake Copilot 1.0'); process.exit(0); }
const out = (type, data) => console.log(JSON.stringify({ type, data }));
const prompt = args[args.indexOf('-p') + 1];
if (prompt.includes('FAIL')) { console.error('Error: No authentication information found.'); process.exit(1); }
if (prompt.includes('HANG')) { out('assistant.message_start', {}); setInterval(() => {}, 1000); return; }
out('tool.execution_start', { toolName: 'view', arguments: { path: process.cwd() + '/wiki/index.md' } });
out('assistant.message', { content: '', toolRequests: [{}] });
out('assistant.message_start', {});
out('assistant.message_delta', { deltaContent: 'Hé' });
out('assistant.message', { content: JSON.stringify({ args, allowAll: process.env.COPILOT_ALLOW_ALL || null }) });
`;

async function start(t, { withCopilot = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'serve-')));
  const bin = path.join(dir, 'fake.cjs');
  fs.writeFileSync(bin, `(() => {${FAKE}})()`);
  const copilotBin = withCopilot ? bin.replace('.cjs', '.js') : path.join(dir, 'nothing');
  if (withCopilot) fs.renameSync(bin, copilotBin);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  const { server } = createServer({ root: dir, load: () => W.buildGraph(docs), port: PORT, copilotBin });
  await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
}

// fetch() cannot set Host or Origin freely
function request(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: url, headers: { host: `localhost:${PORT}`, ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const ask = (body, headers = {}) => request('POST', '/api/ask', {
  headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const events = (res) => res.text.trim().split('\n').map(line => JSON.parse(line));

test('Copilot can only read', () => {
  const args = copilotArgs({ prompt: 'q', session: 's' });
  assert.ok(args.includes('--available-tools=view,grep,glob'));
  assert.ok(args.includes('--disallow-temp-dir') && args.includes('--disable-builtin-mcps'));
  assert.ok(!args.some(a => /allow-all|yolo|allow-tool|add-dir|allow-url/.test(a)), args.join(' '));
});

test('a question is answered, streamed and can be followed up', async (t) => {
  process.env.COPILOT_ALLOW_ALL = 'true';
  t.after(() => { delete process.env.COPILOT_ALLOW_ALL; });
  await start(t);
  const first = events(await ask({ question: '--allow-all-tools cache $(touch x)' }));
  assert.deepEqual(first.slice(0, 3), [{ type: 'tool', text: 'Reading wiki/index.md' }, { type: 'start' }, { type: 'delta', text: 'Hé' }]);
  const done = first.at(-1);
  assert.equal(done.type, 'done');
  const { args, allowAll } = JSON.parse(done.answer);
  assert.equal(allowAll, null, 'COPILOT_ALLOW_ALL is not passed on');
  assert.ok(args[1].endsWith('--allow-all-tools cache $(touch x)'), 'the question is data, not an option');
  assert.match(args[1], /wiki\/concepts\/con-cache\.md — How the cache works/);

  const next = events(await ask({ question: 'more', session: done.session })).at(-1);
  assert.equal(next.session, done.session);
  assert.match(JSON.parse(next.answer).args[1], /Follow-up question/);
  assert.equal((await ask({ question: 'x', session: 'not-mine' })).status, 400);
});

test('failures explain what to do', async (t) => {
  await start(t);
  assert.match(events(await ask({ question: 'FAIL' })).at(-1).error, /not signed in/);
  assert.equal((await ask({ question: ' ' })).status, 400);
  assert.equal((await ask({ question: 'x'.repeat(9000) })).status, 400);
});

test('leaving stops Copilot and frees the server', async (t) => {
  await start(t);
  const controller = new AbortController();
  const res = await fetch(`${ORIGIN}/api/ask`, {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ question: 'HANG' }), signal: controller.signal,
  });
  await res.body.getReader().read();
  assert.equal((await ask({ question: 'second' })).status, 409);
  controller.abort();
  for (let i = 0; i < 50; i++) {
    if ((await ask({ question: 'third' })).status === 200) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('still busy');
});

test('other sites cannot use the server', async (t) => {
  await start(t);
  const q = { question: 'cache' };
  assert.equal((await ask(q, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await ask(q, { host: 'evil.example' })).status, 403);
  assert.equal((await ask(q, { 'content-type': 'text/plain' })).status, 403);
  assert.equal((await request('POST', '/api/ask', { headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await request('GET', '/api/status', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await request('GET', '/api/status')).headers['access-control-allow-origin'], undefined);
});

test('only the files of the app are served', async (t) => {
  await start(t);
  for (const url of ['/', '/app.js', '/wiki.mjs', '/vendor/tailwind.css', '/vendor/fontawesome/webfonts/fa-solid-900.woff2']) {
    const res = await request('GET', url);
    assert.equal(res.status, 200, url);
    assert.match(res.headers['content-security-policy'], /connect-src 'self'/);
  }
  for (const url of ['/serve.mjs', '/README.md', '/.git/config', '/vendor/../.git/config', '/vendor/%2e%2e/README.md', '/../../etc/passwd', '/wiki/index.md']) {
    assert.equal((await request('GET', url)).status, 404, url);
  }
});

test('works without Copilot installed', async (t) => {
  await start(t, { withCopilot: false });
  const status = JSON.parse((await request('GET', '/api/status')).text);
  assert.equal(status.copilot, null);
  assert.deepEqual(status.pages, ['wiki/concepts/con-cache.md']);
  assert.equal((await ask({ question: 'x' })).status, 503);
});

test('on Windows the npm version runs without a shell', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, 'node_modules/@github/copilot');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(dir, 'copilot.cmd'), '');
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"bin":{"copilot":"npm-loader.js"}}');
  const found = findCopilot('copilot', { platform: 'win32', env: { PATH: `/none;${dir}` } });
  assert.deepEqual(found, { bin: process.execPath, args: [path.join(pkg, 'npm-loader.js')] });
});
