// Reads an Explyt session file (<agent dir>/sessions/<cwd-slug>/<time>_<id>.jsonl) and finds the
// components it used (skills, workflows) and the friction during each: errors, retries, corrections, discoveries.
import { createReadStream, openSync, readSync, closeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isAbsolute, join, resolve } from 'node:path';
import { isInside, userHome } from './paths.js';
import { extensionMap } from './extensions.js';

// tool -> extension, command -> extension and extension -> folder, computed once per process.
let defaultMap;
const currentExtensionMap = () => (defaultMap ??= (() => { try { return extensionMap(); } catch { return { tools: {}, commands: {}, roots: {}, stems: {} }; } })());
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SUBAGENT_TOOLS = new Set(['subagent', 'fork', 'run_workflow']);
const SHELL_TOOLS = new Set(['bash', 'powershell']);
// A later call counts as the fix of a failed one only this many calls after it.
const RETRY_WINDOW = 6;

// The user telling the agent it went wrong, or asking for a lasting behaviour.
const CORRECTION = new RegExp([
  '^\\s*(нет|не так|не то|неправильно|stop|no)\\b[,.!: ]',
  'я (же |тебе |уже )*(сказал|говорил|просил)', 'опять', 'снова не', 'зачем ты', 'почему ты', 'не надо было',
  'запомни', 'в следующий раз', 'всегда ', 'никогда ', 'ты ошиб', 'это ошибка',
  "\\bi (already )?told you\\b", '\\bthat is wrong\\b', "\\bthat's wrong\\b", '\\bnot what i\\b', '\\bwhy did you\\b',
  '\\bnext time\\b', '\\bremember (to|that)\\b', '\\balways\\b', '\\bnever\\b',
].join('|'), 'i');

// Commands that look something up about the machine or the repo: their output is a fact worth keeping.
// Matched at the start of a command segment, so text inside heredocs and arguments does not count.
const DISCOVERY = /(^|[;&|]\s*|\n)\s*(where(\.exe)?\s|which\s|command -v\s|Get-Command\s|java(c)? -version|\S+ (--version|-version|-v)\b|echo \S*(JAVA_HOME|ANDROID_HOME|PATH)|find \S+ [^\n;|]*-i?name [^\n;|]*(jdk|java|sdk|gradle|mvn)|(ls|dir|Get-ChildItem) [^\n;|]*(jdk|java|sdk))/i;

export async function eachLine(path, fn) {
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry && typeof entry === 'object') fn(entry);
  }
}

// The header is the first line; reading 64 KB avoids streaming a large file for it.
export function readHeader(path) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(65536);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const first = buffer.subarray(0, size).toString('utf8').split('\n')[0];
    const entry = JSON.parse(first);
    return entry?.type === 'session' ? entry : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export function countLines(text) {
  if (typeof text !== 'string' || text === '') return 0;
  return text.replace(/\n$/, '').split('\n').length;
}

// The product wraps user prompts with system reminders and delegation trailers; they are not the user's words.
export function cleanUserText(text) {
  return String(text ?? '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/\n*#{1,6}\s*Delegation checkpoint[\s\S]*$/i, '')
    .trim();
}

export const isCorrection = (text) => CORRECTION.test(text);

const textOf = (content) => (Array.isArray(content)
  ? content.map((c) => (c?.type === 'text' ? c.text ?? '' : '')).join(' ')
  : String(content ?? ''));

function target(name, args = {}) {
  if (name === 'use_skill') return args.skill_name ?? '';
  if (name === 'run_workflow') return args.name ?? args.path ?? '';
  if (name === 'mcp') return args.tool ?? args.search ?? args.describe ?? args.action ?? '';
  return args.path ?? args.command ?? args.pattern ?? args.url ?? args.query ?? args.name ?? args.short_task_description ?? '';
}

function edit(name, args = {}) {
  if (name === 'write') return { file: args.path, added: countLines(args.content), removed: 0 };
  if (name !== 'edit') return null;
  const edits = Array.isArray(args.edits) ? args.edits : [{ oldText: args.oldText, newText: args.newText }];
  return {
    file: args.path,
    added: edits.reduce((sum, e) => sum + countLines(e?.newText), 0),
    removed: edits.reduce((sum, e) => sum + countLines(e?.oldText), 0),
  };
}

function catalogNames(text, pattern) {
  return [...String(text ?? '').matchAll(pattern)].map((m) => m[1]);
}

// The product records a skill folder as absolute, relative to the project, or starting with ~ for the home directory.
function resolveDir(dir, cwd) {
  if (!dir) return null;
  if (/^~([\\/]|$)/.test(dir)) return join(userHome(), dir.slice(1));
  return isAbsolute(dir) ? dir : cwd ? resolve(cwd, dir) : dir;
}

// fromEntry skips the part a previous batch already reviewed; entries counts every line read.
// extensions: what the user's extensions register (lib/extensions.js extensionMap); by default the live ones.
export async function readSession(path, { fromEntry = 0, extensions = currentExtensionMap() } = {}) {
  const extTool = (tool) => extensions.tools?.[tool] ?? null;
  const extCommand = (command) => extensions.commands?.[command] ?? null;
  // A hook's work shows only when an error or a block reason names its extension.
  const named = Object.entries(extensions.stems ?? {}).map(([stem, name]) => [new RegExp(`(^|[^\\w-])${escape(stem)}([^\\w-]|$)`, 'i'), name]);
  const namedIn = (text) => named.find(([re]) => re.test(text))?.[1] ?? null;
  let lastToolExtension = null;
  const session = {
    id: null, cwd: null, parentSession: null, name: null, start: null, end: null, models: [], model: null, thinking: null,
    userMessages: [], toolCalls: [], edits: [], skillsUsed: [], usage: null, turns: { user: 0, assistant: 0 }, subagents: 0, entries: 0,
    components: [], corrections: [], interrupts: 0, contextText: '', catalog: { skills: [], workflows: [] },
  };
  const calls = new Map();
  const usage = { input: 0, output: 0, cost: 0 };
  let hasUsage = false;
  let active = null;

  // One component per kind and name; each invocation makes it the active one, unless it is a point use (an extension tool).
  const componentFor = (kind, name, by = 'model') => {
    let component = session.components.find((c) => c.kind === kind && c.name === name);
    if (!component) {
      component = { kind, name, path: kind === 'extension' ? extensions.roots?.[name] ?? null : null, by, invocations: 0, events: [] };
      session.components.push(component);
    }
    return component;
  };
  const invoke = (kind, name, { path: file = null, by = 'model', callId = null, activate = true } = {}) => {
    if (!name) return null;
    const component = componentFor(kind, name, by);
    component.invocations++;
    if (file) component.path = file;
    if (callId) calls.set(`component:${callId}`, component);
    if (activate) active = component;
    return component;
  };

  await eachLine(path, (line) => {
    const index = session.entries++;
    if (line.type === 'thinking_level_change' && line.thinkingLevel) session.thinking = line.thinkingLevel;
    if (line.type === 'session') {
      session.id ??= line.id ?? null;
      session.cwd ??= line.cwd ?? null;
      session.parentSession ??= line.parentSession ?? null;
      return;
    }
    if (line.type === 'session_info' && line.name) session.name = line.name;
    if (line.type === 'model_change' && line.provider && line.modelId) {
      const model = `${line.provider}/${line.modelId}`;
      session.model = model;
      if (!session.models.includes(model)) session.models.push(model);
    }
    if (line.type === 'message' && line.message?.role === 'system' && !session.contextText) {
      const sections = line.message.sections ?? {};
      session.contextText = `${sections.rules ?? ''}\n${sections.user_rules ?? ''}`;
      session.catalog.skills = catalogNames(sections.skill_catalog, /<name>([a-z0-9-]+)<\/name>/g);
      session.catalog.workflows = catalogNames(sections.workflow_catalog, /^- ([a-z0-9-]+):/gm);
      return;
    }
    if (index < fromEntry) return;
    if (line.type === 'custom' && line.customType === 'explyt-skill-applied' && line.data?.skill) {
      invoke('skill', line.data.skill, { path: resolveDir(line.data.dir, session.cwd), by: 'user' });
      return;
    }
    if (line.type === 'custom_message' && line.customType === 'user-interrupt') {
      session.interrupts++;
      active?.events.push({ type: 'interrupt', at: session.toolCalls.length });
      return;
    }
    if (line.type !== 'message' || !line.message) return;
    const message = line.message;
    if (line.timestamp) {
      session.start ??= line.timestamp;
      session.end = line.timestamp;
    }

    if (message.role === 'user') {
      const text = cleanUserText(textOf(message.content));
      if (!text) return;
      session.turns.user++;
      session.userMessages.push(text);
      const slash = /^\/([\w:-]+)/.exec(text)?.[1];
      if (slash && extCommand(slash)) invoke('extension', extCommand(slash), { by: 'user' });
      else if (slash && session.catalog.workflows.includes(slash)) invoke('workflow', slash, { by: 'user' });
      else if (slash && session.catalog.skills.includes(slash)) invoke('skill', slash, { by: 'user' });
      // A correction right after an extension's tool is about that tool.
      const target = lastToolExtension ?? active;
      if (session.turns.user > 1 && isCorrection(text)) {
        const correction = { text, component: target?.name ?? null };
        session.corrections.push(correction);
        target?.events.push({ type: 'correction', text, at: session.toolCalls.length });
      }
      lastToolExtension = null;
      // Talk about an extension: its distinctive name (with a - or _), or its name next to the word extension.
      const mentioned = !slash && namedIn(text);
      const distinctive = mentioned && (/[-_]/.test(Object.keys(extensions.stems ?? {}).find((stem) => extensions.stems[stem] === mentioned) ?? '') || /extension|расширени/i.test(text));
      if (distinctive) componentFor('extension', mentioned, 'user').events.push({ type: 'discussed', text: text.slice(0, 400), at: session.toolCalls.length });
    } else if (message.role === 'toolResult') {
      const call = calls.get(message.toolCallId);
      const component = calls.get(`component:${message.toolCallId}`);
      if (component && message.toolName === 'use_skill' && message.details?.skill_dir) component.path = message.details.skill_dir;
      if (!call) return;
      call.done = true;
      if (message.isError) {
        call.error = textOf(message.content) || 'error';
        // A hook that blocked or broke the call, when the message names its extension.
        const hook = !call.extension && namedIn(call.error);
        if (hook) call.hookExtension = componentFor('extension', hook, 'hook');
      } else if (call.discovery) call.output = textOf(message.content).trim().slice(0, 240);
    } else if (message.role === 'assistant') {
      session.turns.assistant++;
      if (message.usage) {
        hasUsage = true;
        usage.input += (message.usage.input ?? 0) + (message.usage.cacheRead ?? 0) + (message.usage.cacheWrite ?? 0);
        usage.output += message.usage.output ?? 0;
        usage.cost += message.usage.cost?.total ?? 0;
      }
      for (const item of message.content ?? []) {
        if (item?.type !== 'toolCall') continue;
        if (item.name === 'use_skill') invoke('skill', item.arguments?.skill_name, { callId: item.id });
        if (item.name === 'run_workflow') invoke('workflow', item.arguments?.name ?? item.arguments?.path, { path: item.arguments?.path ?? null, callId: item.id });
        const owner = extTool(item.name);
        const extension = owner ? invoke('extension', owner, { activate: false }) : null;
        lastToolExtension = extension;
        const call = {
          tool: item.name, target: String(target(item.name, item.arguments)), error: null, extension,
          component: extension ?? active, discovery: SHELL_TOOLS.has(item.name) && DISCOVERY.test(String(item.arguments?.command ?? '').split(/<<-?\s*['"]?\w+/)[0]),
        };
        session.toolCalls.push(call);
        calls.set(item.id, call);
        if (SUBAGENT_TOOLS.has(item.name)) session.subagents++;
        if (item.name === 'use_skill' && call.target && !session.skillsUsed.includes(call.target)) session.skillsUsed.push(call.target);
        const change = edit(item.name, item.arguments);
        if (change) {
          session.edits.push(change);
          const file = resolve(session.cwd ?? '.', String(change.file ?? ''));
          const touched = Object.entries(extensions.roots ?? {}).find(([, root]) => isInside(file, root))?.[0];
          if (touched) componentFor('extension', touched, 'user').events.push({ type: 'edited', target: file, at: session.toolCalls.length });
        }
      }
    }
  });

  session.retries = findRetries(session.toolCalls);
  session.toolCalls.forEach((call, at) => {
    if (call.error) call.component?.events.push({ type: 'error', tool: call.tool, target: call.target, error: call.error, at });
    if (call.error && call.hookExtension) call.hookExtension.events.push({ type: 'hook-error', tool: call.tool, target: call.target, error: call.error, at });
    if (call.discovery && call.output && !call.error) call.component?.events.push({ type: 'discovery', target: call.target, output: call.output, at: at + 0.5 });
  });
  for (const retry of session.retries) retry.component?.events.push({ type: 'retry', tool: retry.tool, failed: retry.failed, fixed: retry.fixed, at: retry.at + 0.6 });
  // Events in the order they happened; a retry sits right after the call that fixed it.
  for (const c of session.components) c.events.sort((a, b) => a.at - b.at);
  for (const call of session.toolCalls) {
    delete call.discovery;
    delete call.extension;
    delete call.hookExtension;
  }

  session.friction = {
    errors: session.toolCalls.filter((c) => c.error).length,
    retries: session.retries.length,
    corrections: session.corrections.length,
    interrupts: session.interrupts,
  };
  session.usage = hasUsage ? usage : null;
  return session;
}

// The executable of a shell command, so `python a --x` and `python a --y` are attempts at the same thing.
const head = (call) => (SHELL_TOOLS.has(call.tool)
  ? String(call.target).trim().replace(/^(cd\s+\S+\s*(&&|;)\s*)+/, '').split(/\s+/)[0]?.toLowerCase()
  : call.tool);

// A failed call followed closely by a successful attempt at the same thing with a changed target: the agent found the fix by trial.
export function findRetries(calls) {
  const retries = [];
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    if (call.error || !call.done) continue;
    const failed = [];
    for (let j = i - 1; j >= 0 && i - j <= RETRY_WINDOW; j--) {
      const before = calls[j];
      if (before.tool !== call.tool || head(before) !== head(call)) continue;
      if (!before.error || before.retried) break;
      failed.unshift(before);
    }
    if (!failed.length || failed.every((f) => f.target === call.target)) continue;
    for (const f of failed) f.retried = true;
    retries.push({ tool: call.tool, failed: failed.map((f) => f.target), fixed: call.target, component: failed[0].component ?? call.component, at: i });
  }
  for (const call of calls) delete call.retried;
  return retries;
}

// The rule files whose text reached the session's system prompt.
export function rulesInContext(contextText, files) {
  if (!contextText) return [];
  return files.filter(({ text }) => {
    const line = String(text ?? '').replace(/^---[\s\S]*?\n---\s*/, '').split('\n').map((l) => l.trim()).find((l) => l.length >= 20);
    return line && contextText.includes(line.slice(0, 120));
  });
}

export const componentKey = (c) => `${c.kind}:${c.name}`;
