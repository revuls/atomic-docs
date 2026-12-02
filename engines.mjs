// The AI engines: agent CLIs that run on this computer with the person's own subscription.
// Each one is started with the least it needs: read (and, on a copy of the wiki, write) files of
// one folder. No commands, no web, no MCP servers, no personal settings or instructions.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// --- FINDING THE PROGRAMS ---

function which(bin, env, platform) {
  const win = platform === 'win32';
  for (const dir of (env.PATH || env.Path || '').split(win ? ';' : ':').filter(Boolean)) {
    for (const ext of win ? ['.exe', '.cmd'] : ['']) {
      const file = path.join(dir, bin + ext);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

// Command to start a program without a shell, so that nothing a person or a page writes is ever
// interpreted as a command. On Windows npm installs `name.cmd`, which needs a shell: run what is
// behind it instead.
export function findCommand(engine, bin, { platform = process.platform, env = process.env } = {}) {
  if (bin && /\.[cm]?js$/.test(bin)) return { bin: process.execPath, args: [path.resolve(bin)] };
  if (bin && /[\\/]/.test(bin)) return fs.existsSync(bin) ? { bin: path.resolve(bin), args: [] } : null;
  const found = which(bin || engine.bin, env, platform);
  if (!found) return null;
  if (!found.endsWith('.cmd')) return { bin: found, args: [] };
  const pkg = path.join(path.dirname(found), 'node_modules', ...engine.package.split('/'));
  if (!fs.existsSync(path.join(pkg, 'package.json'))) return null;
  const entry = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).bin;
  const file = path.join(pkg, typeof entry === 'string' ? entry : entry[engine.bin]);
  return file.endsWith('.exe') ? { bin: file, args: [] } : { bin: process.execPath, args: [file] };
}

// --- EVENTS ---
// Every engine is translated to: { type: 'tool', text }, { type: 'start' } (a new message begins)
// and { type: 'delta', text }. `state.answer` ends up with the last message.

const clip = (text, n = 80) => { const t = String(text ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

function pathIn(root, p) {
  const rel = path.relative(root, path.resolve(root, String(p || '.'))).split(path.sep).join('/');
  return rel || 'the folder';
}

function copilotEvents(event, { root, emit, state }) {
  const data = event.data || {};
  if (event.type === 'session.start') state.session = data.sessionId;
  else if (event.type === 'tool.execution_start') {
    const args = data.arguments || {};
    const patched = typeof args === 'string' ? [...args.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(m => pathIn(root, m[1])) : [];
    if (patched.length) emit({ type: 'tool', text: `Writing ${patched.join(', ')}` });
    else if (data.toolName === 'create' || data.toolName === 'edit') emit({ type: 'tool', text: `Writing ${pathIn(root, args.path)}` });
    else if (data.toolName === 'view') emit({ type: 'tool', text: `Reading ${pathIn(root, args.path)}` });
    else emit({ type: 'tool', text: `Searching ${clip(args.pattern || args.query || 'the wiki')}` });
  } else if (event.type === 'assistant.message_start') emit({ type: 'start' });
  else if (event.type === 'assistant.message_delta') emit({ type: 'delta', text: String(data.deltaContent || '') });
  else if (event.type === 'assistant.message' && data.content) state.answer = String(data.content);
  else if (event.type === 'session.error' || event.type === 'error') state.error = String(data.message || event.message || '');
}

function claudeEvents(event, { root, emit, state }) {
  if (event.type === 'system' && event.subtype === 'init') state.session = event.session_id;
  else if (event.type === 'stream_event') {
    const e = event.event || {};
    if (e.type === 'content_block_start' && e.content_block?.type === 'text') emit({ type: 'start' });
    if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') emit({ type: 'delta', text: e.delta.text });
  } else if (event.type === 'assistant') {
    for (const block of event.message?.content || []) {
      if (block.type !== 'tool_use') continue;
      const input = block.input || {};
      if (block.name === 'Read') emit({ type: 'tool', text: `Reading ${pathIn(root, input.file_path)}` });
      else if (block.name === 'Write' || block.name === 'Edit') emit({ type: 'tool', text: `Writing ${pathIn(root, input.file_path)}` });
      else emit({ type: 'tool', text: `Searching ${clip(input.pattern || 'the wiki')}` });
    }
  } else if (event.type === 'result') {
    if (event.is_error || event.subtype !== 'success') state.error = String(event.result || event.errors?.join('\n') || event.subtype);
    else state.answer = String(event.result || '');
  }
}

function codexEvents(event, { root, emit, state }) {
  const item = event.item || {};
  if (event.type === 'thread.started') state.session = event.thread_id;
  else if (event.type === 'item.started' && item.type === 'command_execution') {
    const command = String(item.command || '').replace(/^\S*sh -l?c /, '').replace(/^(['"])([\s\S]*)\1$/, '$2');
    emit({ type: 'tool', text: `Looking: ${clip(command)}` });
  } else if (item.type === 'file_change' && event.type === 'item.completed') {
    emit({ type: 'tool', text: `Writing ${(item.changes || []).map(c => pathIn(root, c.path)).join(', ')}` });
  } else if (item.type === 'agent_message' && event.type === 'item.completed') {
    state.answer = String(item.text || '');
    emit({ type: 'start' });
    emit({ type: 'delta', text: state.answer });
  } else if (event.type === 'turn.failed') state.error = String(event.error?.message || 'The turn failed');
  else if (event.type === 'error') state.error = String(event.message || '');
  else if (event.type === 'turn.completed') state.error = ''; // Reconnections that worked out
}

// --- ENGINES ---

// Folder with Codex itself: its sandbox has to be able to read it to start.
function codexInstallDir(command) {
  const file = fs.realpathSync(command.args[0] || command.bin);
  const parts = file.split(path.sep);
  const scope = parts.indexOf('@openai');
  return scope > 0 ? parts.slice(0, scope + 1).join(path.sep) : path.dirname(file);
}

export const ENGINES = {
  copilot: {
    label: 'GitHub Copilot', bin: 'copilot', package: '@github/copilot', login: 'run "copilot" and type /login', update: 'copilot update',
    apiKeys: [],
    unset: ['COPILOT_ALLOW_ALL'], // Would lift the limits below
    events: copilotEvents,
    invocation: ({ prompt, session, write, model }) => ({
      args: [
        '-p', prompt,
        '--session-id', session || randomUUID(),
        `--available-tools=view,grep,glob${write ? ',create,edit,apply_patch' : ''}`,
        ...(write ? ['--allow-tool=write'] : []), // Still only inside the working folder
        '--disable-builtin-mcps', '--disallow-temp-dir', '--no-custom-instructions', '--no-ask-user', '--no-auto-update',
        '--output-format', 'json', '--stream', 'on',
        ...(model ? ['--model', model] : []),
      ],
    }),
  },
  claude: {
    label: 'Claude Code', bin: 'claude', package: '@anthropic-ai/claude-code', login: 'run "claude" and type /login', update: 'claude update',
    apiKeys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    unset: ['CLAUDECODE'],
    events: claudeEvents,
    invocation: ({ prompt, session, write, model }) => ({
      input: prompt,
      args: [
        '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        ...(session ? ['--resume', session] : ['--session-id', randomUUID()]),
        '--tools', `Read,Grep,Glob${write ? ',Edit,Write' : ''}`,
        '--permission-mode', write ? 'acceptEdits' : 'dontAsk',
        '--permission-prompts', 'none',
        '--restricted', // File tools confined to the working folder
        '--safe-mode', '--strict-mcp-config',
        ...(model ? ['--model', model] : []),
      ],
    }),
  },
  codex: {
    label: 'Codex', bin: 'codex', package: '@openai/codex', login: 'run "codex login"', update: 'npm install -g @openai/codex',
    apiKeys: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    unset: [],
    events: codexEvents,
    // Codex reads and writes by running commands, so the limits are those of its sandbox: only
    // the working folder and what commands need to run, without network.
    invocation: ({ prompt, session, write, model, root, command }) => {
      const files = [[':root', 'deny'], [':minimal', 'read'], [codexInstallDir(command), 'read']].map(([p, access]) => `${JSON.stringify(p)}="${access}"`);
      const config = [
        'default_permissions="wiki"',
        `permissions.wiki.filesystem={${files.join(',')},":workspace_roots"={"."="${write ? 'write' : 'read'}"}}`,
        'permissions.wiki.network={enabled=false}',
        'approval_policy="never"', 'web_search="disabled"', 'project_doc_max_bytes=0', 'shell_environment_policy={inherit="core"}',
      ];
      return {
        input: prompt,
        args: [
          'exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--strict-config', '-C', root,
          ...config.flatMap(c => ['-c', c]),
          ...(model ? ['-m', model] : []),
          ...(session ? ['resume', session] : []),
          '-',
        ],
      };
    },
  },
};

function engineEnv(engine, useApiKeys) {
  const env = { ...process.env };
  // Without keys every engine uses the person's subscription, and none sees those of the others
  for (const other of Object.values(ENGINES)) {
    const names = [...other.unset, ...(useApiKeys && other === engine ? [] : other.apiKeys)];
    for (const name of names) delete env[name];
  }
  env.PATH = [path.dirname(process.execPath), env.PATH || env.Path].filter(Boolean).join(path.delimiter); // Some are Node scripts
  return env;
}

// Looks for the installed engines. `bins` may override the program of each one.
export async function detectEngines({ bins = {}, useApiKeys = false } = {}) {
  const found = {};
  await Promise.all(Object.entries(ENGINES).map(async ([id, engine]) => {
    const command = findCommand(engine, bins[id]);
    const env = engineEnv(engine, useApiKeys);
    const version = command && await new Promise((resolve) => {
      const child = spawn(command.bin, [...command.args, '--version'], { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 20000 });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.on('error', () => resolve(null));
      child.on('close', code => resolve(code === 0 ? out.split('\n')[0].trim() : null));
    });
    found[id] = { id, engine, command, env, version: version || null };
  }));
  return Object.fromEntries(Object.keys(ENGINES).map(id => [id, found[id]])); // Always in the same order
}

export function explainFailure(engine, text) {
  const detail = text.trim().slice(-600);
  if (/log ?in\b|logged in|authenticat|unauthori[sz]ed|\b401\b/i.test(detail)) return `${engine.label} is not signed in. In a terminal, ${engine.login}. Then try again.\n\n${detail}`;
  if (/unknown (option|field|configuration)|unexpected argument|invalid option|unrecogni[sz]ed/i.test(detail)) return `This version of ${engine.label} is too old or too new for Atomic Docs. Try updating it with "${engine.update}".\n\n${detail}`;
  return detail ? `${engine.label}: ${detail}` : `${engine.label} returned no answer.`;
}

// Runs one turn. Returns { promise: { answer, session }, stop(reason) }.
export function runEngine(found, { root, prompt, session, write = false, model, emit, timeout }) {
  const { engine, command, env } = found;
  const { args, input } = engine.invocation({ prompt, session, write, model, root, command });
  const child = spawn(command.bin, [...command.args, ...args], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stdin.on('error', () => {}); // It may exit without reading
  child.stdin.end(input || '');

  let stopped = null;
  let killTimer = null;
  const stop = (reason) => {
    if (stopped) return;
    stopped = reason;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
  };
  const timer = setTimeout(() => stop(`${engine.label} took more than ${Math.round(timeout / 60000)} minutes and was stopped.`), timeout);

  const promise = new Promise((resolve, reject) => {
    const state = { answer: '', error: '', session: session || null };
    const line = (text) => {
      let event;
      try { event = JSON.parse(text); } catch { return; }
      if (event && typeof event === 'object') engine.events(event, { root, emit, state });
    };
    let pending = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      lines.forEach(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (pending) line(pending);
      if (stopped) reject(new Error(stopped));
      else if (code === 0 && !state.error && state.answer.trim()) resolve({ answer: state.answer.trim(), session: state.session });
      else reject(new Error(explainFailure(engine, state.error || stderr)));
    });
  });
  return { promise, stop };
}
