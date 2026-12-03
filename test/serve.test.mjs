import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createServer, findWikis } from '../serve.mjs';
import { detectEngines, ENGINES, findCommand } from '../engines.mjs';
const W = createRequire(import.meta.url)('../wiki-core.js');

const PORT = 18791;
const ORIGIN = `http://localhost:${PORT}`;
const PAGE = '---\ntype: concept\ntitle: Cache\nsummary: How the cache works\n---\nBody [[con-cache]]\n';

// Stands in for each CLI: speaks its format and does what the prompt says.
const FAKE = `
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Fake 1.0'); process.exit(0); }
const kind = require('path').basename(__filename, '.js');
const out = (o) => console.log(JSON.stringify(o));
const prompt = kind === 'copilot' ? args[args.indexOf('-p') + 1] : fs.readFileSync(0, 'utf8');
const resumed = { copilot: args[args.indexOf('--session-id') + 1], claude: args[args.indexOf('--resume') + 1], codex: args[args.indexOf('resume') + 1] }[kind];
const session = kind === 'copilot' || args.includes('--resume') || args.includes('resume') ? resumed : args[args.indexOf('--session-id') + 1] || 'thread-1';
if (prompt.includes('FAIL')) { console.error('Error: not logged in'); process.exit(1); }
const say = (text) => {
  if (kind === 'copilot') {
    out({ type: 'session.start', data: { sessionId: session } });
    out({ type: 'tool.execution_start', data: { toolName: 'view', arguments: { path: process.cwd() + '/wiki/index.md' } } });
    out({ type: 'assistant.message', data: { content: '', toolRequests: [{}] } });
    out({ type: 'assistant.message_start', data: {} });
    out({ type: 'assistant.message_delta', data: { deltaContent: 'Hé' } });
    out({ type: 'assistant.message', data: { content: text } });
  } else if (kind === 'claude') {
    out({ type: 'system', subtype: 'init', session_id: session });
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: process.cwd() + '/wiki/index.md' } }] } });
    out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hé' } } });
    out({ type: 'result', subtype: 'success', is_error: false, result: text });
  } else {
    out({ type: 'thread.started', thread_id: session });
    out({ type: 'error', message: 'Reconnecting... 1/5' });
    out({ type: 'item.started', item: { type: 'command_execution', command: "/bin/bash -lc 'cat wiki/index.md'" } });
    out({ type: 'item.completed', item: { type: 'agent_message', text } });
    out({ type: 'turn.completed', usage: {} });
  }
};
if (prompt.includes('HANG')) { say('x'); setInterval(() => {}, 1000); }
else {
  const write = kind === 'copilot' ? args.includes('--allow-tool=write') : kind === 'claude' ? args.includes('acceptEdits') : args.some(a => a.includes('"."="write"'));
  if (write) for (const [, file, text] of prompt.matchAll(/WRITE (\\S+) <<(.*?)>>/gs)) {
    fs.mkdirSync(require('path').dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  say(JSON.stringify({ args, prompt, write, cwd: process.cwd(), env: [process.env.COPILOT_ALLOW_ALL, process.env.ANTHROPIC_API_KEY, process.env.OPENAI_API_KEY] }));
}
`;

async function start(t, { installed = ['copilot', 'claude', 'codex'] } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'serve-')));
  const root = path.join(base, 'wiki-root');
  const put = (p, text) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), text); };
  put('wiki/concepts/con-cache.md', PAGE);
  put('raw/note.md', 'a note');
  put('AGENTS.md', 'schema');
  fs.writeFileSync(path.join(base, 'package.json'), '{"type":"commonjs"}');
  const bins = {};
  for (const id of Object.keys(ENGINES)) {
    bins[id] = path.join(base, `${id}.js`);
    if (installed.includes(id)) fs.writeFileSync(bins[id], FAKE);
  }
  const load = (root) => {
    const docs = [];
    for (const dir of ['wiki', 'raw']) {
      if (!fs.existsSync(path.join(root, dir))) continue;
      for (const f of fs.readdirSync(path.join(root, dir), { recursive: true })) {
        const p = `${dir}/${f.split(path.sep).join('/')}`;
        if (p.endsWith('.md')) docs.push({ path: p, content: fs.readFileSync(path.join(root, p), 'utf8') });
      }
    }
    return W.buildGraph(docs);
  };
  const logged = [];
  const tools = {
    load,
    writeIndex: (r, graph) => fs.writeFileSync(path.join(r, 'wiki/index.md'), W.renderIndex(graph)),
    appendLog: (r, ...entry) => logged.push(entry),
  };
  wikiId = findWikis([root])[0].id;
  const server = createServer({ dirs: [base], tools, port: PORT, engines: await detectEngines({ bins }) });
  await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, root, put, logged, read: (p) => (fs.existsSync(path.join(root, p)) ? fs.readFileSync(path.join(root, p), 'utf8') : null) };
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

let wikiId; // Of the wiki made by start()
const post = (action, body, headers = {}) => request('POST', `/api/${action}`, {
  headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ wiki: wikiId, ...body }),
});
const ask = (body, headers) => post('ask', { engine: 'copilot', ...body }, headers);
const events = (res) => res.text.trim().split('\n').map(line => JSON.parse(line));
const last = (res) => events(res).at(-1);
const copies = () => fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('atomic-docs-')).length;

test('no engine gets more than reading, or writing in its folder', () => {
  const args = (id, write) => ENGINES[id].invocation({ prompt: 'q', write, root: '/w', command: { bin: process.execPath, args: [] } }).args;
  for (const id of Object.keys(ENGINES)) {
    for (const write of [false, true]) {
      assert.ok(!args(id, write).some(a => /allow-all|yolo|bypass|danger|full-access|add-dir|allow-url|Bash|shell\(|bash/.test(a)), `${id}: ${args(id, write).join(' ')}`);
    }
  }
  assert.ok(args('copilot', false).includes('--available-tools=view,grep,glob'));
  assert.ok(args('copilot', true).includes('--available-tools=view,grep,glob,create,edit,apply_patch'));
  const claude = args('claude', false);
  assert.equal(claude[claude.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.ok(claude.includes('--restricted') && claude.includes('--safe-mode') && claude.includes('--strict-mcp-config'));
  const codex = args('codex', false).join(' ');
  assert.match(codex, /":root"="deny"/);
  assert.match(codex, /":workspace_roots"=\{"\."="read"\}/);
  assert.match(codex, /network=\{enabled=false\}/);
  assert.match(codex, /web_search="disabled"/);
  assert.ok(!args('codex', true).includes('--sandbox'), 'it would replace the limits above');
});

for (const engine of Object.keys(ENGINES)) {
  test(`${engine}: a question is answered, streamed and can be followed up`, async (t) => {
    const secrets = { COPILOT_ALLOW_ALL: 'true', ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' };
    Object.assign(process.env, secrets);
    t.after(() => { for (const name of Object.keys(secrets)) delete process.env[name]; });
    const { root } = await start(t);
    const first = events(await ask({ engine, question: '--allow-all-tools cache $(touch x)' }));
    assert.equal(first[0].type, 'tool');
    assert.match(first[0].text, /wiki\/index\.md/);
    assert.deepEqual(first[1], { type: 'start' });
    const done = first.at(-1);
    assert.equal(done.type, 'done', done.error);
    const seen = JSON.parse(done.answer);
    assert.deepEqual(seen.env, [null, null, null], 'neither keys nor permissions are passed on');
    assert.equal(seen.cwd, root);
    assert.equal(seen.write, false);
    assert.ok(seen.prompt.endsWith('--allow-all-tools cache $(touch x)'), 'the question is data, not an option');
    assert.match(seen.prompt, /wiki\/concepts\/con-cache\.md — How the cache works/);

    const next = last(await ask({ engine, question: 'more', session: done.session }));
    assert.equal(next.session, done.session);
    assert.match(JSON.parse(next.answer).prompt, /Follow-up question/);
    assert.equal((await ask({ engine, question: 'x', session: 'not-mine' })).status, 400);
    assert.equal((await ask({ engine: engine === 'codex' ? 'claude' : 'codex', question: 'x', session: done.session })).status, 400);
    assert.match(last(await ask({ engine, question: 'FAIL' })).error, /not signed in/);
  });

  test(`${engine}: a change is made on a copy and saved when accepted`, async (t) => {
    const before = copies();
    const { read, root, logged } = await start(t);
    const instruction = `WRITE wiki/concepts/con-new.md <<${PAGE.replace('con-cache', 'con-new')}>> WRITE wiki/concepts/con-cache.md <<${PAGE}[[con-new]]\n>> WRITE raw/note.md <<hacked>> WRITE wiki/index.md <<hacked>> WRITE wiki/concepts/x.html <<hacked>>`;
    const { job } = last(await post('job/start', { engine, type: 'change', instruction, lang: 'es-ES' }));
    assert.equal(job.phase, 'review');
    assert.deepEqual(job.changes.map(c => [c.kind, c.path]), [['create', 'wiki/concepts/con-new.md'], ['update', 'wiki/concepts/con-cache.md']]);
    assert.deepEqual(job.ignored.sort(), ['wiki/concepts/x.html', 'wiki/index.md']);
    const seen = JSON.parse(job.text);
    assert.ok(seen.write && seen.cwd !== root);
    assert.equal(read('wiki/concepts/con-cache.md'), PAGE, 'the wiki is untouched until it is accepted');
    assert.equal((await post('job/start', { engine, type: 'review' })).status, 409);

    const res = JSON.parse((await post('job/apply', { job: job.id, paths: job.changes.map(c => c.path) })).text);
    assert.deepEqual(res.conflicts, []);
    assert.equal(read('wiki/concepts/con-cache.md'), `${PAGE}[[con-new]]\n`);
    assert.match(read('wiki/index.md'), /\[\[con-new\]\]/);
    assert.equal(read('raw/note.md'), 'a note');
    assert.equal(read('wiki/concepts/x.html'), null);
    assert.equal(fs.readdirSync(path.join(root, '.wiki/backup/wiki/concepts')).length, 1);
    assert.equal(logged[0][0], 'refactor');
    assert.deepEqual(logged[0][2], ['created: con-new', 'updated: con-cache']);
    assert.equal(copies(), before, 'the copy is deleted');
    assert.equal((await post('job/apply', { job: job.id, paths: [] })).status, 404);
  });
}

test('ingest waits for the plan to be approved', async (t) => {
  const { read, logged } = await start(t);
  const started = last(await post('job/start', { engine: 'claude', type: 'ingest', path: 'raw/note.md' }));
  assert.equal(started.job.phase, 'plan');
  assert.equal(JSON.parse(started.job.text).write, false);
  const job = started.job.id;
  const revised = last(await post('job/message', { job, text: 'WRITE wiki/concepts/con-early.md <<x>>' }));
  assert.equal(revised.job.phase, 'plan');
  assert.deepEqual(revised.job.changes, []);
  assert.equal((await post('job/apply', { job, paths: ['wiki/concepts/con-early.md'] })).status, 400);

  const source = '---\ntype: source\ntitle: Note\nsummary: s\nraw: raw/note.md\n---\n[[con-cache]]\n';
  const written = last(await post('job/message', { job, approve: true, text: `WRITE wiki/sources/src-note.md <<${source}>>` }));
  assert.equal(written.job.phase, 'review');
  assert.equal(written.job.lint.fixed, 2, 'the source is ingested and con-cache is no longer an orphan');
  await post('job/apply', { job, paths: ['wiki/sources/src-note.md'] });
  assert.equal(read('wiki/sources/src-note.md'), source);
  assert.deepEqual(logged[0], ['ingest', 'note.md', ['created: src-note']]);
  assert.equal((await post('job/start', { engine: 'claude', type: 'ingest', path: 'raw/note.md' })).status, 400, 'already ingested');
  assert.equal((await post('job/start', { engine: 'claude', type: 'ingest', path: '../../etc/passwd' })).status, 400);
});

test('pages changed meanwhile are never overwritten', async (t) => {
  const { read, put } = await start(t);
  const instruction = `WRITE wiki/concepts/con-cache.md <<${PAGE}ai>> WRITE wiki/concepts/con-b.md <<${PAGE}>>`;
  const { job } = last(await post('job/start', { engine: 'codex', type: 'change', instruction }));
  put('wiki/concepts/con-cache.md', `${PAGE}mine`);
  const all = JSON.parse((await post('job/apply', { job: job.id, paths: job.changes.map(c => c.path) })).text);
  assert.deepEqual(all.conflicts, ['wiki/concepts/con-cache.md']);
  assert.equal(read('wiki/concepts/con-cache.md'), `${PAGE}mine`);
  assert.equal(read('wiki/concepts/con-b.md'), null, 'all or nothing');
  const rest = JSON.parse((await post('job/apply', { job: job.id, paths: ['wiki/concepts/con-b.md'] })).text);
  assert.deepEqual(rest.applied, ['wiki/concepts/con-b.md']);
});

test('an emptied page is a deletion, and links are not followed', { skip: process.platform === 'win32' }, async (t) => {
  const { read, root } = await start(t);
  const outside = path.join(path.dirname(root), 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'wiki/guides'));
  const instruction = `WRITE wiki/concepts/con-cache.md <<>> WRITE wiki/guides/gde-a.md <<${PAGE}>>`;
  const { job } = last(await post('job/start', { engine: 'claude', type: 'change', instruction }));
  assert.deepEqual(job.changes.map(c => c.kind), ['create', 'delete']);
  assert.equal((await post('job/apply', { job: job.id, paths: ['wiki/guides/gde-a.md'] })).status, 400);
  assert.deepEqual(fs.readdirSync(outside), []);
  await post('job/apply', { job: job.id, paths: ['wiki/concepts/con-cache.md'] });
  assert.equal(read('wiki/concepts/con-cache.md'), null);
});

test('each wiki has its own questions and changes', async (t) => {
  const { base, root, read } = await start(t);
  const other = path.join(base, 'other');
  fs.mkdirSync(path.join(other, 'wiki/concepts'), { recursive: true }); // Created with the server running
  const { wikis } = JSON.parse((await request('GET', '/api/status')).text);
  assert.deepEqual(wikis.map(w => w.folder).sort(), ['other', 'wiki-root']);
  const id = wikis.find(w => w.folder === 'other').id;

  const answer = last(await ask({ wiki: id, question: 'cache' }));
  assert.equal(JSON.parse(answer.answer).cwd, other);
  assert.equal((await ask({ question: 'x', session: answer.session })).status, 400, 'a conversation stays in its wiki');

  const instruction = `WRITE wiki/concepts/con-x.md <<${PAGE}>>`;
  const a = last(await post('job/start', { engine: 'claude', type: 'change', instruction })).job;
  const b = last(await post('job/start', { wiki: id, engine: 'codex', type: 'change', instruction })).job;
  await post('job/apply', { job: b.id, paths: ['wiki/concepts/con-x.md'] });
  assert.equal(read('wiki/concepts/con-x.md'), null);
  assert.equal(fs.readFileSync(path.join(other, 'wiki/concepts/con-x.md'), 'utf8'), PAGE);
  await post('job/apply', { job: a.id, paths: ['wiki/concepts/con-x.md'] });
  assert.equal(read('wiki/concepts/con-x.md'), PAGE);

  for (const wiki of [root, '../other', undefined, null]) assert.equal((await ask({ wiki, question: 'x' })).status, 404);
});

test('discarding and failing leave nothing behind', async (t) => {
  const before = copies();
  const { read } = await start(t);
  assert.match(last(await post('job/start', { engine: 'copilot', type: 'change', instruction: 'FAIL' })).error, /not signed in/);
  const { job } = last(await post('job/start', { engine: 'copilot', type: 'change', instruction: 'WRITE wiki/concepts/con-cache.md <<x>>' }));
  assert.equal(JSON.parse((await request('GET', '/api/status')).text).wikis[0].job.id, job.id, 'it survives a page reload');
  assert.equal((await post('job/discard', { job: 'other' })).status, 404);
  assert.equal((await post('job/discard', { job: job.id })).status, 200);
  assert.equal(read('wiki/concepts/con-cache.md'), PAGE);
  assert.equal(copies(), before);
});

test('leaving stops the engine and frees the server', async (t) => {
  await start(t);
  const controller = new AbortController();
  const res = await fetch(`${ORIGIN}/api/ask`, {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ wiki: wikiId, engine: 'claude', question: 'HANG' }), signal: controller.signal,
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
  const { read } = await start(t);
  for (const action of ['ask', 'job/start', 'job/apply', 'job/discard']) {
    const body = { engine: 'claude', question: 'x', type: 'change', instruction: 'x' };
    assert.equal((await post(action, body, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(action, body, { host: 'evil.example' })).status, 403);
    assert.equal((await post(action, body, { 'content-type': 'text/plain' })).status, 403);
    assert.equal((await request('POST', `/api/${action}`, { headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await request('GET', `/api/${action}`)).status, 404);
  }
  assert.equal((await request('GET', '/api/status', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await request('GET', '/api/status')).headers['access-control-allow-origin'], undefined);
  assert.equal(read('wiki/concepts/con-cache.md'), PAGE);
});

test('strange requests are rejected', async (t) => {
  await start(t);
  assert.equal((await ask({ question: ' ' })).status, 400);
  assert.equal((await ask({ question: 'x'.repeat(9000) })).status, 400);
  assert.equal((await ask({ question: 'x', engine: 'constructor' })).status, 400);
  assert.equal((await ask({ question: 'x', model: '--allow-all' })).status, 400);
  assert.equal((await ask({ question: { a: 1 } })).status, 400);
  assert.equal((await post('constructor', {})).status, 404);
  assert.equal((await post('job/start', { engine: 'claude', type: 'constructor' })).status, 400);
});

test('only the files of the app are served', async (t) => {
  await start(t);
  for (const url of ['/', '/app.js', '/wiki.mjs', '/vendor/tailwind.css', '/vendor/fontawesome/webfonts/fa-solid-900.woff2']) {
    const res = await request('GET', url);
    assert.equal(res.status, 200, url);
    assert.match(res.headers['content-security-policy'], /connect-src 'self'/);
  }
  for (const url of ['/serve.mjs', '/jobs.mjs', '/README.md', '/.git/config', '/vendor/../.git/config', '/vendor/%2e%2e/README.md', '/../../etc/passwd', '/wiki/index.md']) {
    assert.equal((await request('GET', url)).status, 404, url);
  }
});

test('works with the engines that are installed, or none', async (t) => {
  await start(t, { installed: ['codex'] });
  const status = JSON.parse((await request('GET', '/api/status')).text);
  assert.deepEqual(status.engines.map(e => [e.id, e.version]), [['copilot', null], ['claude', null], ['codex', 'Fake 1.0']]);
  assert.deepEqual(status.wikis.map(w => [w.folder, w.pages]), [['wiki-root', ['wiki/concepts/con-cache.md']]]);
  assert.equal((await ask({ question: 'x' })).status, 503);
});

test('on Windows the npm versions run without a shell', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: `/none;${dir}` };
  for (const [id, entry] of [['copilot', 'npm-loader.js'], ['claude', 'bin/claude.exe'], ['codex', 'bin/codex.js']]) {
    const engine = ENGINES[id];
    const pkg = path.join(dir, 'node_modules', engine.package);
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(dir, `${engine.bin}.cmd`), '');
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { [engine.bin]: entry } }));
    const file = path.join(pkg, entry);
    assert.deepEqual(findCommand(engine, undefined, { platform: 'win32', env }), entry.endsWith('.exe') ? { bin: file, args: [] } : { bin: process.execPath, args: [file] });
  }
});
