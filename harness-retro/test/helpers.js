// Runs the CLI as a black box against throwaway state, sessions and home folders.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = join(ROOT, 'cli.js');
export const FIXTURE = join(ROOT, 'test', 'fixtures', 'explyt-session.jsonl');

export function tempDir(prefix = 'harness-retro-test-') {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

// One sandbox: state, sessions and the user's home all live in temp folders.
export function sandbox() {
  const root = tempDir();
  const env = {
    HARNESS_RETRO_HOME: join(root, 'state'),
    HARNESS_RETRO_SESSIONS: join(root, 'sessions'),
    HARNESS_RETRO_USER_HOME: join(root, 'home'),
    HARNESS_RETRO_DRY_RUN: '1',
    HARNESS_RETRO_CHECK: 'smoke',
  };
  mkdirSync(env.HARNESS_RETRO_USER_HOME, { recursive: true });
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  return { root, env, project, state: env.HARNESS_RETRO_HOME, home: env.HARNESS_RETRO_USER_HOME, sessions: env.HARNESS_RETRO_SESSIONS };
}

export function run(box, args, { env = {} } = {}) {
  const base = { ...process.env };
  delete base.HARNESS_RETRO_RUN;
  delete base.HARNESS_RETRO_BATCH;
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...base, ...box.env, ...env } });
  return { code: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

export function readState(box, file) {
  const path = join(box.state, file);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
}

// Writes a session file like the agent does, with the project as its cwd and an mtime in the past.
// tier 'none': a clean chat; 'light': one tool error and no component; default: the full fixture, which uses skills.
// fresh: message times are now, as for a session after a fix.
export function addSession(box, { id, cwd = box.project, minutesAgo = 120, parent = false, slug = '--project--', tier, fresh = false } = {}) {
  let lines = readFileSync(FIXTURE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  if (tier) lines = lines.slice(0, 6).concat(tier === 'light' ? lines.slice(9, 11) : []);
  if (fresh) lines = lines.map((l) => ({ ...l, timestamp: new Date().toISOString() }));
  lines[0] = { ...lines[0], id, cwd, ...(parent ? { parentSession: 'x.jsonl' } : {}) };
  const dir = parent ? join(box.sessions, slug, 'subagents') : join(box.sessions, slug);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `2026-10-01T10-00-00-000Z_${id}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const time = new Date(Date.now() - minutesAgo * 60_000);
  utimesSync(file, time, time);
  return file;
}

export function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

export { copyFileSync, existsSync, join, readFileSync };
