// The store of signals about extensions' misbehaviour, harness-retro's own included: what an extension pass reads and fixes.
// A signal without a component predates the extension kind and is about harness-retro.
import { resolve } from 'node:path';
import { extensionRoot, isInside, readJson, stateDir, withLock, writeJson } from './paths.js';

export const SELF_COMPONENT = 'extension:harness-retro';
const MENTION = /(^|[\s("'`])\/retro\b|harness[- ]retro/i;

// A session where the user talks about retro or works on its files: input for the self pass, not for a normal batch.
export function aboutRetro(parsed) {
  const messages = parsed.userMessages.filter((m) => MENTION.test(m));
  const files = parsed.edits.map((e) => e.file && resolve(parsed.cwd ?? '.', e.file))
    .filter((f) => f && (isInside(f, extensionRoot()) || isInside(f, stateDir())));
  if (!messages.length && !files.length) return null;
  return { messages, files: [...new Set(files)] };
}

// How much each kind of signal counts towards a pass; 0 is kept for context only.
export const WEIGHTS = {
  feedback: 3, 'user-session': 2, 'batch-failed': 2, 'gate-refused': 2, 'self-apply-failed': 2, 'load-failed': 3, 'auto-reverted': 3,
  rejected: 1, reverted: 1, 'hand-edited': 1, ineffective: 1, 'run-error': 1, 'cli-refusal': 1, expensive: 1,
  expired: 0.5, 'empty-batch': 0,
};
// These ask for a pass at once, past the daily limit.
export const URGENT = new Set(['feedback', 'load-failed', 'auto-reverted']);

const EMPTY = { nextId: 1, signals: [], seen: {} };
export const componentOf = (signal) => signal.component ?? SELF_COMPONENT;
export const loadSignals = () => ({ ...EMPTY, ...readJson('self/signals.json', EMPTY) });

export function updateSignals(fn) {
  return withLock(() => {
    const store = loadSignals();
    const result = fn(store);
    writeJson('self/signals.json', store);
    return result;
  });
}

// dedupe: a stable id of the source event, so a rescan never records it twice.
export function addSignals(items) {
  return updateSignals((store) => {
    const added = [];
    for (const item of items) {
      if (item.dedupe && store.seen[item.dedupe]) continue;
      const signal = {
        id: `S${store.nextId++}`, at: new Date().toISOString(), type: item.type, key: item.key ?? item.type,
        component: item.component ?? SELF_COMPONENT,
        weight: WEIGHTS[item.type] ?? 1, text: String(item.text ?? '').slice(0, 2000), source: item.source ?? null,
        handled: false, batch: null,
      };
      if (item.dedupe) store.seen[item.dedupe] = signal.id;
      store.signals.push(signal);
      added.push(signal);
    }
    return added;
  });
}

export const addSignal = (item) => addSignals([item])[0] ?? null;

export const unhandled = (store = loadSignals(), component = null) =>
  store.signals.filter((s) => !s.handled && (!component || componentOf(s) === component));
