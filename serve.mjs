// Local server: the app plus a read-only bridge to GitHub Copilot CLI, so people can ask the
// wiki from the browser with their own Copilot plan. Started with `node wiki.mjs serve <wiki>`.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const W = createRequire(import.meta.url)('./wiki-core.js');
const APP_DIR = path.dirname(fileURLToPath(import.meta.url));

// The only files served. The wiki itself is never served: the app reads it from disk.
const APP_FILES = /^(index\.html|style\.css|app\.js|editor\.js|graph\.js|wiki-core\.js|wiki\.mjs|vendor\/[\w./-]+\.(js|css|woff2))$/;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2',
};
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src * data: blob:; " +
  "media-src blob:; frame-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const MAX_QUESTION = 8000;
const TIMEOUT_MS = 5 * 60 * 1000;

// --- COPILOT CLI ---

// Reading is all Copilot can do here. The other tools (shell, edit, web, MCP servers...) do not
// exist for the model, and paths outside the wiki are denied. A source with hidden instructions
// cannot change files, run commands or send anything out.
export function copilotArgs({ prompt, session, model }) {
  return [
    '-p', prompt,
    '--session-id', session,
    '--available-tools=view,grep,glob',
    '--disable-builtin-mcps',
    '--disallow-temp-dir',
    '--no-custom-instructions', // AGENTS.md is for agents that write; askPrompt() says what to do
    '--no-ask-user',
    '--no-auto-update',
    '--output-format', 'json',
    '--stream', 'on',
    ...(model ? ['--model', model] : []),
  ];
}

// On Windows npm installs `copilot.cmd`, which can only run through a shell. A question must
// never reach a shell, so run the script behind it with Node.
export function findCopilot(bin = 'copilot', { platform = process.platform, env = process.env } = {}) {
  if (/\.m?js$/.test(bin)) return { bin: process.execPath, args: [path.resolve(bin)] };
  if (platform !== 'win32' || /[\\/]/.test(bin)) return { bin, args: [] };
  for (const dir of (env.PATH || env.Path || '').split(';').filter(Boolean)) {
    const exe = path.join(dir, `${bin}.exe`);
    if (fs.existsSync(exe)) return { bin: exe, args: [] };
    const pkg = path.join(dir, 'node_modules', '@github', 'copilot');
    if (!fs.existsSync(path.join(dir, `${bin}.cmd`)) || !fs.existsSync(path.join(pkg, 'package.json'))) continue;
    const entry = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).bin;
    return { bin: process.execPath, args: [path.join(pkg, typeof entry === 'string' ? entry : entry.copilot)] };
  }
  return { bin, args: [] };
}

function copilotEnv() {
  const env = { ...process.env };
  delete env.COPILOT_ALLOW_ALL; // Would lift the limits above
  return env;
}

function copilotVersion(command) {
  const r = spawnSync(command.bin, [...command.args, '--version'], { encoding: 'utf8', env: copilotEnv(), timeout: 20000 });
  return r.status === 0 ? r.stdout.split('\n')[0].trim() : null;
}

// Translates Copilot's JSON lines into what the app shows.
export function createTranslator(root, emit) {
  const state = { answer: '', error: '' };
  const relative = (p) => {
    const rel = path.relative(root, path.resolve(root, String(p || '.'))).split(path.sep).join('/');
    return rel || 'the folder';
  };
  state.line = (line) => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    const data = event.data || {};
    if (event.type === 'tool.execution_start') {
      const args = data.arguments || {};
      const text = data.toolName === 'view' ? `Reading ${relative(args.path)}`
        : `Searching ${String(args.pattern || args.query || 'the wiki').slice(0, 80)}`;
      emit({ type: 'tool', text });
    } else if (event.type === 'assistant.message_start') {
      emit({ type: 'start' }); // Replaces what was said before: only the last message is the answer
    } else if (event.type === 'assistant.message_delta') {
      emit({ type: 'delta', text: String(data.deltaContent || '') });
    } else if (event.type === 'assistant.message' && data.content) {
      state.answer = String(data.content);
    } else if (event.type === 'session.error' || event.type === 'error') {
      state.error = String(data.message || event.message || '');
    }
  };
  return state;
}

function explainFailure(text) {
  const detail = text.trim().slice(-600);
  if (/log ?in|authenticat|unauthori|401/i.test(detail)) return `Copilot CLI is not signed in. Run "copilot" in a terminal, type /login, and try again.\n\n${detail}`;
  if (/unknown option|unexpected argument|invalid option/i.test(detail)) return `This version of Copilot CLI is too old. Run "copilot update" and try again.\n\n${detail}`;
  return detail || 'Copilot CLI returned no answer.';
}

// Runs one question. Returns { promise, stop }.
function runCopilot(command, { root, emit, ...options }) {
  const child = spawn(command.bin, [...command.args, ...copilotArgs(options)], {
    cwd: root, env: copilotEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stopped = null;
  let killTimer = null;
  const stop = (reason) => {
    if (stopped) return;
    stopped = reason;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
  };
  const timer = setTimeout(() => stop('Copilot took more than 5 minutes and was stopped. Try a more specific question.'), TIMEOUT_MS);

  const promise = new Promise((resolve, reject) => {
    const translator = createTranslator(root, emit);
    let pending = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      lines.forEach(translator.line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (pending) translator.line(pending);
      if (stopped) reject(new Error(stopped));
      else if (code === 0 && translator.answer.trim()) resolve(translator.answer.trim());
      else reject(new Error(explainFailure(translator.error || stderr)));
    });
  });
  return { promise, stop };
}

// --- SERVER ---

export function createServer({ root, load, port, copilotBin, model }) {
  const command = findCopilot(copilotBin);
  const version = copilotVersion(command);
  const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  const origins = new Set([...hosts].map(h => `http://${h}`));
  const sessions = new Set(); // Conversations started here: no other Copilot session can be resumed
  let busy = false;

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error('Too large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  async function ask(req, res) {
    let body;
    try { body = await readJson(req); } catch { return json(res, 400, { error: 'Invalid request' }); }
    const question = typeof body?.question === 'string' ? body.question.trim() : '';
    if (!question) return json(res, 400, { error: 'Empty question' });
    if (question.length > MAX_QUESTION) return json(res, 400, { error: `The question is longer than ${MAX_QUESTION} characters` });
    if (body.session && !sessions.has(body.session)) return json(res, 400, { error: 'This conversation has expired. Start a new one.' });
    if (!version) return json(res, 503, { error: 'Copilot CLI was not found' });
    if (busy) return json(res, 409, { error: 'Copilot is still answering another question' });

    busy = true;
    let run = null;
    let closed = false;
    res.on('close', () => { closed = true; if (run) run.stop('Stopped'); });
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const emit = (event) => { if (!closed) res.write(JSON.stringify(event) + '\n'); };
    const started = Date.now();
    try {
      const hits = W.search(W.buildSearchIndex(load(root)), question, { k: 8 });
      const session = body.session || randomUUID();
      const prompt = W.askPrompt(question, { hits, followUp: !!body.session });
      run = runCopilot(command, { root, emit, prompt, session, model });
      const answer = await run.promise;
      sessions.add(session);
      emit({ type: 'done', answer, session });
      console.log(`  answered in ${Math.round((Date.now() - started) / 1000)}s`);
    } catch (e) {
      emit({ type: 'error', error: e.message });
      console.log(`  ${closed ? 'stopped' : `failed: ${e.message.split('\n')[0]}`}`);
    } finally {
      busy = false;
      res.end();
    }
  }

  const server = http.createServer((req, res) => {
    // Only this page may talk to the server: other sites, and domains pointing here, may not
    if (!hosts.has(req.headers.host)) return json(res, 403, { error: 'Forbidden' });
    const { pathname } = new URL(req.url, 'http://localhost');

    if (pathname === '/api/status' && req.method === 'GET') {
      const pages = Object.values(load(root).pages).map(p => p.path);
      return json(res, 200, { folder: path.basename(root), pages, copilot: version });
    }
    if (pathname === '/api/ask' && req.method === 'POST') {
      const isJson = String(req.headers['content-type'] || '').startsWith('application/json');
      if (!origins.has(req.headers.origin) || !isJson) return json(res, 403, { error: 'Forbidden' });
      ask(req, res).catch(e => { console.error(e); res.destroy(); });
      return;
    }

    const file = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (req.method !== 'GET' || !APP_FILES.test(file) || file.includes('..')) return json(res, 404, { error: 'Not found' });
    fs.readFile(path.join(APP_DIR, file), (e, data) => {
      if (e) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)], 'cache-control': 'no-cache',
        'content-security-policy': CSP, 'x-content-type-options': 'nosniff',
      });
      res.end(data);
    });
  });
  return { server, version };
}

export function serve({ root, load, port = 8791, copilotBin, model }) {
  const { server, version } = createServer({ root, load, port, copilotBin, model });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `error: port ${port} is in use. Stop the other server or pass --port` : `error: ${e.message}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`Atomic Docs   http://localhost:${port}`);
    console.log(`Wiki          ${root}`);
    console.log(`Copilot       ${version || 'not found. Install it with "npm install -g @github/copilot", run "copilot" and type /login'}`);
    console.log('\nOpen the address in Chrome or Edge and choose the same folder. Ctrl+C to stop.');
  });
}
