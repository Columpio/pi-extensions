// What the user's harness already has: skills, workflows, MCP servers, AGENTS.md and global rules.
// Lists names and shapes only, never env or header values, which can hold secrets.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { userHome } from './paths.js';
import { extensionInventory } from './extensions.js';

const SKILL_ROOTS = [['.explyt', 'skills'], ['.agents', 'skills']];

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  const fields = {};
  let key = null;
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (pair) {
      key = pair[1];
      fields[key] = pair[2].replace(/^["']|["']$/g, '').replace(/^[>|]-?$/, '');
    } else if (key && /^\s+\S/.test(line)) {
      fields[key] = `${fields[key]} ${line.trim()}`.trim();
    }
  }
  return fields;
}

export const parseFrontmatter = frontmatter;

// A Skill directory stops the search: nothing inside it is another Skill.
function findSkills(root, depth = 0, found = []) {
  if (depth > 5 || !existsSync(root)) return found;
  const skillFile = join(root, 'SKILL.md');
  if (depth > 0 && existsSync(skillFile)) {
    let fields = null;
    try { fields = frontmatter(readFileSync(skillFile, 'utf8')); } catch {}
    found.push({ name: fields?.name ?? null, description: fields?.description ?? '', file: skillFile });
    return found;
  }
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch {}
  for (const entry of entries) {
    if (entry.isDirectory() || entry.isSymbolicLink()) findSkills(join(root, entry.name), depth + 1, found);
  }
  return found;
}

export function skillsIn(base) {
  return SKILL_ROOTS.flatMap((parts) => findSkills(join(base, ...parts)));
}

export function workflowsIn(base) {
  const root = join(base, '.explyt', 'workflows');
  if (!existsSync(root)) return [];
  const found = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name, 'WORKFLOW.ts');
    if (!entry.isDirectory() || !existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    const name = /name:\s*["']([^"']+)["']/.exec(text)?.[1] ?? null;
    const description = /description:\s*["']([^"']+)["']/.exec(text)?.[1] ?? '';
    found.push({ name, description, file });
  }
  return found;
}

function serverShape(entry) {
  if (typeof entry?.url === 'string') {
    try { return `url ${new URL(entry.url.replace(/\$\{[^}]+\}/g, 'x')).host}`; } catch { return 'url'; }
  }
  if (typeof entry?.command === 'string') return `command ${entry.command} ${(entry.args ?? []).filter((a) => !/^-/.test(a)).slice(0, 2).join(' ')}`.trim();
  return 'unknown';
}

export function mcpServersIn(base) {
  const found = [];
  for (const name of ['mcp.json', 'mcp_servers.json']) {
    const file = join(base, '.explyt', name);
    if (!existsSync(file)) continue;
    let servers = {};
    try { servers = JSON.parse(readFileSync(file, 'utf8')).mcpServers ?? {}; } catch {}
    for (const [server, entry] of Object.entries(servers)) {
      found.push({ server, file, shape: serverShape(entry), disabled: entry?.disabled === true, legacy: name !== 'mcp.json' });
    }
  }
  return found;
}

function markdownFiles(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true })
    .map(String)
    .filter((path) => path.endsWith('.md'))
    .map((path) => join(root, path));
}

const lineCount = (file) => readFileSync(file, 'utf8').split('\n').length;

export function inventory(projects) {
  const home = userHome();
  const section = (title, base, isProject) => {
    const lines = [`## ${title}`, '', `Base: ${base}`, ''];
    const skills = skillsIn(base);
    lines.push(`### Skills (${skills.length})`, '', ...(skills.length
      ? skills.map((s) => `- ${s.name ?? '(no name)'}: ${s.description.slice(0, 160)} (${s.file})`)
      : ['- none']), '');
    const workflows = workflowsIn(base);
    lines.push(`### Workflows (${workflows.length})`, '', ...(workflows.length
      ? workflows.map((w) => `- ${w.name ?? '(no name)'}: ${w.description.slice(0, 160)} (${w.file})`)
      : ['- none']), '');
    const servers = mcpServersIn(base);
    lines.push(`### MCP servers (${servers.length})`, '', ...(servers.length
      ? servers.map((s) => `- ${s.server}: ${s.shape}${s.disabled ? ', disabled' : ''}${s.legacy ? ', legacy read-only file' : ''} (${s.file})`)
      : ['- none']), '');
    if (isProject) {
      const agents = join(base, 'AGENTS.md');
      lines.push('### AGENTS.md', '', existsSync(agents) ? `- ${agents} (${lineCount(agents)} lines)` : `- none yet (${agents})`, '');
    } else {
      const rules = markdownFiles(join(base, '.explyt', 'rules'));
      lines.push(`### Global rules (${rules.length})`, '', ...(rules.length
        ? rules.map((file) => `- ${relative(base, file)} (${lineCount(file)} lines, ${file})`)
        : ['- none']), '');
      try { lines.push(extensionInventory(), ''); } catch {}
    }
    return lines;
  };

  const lines = ['# Current harness setup', '', 'Names and shapes only. Read a file before you change it.', ''];
  lines.push(...section('Global (every project)', home, false));
  for (const project of projects) {
    if (existsSync(project) && statSync(project).isDirectory()) lines.push(...section(`Project ${project}`, project, true));
  }
  return lines.join('\n') + '\n';
}
