// Extension passes: signals about an extension's misbehaviour accumulate, and when enough do, a pass
// reviews that extension and changes it through the extension pipeline (lib/ext.js).
// Self-improvement is the pass for extension:harness-retro, with its own signals about the analyzer runs.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readJson, SELF_SKILL_DIR, statePath, writeJson, writeJsonFile } from './paths.js';
import { loadConfig } from './config.js';
import { getProposal, listProposals, loadLedger, nextBatch, updateLedger } from './ledger.js';
import { readSession } from './transcript.js';
import { addSignals, componentOf, loadSignals, SELF_COMPONENT, unhandled, updateSignals, URGENT } from './self-signals.js';
import { copyExtension } from './self-gates.js';
import { readChangelog } from './self-log.js';
import { batchDir, buildCommand, claimSlot, launchSupervisor, registerSelfHooks, releaseSlot } from './runner.js';
import { findExtension, listExtensions, refreshCheck, SELF } from './extensions.js';
import { acceptAny, finishExtension, proposeExtension, rejectAny, undoAny, verifyApplied } from './ext.js';

const HOUR = 3_600_000;
const hashOf = (path) => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null);
const firstLine = (text) => String(text ?? '').split('\n').find((l) => l.trim())?.trim().slice(0, 300) ?? '';
const nameOf = (component) => component.replace(/^extension:/, '');

// --- 1. signals ---------------------------------------------------------------------------------------

// A failed call of this extension's own CLI: the analyzer and the CLI disagree about how to use it.
function cliCall(target) {
  return /cli\.js["']?\s+(propose|stage|finish|ineffective|self|ext)\b/.test(target);
}

// diff, cmp and grep exit with 1 to report "files differ" or "no match": a result, not a failure.
function answeredByExitCode(call) {
  if (call.tool !== 'bash' || !/exited with code 1\s*$/.test(call.error)) return false;
  const last = String(call.target).split(/&&|\|\||[;|\n]/).pop().trim();
  return /^(diff|cmp|grep|rg)\b/.test(last);
}

// An analyzer run: its tool errors and refused CLI calls, its outcome, its cost. All about harness-retro.
async function batchSignals(n) {
  const dir = batchDir(n);
  const result = readJson(join('batches', String(n), 'result.json'), null);
  if (!result) return [];
  const batch = readJson(join('batches', String(n), 'batch.json'), {});
  const out = [];
  const src = join(dir, 'run.log');
  if (!result.ok) out.push({ type: 'batch-failed', key: `batch-failed:${result.signal ? 'timeout' : `exit-${result.exitCode}`}`, dedupe: `batch:${n}:failed`, source: src, text: `${batch.mode ?? 'deep'} batch ${n} failed (exit ${result.exitCode}, signal ${result.signal}). Log tail: ${tail(src)}` });
  if (result.ok && result.proposals === 0 && !['self', 'extension'].includes(batch.mode)) out.push({ type: 'empty-batch', key: 'empty-batch', dedupe: `batch:${n}:empty`, source: src, text: `${batch.mode ?? 'deep'} batch ${n} on ${batch.sessions?.length ?? '?'} sessions made no proposal` });
  const runs = statePath('runs', String(n));
  if (!existsSync(runs)) return out;
  let tokens = 0;
  for (const name of readdirSync(runs).filter((f) => f.endsWith('.jsonl'))) {
    const parsed = await readSession(join(runs, name));
    tokens += (parsed.usage?.input ?? 0) + (parsed.usage?.output ?? 0);
    parsed.toolCalls.forEach((call, i) => {
      if (!call.error || answeredByExitCode(call)) return;
      const refused = cliCall(call.target);
      const kind = /^Blocked:/.test(call.error) ? 'blocked' : refused ? 'refused' : call.tool;
      out.push({
        type: refused ? 'cli-refusal' : 'run-error', key: `${refused ? 'cli-refusal' : 'run-error'}:${kind}:${firstLine(call.error).replace(/[\w:\\/.-]*[\\/][\w\\/.-]*/g, '<path>').replace(/\d+/g, '#').slice(0, 80)}`,
        dedupe: `run:${n}:${name}:${i}`, source: join(runs, name),
        text: `${batch.mode ?? 'deep'} batch ${n}, ${call.tool}: ${call.target.slice(0, 300)}\n→ ${call.error.slice(0, 400)}`,
      });
    });
  }
  const config = loadConfig();
  if (tokens > config.self.expensiveTokens || result.minutes > config.self.expensiveMinutes) {
    out.push({ type: 'expensive', key: 'expensive', dedupe: `batch:${n}:cost`, source: src, text: `${batch.mode ?? 'deep'} batch ${n}: ${tokens} tokens, ${result.minutes} min for ${batch.sessions?.length ?? '?'} sessions and ${result.proposals} proposals` });
  }
  return out;
}

function tail(file, lines = 4) {
  if (!existsSync(file)) return '(no log)';
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !/^Warning: No models match/.test(l)).slice(-lines).join(' | ').slice(0, 500);
}

// Ledger outcomes the user decided, and applied files the user changed by hand afterwards.
// An outcome of a change to an extension is a signal about that extension; any other outcome is about retro's judgement.
function ledgerSignals() {
  const out = [];
  for (const p of loadLedger().proposals) {
    const component = p.kind === 'extension' ? `extension:${p.extension}` : SELF_COMPONENT;
    const label = `${p.id} (${p.kind}${p.component ? `, ${p.component}` : ''}): ${p.title}`;
    if (p.feedback) out.push({ type: 'feedback', key: `feedback:${p.kind}`, dedupe: `feedback:${p.id}:${p.feedbackAt}`, component: SELF_COMPONENT, text: `On ${p.status} ${label}: "${p.feedback}"` });
    if (['rejected', 'reverted', 'expired'].includes(p.status) && !p.refusedByGate) out.push({ type: p.status, key: `${p.status}:${p.kind}`, dedupe: `status:${p.id}:${p.status}`, component: SELF_COMPONENT, text: `${p.status} ${label}` });
    if (['ineffective', 'recurred'].includes(p.effect)) out.push({ type: 'ineffective', key: `ineffective:${p.component ?? p.kind}`, dedupe: `effect:${p.id}:${p.effect}`, component, text: `${p.effect} ${label}${p.effectNote ? ` – ${p.effectNote}` : ''}` });
    if (['applied', 'accepted'].includes(p.status) && p.kind !== 'extension') {
      const manifest = readJson(join('proposals', p.id, 'manifest.json'), { files: [] });
      for (const f of manifest.files) {
        if (f.appliedHash && existsSync(f.target) && hashOf(f.target) !== f.appliedHash) {
          out.push({ type: 'hand-edited', key: `hand-edited:${p.kind}`, dedupe: `edited:${p.id}:${hashOf(f.target)}`, component: SELF_COMPONENT, source: f.target, text: `The user edited ${f.target} after ${label} was applied` });
        }
      }
    }
  }
  return out;
}

// Extensions that the last background check found skipped, or that failed at the last start.
// `disabled` is the user's own choice in settings.json, not a failure.
function extensionLoadSignals() {
  const check = readJson('ext/check.json', null);
  if (!check) return [];
  const out = [];
  for (const ext of listExtensions().filter((e) => e.loads && e.improve)) {
    const key = ext.single ? basename(ext.root) : ext.name;
    const result = check.results?.[key];
    if (result?.status === 'disabled') continue;
    const problem = result && result.status !== 'loads' ? `${result.status}: ${result.reason}` : result?.lastRestart ? `failed at the last start: ${result.lastRestart}` : null;
    if (problem) out.push({ type: 'load-failed', key: `load-failed:${ext.name}`, component: `extension:${ext.name}`, dedupe: `load:${ext.name}:${check.fingerprint}`, text: `${ext.name} ${problem}` });
  }
  return out;
}

export async function collectSignals() {
  const config = loadConfig();
  const items = [...ledgerSignals(), ...extensionLoadSignals()];
  const batches = statePath('batches');
  if (existsSync(batches)) for (const n of readdirSync(batches).map(Number).filter(Boolean)) items.push(...await batchSignals(n));
  const allowed = new Set(listExtensions(config).filter((e) => e.improve).map((e) => `extension:${e.name}`));
  return addSignals(items.filter((s) => allowed.has(s.component ?? SELF_COMPONENT)));
}

export function addFeedback(text, proposalId = null, extension = null) {
  if (!text?.trim()) throw new Error('feedback needs a text');
  const p = proposalId ? getProposal(proposalId) : null;
  const component = extension ? `extension:${extension}` : SELF_COMPONENT;
  return addSignals([{ type: 'feedback', key: `feedback:${p?.kind ?? 'general'}`, component, text: p ? `About ${p.id} (${p.kind}): ${p.title}: "${text.trim()}"` : text.trim() }])[0];
}

// --- 2. when a pass is due -------------------------------------------------------------------------

const passState = (component) => readJson('self/state.json', {})[component === SELF_COMPONENT ? 'self' : component] ?? (component === SELF_COMPONENT ? readJson('self/state.json', {}) : {});

export function passDue(component = SELF_COMPONENT, { now = Date.now(), force = false } = {}) {
  const config = loadConfig();
  const ext = listExtensions(config).find((e) => `extension:${e.name}` === component);
  if (!ext?.improve && !force) return { due: false, why: ext ? `not improved: ${ext.why ?? ext.skip}` : 'no such extension' };
  const open = unhandled(loadSignals(), component);
  if (!open.length) return { due: false, why: 'no unhandled signals' };
  if (force) return { due: true, why: 'forced' };
  const weight = open.reduce((sum, s) => sum + s.weight, 0);
  const urgent = open.some((s) => URGENT.has(s.type));
  const last = passState(component).lastRunAt;
  const sinceLast = last ? now - Date.parse(last) : Infinity;
  if (!urgent && sinceLast < config.self.minIntervalHours * HOUR) return { due: false, why: 'ran within minIntervalHours' };
  const counted = open.filter((s) => s.weight > 0);
  if (!counted.length) return { due: false, why: 'only context signals' };
  const oldest = Math.min(...counted.map((s) => Date.parse(s.at)));
  if (urgent) return { due: true, why: open.find((s) => URGENT.has(s.type)).type };
  if (weight >= config.self.minSignals) return { due: true, why: `signal weight ${weight}` };
  if (now - oldest >= config.self.maxWaitHours * HOUR) return { due: true, why: 'the oldest signal waited maxWaitHours' };
  return { due: false, why: `signal weight ${weight} < ${config.self.minSignals}` };
}

export const selfDue = (options) => passDue(SELF_COMPONENT, options);

// --- 3. the pass ---------------------------------------------------------------------------------

function fileMap(root, single) {
  if (single) return [`- ${basename(root)} (${statSync(root).size} bytes, a single-file extension)`];
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.push(`- ${path.slice(root.length + 1).replace(/\\/g, '/')} (${statSync(path).size} bytes)`);
    }
  };
  walk(root);
  return out;
}

function signalDigest(signals, name) {
  const groups = new Map();
  for (const s of signals) {
    if (!groups.has(s.key)) groups.set(s.key, []);
    groups.get(s.key).push(s);
  }
  const lines = [`# Signals about ${name}`, '', 'Grouped by key; a key is what a fix is tracked by.', ''];
  for (const [key, items] of [...groups].sort((a, b) => b[1].reduce((x, s) => x + s.weight, 0) - a[1].reduce((x, s) => x + s.weight, 0))) {
    lines.push(`## ${key} (${items.length}, weight ${items.reduce((x, s) => x + s.weight, 0)})`, '');
    for (const s of items.slice(0, 12)) lines.push(`- ${s.id} [${s.type}] ${s.at.slice(0, 16)}${s.source ? ` · ${s.source}` : ''}`, `  ${s.text.replace(/\n/g, '\n  ')}`);
    if (items.length > 12) lines.push(`- ... ${items.length - 12} more`);
    lines.push('');
  }
  return lines.join('\n');
}

function earlierChanges(name) {
  const lines = listProposals().filter((p) => p.kind === 'extension' && p.extension === name)
    .map((p) => `- ${p.id} [${p.status}${p.effect ? `, ${p.effect}` : ''}] ${p.title} – signals ${(p.signalKeys ?? []).join('; ')}${p.feedback ? ` – user: "${p.feedback}"` : ''}`);
  return [`# Earlier changes to ${name}`, '', ...(lines.length ? lines : ['- none']), ''].join('\n');
}

// A change whose signal key came back after it was applied did not work.
function trackEffects(signals, name) {
  const keys = new Set(signals.map((s) => s.key));
  updateLedger((ledger) => {
    for (const p of ledger.proposals.filter((x) => x.kind === 'extension' && x.extension === name && ['applied', 'accepted'].includes(x.status))) {
      const back = (p.signalKeys ?? []).filter((k) => keys.has(k) && signals.some((s) => s.key === k && Date.parse(s.at) > Date.parse(p.statusAt ?? p.createdAt)));
      if (back.length) p.effect = 'recurred';
      else if (!p.effect) p.effect = 'held';
    }
  });
}

export async function startPass(component = SELF_COMPONENT, { force = false, now = Date.now() } = {}) {
  await collectSignals();
  const due = passDue(component, { now, force });
  if (!due.due) return { started: null, why: due.why };
  const mode = component === SELF_COMPONENT ? 'self' : 'extension';
  if (!claimSlot(mode, now)) return { started: null, why: 'another batch is running' };
  try {
    const name = nameOf(component);
    const ext = findExtension(name);
    const signals = unhandled(loadSignals(), component);
    trackEffects(signals, name);
    const n = nextBatch();
    const dir = batchDir(n);
    mkdirSync(dir, { recursive: true });
    const config = loadConfig();
    writeFileSync(join(dir, 'signals.md'), signalDigest(signals, name));
    writeFileSync(join(dir, 'self-changes.md'), earlierChanges(name));
    writeFileSync(join(dir, 'extension.md'), [
      `# The extension ${name}`, '', `Location: ${ext.root}${ext.single ? ' (a single file)' : ''}`, `retro state: ${statePath()}`, '', '## Files', '', ...fileMap(ext.root, ext.single), '',
      ...(name === SELF ? ['## Current config (defaults merged with the user\'s settings)', '', '```json', JSON.stringify(config, null, 2), '```', ''] : []),
    ].join('\n'));
    if (ext.single) {
      mkdirSync(join(dir, 'snapshot'), { recursive: true });
      writeFileSync(join(dir, 'snapshot', basename(ext.root)), readFileSync(ext.root));
    } else {
      copyExtension(ext.root, join(dir, 'snapshot'));
    }
    updateSignals((store) => { for (const s of store.signals) if (signals.some((x) => x.id === s.id)) s.batch = n; });
    const command = buildCommand(config, n, dir, [], mode, { skillDir: SELF_SKILL_DIR, timeoutMinutes: config.self.maxRunMinutes });
    writeJsonFile(join(dir, 'batch.json'), { batch: n, mode, extension: name, createdAt: new Date(now).toISOString(), why: due.why, signals: signals.map((s) => s.id), sessions: [], model: command.model, thinking: command.thinking });
    writeJsonFile(join(dir, 'command.json'), command);
    const state = readJson('self/state.json', {});
    const key = component === SELF_COMPONENT ? 'self' : component;
    writeJson('self/state.json', { ...state, ...(key === 'self' ? { lastRunAt: new Date(now).toISOString(), lastBatch: n } : {}), [key]: { lastRunAt: new Date(now).toISOString(), lastBatch: n } });
    return { started: launchSupervisor({ n, dir, command }, { mode, now }), why: due.why };
  } catch (error) {
    releaseSlot();
    throw error;
  }
}

export const startSelfPass = (options) => startPass(SELF_COMPONENT, options);

// After a pass the signals it saw are handled, whether or not it changed anything; a failed one leaves them open.
function afterBatch(batch, ok) {
  if (!['self', 'extension'].includes(batch.mode) || !ok) return;
  const ids = new Set(batch.signals ?? []);
  updateSignals((store) => { for (const s of store.signals) if (ids.has(s.id)) s.handled = true; });
}

// Every tick, in the background: refresh what each extension registers when one changed, and check that
// applied extension changes still load; a change that broke its extension goes back at once.
function beforeTick() {
  try {
    const pending = listProposals('applied,accepted').some((p) => p.kind === 'extension' && p.verify === 'pending');
    if (pending) verifyApplied();
    else refreshCheck();
  } catch {}
}

// With no session batch due: run the first extension pass that is due, harness-retro's own last.
async function afterTick(options = {}) {
  await collectSignals();
  const components = [...new Set(unhandled().map(componentOf))].sort((a, b) => (a === SELF_COMPONENT) - (b === SELF_COMPONENT));
  for (const component of components) {
    if (!passDue(component, options).due) continue;
    const { started } = await startPass(component, options);
    if (started) return started;
  }
  return null;
}

registerSelfHooks({ beforeTick, afterTick, afterBatch });

// --- 4. aliases kept for the self commands -------------------------------------------------------

export function proposeSelf(fields) {
  return proposeExtension({ ...fields, extension: SELF });
}

export const finishSelf = (id, options) => finishExtension(id, options);
export { acceptAny, rejectAny, undoAny, finishExtension, proposeExtension, verifyApplied };

export const selfChangelog = (name = SELF) => readChangelog(name);

export function selfStatus(component = SELF_COMPONENT) {
  const store = loadSignals();
  const open = unhandled(store, component);
  return { component, signals: store.signals.filter((s) => componentOf(s) === component).length, unhandled: open.length, weight: open.reduce((x, s) => x + s.weight, 0), due: passDue(component), state: passState(component) };
}

export function listSignals({ all = false, component = null } = {}) {
  const store = loadSignals();
  return (all ? store.signals.filter((s) => !component || componentOf(s) === component) : unhandled(store, component))
    .map((s) => `${s.id} ${s.handled ? 'handled' : 'open'} ${componentOf(s)} ${s.type} [${s.key}] ${s.text.split('\n')[0].slice(0, 160)}`);
}
