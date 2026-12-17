// The human-readable log of extension changes (harness-retro's own in self/CHANGELOG.md, others in
// ext/<name>/CHANGELOG.md), and the whole-extension backup a code change makes first.
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { extensionRoot, statePath } from './paths.js';

const SELF = 'harness-retro';

export const changelogPath = (name = SELF) => (name === SELF ? statePath('self', 'CHANGELOG.md') : statePath('ext', name, 'CHANGELOG.md'));
// Per extensions.md the rollback copy sits next to the extension: <dir>.bak or <file>.bak.
export const backupDirOf = (root = extensionRoot()) => `${root}.bak`;

export function appendChangelog(lines, name = SELF) {
  const file = changelogPath(name);
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) appendFileSync(file, `# ${name === SELF ? 'harness-retro self changes' : `Changes to the extension ${name}`}\n\nNewest at the bottom. Each entry: what changed, why, the gates it passed, and later its effect.\n`);
  appendFileSync(file, `\n${lines.join('\n')}\n`);
}

export const readChangelog = (name = SELF) => (existsSync(changelogPath(name)) ? readFileSync(changelogPath(name), 'utf8') : `(no changes to ${name} yet)`);

const day = () => new Date().toISOString().slice(0, 16).replace('T', ' ');

// An existing .bak holds the last version the user confirmed, so it is kept.
export function backupExtension(root = extensionRoot()) {
  const bak = backupDirOf(root);
  if (existsSync(bak)) return { bak, created: false };
  cpSync(root, bak, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src.slice(root.length)) });
  return { bak, created: true };
}

function whyOf(proposalId) {
  const file = statePath('proposals', proposalId, 'details.md');
  if (!existsSync(file)) return '(no details)';
  return readFileSync(file, 'utf8').trim().split('\n').slice(0, 6).join('\n  ');
}

export function logApplied(p, manifest) {
  appendChangelog([
    `## ${day()} · ${p.id} applied: ${p.title}`, '',
    `- why: ${whyOf(p.id)}`,
    `- files: ${manifest.files.map((f) => f.rel ?? f.target).join(', ')}`,
    `- gates: ${p.gate ? `guard ok, tests ${p.gate.tests}, load check ${p.gate.load}` : 'not recorded'}`,
    `- signals: ${(p.signalIds ?? []).join(', ') || 'none'} (${(p.signalKeys ?? []).join('; ')})`,
    `- restart needed: ${manifest.needsRestart ? 'yes (/reload in the terminal, restart in the IDE)' : 'no'}`,
    ...(manifest.folderBackup ? [`- rollback copy: ${manifest.folderBackup.bak}${manifest.folderBackup.created ? '' : ' (kept from before)'}`] : []),
  ], p.extension ?? SELF);
}

export function logEvent(p, text, extra = []) {
  appendChangelog([`## ${day()} · ${p.id} ${text}: ${p.title}`, ...(extra.length ? ['', ...extra.map((x) => `- ${x}`)] : [])], p.extension ?? SELF);
}

export { join };
