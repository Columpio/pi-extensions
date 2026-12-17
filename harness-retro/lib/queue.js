// The queue: finished sessions wait here until their project fills a batch or waits too long.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isInside, pathKey, readJson, sessionsDir, stateDir, withLock, writeJson } from './paths.js';
import { loadConfig } from './config.js';
import { readHeader, readSession } from './transcript.js';
import { aboutRetro, addSignal } from './self-signals.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const sessionIdOf = (file) => basename(file, '.jsonl').split('_').pop();

export const loadQueue = () => readJson('queue.json', []);
export const loadProcessed = () => readJson('processed.json', {});

export function isExcluded(cwd, config = loadConfig()) {
  if (!cwd || isInside(cwd, stateDir())) return true;
  return (config.excludedProjects ?? []).some((project) => pathKey(project) === pathKey(cwd));
}

// Builds the queue entry for one session file, or null when the file is not worth analysing.
function candidate(file, { processed, config, model, thinking }) {
  let stat;
  try { stat = statSync(file); } catch { return null; }
  const header = readHeader(file);
  if (!header || header.parentSession || isExcluded(header.cwd, config)) return null;
  const sessionId = header.id ?? sessionIdOf(file);
  const done = processed[sessionId];
  if (done && done.size >= stat.size) return null;
  return {
    sessionId, transcript: file, cwd: header.cwd, size: stat.size, endedAt: new Date(stat.mtimeMs).toISOString(),
    fromEntry: done?.entries ?? 0, model: model ?? null, thinking: thinking ?? null,
  };
}

function upsert(queue, entry) {
  const index = queue.findIndex((s) => s.sessionId === entry.sessionId);
  if (index === -1) queue.push(entry);
  else queue[index] = { ...queue[index], ...entry, model: entry.model ?? queue[index].model, thinking: entry.thinking ?? queue[index].thinking };
}

// The session-end hook: queue this one session whatever its age.
export function enqueueFile(file, { model, thinking } = {}) {
  if (process.env.HARNESS_RETRO_RUN === '1' || !file || !existsSync(file)) return null;
  const config = loadConfig();
  if (!config.enabled) return null;
  return withLock(() => {
    const entry = candidate(file, { processed: loadProcessed(), config, model, thinking });
    if (!entry) return null;
    const queue = loadQueue();
    upsert(queue, entry);
    writeJson('queue.json', queue);
    return entry;
  });
}

function sessionFiles(root) {
  if (!existsSync(root)) return [];
  const files = [];
  for (const slug of readdirSync(root, { withFileTypes: true })) {
    if (!slug.isDirectory()) continue;
    const dir = join(root, slug.name);
    let names = [];
    try { names = readdirSync(dir); } catch {}
    // Child sessions live in subagents/ and are only context for their parent.
    for (const name of names) if (name.endsWith('.jsonl')) files.push(join(dir, name));
  }
  return files;
}

// Finds finished sessions that no hook queued: IDE sessions and terminals closed without a clean shutdown.
// ignoreIdle also takes sessions still in progress; a later batch reviews only what they add.
export function scan({ now = Date.now(), currentFile, includeCurrent = false, ignoreIdle = false } = {}) {
  if (process.env.HARNESS_RETRO_RUN === '1') return [];
  const config = loadConfig();
  if (!config.enabled) return [];
  const { idleMinutes, backfillDays } = config.batch;
  return withLock(() => {
    const processed = loadProcessed();
    const queue = loadQueue();
    const added = [];
    for (const file of sessionFiles(sessionsDir())) {
      const isCurrent = currentFile && pathKey(file) === pathKey(currentFile);
      if (isCurrent && !includeCurrent) continue;
      let mtime;
      try { mtime = statSync(file).mtimeMs; } catch { continue; }
      if (now - mtime > backfillDays * 24 * HOUR) continue;
      if (!isCurrent && !ignoreIdle && now - mtime < idleMinutes * MINUTE) continue;
      const queued = queue.find((s) => s.transcript && pathKey(s.transcript) === pathKey(file));
      const entry = candidate(file, { processed, config });
      if (!entry || (queued && queued.size >= entry.size)) continue;
      upsert(queue, entry);
      added.push(entry);
    }
    writeJson('queue.json', queue);
    return added;
  });
}

// deep: a used skill or workflow, or enough friction to be worth a full review.
// light: a little friction, reviewed rarely and in bulk. none: nothing to learn, no model call.
export function classify(signals, triage = loadConfig().triage) {
  const { components, errors, retries, corrections, interrupts } = signals;
  if (triage.deepOnComponent && components.length) return 'deep';
  if (errors >= triage.deepErrors || retries >= triage.deepRetries || corrections >= triage.deepCorrections) return 'deep';
  if (errors >= triage.lightErrors || retries > 0 || interrupts > 0) return 'light';
  return 'none';
}

export function signalsOf(parsed) {
  return {
    // A skill or workflow counts when it ran; an extension only when it caused friction or the user worked on it.
    components: parsed.components.filter((c) => c.kind !== 'extension' || c.events.length).map((c) => `${c.kind}:${c.name}`),
    errors: parsed.friction.errors, retries: parsed.friction.retries,
    corrections: parsed.friction.corrections, interrupts: parsed.friction.interrupts,
    toolCalls: parsed.toolCalls.length, entries: parsed.entries,
  };
}

// Reads each untriaged queued session locally and sorts it into a tier; sessions with nothing to learn leave the queue.
export async function triage() {
  const config = loadConfig();
  const pending = loadQueue().filter((s) => !s.tier || s.triagedSize !== s.size);
  const results = new Map();
  for (const s of pending) {
    try {
      const parsed = await readSession(s.transcript, { fromEntry: s.fromEntry ?? 0 });
      const signals = signalsOf(parsed);
      // Talk about retro or work on its files goes to the self pass, never to a normal batch.
      const about = config.selfImprove ? aboutRetro(parsed) : null;
      if (about) {
        addSignal({
          type: 'user-session', key: 'user-session', dedupe: `session:${s.sessionId}:${s.size}`, source: s.transcript,
          text: [...about.messages.map((m) => `user: ${m.slice(0, 400)}`), ...(about.files.length ? [`edited: ${about.files.join(', ')}`] : [])].join('\n'),
        });
      }
      results.set(s.sessionId, { size: s.size, signals, tier: about ? 'self' : classify(signals, config.triage) });
    } catch {
      results.set(s.sessionId, { size: s.size, signals: null, tier: 'none' });
    }
  }
  if (!results.size) return { deep: 0, light: 0, none: 0, self: 0 };
  return withLock(() => {
    const counts = { deep: 0, light: 0, none: 0, self: 0 };
    const processed = loadProcessed();
    const at = new Date().toISOString();
    const queue = [];
    for (const s of loadQueue()) {
      const result = results.get(s.sessionId);
      if (!result || result.size !== s.size) { queue.push(s); continue; }
      counts[result.tier]++;
      const dropped = ['none', 'self'].includes(result.tier) || (result.tier === 'light' && config.triage.lightMode === 'skip');
      if (dropped) {
        processed[s.sessionId] = { size: s.size, entries: result.signals?.entries ?? s.fromEntry ?? 0, at, tier: result.tier };
      } else {
        queue.push({ ...s, tier: result.tier, triagedSize: s.size, signals: result.signals });
      }
    }
    writeJson('queue.json', queue);
    writeJson('processed.json', processed);
    return counts;
  });
}

const oldestOf = (sessions) => Math.min(...sessions.map((s) => Date.parse(s.endedAt)));

// The batches that are due, oldest wait first: deep ones per project, one light one across projects.
export function readyGroups({ now = Date.now(), force = false, project } = {}) {
  const config = loadConfig();
  const { size, maxWaitHours } = config.batch;
  const { lightBatchSize, lightMaxWaitDays, lightMode } = config.triage;
  const queued = loadQueue().filter((s) => s.tier && !isExcluded(s.cwd, config));
  const groups = new Map();
  for (const s of queued.filter((q) => q.tier === 'deep')) {
    const key = pathKey(s.cwd);
    if (!groups.has(key)) groups.set(key, { mode: 'deep', project: s.cwd, sessions: [] });
    groups.get(key).sessions.push(s);
  }
  const deep = [...groups.values()]
    .map((g) => ({ ...g, oldest: oldestOf(g.sessions) }))
    .filter((g) => (project ? pathKey(g.project) === pathKey(project) : true))
    .filter((g) => force || g.sessions.length >= size || now - g.oldest >= maxWaitHours * HOUR)
    .sort((a, b) => a.oldest - b.oldest);
  const lightSessions = lightMode === 'batch' ? queued.filter((s) => s.tier === 'light') : [];
  const light = lightSessions.length ? { mode: 'light', project: null, sessions: lightSessions, oldest: oldestOf(lightSessions) } : null;
  const lightDue = light && (light.sessions.length >= lightBatchSize || now - light.oldest >= lightMaxWaitDays * 24 * HOUR
    || (force && !deep.length));
  return [...deep, ...(lightDue ? [light] : [])];
}

// Removes a batch's sessions from the queue and marks them read up to their current size,
// so a scan does not queue them again while the batch runs. Each taken session keeps its
// previous record, which a failed batch restores. Sessions beyond the cap wait for the next batch.
export function takeSessions(sessions, maxSessions) {
  return withLock(() => {
    const newestFirst = [...sessions].sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt));
    const taken = newestFirst.slice(0, maxSessions);
    const ids = new Set(taken.map((s) => s.sessionId));
    writeJson('queue.json', loadQueue().filter((s) => !ids.has(s.sessionId)));
    const processed = loadProcessed();
    const at = new Date().toISOString();
    for (const s of taken) {
      const previous = processed[s.sessionId] ?? null;
      s.previous = previous;
      processed[s.sessionId] = { size: s.size, entries: previous?.entries ?? 0, at };
    }
    writeJson('processed.json', processed);
    return taken;
  });
}
