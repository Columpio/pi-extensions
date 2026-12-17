// What the status bar and the session-start notice show.
import { listProposals, PENDING } from './ledger.js';
import { loadConfig } from './config.js';
import { loadQueue } from './queue.js';
import { loadStatus, runningBatch } from './runner.js';

export function summary() {
  const pending = listProposals(PENDING.join(','));
  const running = runningBatch();
  return {
    enabled: loadConfig().enabled,
    running: running ? { batch: running.batch, mode: running.mode ?? 'deep', project: running.project, startedAt: running.startedAt } : null,
    unseen: pending.filter((p) => !p.seen).length,
    open: pending.filter((p) => p.status === 'open').length,
    needsAction: pending.filter((p) => p.status === 'needs-action').length,
    applied: pending.filter((p) => p.status === 'applied').length,
    queued: loadQueue().length,
    lastBatch: loadStatus().lastBatch,
    failures: loadStatus().failures ?? 0,
  };
}

// Always a short label, so the indicator stays in the bar even when there is nothing new.
export function statusText(s = summary()) {
  if (!s.enabled) return 'retro off';
  if (s.needsAction) return `retro ! ${s.needsAction} action${s.needsAction === 1 ? '' : 's'}`;
  if (s.unseen) return `retro ${s.unseen} new`;
  if (s.running) return s.running.mode === 'self' ? 'retro ⟳ self' : s.running.mode === 'extension' ? 'retro ⟳ extension' : 'retro ⟳ analyzing';
  if (s.open) return `retro ${s.open} to review`;
  if (s.failures) return 'retro ✗ last run failed';
  return 'retro ✓';
}

export function noticeText(s = summary()) {
  const parts = [];
  if (s.applied) parts.push(`${s.applied} applied`);
  if (s.open) parts.push(`${s.open} waiting for review`);
  if (s.needsAction) parts.push(`${s.needsAction} need${s.needsAction === 1 ? 's' : ''} your action`);
  if (!s.unseen || !parts.length) return '';
  return `Harness retro improved your setup: ${parts.join(', ')}. Open /retro to see them.`;
}
