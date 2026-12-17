// Starts a batch: writes its folder, then hands it to a detached supervisor that runs the batch agent headless.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentDir, CLI, readJson, RUN_SKILL_DIR, SELF_SKILL_DIR, statePath, withLock, writeJson, writeJsonFile } from './paths.js';
import { loadConfig } from './config.js';
import { expireStale, listProposals, nextBatch, SETTLED_AGAINST, updateLedger } from './ledger.js';
import { readyGroups, takeSessions, loadProcessed, scan, triage } from './queue.js';
import { writeBatchDigests } from './digest.js';
import { readSession } from './transcript.js';
import { attachContext } from './components.js';
import { inventory } from './inventory.js';
import { discardDrafts } from './changes.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_SESSIONS = 8;
// These bind a process to the session that spawned it; a batch run is a session of its own.
// EXPLYT_SUBAGENT_KIND matters most: with it the agent takes its permission mode from the
// parent instead of --permission-mode, and blocks every write of the headless batch.
const SESSION_ENV = /^(PI_SESSION_\w+|PI_CODING_AGENT|PI_MODEL|PI_PROVIDER|PI_REASONING_LEVEL|EXPLYT_TELEMETRY_\w+|EXPLYT_PERMISSION_\w+|EXPLYT_SUBAGENT_\w+)$/;

export function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !SESSION_ENV.test(key)));
  return { ...env, ...extra };
}

export const batchDir = (n) => statePath('batches', String(n));

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// The running batch, or null; a supervisor that died or overran no longer holds the slot.
export function runningBatch(now = Date.now()) {
  const running = readJson('running.json', null);
  if (!running) return null;
  const limit = (loadConfig().batch.maxRunMinutes + 10) * MINUTE;
  if (now - Date.parse(running.startedAt) > limit) return null;
  if (running.supervisorPid && !pidAlive(running.supervisorPid)) return null;
  return running;
}

export const loadStatus = () => readJson('status.json', { failures: 0, lastBatch: null });

// After a failure, automatic batches wait 1, 2, 4 ... up to 24 hours.
function backingOff(now) {
  const { failures, lastFailureAt } = loadStatus();
  if (!failures || !lastFailureAt) return false;
  return now - Date.parse(lastFailureAt) < Math.min(24, 2 ** (failures - 1)) * HOUR;
}

function agentSettings() {
  try {
    return JSON.parse(readFileSync(join(agentDir(), 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
}

// "current" means the model and thinking level the user worked with in the newest session of the batch.
// A session model the last batch failed on (provider unavailable, timeouts) gives way to the agent's default,
// so one flaky model does not fail every retry of the same sessions.
export function resolveModel(config, sessions, { failedModel = null } = {}) {
  const newest = [...sessions].sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt));
  const settings = agentSettings();
  const fallbackModel = settings.defaultProvider && settings.defaultModel ? `${settings.defaultProvider}/${settings.defaultModel}` : null;
  const sessionModel = newest.find((s) => s.model)?.model ?? newest.find((s) => s.sessionModel)?.sessionModel;
  const model = config.runner.model !== 'current'
    ? config.runner.model
    : (sessionModel && sessionModel === failedModel && fallbackModel ? fallbackModel : sessionModel ?? fallbackModel);
  const thinking = config.runner.thinking !== 'current'
    ? config.runner.thinking
    : newest.find((s) => s.thinking)?.thinking ?? newest.find((s) => s.sessionThinking)?.sessionThinking ?? settings.defaultThinkingLevel ?? null;
  return { model, thinking };
}

function managedLaunch() {
  const root = dirname(agentDir());
  const launch = join(root, 'install', 'launch.js');
  if (!existsSync(launch)) return null;
  let node = process.env.EXPLYT_NODE;
  try { node ||= readFileSync(join(root, 'install', 'node.txt'), 'utf8').trim(); } catch {}
  return { file: node || process.execPath, args: [launch] };
}

function updateCheckEntry() {
  try {
    const root = JSON.parse(process.env.EXPLYT_UPDATE_CHECK ?? '').root;
    const entry = join(root, 'dist', 'cli', 'index.js');
    return existsSync(entry) ? { file: process.env.EXPLYT_NODE || process.execPath, args: [entry] } : null;
  } catch {
    return null;
  }
}

// How to start the agent CLI, most specific first.
export function findCli(config = loadConfig()) {
  const command = config.runner.command;
  if (command) return command.endsWith('.js') ? { file: process.env.EXPLYT_NODE || process.execPath, args: [command] } : { file: command, args: [] };
  if (process.env.AGENT_CLI_ENTRY && existsSync(process.env.AGENT_CLI_ENTRY)) {
    return { file: process.env.EXPLYT_NODE || process.execPath, args: [process.env.AGENT_CLI_ENTRY] };
  }
  const found = managedLaunch() ?? updateCheckEntry();
  if (found) return found;
  const script = process.argv[1] ?? '';
  if (/[\\/](launch\.js|cli[\\/]index\.js)$/.test(script)) return { file: process.execPath, args: [script] };
  return { file: process.platform === 'win32' ? 'explyt.cmd' : 'explyt', args: [] };
}

export const promptFor = (n, dir, mode = 'deep') =>
  `Run harness-retro ${mode} batch ${n}: read and follow the skill ${join(['self', 'extension'].includes(mode) ? SELF_SKILL_DIR : RUN_SKILL_DIR, 'SKILL.md')} (also loaded as harness-retro-${['self', 'extension'].includes(mode) ? 'self' : 'run'}). ` +
  `Batch folder: ${dir}. CLI: "${process.execPath}" "${CLI}". Nobody is watching this run: never ask a question.`;

export function buildCommand(config, n, dir, sessions, mode = 'deep', { skillDir = RUN_SKILL_DIR, timeoutMinutes } = {}) {
  const cli = findCli(config);
  const status = loadStatus();
  const failedModel = status.failures ? status.lastBatch?.model ?? null : null;
  const { model, thinking } = resolveModel(config, sessions, { failedModel });
  const args = [
    ...cli.args,
    '-p', promptFor(n, dir, mode),
    ...(model ? ['--model', model] : []),
    ...(thinking ? ['--thinking', thinking] : []),
    '--skill', skillDir,
    '--permission-mode', 'bypassPermissions',
    '--session-dir', statePath('runs', String(n)),
  ];
  return { file: cli.file, args, cwd: dir, model, thinking, timeoutMinutes, env: { HARNESS_RETRO_RUN: '1', HARNESS_RETRO_BATCH: String(n) } };
}

function ledgerLines(status) {
  const lines = listProposals(status).map((p) => `- ${p.id} [${p.status}] ${p.kind}, ${p.scope}${p.project ? ` ${p.project}` : ''}: ${p.title}${p.summary ? ` – ${p.summary}` : ''}`);
  return lines.length ? lines : ['- none'];
}

function writePastProposals(dir) {
  const text = [
    '# Past proposals', '',
    '## Never propose these again, in any wording', '', ...ledgerLines(SETTLED_AGAINST.join(',')), '',
    '## Already made: improve on them only with new evidence', '', ...ledgerLines('applied,open,needs-action,accepted'), '',
  ].join('\n');
  writeFileSync(join(dir, 'past-proposals.md'), text);
}

async function prepare(group) {
  const sessions = takeSessions(group.sessions, MAX_SESSIONS);
  try {
    return await prepareTaken(group, sessions);
  } catch (error) {
    restoreSessions(sessions);
    throw error;
  }
}

async function prepareTaken(group, sessions) {
  const config = loadConfig();
  const n = nextBatch();
  const dir = batchDir(n);
  mkdirSync(dir, { recursive: true });
  for (const s of sessions) {
    try {
      s.parsed = await readSession(s.transcript, { fromEntry: s.fromEntry ?? 0 });
      s.sessionModel = s.parsed.model;
      s.sessionThinking = s.parsed.thinking;
      s.entries = s.parsed.entries;
      s.size = statSync(s.transcript).size;
    } catch {}
  }
  const { table, effects } = attachContext(sessions);
  recordEffects(effects, n);
  writeBatchDigests(n, sessions, dir);
  const projects = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))];
  writeFileSync(join(dir, 'inventory.md'), inventory(projects));
  writeJsonFile(join(dir, 'components.json'), table);
  writePastProposals(dir);
  const command = buildCommand(config, n, dir, sessions, group.mode);
  writeJsonFile(join(dir, 'batch.json'), {
    batch: n, mode: group.mode, project: group.project, projects, createdAt: new Date().toISOString(), notes: config.notes,
    model: command.model, thinking: command.thinking,
    sessions: sessions.map(({ sessionId, transcript, cwd, endedAt, fromEntry, entries, size, previous, tier }) => ({ sessionId, transcript, cwd, endedAt, fromEntry, entries, size, previous, tier })),
  });
  writeJsonFile(join(dir, 'command.json'), command);
  return { n, dir, command };
}

// An earlier fix whose error came back is marked recurred; one whose component ran cleanly counts a clean run.
function recordEffects(effects, n) {
  if (!effects.length) return;
  updateLedger((ledger) => {
    for (const e of effects) {
      const p = ledger.proposals.find((x) => x.id === e.proposal);
      if (!p) continue;
      p.checks = [...(p.checks ?? []), { batch: n, session: e.session, recurred: e.recurred, matched: e.matched }];
      if (e.recurred) p.effect = 'recurred';
      else if (p.effect !== 'recurred' && p.effect !== 'ineffective') p.effect = 'held';
    }
  });
}

// Claims the one batch slot, prepares the batch and starts its supervisor. Returns the batch number or null.
export async function startBatch({ force = false, project, now = Date.now() } = {}) {
  const config = loadConfig();
  if (!config.enabled && !force) return null;
  if (!force && backingOff(now)) return null;
  const claimed = withLock(() => {
    if (runningBatch(now)) return null;
    const [group] = readyGroups({ now, force, project });
    if (!group) return null;
    writeJson('running.json', { batch: null, mode: group.mode, project: group.project, startedAt: new Date(now).toISOString(), supervisorPid: process.pid, preparing: true });
    return group;
  });
  if (!claimed) return null;
  let prepared;
  try {
    prepared = await prepare(claimed);
  } catch (error) {
    rmSync(statePath('running.json'), { force: true });
    throw error;
  }
  return launchSupervisor(prepared, { mode: claimed.mode, project: claimed.project, now });
}

// Hands a prepared batch to a detached supervisor; a dry run (tests) stops before any agent starts.
export function launchSupervisor(prepared, { mode, project = null, now = Date.now() }) {
  if (process.env.HARNESS_RETRO_DRY_RUN === '1') {
    rmSync(statePath('running.json'), { force: true });
    return prepared.n;
  }
  const log = openSync(join(prepared.dir, 'supervisor.log'), 'a');
  const child = spawn(process.execPath, [CLI, 'supervise', String(prepared.n)], {
    cwd: prepared.dir, detached: true, windowsHide: true, stdio: ['ignore', log, log],
    env: cleanEnv({ HARNESS_RETRO_RUN: '' }),
  });
  child.on('error', () => {});
  withLock(() => writeJson('running.json', { batch: prepared.n, mode, project, startedAt: new Date(now).toISOString(), supervisorPid: child.pid }));
  child.unref();
  return prepared.n;
}

// Claims the one batch slot for work that is not a session batch, such as the self pass.
export function claimSlot(mode, now = Date.now()) {
  return withLock(() => {
    if (runningBatch(now)) return false;
    writeJson('running.json', { batch: null, mode, project: null, startedAt: new Date(now).toISOString(), supervisorPid: process.pid, preparing: true });
    return true;
  });
}

export const releaseSlot = () => rmSync(statePath('running.json'), { force: true });

// The periodic tick: find finished sessions, sort them into tiers locally, then start a batch if one is due.
// With nothing due, the self pass gets the slot when its signals call for it.
export async function tick(options = {}) {
  beforeTick?.();
  scan(options);
  await triage();
  const n = await startBatch(options);
  if (n || !afterTick) return n;
  return afterTick(options);
}

// lib/self.js registers itself here; runner.js cannot import it without a cycle.
let beforeTick = null;
let afterTick = null;
let afterBatch = null;
export function registerSelfHooks(hooks) {
  beforeTick = hooks.beforeTick ?? null;
  afterTick = hooks.afterTick;
  afterBatch = hooks.afterBatch;
}

// A failed batch puts its sessions back, so the next batch reviews them.
function restoreSessions(sessions) {
  withLock(() => {
    const processed = loadProcessed();
    const queue = readJson('queue.json', []);
    for (const { previous, entries, parsed, context, ...s } of sessions) {
      if (previous) processed[s.sessionId] = previous;
      else delete processed[s.sessionId];
      if (!queue.some((q) => q.sessionId === s.sessionId)) queue.push(s);
    }
    writeJson('processed.json', processed);
    writeJson('queue.json', queue);
  });
}

// Runs in its own detached process: waits for the batch agent, then settles the batch whatever happened.
export function supervise(n) {
  const dir = batchDir(n);
  const command = JSON.parse(readFileSync(join(dir, 'command.json'), 'utf8'));
  const batch = JSON.parse(readFileSync(join(dir, 'batch.json'), 'utf8'));
  const config = loadConfig();
  withLock(() => writeJson('running.json', { batch: n, project: batch.project, startedAt: new Date().toISOString(), supervisorPid: process.pid }));
  const out = openSync(join(dir, 'run.log'), 'a');
  const started = Date.now();
  const result = spawnSync(command.file, command.args, {
    cwd: command.cwd, env: cleanEnv(command.env), stdio: ['ignore', out, out],
    windowsHide: true, timeout: (command.timeoutMinutes ?? config.batch.maxRunMinutes) * MINUTE, killSignal: 'SIGTERM',
  });
  const ok = result.status === 0 && !result.error;
  if (result.error) appendFileSync(join(dir, 'run.log'), `\nharness-retro: could not run ${command.file}: ${result.error.message}\n`);

  discardDrafts(n);
  if (ok) {
    withLock(() => {
      const processed = loadProcessed();
      for (const s of batch.sessions) processed[s.sessionId] = { size: s.size, entries: s.entries ?? 0, at: new Date().toISOString() };
      writeJson('processed.json', processed);
    });
  } else {
    restoreSessions(batch.sessions);
  }
  expireStale(config.expireAfterBatches);
  if (afterBatch) {
    try { afterBatch(batch, ok); } catch (error) { appendFileSync(join(dir, 'run.log'), `\nharness-retro: after-batch step failed: ${error.message}\n`); }
  }
  const made = listProposals().filter((p) => p.batch === n);
  const summary = {
    batch: n, ok, model: command.model ?? null, exitCode: result.status, signal: result.signal ?? null, minutes: Math.round((Date.now() - started) / 600) / 100,
    proposals: made.length, statuses: Object.fromEntries(made.map((p) => [p.id, p.status])), endedAt: new Date().toISOString(),
  };
  writeJsonFile(join(dir, 'result.json'), summary);
  withLock(() => {
    const status = loadStatus();
    writeJson('status.json', {
      ...status, lastBatch: summary,
      failures: ok ? 0 : (status.failures ?? 0) + 1,
      lastFailureAt: ok ? null : summary.endedAt,
    });
    rmSync(statePath('running.json'), { force: true });
  });
  return summary;
}
