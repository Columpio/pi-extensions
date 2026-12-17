// Where state lives, how JSON state is read and written, and the cross-process state lock.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = join(PACKAGE_ROOT, 'cli.js');
export const RUN_SKILL_DIR = join(PACKAGE_ROOT, 'skills', 'run');
export const SELF_SKILL_DIR = join(PACKAGE_ROOT, 'skills', 'self');
// The folder a self change edits; tests point it at a copy.
export const extensionRoot = () => process.env.HARNESS_RETRO_EXT_ROOT || PACKAGE_ROOT;

// Tests point the user's home elsewhere so ~/.explyt targets stay untouched.
export const userHome = () => process.env.HARNESS_RETRO_USER_HOME || homedir();
export const stateDir = () => process.env.HARNESS_RETRO_HOME || join(userHome(), '.explyt', 'harness-retro');
export const statePath = (...parts) => join(stateDir(), ...parts);

export function agentDir() {
  if (process.env.PI_CODING_AGENT_DIR) return process.env.PI_CODING_AGENT_DIR;
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(data, 'explyt-ai-agent', 'agent');
}

export const sessionsDir = () => process.env.HARNESS_RETRO_SESSIONS || join(agentDir(), 'sessions');

// Windows paths compare case-insensitively; keys are only for comparison, never for display.
export function pathKey(path) {
  const full = resolve(path).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? full.toLowerCase().replace(/\//g, '\\') : full;
}

export function isInside(child, parent) {
  const c = pathKey(child);
  const p = pathKey(parent);
  const sep = process.platform === 'win32' ? '\\' : '/';
  return c === p || c.startsWith(p + sep);
}

export function readJson(name, fallback) {
  const path = statePath(name);
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonFile(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (error) {
      // Windows refuses a rename while another process reads the file.
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      sleep(25);
    }
  }
}

export const writeJson = (name, data) => writeJsonFile(statePath(name), data);

export function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const LOCK_STALE_MS = 30_000;
let lockDepth = 0;

// Every read-modify-write of state goes through here: the extension, its CLI and the batch agent run in separate processes.
export function withLock(fn) {
  if (lockDepth > 0) {
    lockDepth++;
    try { return fn(); } finally { lockDepth--; }
  }
  const lock = statePath('.lock');
  mkdirSync(stateDir(), { recursive: true });
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {}
      if (Date.now() > deadline) throw new Error('harness-retro: state is locked by another process');
      sleep(40);
    }
  }
  lockDepth = 1;
  try {
    return fn();
  } finally {
    lockDepth = 0;
    rmSync(lock, { recursive: true, force: true });
  }
}
