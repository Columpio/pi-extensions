// The hard limits of a self change. A self change may never edit this file (see PROTECTED_FILES).
// Each check reads the extension as it is now and as it would be after the change.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PROTECTED_FILES = ['lib/self-guard.js', 'lib/ext-gates.js', 'lib/self-gates.js', 'LICENSE', 'package.json'];
// Paths a self change may write, relative to the extension folder, with / separators.
export const ALLOWED = /^(skills\/[\w-]+\/[\w.-]+\.md|lib\/[\w-]+\.js|cli\.js|index\.ts|settings-screen\.ts|AGENTS\.md|test\/[\w/.-]+\.(js|jsonl|json|md))$/;
// Files whose change needs a test change in the same proposal; config.js holds only defaults.
export const CODE = /^(lib\/(?!config\.js$)[\w-]+\.js|cli\.js|index\.ts|settings-screen\.ts)$/;
// [key, direction]: a self change may only move a cost limit in the cheaper direction.
export const COST_LIMITS = [
  ['batch.maxRunMinutes', 'max'],
  ['self.maxRunMinutes', 'max'],
  ['self.minIntervalHours', 'min'],
  ['batch.scanIntervalMinutes', 'min'],
];

const BLOCK = /(?:\/\/|<!--)[ \t]*SAFETY:BEGIN[ \t]+([\w-]+)[\s\S]*?(?:\/\/|<!--)[ \t]*SAFETY:END[ \t]+\1\b/g;

export const relPath = (root, path) => relative(root, path).split(sep).join('/');

// name -> block text with whitespace collapsed, so reindenting is not a change.
export function protectedBlocks(text) {
  const blocks = new Map();
  for (const match of String(text).matchAll(BLOCK)) blocks.set(match[1], match[0].replace(/\s+/g, ' ').trim());
  return blocks;
}

function sourceFiles(root, dir = root, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(root, path, found);
    else if (/\.(js|ts|md)$/.test(entry.name)) found.push(relPath(root, path));
  }
  return found;
}

const getKey = (obj, key) => key.split('.').reduce((node, part) => node?.[part], obj);

async function defaultsOf(root) {
  const url = `${pathToFileURL(join(root, 'lib', 'config.js')).href}?guard=${Date.now()}${Math.random()}`;
  return (await import(url)).DEFAULTS;
}

// Returns every problem; an empty list means the change may go on to the tests.
export async function checkSelfChange({ currentRoot, nextRoot, changed }) {
  const problems = [];
  for (const rel of changed) {
    if (PROTECTED_FILES.includes(rel)) problems.push(`${rel} is protected and may not change`);
    else if (!ALLOWED.test(rel)) problems.push(`${rel} is outside the files a self change may write`);
  }
  for (const rel of sourceFiles(currentRoot)) {
    const before = protectedBlocks(readFileSync(join(currentRoot, rel), 'utf8'));
    if (!before.size) continue;
    const nextFile = join(nextRoot, rel);
    const after = existsSync(nextFile) ? protectedBlocks(readFileSync(nextFile, 'utf8')) : new Map();
    for (const [name, text] of before) {
      if (after.get(name) !== text) problems.push(`${rel}: the protected block "${name}" was removed or changed`);
    }
  }
  try {
    const [before, after] = await Promise.all([defaultsOf(currentRoot), defaultsOf(nextRoot)]);
    for (const [key, direction] of COST_LIMITS) {
      const a = getKey(before, key);
      const b = getKey(after, key);
      if (typeof a !== 'number') continue;
      if (typeof b !== 'number' || (direction === 'max' ? b > a : b < a)) problems.push(`config default ${key} may not move from ${a} to ${b}: it raises the cost`);
    }
  } catch (error) {
    problems.push(`lib/config.js does not load: ${error.message}`);
  }
  return problems;
}
