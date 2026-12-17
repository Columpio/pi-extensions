// Changes to extensions – the user's own and harness-retro itself – through one pipeline:
// a work copy, the gates, apply with backups, undo, a changelog, and a check after the next start.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isInside, readJson, statePath, writeJsonFile } from './paths.js';
import { loadConfig } from './config.js';
import { addProposal, findProposal, getProposal, setFeedback, setStatus, updateLedger } from './ledger.js';
import { accept, reject } from './changes.js';
import { addSignals, loadSignals } from './self-signals.js';
import { copyExtension, diffTrees } from './self-gates.js';
import { loadAlone, overlay, runExtensionGates } from './ext-gates.js';
import { appendChangelog, backupExtension, logApplied, logEvent } from './self-log.js';
import { findExtension, refreshCheck, SELF } from './extensions.js';
import { CODE } from './self-guard.js';

const hashOf = (path) => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null);
const day = () => new Date().toISOString().slice(0, 16).replace('T', ' ');
const isExtensionChange = (p) => p.kind === 'extension' || p.kind === 'self';
export const extensionOf = (p) => p.extension ?? (p.kind === 'self' ? SELF : null);

// A draft made before the extension kind kept its work copy under self/changes/<id>.
export function workDir(p) {
  const legacy = statePath('self', 'changes', p.id, 'work');
  if (p.legacySelf && existsSync(legacy)) return legacy;
  return statePath('ext', extensionOf(p), p.id, 'work');
}

function autonomyFor(name, config = loadConfig()) {
  return name === SELF ? config.self.autonomy : config.autonomy.extension ?? 'auto';
}

// The signatures of the extension's errors in a session batch, so a later batch can tell whether the fix held.
function batchSignatures(batch, component) {
  if (!batch) return [];
  return readJson(join('batches', String(batch), 'components.json'), {})[component]?.signatures ?? [];
}

export function proposeExtension({ extension, title, summary, batch, signals, revises }) {
  if (!title) throw new Error('propose needs --title');
  if (!extension) throw new Error('propose needs --extension <name>');
  const config = loadConfig();
  const ext = findExtension(extension, config);
  if (!ext.improve) throw new Error(`${extension} is not improved by retro: ${ext.why ?? ext.skip}`);
  const mode = batch ? readJson(join('batches', String(batch), 'batch.json'), {}).mode : null;
  if (mode === 'light') throw new Error('a light batch proposes only agents-md and mcp changes');
  const ids = String(signals ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  const store = loadSignals();
  const found = ids.map((id) => store.signals.find((s) => s.id === id));
  if (found.some((s) => !s)) throw new Error(`unknown signal: ${ids.filter((_, i) => !found[i]).join(', ')}`);
  if (['self', 'extension'].includes(mode) && !ids.length) throw new Error('a change from an extension pass needs --signals S1,S2: the signals it addresses');
  if (revises) getProposal(revises);
  const component = `extension:${ext.name}`;
  const p = updateLedger((ledger) => addProposal(ledger, {
    kind: 'extension', extension: ext.name, scope: 'global', title, summary, batch, status: 'draft', component,
    signatures: batchSignatures(batch, component), signalIds: ids, signalKeys: [...new Set(found.map((s) => s.key))],
    revises: revises ? revises.toUpperCase() : null,
  }));
  const work = workDir(p);
  if (ext.single) {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    cpSync(ext.root, join(work, basename(ext.root)));
  } else {
    copyExtension(ext.root, work);
  }
  return { proposal: p, work: ext.single ? join(work, basename(ext.root)) : work };
}

// The diff of the work copy against the live extension, written as staged files with their base hashes.
function stageFromWork(p, ext) {
  const work = workDir(p);
  if (!existsSync(work)) throw new Error(`${p.id} has no work copy`);
  let changed;
  let deleted = [];
  if (ext.single) {
    const name = basename(ext.root);
    const extra = readdirSync(work).filter((f) => f !== name);
    if (extra.length) throw new Error(`${ext.name} is a single file; the work copy may hold only ${name}, not ${extra.join(', ')}`);
    changed = readFileSync(join(work, name)).equals(readFileSync(ext.root)) ? [] : [name];
  } else {
    ({ changed, deleted } = diffTrees(ext.root, work));
  }
  const filesDir = statePath('proposals', p.id, 'files');
  rmSync(filesDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
  const files = changed.map((rel, i) => {
    const staged = join(filesDir, String(i));
    cpSync(join(work, ...rel.split('/')), staged);
    const target = ext.single ? ext.root : join(ext.root, ...rel.split('/'));
    return { rel, target, staged, baseHash: hashOf(target) };
  });
  // Prompt files of harness-retro are read on every run; everything else loads at start.
  const needsRestart = ext.name === SELF ? changed.some((rel) => CODE.test(rel) || rel === 'lib/config.js') : changed.length > 0;
  return { extension: ext.name, single: ext.single, root: ext.root, files, deleted, needsRestart, mcp: null };
}

// SAFETY:BEGIN ext-gate-call
async function gate(ext, manifest, removes) {
  const next = overlay(ext, manifest.files);
  try {
    return await runExtensionGates({ ext, nextRoot: next.root, changed: manifest.files.map((f) => f.rel), deleted: manifest.deleted, removes });
  } finally {
    next.dispose();
  }
}

function applyFiles(p, manifest) {
  for (const f of manifest.files) {
    if (!isInside(f.target, manifest.root)) throw new Error(`${f.target} is outside the extension`);
    if (hashOf(f.target) !== f.baseHash) throw new Error(`${f.rel} changed after ${p.id} was prepared; run the analysis again`);
  }
  const backupDir = statePath('backups', p.id);
  rmSync(backupDir, { recursive: true, force: true });
  mkdirSync(backupDir, { recursive: true });
  const backup = { files: manifest.files.map((f, i) => {
    const existed = existsSync(f.target);
    const copy = join(backupDir, String(i));
    if (existed) cpSync(f.target, copy);
    return { target: f.target, existed, copy: existed ? copy : null };
  }), mcp: null };
  writeJsonFile(join(backupDir, 'backup.json'), backup);
  if (manifest.needsRestart) manifest.folderBackup = backupExtension(manifest.root);
  // SAFETY:END ext-gate-call
  for (const f of manifest.files) {
    mkdirSync(join(f.target, '..'), { recursive: true });
    cpSync(f.staged, f.target);
    f.appliedHash = hashOf(f.target);
  }
  writeJsonFile(statePath('proposals', p.id, 'manifest.json'), manifest);
}

function restoreFiles(p, { force = false } = {}) {
  const backup = readJson(join('backups', p.id, 'backup.json'), null);
  const manifest = readJson(join('proposals', p.id, 'manifest.json'), { files: [] });
  if (!backup) throw new Error(`${p.id} has no backup; restore ${manifest.root ?? 'the extension'}.bak by hand`);
  if (!force) for (const f of manifest.files) if (f.appliedHash && hashOf(f.target) !== f.appliedHash) throw new Error(`${f.rel} was edited after ${p.id} was applied; undo with --force to overwrite it`);
  for (const f of backup.files) {
    if (f.existed) cpSync(f.copy, f.target);
    else rmSync(f.target, { force: true });
  }
}

// A refused change is a signal about whoever proposed it: the analyzer, that is harness-retro.
function recordRefusal(p, problems) {
  addSignals([{ type: 'gate-refused', key: 'gate-refused', text: `${p.id} (${extensionOf(p)}) "${p.title}" was refused: ${problems.join(' | ').slice(0, 1200)}` }]);
}

// Stages the work copy, runs the gates, then applies or queues. Refused: nothing changes, a signal is recorded.
export async function finishExtension(id, { detailsFile, removes } = {}) {
  const p = getProposal(id);
  if (!isExtensionChange(p)) throw new Error(`${p.id} is not an extension change`);
  if (p.status !== 'draft') throw new Error(`${p.id} is ${p.status}; only a draft can be finished`);
  if (!detailsFile || !existsSync(detailsFile)) throw new Error('finish needs --details <markdown file>');
  const ext = findExtension(extensionOf(p));
  mkdirSync(statePath('proposals', p.id), { recursive: true });
  cpSync(detailsFile, statePath('proposals', p.id, 'details.md'));
  const manifest = stageFromWork(p, ext);
  writeJsonFile(statePath('proposals', p.id, 'manifest.json'), manifest);
  const declared = String(removes ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const result = await gate(ext, manifest, declared);
  if (!result.ok) {
    recordRefusal(p, result.problems);
    updateLedger((ledger) => {
      const x = findProposal(ledger, id);
      x.gate = { ...result.gate, problems: result.problems };
      setStatus(x, 'rejected');
      x.refusedByGate = true;
    });
    logEvent(p, 'refused by the gates', result.problems.map((x) => x.split('\n')[0]));
    throw new Error(`${p.id} refused:\n- ${result.problems.join('\n- ')}`);
  }
  const auto = autonomyFor(ext.name) === 'auto' && !result.forceAsk.length && !result.needsAction;
  const done = updateLedger((ledger) => {
    const x = findProposal(ledger, id);
    x.gate = { ...result.gate, forceAsk: result.forceAsk };
    x.targets = manifest.files.map((f) => f.target);
    x.needsRestart = manifest.needsRestart;
    x.removes = declared;
    x.action = result.needsAction;
    if (auto) {
      applyFiles(x, manifest);
      x.verify = 'pending';
    }
    setStatus(x, auto ? 'applied' : result.needsAction ? 'needs-action' : 'open');
    x.seen = false;
    return x;
  });
  if (auto) logApplied(done, manifest);
  else logEvent(done, result.forceAsk.length ? 'waiting for review (a safety check was removed)' : result.needsAction ? 'waiting for you (dependencies)' : 'waiting for review',
    [...result.forceAsk, ...(result.needsAction ? [result.needsAction] : []), `load check: ${result.gate.load}`]);
  return done;
}

// Apply on an open or needs-action change: the gates run again, since the live extension may have moved on.
export async function acceptExtension(id) {
  const p = getProposal(id);
  const manifest = readJson(join('proposals', p.id, 'manifest.json'), null);
  if (!manifest) throw new Error(`${p.id} has no staged change`);
  if (p.status === 'applied') {
    return updateLedger((ledger) => { const x = findProposal(ledger, id); setStatus(x, 'accepted'); x.seen = true; return x; });
  }
  if (!['open', 'needs-action'].includes(p.status)) throw new Error(`${p.id} is ${p.status}`);
  const ext = findExtension(extensionOf(p));
  const result = await gate(ext, { ...manifest, root: ext.root }, p.removes ?? []);
  if (!result.ok) {
    recordRefusal(p, result.problems);
    throw new Error(`${p.id} no longer passes the gates:\n- ${result.problems.join('\n- ')}`);
  }
  const done = updateLedger((ledger) => {
    const x = findProposal(ledger, id);
    applyFiles(x, manifest);
    x.gate = { ...result.gate, forceAsk: result.forceAsk };
    x.verify = x.action ? 'after-install' : 'pending';
    setStatus(x, 'accepted');
    x.seen = true;
    return x;
  });
  logApplied(done, manifest);
  return done;
}

export function rejectExtension(id, { force = false, auto = false } = {}) {
  const p = getProposal(id);
  if (!['open', 'needs-action', 'applied', 'accepted'].includes(p.status)) throw new Error(`${p.id} is ${p.status}`);
  const applied = ['applied', 'accepted'].includes(p.status);
  if (applied) restoreFiles(p, { force: force || auto });
  const done = updateLedger((ledger) => {
    const x = findProposal(ledger, id);
    setStatus(x, applied ? 'reverted' : 'rejected');
    x.verify = null;
    if (auto) {
      x.autoReverted = true;
      x.notified = false;
    }
    x.seen = !auto;
    return x;
  });
  logEvent(done, auto ? 'undone automatically: the extension no longer loads' : applied ? 'undone' : 'rejected');
  return done;
}

// After a change is applied, the next background check must still see the extension load; otherwise it goes back.
export function verifyApplied({ force = false } = {}) {
  const pending = loadPendingVerify();
  const check = refreshCheck({ force: force || pending.length > 0 });
  const reverted = [];
  for (const p of pending) {
    const ext = findExtension(extensionOf(p));
    const key = ext.single ? basename(ext.root) : ext.name;
    // The global check does not load an extension it does not see (outside the extensions folder) or one the user
    // disabled, so it says nothing about the change: check it alone.
    const seen = check.results?.[key];
    const result = seen && seen.status !== 'disabled' ? seen : loadAlone(ext, ext.root).result;
    if (result?.status === 'loads') {
      updateLedger((ledger) => { findProposal(ledger, p.id).verify = 'passed'; });
      continue;
    }
    const why = result ? `${result.status}: ${result.reason ?? ''}` : 'missing from the check';
    rejectExtension(p.id, { auto: true });
    addSignals([{ type: 'auto-reverted', key: `auto-reverted:${ext.name}`, component: `extension:${ext.name}`, dedupe: `auto-reverted:${p.id}`, text: `${p.id} "${p.title}" was applied to ${ext.name}, which then did not load (${why}); it was undone automatically` }]);
    reverted.push(p.id);
  }
  return { method: check.method, fresh: check.fresh, verified: pending.length - reverted.length, reverted, results: check.results };
}

function loadPendingVerify() {
  return updateLedger((ledger) => ledger.proposals.filter((p) => isExtensionChange(p) && ['applied', 'accepted'].includes(p.status) && p.verify === 'pending'));
}

// --- one entry point for every kind ---------------------------------------------------------------

export async function acceptAny(id, options) {
  return isExtensionChange(getProposal(id)) ? acceptExtension(id) : accept(id, options);
}

export function rejectAny(id, { reason, ...options } = {}) {
  const p = isExtensionChange(getProposal(id)) ? rejectExtension(id, options) : reject(id, options);
  if (reason?.trim()) setFeedback(p.id, reason);
  return p;
}

export function undoAny(id, { reason, ...options } = {}) {
  const p = getProposal(id);
  if (!['applied', 'accepted', 'needs-action'].includes(p.status) || (isExtensionChange(p) && p.status === 'needs-action')) {
    throw new Error(`${p.id} is ${p.status}; only applied changes can be undone`);
  }
  return rejectAny(id, { reason, ...options });
}

export { appendChangelog, day };
