// The user's own extensions in ~/.explyt/extensions/: which ones load, what each registers, which ones
// harness-retro may improve. harness-retro itself is always the component extension:harness-retro.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentDir, extensionRoot, readJson, userHome, writeJson } from './paths.js';
import { loadConfig } from './config.js';

export const SELF = 'harness-retro';
export { SELF_COMPONENT } from './self-signals.js';
const SKIP_DIRS = new Set(['node_modules', '.git']);

export const extensionsDir = () => join(userHome(), '.explyt', 'extensions');

function json(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function disabledNames() {
  const settings = json(join(userHome(), '.explyt', 'settings.json'));
  const list = settings?.extensions?.disabled;
  return Array.isArray(list) ? list : [];
}

// The entry files the agent loads for one directory entry, per extensions.md; [] means it is skipped.
function entryFiles(path, isDir) {
  if (!isDir) return /\.(ts|js)$/.test(path) ? [path] : [];
  const manifest = json(join(path, 'package.json'));
  const declared = Array.isArray(manifest?.pi?.extensions) ? manifest.pi.extensions : [];
  if (declared.length) {
    return declared.map((rel) => join(path, rel)).filter((file) => existsSync(file) && file.startsWith(path));
  }
  return ['index.ts', 'index.js'].map((f) => join(path, f)).filter(existsSync).slice(0, 1);
}

let identity;
function userIdentity() {
  if (identity) return identity;
  const git = (key) => spawnSync('git', ['config', '--global', key], { encoding: 'utf8', windowsHide: true }).stdout?.trim() ?? '';
  identity = [git('user.name'), git('user.email'), userInfo().username].filter(Boolean).map((s) => s.toLowerCase());
  return identity;
}

// Why an extension looks installed from somewhere else, or null when it looks like the user's own.
export function foreignReason(path, isDir) {
  if (!isDir) return null;
  if (existsSync(join(path, '.git'))) return 'a git checkout (installed from a repository)';
  const manifest = json(join(path, 'package.json'));
  if (!manifest) return null;
  if (manifest.repository) return 'package.json names a repository (published elsewhere)';
  const author = typeof manifest.author === 'string' ? manifest.author : manifest.author?.name ?? manifest.author?.email ?? '';
  if (author && !userIdentity().some((id) => author.toLowerCase().includes(id))) return `package.json author "${author}" is not you`;
  return null;
}

function improveDecision(name, foreign, config) {
  if (name === SELF) return config.selfImprove ? null : 'selfImprove is off';
  const { improve, exclude, userMadeOnly } = config.extensions;
  if (exclude.includes(name)) return 'listed in extensions.exclude';
  const listed = Array.isArray(improve) && improve.includes(name);
  if (Array.isArray(improve) && !listed) return 'not listed in extensions.improve';
  if (improve === 'off') return 'extensions.improve is off';
  if (foreign && userMadeOnly && !listed) return `not user-made: ${foreign}`;
  return null;
}

// Every entry of ~/.explyt/extensions plus harness-retro, with what the agent does with it and whether retro may improve it.
export function listExtensions(config = loadConfig()) {
  const dir = extensionsDir();
  const disabled = disabledNames();
  const found = [];
  const names = existsSync(dir) ? readdirSync(dir) : [];
  for (const name of names) {
    const path = join(dir, name);
    let isDir;
    try { isDir = statSync(path).isDirectory(); } catch { continue; }
    if (name === SELF) continue;
    const entry = { name, root: path, single: !isDir, entries: [], loads: true, skip: null, foreign: null, improve: false, why: null };
    if (/\.(off|bak)$/.test(name) || name.includes('"')) entry.skip = 'ends in .off or .bak, never loaded';
    else if (disabled.includes(name)) entry.skip = 'listed in extensions.disabled';
    else {
      entry.entries = entryFiles(path, isDir);
      if (!entry.entries.length) entry.skip = isDir ? 'no index.ts, index.js or pi.extensions entry' : 'not a .ts or .js file';
    }
    entry.loads = !entry.skip;
    if (entry.loads) {
      entry.foreign = foreignReason(path, isDir);
      entry.why = improveDecision(name, entry.foreign, config);
      entry.improve = !entry.why;
    }
    found.push(entry);
  }
  const self = { name: SELF, root: extensionRoot(), single: false, entries: [join(extensionRoot(), 'index.ts')], loads: true, skip: null, foreign: null };
  self.why = improveDecision(SELF, null, config);
  self.improve = !self.why;
  found.push(self);
  return found;
}

export function findExtension(name, config) {
  const ext = listExtensions(config).find((e) => e.name === name);
  if (!ext) throw new Error(`no extension ${name} in ${extensionsDir()}`);
  return ext;
}

// The files of an extension, keyed by path relative to its folder; a single-file extension is one file.
export function extensionFiles(ext, root = ext.root) {
  if (ext.single) return new Map(existsSync(root) ? [[basename(ext.root), root]] : []);
  const files = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.set(path.slice(root.length + 1).replace(/\\/g, '/'), path);
    }
  };
  if (existsSync(root)) walk(root);
  return files;
}

// Changes when any source file of any extension changes, so the cached check result can be trusted.
export function fingerprint(exts = listExtensions()) {
  const hash = createHash('sha256');
  for (const ext of exts.filter((e) => e.loads)) {
    for (const [rel, path] of extensionFiles(ext)) {
      const st = statSync(path);
      hash.update(`${ext.name}/${rel}:${st.size}:${st.mtimeMs}\n`);
    }
  }
  hash.update(JSON.stringify(disabledNames()));
  return hash.digest('hex').slice(0, 16);
}

// --- what each extension registers ------------------------------------------------------------------

const LINE = /^(.+?) (loads|skipped|disabled)(?:[:\s]\s*(.*))?$/;
const field = (rest, key) => {
  const value = new RegExp(`\\b${key}=(\\S*)`).exec(rest ?? '')?.[1] ?? '-';
  return value === '-' ? [] : value.split(',').filter(Boolean);
};

// Parses `explyt extensions check` output into { name: { status, tools, commands, handlers, reason } }.
export function parseCheck(text) {
  const result = {};
  const restarts = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const restart = /^last restart: (.+?): (.*)$/.exec(line);
    if (restart) { restarts.push({ name: basename(restart[1]), error: restart[2] }); continue; }
    if (/^(reserved|engine API|no user extensions|user extensions not loaded)/.test(line)) continue;
    const m = LINE.exec(line);
    if (!m) continue;
    const name = basename(m[1]);
    result[name] = m[2] === 'loads'
      ? { status: 'loads', tools: field(m[3] ?? line, 'tools'), commands: field(line, 'commands'), handlers: field(line, 'handlers') }
      : { status: m[2], reason: m[3] ?? '' };
  }
  for (const r of restarts) if (result[r.name]) result[r.name].lastRestart = r.error;
  return result;
}

function explytCommand() {
  const node = process.env.EXPLYT_NODE || process.execPath;
  if (process.env.AGENT_CLI_ENTRY && existsSync(process.env.AGENT_CLI_ENTRY)) return { file: node, args: [process.env.AGENT_CLI_ENTRY] };
  const launch = join(dirname(agentDir()), 'install', 'launch.js');
  if (existsSync(launch)) return { file: node, args: [launch] };
  return { file: process.platform === 'win32' ? 'explyt.cmd' : 'explyt', args: [] };
}

function childEnv(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HARNESS_RETRO_|EXPLYT_SUBAGENT_|EXPLYT_PERMISSION_|PI_SESSION_|NODE_TEST_CONTEXT)/.test(k)));
  return home ? { ...env, HOME: home, USERPROFILE: home } : env;
}

// The same thing the agent does at start, without the agent: import each entry with a stand-in API.
const SMOKE = `
const { pathToFileURL } = await import('node:url');
const { readdirSync, statSync, existsSync, readFileSync } = await import('node:fs');
const { join } = await import('node:path');
const dir = process.argv[1];
for (const name of readdirSync(dir)) {
  if (/\\.(off|bak)$/.test(name)) continue;
  const path = join(dir, name);
  let entries = [];
  if (statSync(path).isDirectory()) {
    let pkg = null; try { pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')); } catch {}
    const declared = pkg?.pi?.extensions ?? [];
    entries = declared.length ? declared.map((r) => join(path, r)).filter(existsSync) : ['index.ts', 'index.js'].map((f) => join(path, f)).filter(existsSync).slice(0, 1);
  } else if (/\\.(ts|js)$/.test(name)) entries = [path];
  if (!entries.length) continue;
  const tools = [], commands = [], handlers = [];
  const noop = () => {};
  const pi = new Proxy({ on: (e) => handlers.push(e), registerTool: (t) => tools.push(t.name), registerCommand: (n) => commands.push(n),
    registerFlag: noop, registerShortcut: noop, events: { emit: noop, on: noop }, getThinkingLevel: () => 'medium' }, { get: (t, k) => t[k] ?? noop });
  try {
    for (const entry of entries) await (await import(pathToFileURL(entry).href)).default(pi);
    console.log(name + ' loads: tools=' + (tools.join(',') || '-') + ' flags=- commands=' + (commands.join(',') || '-') + ' handlers=' + (handlers.join(',') || '-'));
  } catch (error) {
    console.log(name + ' skipped: ' + String(error?.message ?? error).split('\\n')[0]);
  }
}
`;

// Loads every extension under <home>/.explyt/extensions the way the next start will. method: check | smoke.
export function runCheck(home = userHome(), { method = process.env.HARNESS_RETRO_CHECK === 'smoke' ? 'smoke' : 'check' } = {}) {
  if (method === 'check') {
    const cli = explytCommand();
    const result = spawnSync(cli.file, [...cli.args, 'extensions', 'check'], {
      cwd: home, env: childEnv(home), encoding: 'utf8', timeout: 180_000, windowsHide: true, shell: cli.file.endsWith('.cmd'),
    });
    const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    const parsed = parseCheck(out);
    if (Object.keys(parsed).length || /no user extensions/.test(out)) return { method: 'explyt extensions check', results: parsed, raw: out };
  }
  const dir = join(home, '.explyt', 'extensions');
  if (!existsSync(dir)) return { method: 'import smoke test', results: {}, raw: '' };
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', SMOKE, dir], { cwd: dir, env: childEnv(null), encoding: 'utf8', timeout: 120_000, windowsHide: true });
  const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  return { method: 'import smoke test', results: parseCheck(out), raw: out };
}

// A temporary home whose extensions folder holds only the given extension, for checking it alone.
export function isolatedHome(ext, root) {
  const home = mkdtempSync(join(tmpdir(), 'harness-retro-home-'));
  const dir = join(home, '.explyt', 'extensions');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, ext.single ? basename(ext.root) : ext.name);
  if (ext.single) cpSync(root, target);
  else {
    cpSync(root, target, { recursive: true, filter: (src) => !/[\\/](\.git)([\\/]|$)/.test(src.slice(root.length)) });
    const modules = join(ext.root, 'node_modules');
    if (existsSync(modules) && !existsSync(join(target, 'node_modules'))) cpSync(modules, join(target, 'node_modules'), { recursive: true });
  }
  return { home, target, dispose: () => rmSync(home, { recursive: true, force: true }) };
}

// --- the cached registration map --------------------------------------------------------------------

const STATIC_TOOL = /registerTool\s*\(\s*\{[\s\S]{0,400}?\bname\s*:\s*["'`]([\w-]+)["'`]/g;
const STATIC_COMMAND = /registerCommand\s*\(\s*["'`]([\w:-]+)["'`]/g;

function staticRegistrations(ext) {
  const tools = new Set();
  const commands = new Set();
  for (const [rel, path] of extensionFiles(ext)) {
    if (!/\.(ts|js|mjs)$/.test(rel) || rel.startsWith('test/')) continue;
    const text = readFileSync(path, 'utf8');
    for (const m of text.matchAll(STATIC_TOOL)) tools.add(m[1]);
    for (const m of text.matchAll(STATIC_COMMAND)) commands.add(m[1]);
  }
  return { status: 'loads', tools: [...tools], commands: [...commands], handlers: [], source: 'static' };
}

// The result of the last background check, when no extension changed since; null otherwise.
export function cachedCheck(exts = listExtensions()) {
  const cache = readJson('ext/check.json', null);
  return cache && cache.fingerprint === fingerprint(exts) ? cache : null;
}

// Runs the real check and caches it: in the background only, it takes up to half a minute.
export function refreshCheck({ force = false } = {}) {
  const exts = listExtensions();
  const print = fingerprint(exts);
  const cache = readJson('ext/check.json', null);
  if (!force && cache?.fingerprint === print) return { ...cache, fresh: false };
  const { method, results } = runCheck();
  const next = { fingerprint: print, at: new Date().toISOString(), method, results };
  writeJson('ext/check.json', next);
  return { ...next, fresh: true };
}

// tool -> extension, command -> extension, extension -> root, for the user's extensions retro may improve.
// harness-retro is left out: sessions about it go to its own pass (self-signals.js aboutRetro).
export function extensionMap(config = loadConfig()) {
  const exts = listExtensions(config).filter((e) => e.loads && e.improve && e.name !== SELF);
  const cache = cachedCheck(listExtensions(config));
  const map = { tools: {}, commands: {}, roots: {}, stems: {}, source: cache ? cache.method : 'static' };
  for (const ext of exts) {
    const reg = (cache?.results?.[ext.single ? basename(ext.root) : ext.name]) ?? staticRegistrations(ext);
    for (const tool of reg.tools ?? []) map.tools[tool] = ext.name;
    for (const command of reg.commands ?? []) map.commands[command] = ext.name;
    map.roots[ext.name] = ext.root;
    const stem = ext.name.replace(/\.(ts|js)$/, '');
    if (stem.length >= 5) map.stems[stem] = ext.name;
  }
  return map;
}

export function extensionInventory(config = loadConfig()) {
  const exts = listExtensions(config);
  const cache = cachedCheck(exts);
  const lines = [`### User extensions (${exts.length}, ${extensionsDir()})`, ''];
  for (const ext of exts) {
    const reg = ext.loads ? (cache?.results?.[ext.single ? basename(ext.root) : ext.name] ?? staticRegistrations(ext)) : null;
    const what = reg ? (reg.status === 'loads' ? `tools ${reg.tools.join(', ') || '-'}; commands ${reg.commands.join(', ') || '-'}` : `${reg.status}: ${reg.reason}`) : `not loaded: ${ext.skip}`;
    lines.push(`- ${ext.name}${ext.single ? ' (single file)' : ''}: ${what}; ${ext.improve ? 'retro may improve it' : `skipped by retro: ${ext.why ?? ext.skip}`} (${ext.root})`);
  }
  return lines.join('\n');
}

export { pathToFileURL };
