// The ledger: every proposal a batch agent makes, and what became of it.
import { readJson, writeJson, withLock } from './paths.js';
import { KINDS } from './config.js';

// draft: the batch agent is still staging it; nobody sees a draft.
export const STATUSES = ['draft', 'applied', 'open', 'needs-action', 'accepted', 'rejected', 'reverted', 'expired'];
// Proposals the user still has to look at or act on.
export const PENDING = ['applied', 'open', 'needs-action'];
// A batch agent never proposes these again, in any wording.
export const SETTLED_AGAINST = ['rejected', 'reverted', 'expired'];

const EMPTY = { nextId: 1, batchCount: 0, proposals: [] };

// Changes to harness-retro were kind "self" before every extension became a component; they are now
// extension changes of extension:harness-retro. Applied on every load, so the next write persists it.
function migrate(ledger) {
  for (const p of ledger.proposals) {
    if (p.kind !== 'self') continue;
    p.kind = 'extension';
    p.extension = 'harness-retro';
    p.component ??= 'extension:harness-retro';
    p.legacySelf = true;
  }
  return ledger;
}

export const loadLedger = () => migrate({ ...EMPTY, ...readJson('ledger.json', EMPTY) });

export function updateLedger(fn) {
  return withLock(() => {
    const ledger = loadLedger();
    const result = fn(ledger);
    writeJson('ledger.json', ledger);
    return result;
  });
}

export function setStatus(proposal, status) {
  if (!STATUSES.includes(status)) throw new Error(`unknown status: ${status}`);
  proposal.status = status;
  proposal.statusAt = new Date().toISOString();
}

export function addProposal(ledger, fields) {
  if (!KINDS.includes(fields.kind)) throw new Error(`unknown kind: ${fields.kind}`);
  const id = `P${ledger.nextId++}`;
  const proposal = {
    id, batch: fields.batch ?? ledger.batchCount, kind: fields.kind, scope: fields.scope, project: fields.project ?? null,
    title: fields.title, summary: fields.summary ?? '', status: fields.status ?? 'open', seen: false,
    createdAt: new Date().toISOString(), statusAt: null,
    targets: fields.targets ?? [], mcpServer: fields.mcpServer ?? null, action: fields.action ?? null,
    // The skill or workflow this fixes ("skill:<name>"), the errors it should remove, and whether it worked.
    component: fields.component ?? null, signatures: fields.signatures ?? [], revises: fields.revises ?? null, effect: null,
    // An extension change: which extension, and the signals it addresses, by id and by recurrence key.
    ...(fields.kind === 'extension' ? { extension: fields.extension, signalIds: fields.signalIds ?? [], signalKeys: fields.signalKeys ?? [] } : {}),
  };
  ledger.proposals.push(proposal);
  return proposal;
}

export function findProposal(ledger, id) {
  const proposal = ledger.proposals.find((p) => p.id.toLowerCase() === String(id).toLowerCase());
  if (!proposal) throw new Error(`no proposal ${id}`);
  return proposal;
}

export function getProposal(id) {
  return findProposal(loadLedger(), id);
}

export function markNotified(ids) {
  if (!ids.length) return;
  updateLedger((ledger) => {
    for (const p of ledger.proposals) if (ids.includes(p.id)) p.notified = true;
  });
}

export function markSeen(ids) {
  if (!ids.length) return;
  updateLedger((ledger) => {
    for (const p of ledger.proposals) if (ids.includes(p.id)) p.seen = true;
  });
}

export function nextBatch() {
  return updateLedger((ledger) => ++ledger.batchCount);
}

// Open proposals nobody answered within expireAfterBatches batches stop waiting.
export function expireStale(expireAfterBatches) {
  updateLedger((ledger) => {
    for (const p of ledger.proposals) {
      if (p.status === 'open' && ledger.batchCount - p.batch >= expireAfterBatches) setStatus(p, 'expired');
    }
  });
}

// status may be a comma list, e.g. "rejected,expired".
export function listProposals(status) {
  const { proposals } = loadLedger();
  if (!status) return proposals;
  const wanted = status.split(',');
  return proposals.filter((p) => wanted.includes(p.status));
}

export function formatProposal(p) {
  const where = p.scope === 'project' ? `project ${p.project}` : 'global';
  const fixes = p.component ? `  fixes ${p.component}${p.effect ? ` (${p.effect})` : ''}` : '';
  if (p.kind === 'extension') {
    const label = p.extension === 'harness-retro' ? 'self' : `extension ${p.extension}`;
    return `${p.id}  ${p.status}  ${label}${p.effect ? `  (${p.effect})` : ''}  ${p.title}${p.summary ? ` – ${p.summary}` : ''}`;
  }
  return `${p.id}  ${p.status}  ${p.kind}  ${where}${fixes}  ${p.title}${p.summary ? ` – ${p.summary}` : ''}`;
}

// The group a proposal belongs to in History.
export function groupOf(p) {
  if (p.kind === 'extension') return p.extension === 'harness-retro' ? 'retro itself' : 'extensions';
  return { skill: 'skills', workflow: 'workflows', 'agents-md': 'rules and AGENTS.md', mcp: 'MCP servers' }[p.kind] ?? p.kind;
}

// Components with a fix in place that no later run contradicted.
export function fixedComponents() {
  const live = loadLedger().proposals.filter((p) => p.component && ['applied', 'accepted', 'needs-action'].includes(p.status)
    && !['recurred', 'ineffective'].includes(p.effect));
  return { components: new Set(live.map((p) => p.component)).size, held: new Set(live.filter((p) => p.effect === 'held').map((p) => p.component)).size };
}

// The user's one-line reason for rejecting or undoing a proposal.
export function setFeedback(id, text) {
  if (!text?.trim()) return null;
  return updateLedger((ledger) => {
    const p = findProposal(ledger, id);
    p.feedback = text.trim();
    p.feedbackAt = new Date().toISOString();
    return p;
  });
}

// The batch agent saw the same error again after this fix: it did not work.
export function markIneffective(id, note) {
  return updateLedger((ledger) => {
    const p = findProposal(ledger, id);
    p.effect = 'ineffective';
    p.effectNote = note ?? null;
    p.seen = false;
    return p;
  });
}
