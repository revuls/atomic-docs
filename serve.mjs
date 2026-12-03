// Local server: the app plus a bridge to the agent CLIs of this computer (engines.mjs), to ask the
// wiki and change it (jobs.mjs) from the browser. Started with `node wiki.mjs serve <wiki>`.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { detectEngines, runEngine } from './engines.mjs';
import { Job } from './jobs.mjs';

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
const ASK_TIMEOUT = 5 * 60 * 1000;
const JOB_TIMEOUT = 20 * 60 * 1000;
const IDLE_MINUTES = 15;

// --- SERVER ---

// Wikis in the folders given: each one is a wiki, or holds wikis directly inside. Read every time,
// so that a wiki created later appears without restarting.
export function findWikis(dirs) {
  const isWiki = (dir) => fs.statSync(path.join(dir, W.WIKI_DIR), { throwIfNoEntry: false })?.isDirectory();
  const roots = new Set();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    if (isWiki(dir)) { roots.add(fs.realpathSync(dir)); continue; }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory() && !W.isIgnoredDir(entry.name) && isWiki(child)) roots.add(fs.realpathSync(child));
    }
  }
  return [...roots].map(root => ({ id: createHash('sha256').update(root).digest('hex').slice(0, 16), root }));
}

// `tools` gives access to a wiki: { load(root), writeIndex(root, graph), appendLog(root, op, title, notes) }
// `onStop` is called when the person stops the server from the app.
export function createServer({ dirs, tools, port, engines, onStop = () => {} }) {
  const { load } = tools;
  const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  const origins = new Set([...hosts].map(h => `http://${h}`));
  const sessions = new Map(); // Conversations started here -> engine and wiki: no other can be resumed
  const jobs = new Map(); // Wiki id -> the change being prepared or reviewed in it
  let lastUse = 0; // Minutes without requests, for --idle-exit
  let busy = false; // One turn at a time: they spend the person's plan

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const bad = (message, status = 400) => Object.assign(new Error(message), { status });

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 256 * 1024) throw bad('Too large');
      chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('Invalid request'); }
    if (!body || typeof body !== 'object') throw bad('Invalid request');
    for (const [key, value] of Object.entries(body)) {
      const ok = key === 'paths' ? Array.isArray(value) && value.every(p => typeof p === 'string') : value === null || ['string', 'boolean'].includes(typeof value);
      if (!ok) throw bad('Invalid request');
    }
    return body;
  }

  function chooseWiki(body) {
    const wiki = findWikis(dirs).find(w => w.id === body.wiki);
    if (!wiki) throw bad('The server does not have that wiki', 404);
    return wiki;
  }

  function chooseEngine({ engine, model }) {
    const found = Object.hasOwn(engines, String(engine)) ? engines[engine] : null;
    if (!found) throw bad('Unknown AI engine');
    if (!found.version) throw bad(`${found.engine.label} was not found`, 503);
    if (model && !/^[a-z0-9][\w.:/-]{0,80}$/i.test(model)) throw bad('That model name is not valid');
    return found;
  }

  // Streams one operation as JSON lines. Closing the request stops the engine.
  async function stream(res, title, work, job = null) {
    if (busy) throw bad('The AI is still working on something else', 409);
    busy = true;
    let running = null;
    let closed = false;
    res.on('close', () => { closed = true; if (running) running.stop('Stopped'); });
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const emit = (event) => { if (!closed) res.write(JSON.stringify(event) + '\n'); };
    const run = async ({ engine, timeout = JOB_TIMEOUT, ...options }) => {
      if (closed) throw new Error('Stopped');
      running = runEngine(engines[engine], { ...options, timeout, emit });
      try { return await running.promise; } finally { running = null; }
    };
    const started = Date.now();
    const log = (text) => console.log(`  ${title}: ${text} (${Math.round((Date.now() - started) / 1000)}s)`);
    try {
      emit({ type: 'done', ...await work(run) });
      log('done');
    } catch (e) {
      emit({ type: 'error', error: e.message, job: job && [...jobs.values()].includes(job) ? job.view() : null });
      log(closed ? 'stopped' : `failed, ${e.message.split('\n')[0]}`);
    } finally {
      busy = false;
      res.end();
    }
  }

  function currentJob(body) {
    const job = [...jobs.values()].find(j => j.id === body.job);
    if (!job) throw bad('That change is no longer open', 404);
    return job;
  }

  function closeJob(job) {
    job.dispose();
    for (const [wiki, open] of jobs) if (open === job) jobs.delete(wiki);
  }

  const actions = {
    async ask(body, res) {
      const question = typeof body.question === 'string' ? body.question.trim() : '';
      if (!question) throw bad('Empty question');
      if (question.length > MAX_QUESTION) throw bad(`The question is longer than ${MAX_QUESTION} characters`);
      const { id, root } = chooseWiki(body);
      const found = chooseEngine(body);
      if (body.session && sessions.get(body.session) !== `${found.id} ${id}`) throw bad('This conversation has expired. Start a new one.');
      await stream(res, 'question', async (run) => {
        const hits = W.search(W.buildSearchIndex(load(root)), question, { k: 8 });
        const prompt = W.askPrompt(question, { hits, followUp: !!body.session });
        const { answer, session } = await run({ engine: found.id, root, prompt, session: body.session || null, model: body.model, timeout: ASK_TIMEOUT });
        sessions.set(session, `${found.id} ${id}`);
        return { answer, session };
      });
    },

    async 'job/start'(body, res) {
      if (busy) throw bad('The AI is still working on something else', 409);
      const { id, root } = chooseWiki(body);
      if (jobs.has(id)) throw bad('Finish or discard the open change first', 409);
      const found = chooseEngine(body);
      const lang = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(body.lang || '') ? body.lang : 'en';
      let job;
      try {
        job = new Job({ root, type: body.type, input: body, engine: found.id, model: body.model, lang, graph: load(root) });
      } catch (e) { throw bad(e.message); }
      jobs.set(id, job);
      await stream(res, job.type, async (run) => {
        try {
          await job.start(run);
        } catch (e) {
          if (job.phase === 'new') closeJob(job); // Nothing worth keeping
          throw e;
        }
        return { job: job.view() };
      }, job);
    },

    async 'job/message'(body, res) {
      const open = currentJob(body);
      await stream(res, open.type, async (run) => {
        await open.message(run, { text: body.text, approve: body.approve === true });
        return { job: open.view() };
      }, open);
    },

    async 'job/apply'(body, res) {
      if (busy) throw bad('The AI is still working', 409);
      const open = currentJob(body);
      let result;
      try {
        result = open.apply(body.paths || [], {
          stamp: new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23),
          rebuild: () => tools.writeIndex(open.root, load(open.root)),
          log: (op, title, notes) => tools.appendLog(open.root, op, title, notes),
        });
      } catch (e) { throw bad(e.message); }
      if (!result.conflicts.length) {
        closeJob(open);
        console.log(`  saved ${result.applied.length} page(s)`);
      }
      json(res, 200, result);
    },

    async 'job/discard'(body, res) {
      if (busy) throw bad('The AI is still working', 409);
      closeJob(currentJob(body));
      json(res, 200, {});
    },

    async stop(body, res) {
      res.on('finish', onStop);
      json(res, 200, {});
    },

    async ping(body, res) { // Sent by every open page: the server is in use
      json(res, 200, {});
    },
  };

  const server = http.createServer(async (req, res) => {
    try {
      // Only this page may talk to the server: other sites, and domains pointing here, may not
      if (!hosts.has(req.headers.host)) throw bad('Forbidden', 403);
      lastUse = 0;
      const { pathname } = new URL(req.url, 'http://localhost');

      if (pathname === '/api/status' && req.method === 'GET') {
        return json(res, 200, {
          wikis: findWikis(dirs).map(({ id, root }) => ({
            id, folder: path.basename(root),
            pages: Object.values(load(root).pages).map(p => p.path),
            job: jobs.has(id) && !busy ? jobs.get(id).view() : null,
          })),
          engines: Object.values(engines).map(({ id, engine, version }) => ({ id, label: engine.label, version, install: `npm install -g ${engine.package}`, login: engine.login })),
        });
      }
      if (pathname.startsWith('/api/')) {
        const name = pathname.slice('/api/'.length);
        const isJson = String(req.headers['content-type'] || '').startsWith('application/json');
        if (req.method !== 'POST' || !Object.hasOwn(actions, name)) throw bad('Not found', 404);
        if (!origins.has(req.headers.origin) || !isJson) throw bad('Forbidden', 403);
        return await actions[name](await readJson(req), res);
      }

      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (req.method !== 'GET' || !APP_FILES.test(file) || file.includes('..') || !fs.existsSync(path.join(APP_DIR, file))) throw bad('Not found', 404);
      const data = fs.readFileSync(path.join(APP_DIR, file));
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)], 'cache-control': 'no-cache',
        'content-security-policy': CSP, 'x-content-type-options': 'nosniff',
      });
      res.end(data);
    } catch (e) {
      if (!e.status) console.error(e);
      if (res.headersSent) res.destroy();
      else json(res, e.status || 500, { error: e.status ? e.message : 'Internal error' });
    }
  });
  server.on('close', () => [...jobs.values()].forEach(closeJob));
  // Counts minutes awake, so that a laptop that was asleep does not seem idle
  server.idleMinute = () => {
    lastUse = busy || jobs.size ? 0 : lastUse + 1;
    return lastUse >= IDLE_MINUTES;
  };
  return server;
}

export async function serve({ dirs, tools, port = 8791, bins, useApiKeys, idleExit }) {
  const engines = await detectEngines({ bins, useApiKeys });
  const stop = () => { // Stops the engine and deletes the temporary copies
    server.close(() => process.exit(0));
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 4000).unref();
  };
  const server = createServer({ dirs, tools, port, engines, onStop: stop });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `error: port ${port} is in use. Stop the other server or pass --port` : `error: ${e.message}`);
    process.exit(1);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  if (idleExit) setInterval(() => { if (server.idleMinute()) stop(); }, 60000).unref(); // Nobody sees a terminal to close it
  server.listen(port, '127.0.0.1', () => {
    console.log(`Atomic Docs      http://localhost:${port}`);
    for (const { root } of findWikis(dirs)) console.log(`Wiki             ${root}`);
    for (const { engine, version } of Object.values(engines)) {
      console.log(`${engine.label.padEnd(16)} ${version || `not found (npm install -g ${engine.package}, then ${engine.login})`}`);
    }
    console.log('\nOpen the address in Chrome or Edge and choose one of those folders. Ctrl+C to stop.');
  });
}
