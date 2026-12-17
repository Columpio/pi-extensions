// Where each used component lives, whether a proposal may edit it, which rules were in context,
// and whether an earlier fix of a component held when the component ran again.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentDir, isInside, userHome } from './paths.js';
import { skillsIn, workflowsIn } from './inventory.js';
import { componentKey, rulesInContext } from './transcript.js';
import { errorSignature } from './digest.js';
import { listProposals } from './ledger.js';
import { listExtensions, SELF } from './extensions.js';

const TRACKED = ['applied', 'accepted', 'needs-action'];

function productRoot() {
  try {
    return JSON.parse(process.env.EXPLYT_UPDATE_CHECK ?? '').root ?? null;
  } catch {
    return null;
  }
}

// editable: a proposal may change the file in place. The others need a same-name override or a rule.
export function editability(path, project) {
  if (!path) return 'unknown';
  const home = userHome();
  const product = productRoot();
  if (product && isInside(path, product)) return 'built-in';
  if (/node_modules[\\/]@explyt[\\/]ai-agent/i.test(path)) return 'built-in';
  if (isInside(path, join(dirname(agentDir()), 'plugins')) || /[\\/]plugins[\\/][^\\/]+[\\/][^\\/]+[\\/](skills|workflows)[\\/]/i.test(path)) return 'plugin';
  for (const base of [home, project].filter(Boolean)) {
    if (isInside(path, join(base, '.explyt', 'skills')) || isInside(path, join(base, '.explyt', 'workflows'))) return 'editable';
    if (isInside(path, join(base, '.agents', 'skills'))) return 'editable (shared .agents root; another tool may overwrite it)';
  }
  return 'foreign';
}

function locate(component, project) {
  if (component.kind === 'extension') return component.path;
  if (component.path) {
    const file = component.kind === 'skill' ? join(component.path, 'SKILL.md') : join(component.path, 'WORKFLOW.ts');
    return existsSync(file) ? file : component.path;
  }
  const bases = [project, userHome()].filter(Boolean);
  const found = component.kind === 'skill'
    ? bases.flatMap((b) => skillsIn(b)).find((s) => s.name === component.name)
    : bases.flatMap((b) => workflowsIn(b)).find((w) => w.name === component.name);
  return found?.file ?? null;
}

function markdownFiles(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true }).map(String).filter((p) => p.endsWith('.md')).map((p) => join(root, p));
}

export function ruleFiles(project) {
  const files = [...markdownFiles(join(userHome(), '.explyt', 'rules'))];
  if (project) files.push(join(project, 'AGENTS.md'), ...markdownFiles(join(project, '.explyt', 'rules')));
  return files.filter(existsSync).map((file) => ({ file, text: readFileSync(file, 'utf8') }));
}

export const signaturesOf = (component) => component.events.filter((e) => e.type === 'error' || e.type === 'hook-error').map(errorSignature);

function extensionEditability(name) {
  if (name === SELF) return 'retro itself: change it only from a self pass';
  const ext = listExtensions().find((e) => e.name === name);
  if (!ext) return 'unknown';
  return ext.improve ? `editable through \`ext propose --extension ${name}\`${ext.single ? ' (a single file)' : ''}` : `not improved by retro: ${ext.why ?? ext.skip}`;
}

// For every earlier fix of this component: did one of the errors it was meant to remove happen again?
function earlierFixes(component, sessionStart) {
  const key = componentKey(component);
  const now = new Set(signaturesOf(component));
  return listProposals(TRACKED.join(','))
    .filter((p) => p.component === key && (!sessionStart || Date.parse(p.statusAt ?? p.createdAt) < Date.parse(sessionStart)))
    .map((p) => {
      const matched = (p.signatures ?? []).filter((s) => now.has(s));
      return { id: p.id, title: p.title, status: p.status, at: p.statusAt ?? p.createdAt, recurred: matched.length > 0, matched };
    });
}

// Fills session.context for the digest and returns the batch's component table.
export function attachContext(sessions) {
  const table = {};
  const effects = [];
  for (const s of sessions) {
    const parsed = s.parsed;
    if (!parsed) continue;
    const project = parsed.cwd ?? s.cwd;
    const context = { rules: [], components: {} };
    context.rules = rulesInContext(parsed.contextText, ruleFiles(project)).map((r) => r.file);
    for (const c of parsed.components) {
      c.path = locate(c, project) ?? c.path;
      const key = componentKey(c);
      const info = { editable: c.kind === 'extension' ? extensionEditability(c.name) : editability(c.path, project), earlier: earlierFixes(c, parsed.start) };
      context.components[key] = info;
      const row = table[key] ?? (table[key] = { kind: c.kind, name: c.name, file: c.path, editable: info.editable, sessions: [], signatures: [] });
      row.sessions.push(s.sessionId);
      row.signatures = [...new Set([...row.signatures, ...signaturesOf(c)])];
      for (const e of info.earlier) effects.push({ proposal: e.id, component: key, session: s.sessionId, recurred: e.recurred, matched: e.matched });
    }
    s.context = context;
  }
  return { table, effects };
}
