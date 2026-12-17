// The gates every change to an extension passes before it is applied, for the user's extensions and for
// harness-retro itself. A change to harness-retro may never edit this file (see self-guard.js PROTECTED_FILES).
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { protectedBlocks, checkSelfChange, CODE } from './self-guard.js';
import { extensionFiles, isolatedHome, runCheck, SELF } from './extensions.js';

const TEST_MINUTES = 5;
const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies'];
// Lines that stop or ask before something happens; removing one needs the user's review.
const GUARD_LINE = /\bblock\s*:\s*true\b|\.confirm\s*\(/;
const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]s$/;
const SOURCE = /\.([cm]?[jt]s|tsx)$/;

function readText(root, rel) {
  const path = join(root, ...rel.split('/'));
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function json(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// The live extension with the changed files laid over it, so every check sees the result.
export function overlay(ext, files) {
  const dir = mkdtempSync(join(tmpdir(), 'harness-retro-next-'));
  if (ext.single) {
    const file = join(dir, files[0]?.rel ?? 'x');
    cpSync(files[0]?.staged ?? ext.root, file);
    return { root: file, dispose: () => rmSync(dir, { recursive: true, force: true }) };
  }
  cpSync(ext.root, dir, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src.slice(ext.root.length)) });
  for (const f of files) {
    mkdirSync(join(dir, ...f.rel.split('/').slice(0, -1)), { recursive: true });
    cpSync(f.staged, join(dir, ...f.rel.split('/')));
  }
  return { root: dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

function splitArgs(line) {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

function testEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HARNESS_RETRO_(?!CHECK)|EXPLYT_SUBAGENT_|EXPLYT_PERMISSION_|PI_SESSION_|NODE_TEST_CONTEXT)/.test(k)));
  return { ...env, HARNESS_RETRO_NESTED: '1' };
}

// The extension's own test script, on the changed copy; node --test runs directly, anything else through npm.
export function runTests(root, script) {
  const node = /^node\s+(--test\b.*)$/.exec(script.trim());
  const result = node
    ? spawnSync(process.execPath, splitArgs(node[1]), { cwd: root, env: testEnv(), encoding: 'utf8', timeout: TEST_MINUTES * 60_000, windowsHide: true })
    : spawnSync('npm', ['test'], { cwd: root, env: testEnv(), encoding: 'utf8', timeout: TEST_MINUTES * 60_000, windowsHide: true, shell: true });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const pass = /# pass (\d+)/.exec(out)?.[1];
  const fail = /# fail (\d+)/.exec(out)?.[1];
  return {
    ok: result.status === 0,
    summary: pass || fail ? `pass ${pass ?? '?'}, fail ${fail ?? '?'}` : `exit ${result.status}`,
    tail: out.split('\n').filter((l) => /^not ok|error:|Error|FAIL/.test(l)).slice(0, 15).join('\n'),
  };
}

// Loads the extension alone, from a temporary home; returns its registration or why it did not load.
export function loadAlone(ext, root) {
  const home = isolatedHome(ext, root);
  try {
    const { method, results } = runCheck(home.home);
    const own = results[ext.name] ?? Object.values(results)[0] ?? null;
    return { method, result: own };
  } finally {
    home.dispose();
  }
}

// Every gate, in order. Returns { ok, problems, forceAsk, needsAction, gate }.
//   ok false: nothing is applied. forceAsk: the change waits for the user even in auto. needsAction: the user must act.
export async function runExtensionGates({ ext, liveRoot = ext.root, nextRoot, changed, deleted, removes = [] }) {
  const problems = [];
  const forceAsk = [];
  let needsAction = null;
  const isSelf = ext.name === SELF;
  const gate = { changed, tests: 'skipped', load: 'skipped', method: null };

  if (!changed.length) problems.push('the work copy has no change');
  if (deleted.length) problems.push(`a change may not delete files: ${deleted.join(', ')}`);
  for (const rel of changed) {
    if (/(^|\/)(node_modules|\.git)(\/|$)/.test(rel)) problems.push(`${rel}: node_modules and .git are never changed`);
    if (LOCKFILES.test(rel)) problems.push(`${rel}: lockfiles are never changed; dependency changes go to the user`);
  }

  // A single-file extension: its root is the file, in both trees.
  const textAt = (root, rel) => (ext.single ? (existsSync(root) ? readFileSync(root, 'utf8') : null) : readText(root, rel));
  // SAFETY:BEGIN ext-gates
  const live = ext.single ? new Map([[ext.name, liveRoot]]) : extensionFiles(ext, liveRoot);
  for (const [rel] of live) {
    const before = protectedBlocks(textAt(liveRoot, rel) ?? '');
    const after = protectedBlocks(textAt(nextRoot, rel) ?? '');
    for (const [name, text] of before) if (after.get(name) !== text) problems.push(`${rel}: the protected block "${name}" was removed or changed`);
  }
  for (const rel of changed.filter((r) => SOURCE.test(r))) {
    const beforeText = textAt(liveRoot, rel) ?? '';
    const afterText = textAt(nextRoot, rel) ?? '';
    const count = (t) => t.split('\n').filter((l) => GUARD_LINE.test(l)).length;
    if (count(afterText) < count(beforeText)) forceAsk.push(`${rel}: a blocking or confirmation check (block: true / ctx.ui.confirm) was removed`);
  }
  if (isSelf) problems.push(...await checkSelfChange({ currentRoot: liveRoot, nextRoot, changed }));
  // SAFETY:END ext-gates

  const pkgRel = changed.find((rel) => rel === 'package.json');
  if (pkgRel && !isSelf) {
    const before = json(readText(liveRoot, pkgRel)) ?? {};
    const after = json(readText(nextRoot, pkgRel));
    if (!after) problems.push('package.json is not valid JSON');
    else {
      const deps = DEP_FIELDS.filter((f) => JSON.stringify(before[f] ?? null) !== JSON.stringify(after[f] ?? null));
      if (deps.length) needsAction = `This change edits ${deps.join(', ')} in package.json. Review the new packages, apply it in /retro, then run \`npm install\` in ${ext.root} and restart the agent (/reload in the terminal).`;
      if (JSON.stringify(before.pi ?? null) !== JSON.stringify(after.pi ?? null)) forceAsk.push('package.json: the "pi" entry list changed');
    }
  }
  if (problems.length) return { ok: false, problems, forceAsk, needsAction, gate };

  const pkg = ext.single ? null : json(readText(nextRoot, 'package.json'));
  const script = pkg?.scripts?.test;
  const code = changed.filter((rel) => SOURCE.test(rel) && !TEST_FILE.test(rel) && !(isSelf && !CODE.test(rel)));
  if (script && code.length && !changed.some((rel) => TEST_FILE.test(rel))) {
    return { ok: false, problems: [`code changed (${code.join(', ')}) in a tested extension without a test change: add or adjust a test for the fixed behaviour`], forceAsk, needsAction, gate };
  }
  if (!changed.some((rel) => SOURCE.test(rel))) return { ok: true, problems, forceAsk, needsAction, gate };

  if (script && !needsAction) {
    const tests = runTests(nextRoot, script);
    gate.tests = tests.ok ? `passed (${tests.summary})` : `failed (${tests.summary})`;
    if (!tests.ok) return { ok: false, problems: [`the extension's tests failed: ${tests.summary}\n${tests.tail}`], forceAsk, needsAction, gate };
  } else if (!script) {
    gate.tests = 'none: the extension has no test script';
  }

  if (needsAction) return { ok: true, problems, forceAsk, needsAction, gate: { ...gate, load: 'after npm install' } };
  const [before, after] = [loadAlone(ext, liveRoot), loadAlone(ext, nextRoot)];
  gate.method = after.method;
  if (after.result?.status !== 'loads') {
    gate.load = 'failed';
    return { ok: false, problems: [`the changed extension does not load (${after.method}): ${after.result?.reason ?? after.result?.status ?? 'not found'}`], forceAsk, needsAction, gate };
  }
  const lost = ['tools', 'commands'].flatMap((key) => (before.result?.[key] ?? []).filter((n) => !after.result[key].includes(n)).map((n) => `${key.slice(0, -1)}:${n}`));
  const unannounced = lost.filter((item) => !removes.includes(item));
  gate.load = `passed (${after.method})`;
  if (isSelf) {
    const cli = spawnSync(process.execPath, [join(nextRoot, 'cli.js'), 'help'], { cwd: nextRoot, env: testEnv(), encoding: 'utf8', timeout: 60_000, windowsHide: true });
    if (cli.status !== 0) return { ok: false, problems: [`cli.js does not run: ${(cli.stderr || cli.stdout).trim().split('\n').slice(-3).join(' ')}`], forceAsk, needsAction, gate: { ...gate, load: 'failed' } };
  }
  if (unannounced.length) return { ok: false, problems: [`the change drops ${unannounced.join(', ')}; pass --removes ${unannounced.join(',')} when that is the intent`], forceAsk, needsAction, gate };
  return { ok: true, problems, forceAsk, needsAction, gate };
}
