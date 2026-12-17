// Staging, applying and undoing the file changes behind a proposal.
// A proposal's changes are staged first, so applying one later needs no model and undo is exact.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { isInside, pathKey, readJson, statePath, userHome, writeJsonFile } from './paths.js';
import { loadConfig } from './config.js';
import { addProposal, findProposal, getProposal, setStatus, updateLedger } from './ledger.js';
import { isExcluded } from './queue.js';
import { parseFrontmatter } from './inventory.js';

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SECRET_KEY = /(key|token|secret|password|passwd|auth|bearer|credential|cookie|pat)\b/i;

export const stageDir = (id) => statePath('proposals', id);
const manifestPath = (id) => join(stageDir(id), 'manifest.json');
export const loadManifest = (id) => readJson(join('proposals', id, 'manifest.json'), { files: [], mcp: null });
const saveManifest = (id, manifest) => writeJsonFile(manifestPath(id), manifest);
const hashOf = (path) => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null);

function baseOf(proposal) {
  if (proposal.scope === 'global') return userHome();
  if (!proposal.project) throw new Error(`${proposal.id} has project scope but no project`);
  return proposal.project;
}

// The one place each kind may write; nothing ever goes under .pi/.
function checkTarget(proposal, target) {
  const path = resolve(target);
  // SAFETY:BEGIN no-pi
  if (path.split(/[\\/]/).some((part) => part.toLowerCase() === '.pi')) throw new Error('.pi/ belongs to another product; write under .explyt/');
  // SAFETY:END no-pi
  const base = baseOf(proposal);
  const explyt = join(base, '.explyt');
  const fail = (where) => { throw new Error(`a ${proposal.kind} change for ${proposal.scope} scope must go ${where}, not ${path}`); };
  if (proposal.kind === 'skill') {
    const root = join(explyt, 'skills');
    // .agents/skills is a skill root of this product too, shared with other agents: only existing skills there are edited.
    const shared = join(base, '.agents', 'skills');
    const editsShared = isInside(path, shared) && relative(shared, path).split(sep).length >= 2 && existsSync(join(dirname(path), 'SKILL.md'));
    if (!editsShared && (!isInside(path, root) || relative(root, path).split(sep).length < 2)) fail(`under ${root}${sep}<name>${sep}`);
  } else if (proposal.kind === 'workflow') {
    const root = join(explyt, 'workflows');
    if (!isInside(path, root) || relative(root, path).split(sep).length !== 2) fail(`directly in ${root}${sep}<folder>${sep}`);
  } else if (proposal.kind === 'agents-md') {
    if (proposal.scope === 'project' && pathKey(path) !== pathKey(join(base, 'AGENTS.md'))) fail(`to ${join(base, 'AGENTS.md')}`);
    if (proposal.scope === 'global' && (!isInside(path, join(explyt, 'rules')) || !path.endsWith('.md'))) fail(`under ${join(explyt, 'rules')} as a .md file`);
  } else {
    fail('through --mcp-server');
  }
  return path;
}

function checkContent(proposal, path, text) {
  if (proposal.kind === 'skill' && basename(path) === 'SKILL.md') {
    const fields = parseFrontmatter(text);
    if (!fields) throw new Error('SKILL.md needs YAML frontmatter');
    if (!NAME.test(fields.name ?? '')) throw new Error('SKILL.md name must match ^[a-z0-9]+(-[a-z0-9]+)*$');
    if (!fields.description) throw new Error('SKILL.md needs a description');
  }
  if (proposal.kind === 'workflow' && basename(path) === 'WORKFLOW.ts') {
    if (!/export const meta\s*=\s*\{[\s\S]*?name:\s*["'][a-z0-9-]+["'][\s\S]*?description:\s*["'][^"']+["']/.test(text)) {
      throw new Error('WORKFLOW.ts must export const meta = { name: "<name>", description: "<text>" }');
    }
    if (/^\s*import\s/m.test(text)) throw new Error('WORKFLOW.ts may not import anything');
  }
}

// A literal secret in mcp.json would leak; values must be ${VAR} references.
// SAFETY:BEGIN secrets
function checkMcpEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('the MCP entry must be a JSON object');
  if (typeof entry.command !== 'string' && typeof entry.url !== 'string') throw new Error('the MCP entry needs "command" or "url"');
  if (entry.auth) throw new Error('"auth" is not allowed in a proposed MCP entry');
  for (const field of ['env', 'headers']) {
    for (const [key, value] of Object.entries(entry[field] ?? {})) {
      if (typeof value !== 'string') throw new Error(`${field}.${key} must be a string`);
      const literal = !/\$\{[A-Za-z_][A-Za-z0-9_]*(:-[^}]*)?\}|\$env:|\{env:/.test(value);
      if (literal && (SECRET_KEY.test(key) || /^(Bearer|Basic|token)\s+\S{8,}/i.test(value))) {
        throw new Error(`${field}.${key} looks like a secret: write it as a \${VAR} reference`);
      }
    }
  }
}
// SAFETY:END secrets

function requireStatus(proposal, statuses, verb) {
  if (!statuses.includes(proposal.status)) throw new Error(`${proposal.id} is ${proposal.status}; only ${statuses.join(' or ')} proposals can be ${verb}`);
}

// The error signatures of a component in a batch, so a later batch can tell whether the fix held.
function componentSignatures(batch, component) {
  if (!batch || !component) return [];
  const table = readJson(join('batches', String(batch), 'components.json'), {});
  if (!table[component]) throw new Error(`${component} was not used in batch ${batch}; see components.json for the names`);
  return table[component].signatures ?? [];
}

export function propose({ kind, scope, project, title, summary, batch, component, revises }) {
  if (!title) throw new Error('propose needs --title');
  if (kind === 'extension') throw new Error('an extension change goes through `ext propose --extension <name>`');
  if (component && !/^(skill|workflow|extension):\S+$/.test(component)) throw new Error('--component must be skill:<name>, workflow:<name> or extension:<name>');
  if (revises) getProposal(revises);
  const signatures = componentSignatures(batch, component);
  const mode = batch ? readJson(join('batches', String(batch), 'batch.json'), {}).mode : null;
  if (mode === 'light' && !['agents-md', 'mcp'].includes(kind)) throw new Error('a light batch proposes only agents-md and mcp changes');
  if (!['global', 'project'].includes(scope)) throw new Error('--scope must be global or project');
  if (scope === 'project') {
    if (!project || !existsSync(project) || !statSync(project).isDirectory()) throw new Error('--project must name an existing project directory');
    if (isExcluded(project)) throw new Error(`${project} is excluded from harness-retro`);
  }
  const proposal = updateLedger((ledger) => addProposal(ledger, {
    kind, scope, project: scope === 'project' ? resolve(project) : null, title, summary, batch, status: 'draft',
    component, signatures, revises: revises ? revises.toUpperCase() : null,
  }));
  saveManifest(proposal.id, { files: [], mcp: null });
  return proposal;
}

export function stage(id, { target, from, mcpServer, mcpFile }) {
  const proposal = getProposal(id);
  requireStatus(proposal, ['draft'], 'staged');
  if (!from || !existsSync(from)) throw new Error('stage needs --from <file with the new content>');
  const manifest = loadManifest(proposal.id);
  if (proposal.kind === 'mcp') {
    if (!mcpServer) throw new Error('an mcp proposal stages one server with --mcp-server <name>');
    const file = mcpFile ? resolve(mcpFile) : join(baseOf(proposal), '.explyt', 'mcp.json');
    if (pathKey(file) !== pathKey(join(baseOf(proposal), '.explyt', 'mcp.json'))) throw new Error(`the MCP file must be ${join(baseOf(proposal), '.explyt', 'mcp.json')}`);
    let entry;
    try { entry = JSON.parse(readFileSync(from, 'utf8')); } catch { throw new Error('--from must hold the server entry as JSON'); }
    if (entry.mcpServers) throw new Error('--from holds one server entry, not a whole mcp.json');
    checkMcpEntry(entry);
    manifest.mcp = { server: mcpServer, file, entry };
  } else {
    const path = checkTarget(proposal, target ?? '');
    const text = readFileSync(from, 'utf8');
    checkContent(proposal, path, text);
    const staged = join(stageDir(proposal.id), 'files', String(manifest.files.length));
    mkdirSync(dirname(staged), { recursive: true });
    writeFileSync(staged, text);
    manifest.files = manifest.files.filter((f) => pathKey(f.target) !== pathKey(path));
    manifest.files.push({ target: path, staged, baseHash: hashOf(path) });
  }
  saveManifest(proposal.id, manifest);
  updateLedger((ledger) => {
    const p = findProposal(ledger, id);
    p.targets = [...manifest.files.map((f) => f.target), ...(manifest.mcp ? [`${manifest.mcp.file}#${manifest.mcp.server}`] : [])];
    p.mcpServer = manifest.mcp?.server ?? null;
  });
  return manifest;
}

function readMcp(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${file} is not valid JSON; fix it before applying an MCP change`);
  }
}

function writeMcpServer(file, server, entry) {
  const data = readMcp(file);
  data.mcpServers = { ...(data.mcpServers ?? {}) };
  if (entry === undefined) delete data.mcpServers[server];
  else data.mcpServers[server] = entry;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

// Applies staged changes after backing up whatever they replace.
function applyStaged(proposal, { force = false } = {}) {
  const manifest = loadManifest(proposal.id);
  if (!manifest.files.length && !manifest.mcp) throw new Error(`${proposal.id} has no staged change`);
  for (const f of manifest.files) {
    if (!force && hashOf(f.target) !== f.baseHash) throw new Error(`${f.target} changed after ${proposal.id} was prepared; rerun the analysis or use --force`);
  }
  // SAFETY:BEGIN backup-before-apply
  const backupDir = statePath('backups', proposal.id);
  rmSync(backupDir, { recursive: true, force: true });
  mkdirSync(backupDir, { recursive: true });
  const backup = { files: [], mcp: null };
  manifest.files.forEach((f, i) => {
    const existed = existsSync(f.target);
    const copy = join(backupDir, String(i));
    if (existed) copyFileSync(f.target, copy);
    backup.files.push({ target: f.target, existed, copy: existed ? copy : null });
  });
  if (manifest.mcp) {
    const before = readMcp(manifest.mcp.file).mcpServers?.[manifest.mcp.server];
    backup.mcp = { file: manifest.mcp.file, server: manifest.mcp.server, before: before ?? null };
  }
  writeJsonFile(join(backupDir, 'backup.json'), backup);
  // SAFETY:END backup-before-apply

  for (const f of manifest.files) {
    mkdirSync(dirname(f.target), { recursive: true });
    copyFileSync(f.staged, f.target);
    f.appliedHash = hashOf(f.target);
  }
  if (manifest.mcp) {
    const entry = proposal.action ? { ...manifest.mcp.entry, disabled: true } : manifest.mcp.entry;
    writeMcpServer(manifest.mcp.file, manifest.mcp.server, entry);
  }
  saveManifest(proposal.id, manifest);
}

function restoreBackup(proposal, { force = false } = {}) {
  const backup = readJson(join('backups', proposal.id, 'backup.json'), null);
  if (!backup) throw new Error(`${proposal.id} has no backup to restore`);
  const manifest = loadManifest(proposal.id);
  if (!force) {
    for (const f of manifest.files) {
      if (f.appliedHash && hashOf(f.target) !== f.appliedHash) throw new Error(`${f.target} was edited after ${proposal.id} was applied; undo with --force to overwrite it`);
    }
  }
  for (const f of backup.files) {
    if (f.existed) copyFileSync(f.copy, f.target);
    else rmSync(f.target, { force: true });
  }
  if (backup.mcp) writeMcpServer(backup.mcp.file, backup.mcp.server, backup.mcp.before ?? undefined);
}

// The batch agent calls this once a proposal is staged; the user's autonomy setting decides what happens.
export function finish(id, { actionFile } = {}) {
  const proposal = getProposal(id);
  requireStatus(proposal, ['draft'], 'finished');
  if (!existsSync(join(stageDir(proposal.id), 'details.md'))) throw new Error(`write ${join(stageDir(proposal.id), 'details.md')} first`);
  const action = actionFile ? readFileSync(actionFile, 'utf8').trim() : null;
  if (actionFile && !action) throw new Error('the action file is empty');
  if (action && proposal.kind !== 'mcp') throw new Error('only mcp proposals can need an action from the user');
  const mode = loadConfig().autonomy[proposal.kind] ?? 'ask';
  return updateLedger((ledger) => {
    const p = findProposal(ledger, id);
    p.action = action;
    if (mode === 'auto') {
      applyStaged(p);
      setStatus(p, action ? 'needs-action' : 'applied');
    } else {
      setStatus(p, 'open');
    }
    p.seen = false;
    return p;
  });
}

export function accept(id, options) {
  return updateLedger((ledger) => {
    const p = findProposal(ledger, id);
    requireStatus(p, ['open', 'applied'], 'accepted');
    if (p.status === 'open') applyStaged(p, options);
    setStatus(p, p.action && p.status === 'open' ? 'needs-action' : 'accepted');
    p.seen = true;
    return p;
  });
}

export function reject(id, options) {
  return updateLedger((ledger) => {
    const p = findProposal(ledger, id);
    requireStatus(p, ['open', 'applied', 'accepted', 'needs-action'], 'rejected');
    if (p.status !== 'open') restoreBackup(p, options);
    setStatus(p, p.status === 'open' ? 'rejected' : 'reverted');
    p.seen = true;
    return p;
  });
}

export function undo(id, options) {
  requireStatus(getProposal(id), ['applied', 'accepted', 'needs-action'], 'undone');
  return reject(id, options);
}

// The user did what a needs-action proposal asked, such as setting an API key: switch the server on.
export function done(id) {
  return updateLedger((ledger) => {
    const p = findProposal(ledger, id);
    requireStatus(p, ['needs-action'], 'marked done');
    const { mcp } = loadManifest(p.id);
    if (mcp) {
      const current = readMcp(mcp.file).mcpServers?.[mcp.server];
      if (current) {
        const { disabled, ...enabled } = current;
        writeMcpServer(mcp.file, mcp.server, enabled);
      }
    }
    setStatus(p, 'accepted');
    p.seen = true;
    return p;
  });
}

// A batch that ended leaves no half-made proposal behind.
export function discardDrafts(batch) {
  updateLedger((ledger) => {
    const drafts = ledger.proposals.filter((p) => p.status === 'draft' && p.batch === batch);
    for (const p of drafts) {
      rmSync(stageDir(p.id), { recursive: true, force: true });
      rmSync(statePath('self', 'changes', p.id), { recursive: true, force: true });
      if (p.extension) rmSync(statePath('ext', p.extension, p.id), { recursive: true, force: true });
    }
    ledger.proposals = ledger.proposals.filter((p) => !drafts.includes(p));
  });
}

export function details(id) {
  const proposal = getProposal(id);
  const file = join(stageDir(proposal.id), 'details.md');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '(no details)';
  return { proposal, text };
}
