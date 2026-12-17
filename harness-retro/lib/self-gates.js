// Copying and comparing extension trees; the gates themselves live in ext-gates.js.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { relPath } from './self-guard.js';

const SKIP = /[\\/](node_modules|\.git)([\\/]|$)/;

export function copyExtension(from, to) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  cpSync(from, to, { recursive: true, filter: (src) => !SKIP.test(src.slice(from.length)) });
}

function listFiles(root, dir = root, found = new Map()) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(root, path, found);
    else found.set(relPath(root, path), path);
  }
  return found;
}

// Changed and added files of `next` against `current`; deleted files are reported apart.
export function diffTrees(current, next) {
  const a = listFiles(current);
  const b = listFiles(next);
  const changed = [];
  for (const [rel, path] of b) {
    if (!a.has(rel) || !readFileSync(a.get(rel)).equals(readFileSync(path))) changed.push(rel);
  }
  const deleted = [...a.keys()].filter((rel) => !b.has(rel));
  return { changed, deleted };
}

export const isFile = (path) => existsSync(path) && statSync(path).isFile();
