// An icon to open Atomic Docs without a terminal. `wiki.mjs install <wikis>` creates it; clicking
// it runs `wiki.mjs open`, which starts the server if it is not running and opens the app.
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(APP_DIR, 'wiki.mjs');
const NAME = 'Atomic Docs';
const COMMENT = 'Wikis written and maintained with AI';

// --- WHERE THINGS GO ---

export function places({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'win32') {
    const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return {
      config: path.join(roaming, 'atomic-docs'),
      shortcut: path.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${NAME}.lnk`),
    };
  }
  if (platform === 'darwin') {
    return {
      config: path.join(home, 'Library', 'Application Support', 'atomic-docs'),
      shortcut: path.join(home, 'Applications', `${NAME}.app`),
    };
  }
  return {
    config: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'atomic-docs'),
    shortcut: path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'applications', 'atomic-docs.desktop'),
  };
}

const configFile = () => path.join(places().config, 'config.json');
const logFile = () => path.join(places().config, 'server.log');

export function readConfig() {
  try { return JSON.parse(fs.readFileSync(configFile(), 'utf8')); } catch { return null; }
}

// --- SHORTCUTS ---

// An argument of `Exec=` in a .desktop file: quoted, and escaped again as every value is.
export function desktopArg(arg) {
  return `"${arg.replace(/(["`$\\])/g, '\\$1')}"`.replace(/\\/g, '\\\\').replace(/%/g, '%%');
}

export function desktopEntry(node, cli, icon) {
  return `[Desktop Entry]
Type=Application
Version=1.0
Name=${NAME}
Comment=${COMMENT}
Exec=${desktopArg(node)} ${desktopArg(cli)} open
Icon=${icon.replace(/\\/g, '\\\\')}
Terminal=false
Categories=Office;
`;
}

const shellArg = (arg) => `'${arg.replace(/'/g, `'\\''`)}'`;
const xml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function writeMacApp(app, node, cli, icon) {
  const contents = path.join(app, 'Contents');
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(contents, 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>${xml(NAME)}</string>
  <key>CFBundleIdentifier</key><string>local.atomic-docs</string>
  <key>CFBundleExecutable</key><string>atomic-docs</string>
  <key>CFBundleIconFile</key><string>atomic-docs</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`);
  fs.copyFileSync(icon, path.join(contents, 'Resources', 'atomic-docs.icns'));
  fs.writeFileSync(path.join(contents, 'MacOS', 'atomic-docs'), `#!/bin/sh\nexec ${shellArg(node)} ${shellArg(cli)} open\n`, { mode: 0o755 });
}

// Values travel in the environment: nothing in a path can be read as PowerShell.
function writeWindowsShortcut(file, node, cli, icon) {
  const script = '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:AD_FILE); $s.TargetPath = $env:AD_NODE; ' +
    '$s.Arguments = \'"\' + $env:AD_CLI + \'" open\'; $s.IconLocation = $env:AD_ICON; $s.WorkingDirectory = $env:AD_DIR; ' +
    '$s.Description = $env:AD_COMMENT; $s.WindowStyle = 7; $s.Save()';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, AD_FILE: file, AD_NODE: node, AD_CLI: cli, AD_ICON: icon, AD_DIR: path.dirname(cli), AD_COMMENT: COMMENT },
  });
  if (r.status !== 0) throw new Error(`Windows could not create the shortcut. ${r.stderr || r.error?.message || ''}`.trim());
}

export function install({ dirs, port, platform = process.platform }) {
  const { config, shortcut } = places({ platform });
  fs.mkdirSync(config, { recursive: true });
  // Programs started from an icon do not get the PATH of the terminal, where the AI engines are
  fs.writeFileSync(configFile(), `${JSON.stringify({ dirs, port, path: process.env.PATH || process.env.Path || '' }, null, 2)}\n`, { mode: 0o600 });

  const icon = (ext) => path.join(APP_DIR, 'icons', `atomic-docs.${ext}`);
  if (platform === 'win32') writeWindowsShortcut(shortcut, process.execPath, CLI, icon('ico'));
  else if (platform === 'darwin') writeMacApp(shortcut, process.execPath, CLI, icon('icns'));
  else {
    fs.mkdirSync(path.dirname(shortcut), { recursive: true });
    fs.writeFileSync(shortcut, desktopEntry(process.execPath, CLI, icon('png')));
  }
  return shortcut;
}

export function uninstall() {
  const { shortcut } = places();
  const removed = [shortcut, configFile(), logFile(), errorPage()].filter(file => fs.existsSync(file));
  for (const file of removed) fs.rmSync(file, { recursive: true });
  try { fs.rmdirSync(places().config); } catch { /* not empty, or not there */ }
  return removed;
}

// --- OPENING ---

// Chrome or Edge, the browsers that let the app work with a folder, in a window of its own.
export function findBrowser({ platform = process.platform, env = process.env } = {}) {
  if (env.ATOMIC_DOCS_BROWSER) return env.ATOMIC_DOCS_BROWSER;
  const candidates = {
    win32: [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean)
      .flatMap(dir => [path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')])
      .sort((a, b) => a.endsWith('msedge.exe') - b.endsWith('msedge.exe')),
    darwin: ['Google Chrome', 'Microsoft Edge', 'Chromium'].flatMap(name =>
      ['/Applications', path.join(os.homedir(), 'Applications')].map(dir => `${dir}/${name}.app/Contents/MacOS/${name}`)),
  }[platform] || ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable', 'chromium', 'chromium-browser']
    .flatMap(name => (env.PATH || '').split(':').filter(Boolean).map(dir => path.join(dir, name)));
  return candidates.find(file => fs.existsSync(file)) || null;
}

function start(bin, args, options = {}) {
  const child = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true, ...options });
  child.on('error', () => {});
  child.unref();
  return child;
}

function openInBrowser(url) {
  const browser = findBrowser();
  if (browser) return start(browser, url.startsWith('http') ? [`--app=${url}`] : [url]);
  if (process.platform === 'win32') return start('explorer.exe', [url]);
  return start(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
}

async function isRunning(port) {
  try {
    const res = await fetch(`http://localhost:${port}/api/status`, { signal: AbortSignal.timeout(3000) });
    return res.ok && Array.isArray((await res.json()).engines);
  } catch {
    return false;
  }
}

const errorPage = () => path.join(places().config, 'error.html');

// There is no terminal to write to: the problem is shown as a page.
function showProblem(title, detail) {
  fs.mkdirSync(places().config, { recursive: true });
  fs.writeFileSync(errorPage(), `<!DOCTYPE html><meta charset="utf-8"><title>${NAME}</title>
<body style="font-family:system-ui;background:#111827;color:#e5e7eb;max-width:42rem;margin:4rem auto;padding:0 1rem">
<h1>${xml(title)}</h1><pre style="white-space:pre-wrap;background:#1f2937;padding:1rem;border-radius:.5rem">${xml(detail)}</pre>\n`);
  openInBrowser(pathToFileURL(errorPage()).href);
}

export async function open({ wait = 30000 } = {}) {
  const config = readConfig();
  if (!config) {
    showProblem('Atomic Docs is not set up', `In a terminal, run:\n\nnode "${CLI}" install <folder of your wiki>`);
    return false;
  }
  const url = `http://localhost:${config.port}/`;
  if (!await isRunning(config.port)) {
    const log = fs.openSync(logFile(), 'w');
    const server = start(process.execPath, [CLI, 'serve', ...config.dirs, '--port', String(config.port), '--idle-exit'], {
      cwd: APP_DIR, stdio: ['ignore', log, log], env: { ...process.env, PATH: config.path || process.env.PATH },
    });
    let ended = false;
    server.on('exit', () => { ended = true; });
    const deadline = Date.now() + wait;
    let ready = false;
    while (!ready && !ended && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
      ready = await isRunning(config.port);
    }
    if (!ready && !await isRunning(config.port)) { // Two clicks may start two: one of them is enough
      if (!ended) server.kill();
      showProblem('Atomic Docs could not start', fs.readFileSync(logFile(), 'utf8').trim() || 'The server did not answer.');
      return false;
    }
  }
  openInBrowser(url);
  return true;
}
