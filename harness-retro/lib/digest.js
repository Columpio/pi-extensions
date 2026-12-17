// Writes a short markdown digest per session of a batch, and one metrics.jsonl line each.
// A deep digest centres on the components the session used; a light digest keeps only the friction.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { statePath } from './paths.js';
import { componentKey } from './transcript.js';

const MAX_MESSAGE = 700;
const MAX_TARGET = 160;
const MAX_USER = 50;
const MAX_TIMELINE = 80;
const MAX_ERRORS = 25;
const MAX_FILES = 30;
const MAX_EVENTS = 25;

const oneLine = (text, max) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
};

function capped(items, max, format) {
  const lines = items.slice(0, max).map(format);
  if (items.length > max) lines.push(`- ... ${items.length - max} more`);
  return lines.length ? lines : ['- none'];
}

function filesEdited(edits) {
  const files = new Map();
  for (const { file, added, removed } of edits) {
    const total = files.get(file) ?? { file, added: 0, removed: 0 };
    files.set(file, { file, added: total.added + added, removed: total.removed + removed });
  }
  return [...files.values()];
}

// The same failure across sessions has the same signature, whatever the paths, numbers and quoting.
export function errorSignature(event) {
  const command = String(event.target ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  const text = String(event.error ?? '').split('\n').find((l) => l.trim()) ?? '';
  const normal = text.toLowerCase()
    .replace(/[a-z]:[\\/][^\s'"]*/g, '<path>').replace(/\/[\w.-]+(\/[\w.-]+)+/g, '<path>')
    .replace(/\d+/g, '#').replace(/["'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
  return `${event.tool}:${command}:${normal}`;
}

export function metricsOf(n, s, parsed) {
  const sum = (key) => (parsed ? parsed.edits.reduce((total, e) => total + e[key], 0) : null);
  return {
    batch: n, sessionId: s.sessionId, project: s.cwd ?? null, tier: s.tier ?? null,
    userTurns: parsed?.turns.user ?? null,
    assistantTurns: parsed?.turns.assistant ?? null,
    inputTokens: parsed?.usage?.input ?? null,
    outputTokens: parsed?.usage?.output ?? null,
    linesAdded: sum('added'),
    linesRemoved: sum('removed'),
    components: parsed?.components.map(componentKey) ?? [],
    errors: parsed?.friction.errors ?? null,
    retries: parsed?.friction.retries ?? null,
    corrections: parsed?.friction.corrections ?? null,
  };
}

function eventLine(e) {
  if (e.type === 'error') return `- error: ${e.tool} \`${oneLine(e.target, MAX_TARGET)}\` → ${oneLine(e.error, MAX_TARGET)}`;
  if (e.type === 'retry') return `- retry: ${e.tool} failed with \`${oneLine(e.failed.at(-1), MAX_TARGET)}\`${e.failed.length > 1 ? ` (${e.failed.length} attempts)` : ''}, worked with \`${oneLine(e.fixed, MAX_TARGET)}\``;
  if (e.type === 'correction') return `- user correction: "${oneLine(e.text, 300)}"`;
  if (e.type === 'discovery') return `- discovery: \`${oneLine(e.target, MAX_TARGET)}\` → ${oneLine(e.output, 200)}`;
  if (e.type === 'interrupt') return '- the user interrupted the run';
  if (e.type === 'hook-error') return `- a hook of this extension blocked or broke ${e.tool} \`${oneLine(e.target, MAX_TARGET)}\` → ${oneLine(e.error, MAX_TARGET)}`;
  if (e.type === 'discussed') return `- the user talked about this extension: "${oneLine(e.text, 300)}"`;
  if (e.type === 'edited') return `- the session edited ${e.target}`;
  return `- ${e.type}`;
}

function componentSection(c, info = {}) {
  const where = c.path ? `${c.path}` : 'path unknown';
  const lines = [`### ${c.kind} ${c.name}`, '', `- file: ${where}`, `- editable: ${info.editable ?? 'unknown'}`, `- invoked: ${c.invocations}x by ${c.by}`];
  for (const p of info.earlier ?? []) {
    lines.push(p.recurred
      ? `- earlier fix ${p.id} (${p.status} ${p.at?.slice(0, 10)}) "${p.title}": THE SAME ERROR CAME BACK (${p.matched.map((m) => `\`${oneLine(m, 80)}\``).join(', ')}). Mark it ineffective and revise it.`
      : `- earlier fix ${p.id} (${p.status} ${p.at?.slice(0, 10)}) "${p.title}": its errors did not come back`);
  }
  lines.push('', ...(c.events.length ? capped(c.events, MAX_EVENTS, eventLine) : ['- no errors, retries or corrections while it was active']), '');
  return lines;
}

function frictionOutside(parsed) {
  const events = [];
  for (const call of parsed.toolCalls) if (call.error && !call.component) events.push({ type: 'error', tool: call.tool, target: call.target, error: call.error });
  for (const r of parsed.retries) if (!r.component) events.push({ type: 'retry', ...r });
  for (const c of parsed.corrections) if (!c.component) events.push({ type: 'correction', text: c.text });
  return events;
}

export function digestOf(s, parsed, m, context = {}) {
  const header = [
    `# Session ${s.sessionId}`, '',
    `- project: ${parsed?.cwd ?? s.cwd ?? 'unknown'}`,
    `- transcript: ${s.transcript ?? 'none'}`,
  ];
  if (!parsed) return [...header, '', 'Transcript missing: no digest or metrics.'];
  const show = (v) => (v === null ? 'n/a' : v);
  const outside = frictionOutside(parsed);
  const facts = [
    `- title: ${parsed.name ?? 'none'}`,
    `- tier: ${s.tier ?? 'deep'}`,
    `- start: ${parsed.start ?? 'unknown'}`,
    `- models: ${parsed.models.join(', ') || 'unknown'}`,
    `- turns: ${m.userTurns} user, ${m.assistantTurns} assistant; tokens ${show(m.inputTokens)} in, ${show(m.outputTokens)} out`,
    `- friction: ${parsed.friction.errors} tool errors, ${parsed.friction.retries} retry streaks, ${parsed.friction.corrections} user corrections, ${parsed.friction.interrupts} interrupts`,
    `- rules in context: ${(context.rules ?? []).join(', ') || 'none found'}`,
    ...(s.fromEntry ? [`- note: only the part after entry ${s.fromEntry}; earlier messages were reviewed in a past batch`] : []),
  ];

  if (s.tier === 'light') {
    return [
      ...header, ...facts,
      '', '## Task', '', `- ${oneLine(parsed.userMessages[0], MAX_MESSAGE)}`,
      '', '## Friction', '', ...(outside.length ? capped(outside, MAX_EVENTS, eventLine) : ['- none']),
      ...parsed.components.flatMap((c) => ['', ...componentSection(c, context.components?.[componentKey(c)])]),
    ];
  }

  const calls = parsed.toolCalls;
  const errors = calls.filter((c) => c.error);
  return [
    ...header, ...facts,
    `- lines: +${m.linesAdded} -${m.linesRemoved}; subagents and workflows: ${parsed.subagents}`,
    '', `## Components used (${parsed.components.length})`, '',
    ...(parsed.components.length
      ? parsed.components.flatMap((c) => componentSection(c, context.components?.[componentKey(c)]))
      : ['- none', '']),
    `## Friction outside any component (${outside.length})`, '',
    ...(outside.length ? capped(outside, MAX_EVENTS, eventLine) : ['- none']),
    '', `## User messages (${parsed.userMessages.length})`, '',
    ...capped(parsed.userMessages, MAX_USER, (text, i) => `${i + 1}. ${oneLine(text, MAX_MESSAGE)}`),
    '', `## Tool calls (${calls.length})`, '',
    ...capped(calls, MAX_TIMELINE, (c) => `- ${c.component ? `[${c.component.name}] ` : ''}${c.tool} ${oneLine(c.target, 120)}${c.error ? ' [error]' : ''}`),
    '', `## Errors (${errors.length})`, '',
    ...capped(errors, MAX_ERRORS, (c) => `- ${c.tool} ${oneLine(c.target, 60)}: ${oneLine(c.error, MAX_TARGET)}`),
    '', '## Files edited', '',
    ...capped(filesEdited(parsed.edits), MAX_FILES, (f) => `- ${basename(f.file ?? '?')} +${f.added} -${f.removed} (${f.file})`),
  ];
}

// sessions carry their parsed transcript in .parsed and their context in .context.
export function writeBatchDigests(n, sessions, batchDir = statePath('batches', String(n))) {
  const metricsPath = statePath('metrics.jsonl');
  mkdirSync(dirname(metricsPath), { recursive: true });
  for (const s of sessions) {
    const m = metricsOf(n, s, s.parsed);
    const path = join(batchDir, `${s.sessionId}.md`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, digestOf(s, s.parsed, m, s.context).join('\n') + '\n');
    appendFileSync(metricsPath, JSON.stringify(m) + '\n');
  }
}
