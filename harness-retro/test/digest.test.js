import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIXTURE } from './helpers.js';
import { cleanUserText, findRetries, isCorrection, readSession, rulesInContext } from '../lib/transcript.js';
import { digestOf, errorSignature, metricsOf } from '../lib/digest.js';

test('readSession reads user turns, tool calls, errors, edits and usage', async () => {
  const s = await readSession(FIXTURE);
  assert.equal(s.id, 'fixture-1');
  assert.equal(s.model, 'demo/alpha');
  assert.equal(s.thinking, 'medium');
  assert.equal(s.name, 'Weekly report');
  assert.equal(s.turns.user, 2);
  assert.deepEqual(s.toolCalls.map((c) => c.tool), ['read', 'use_skill', 'bash', 'bash', 'bash', 'edit', 'fork', 'bash']);
  assert.equal(s.toolCalls[2].error, 'unknown flag --week');
  assert.equal(s.subagents, 1);
  assert.deepEqual(s.edits, [{ file: 'scripts/report.py', added: 2, removed: 1 }]);
  assert.deepEqual(s.friction, { errors: 2, retries: 1, corrections: 1, interrupts: 0 });
});

test('components: use_skill with its resolved folder, a user-invoked skill, and the catalogs', async () => {
  const s = await readSession(FIXTURE);
  assert.deepEqual(s.catalog.workflows, ['persona-review']);
  assert.deepEqual(s.components.map((c) => [c.kind, c.name, c.by]), [['skill', 'analyze-logs', 'model'], ['skill', 'finish', 'user']]);
  assert.equal(s.components[0].path, '/work/demo/.explyt/skills/analyze-logs');
  assert.match(s.components[1].path.replace(/\\/g, '/'), /work\/demo\/\.explyt\/skills\/finish$/);
});

test('friction is attributed to the component invoked most recently before it', async () => {
  const s = await readSession(FIXTURE);
  const [telemetry, finish] = s.components;
  const types = (c) => c.events.map((e) => e.type);
  assert.deepEqual(types(telemetry), ['error', 'discovery', 'retry', 'correction'], 'events keep their order');
  const retry = telemetry.events.find((e) => e.type === 'retry');
  assert.deepEqual(retry.failed, ['python scripts/report.py --week']);
  assert.equal(retry.fixed, 'python scripts/report.py --period week');
  assert.match(telemetry.events.find((e) => e.type === 'discovery').output, /jdk-21/);
  assert.deepEqual(types(finish), ['error']);
});

test('findRetries ignores a failure that the next attempt repeats unchanged or that another command follows', () => {
  const call = (target, error = null) => ({ tool: 'bash', target, error, done: true });
  assert.equal(findRetries([call('npm test', 'x'), call('npm test')]).length, 0);
  assert.equal(findRetries([call('npm test', 'x'), call('git status')]).length, 0);
  assert.equal(findRetries([call('npm tst', 'x'), call('npm test')]).length, 1);
});

test('corrections: Russian and English phrasings, not ordinary requests', () => {
  assert.ok(isCorrection('Я тебе сказал сделать глобальный скилл'));
  assert.ok(isCorrection('No, the flag is --period week'));
  assert.ok(isCorrection('опять ты запускаешь bash'));
  assert.ok(!isCorrection('добавь в скилл ещё одну опцию'));
});

test('rulesInContext finds the rule files whose text the session saw', async () => {
  const s = await readSession(FIXTURE);
  const files = [
    { file: 'global.md', text: 'The terminal is PowerShell on Windows 11: no bash pipes.\nMore.' },
    { file: 'other.md', text: 'Use tabs for indentation in every file here.' },
  ];
  assert.deepEqual(rulesInContext(s.contextText, files).map((f) => f.file), ['global.md']);
});

test('errorSignature ignores paths and numbers', () => {
  const a = errorSignature({ tool: 'bash', target: 'Get-ChildItem C:\\a', error: '/usr/bin/bash: line 1: Get-ChildItem: command not found' });
  const b = errorSignature({ tool: 'bash', target: 'Get-ChildItem D:\\b', error: '/usr/bin/bash: line 7: Get-ChildItem: command not found' });
  assert.equal(a, b);
});

test('user messages drop system reminders and the delegation checkpoint', async () => {
  const s = await readSession(FIXTURE);
  assert.equal(s.userMessages[0], 'Run the weekly telemetry report and always answer in Russian');
  assert.equal(cleanUserText('<system-reminder>x</system-reminder>'), '');
});

test('fromEntry skips messages a past batch reviewed', async () => {
  const s = await readSession(FIXTURE, { fromEntry: 17 });
  assert.deepEqual(s.userMessages, ['No, the flag is --period week. Remember that next time.']);
  assert.equal(s.model, 'demo/alpha', 'header data is still read');
});

test('the deep digest has a section per component and never assistant prose or system text', async () => {
  const parsed = await readSession(FIXTURE);
  const s = { sessionId: 'fixture-1', cwd: '/work/demo', transcript: FIXTURE, tier: 'deep' };
  const text = digestOf(s, parsed, metricsOf(1, s, parsed), { rules: ['global.md'], components: { 'skill:finish': { editable: 'editable', earlier: [{ id: 'P3', title: 'Use PowerShell', status: 'applied', at: '2026-09-30', recurred: true, matched: ['bash:get-childitem:x'] }] } } }).join('\n');
  assert.match(text, /### skill analyze-logs/);
  assert.match(text, /retry: bash failed with `python scripts\/report\.py --week`, worked with `python scripts\/report\.py --period week`/);
  assert.match(text, /discovery: `where java`/);
  assert.match(text, /user correction: "No, the flag is --period week/);
  assert.match(text, /earlier fix P3 .*THE SAME ERROR CAME BACK/);
  assert.match(text, /rules in context: global\.md/);
  for (const marker of ['PROSE_MARKER', 'SYSTEM_PROMPT_MARKER', 'REMINDER_MARKER', 'CHECKPOINT_MARKER']) {
    assert.doesNotMatch(text, new RegExp(marker));
  }
});

test('the light digest keeps only the task and the friction', async () => {
  const parsed = await readSession(FIXTURE);
  parsed.components = [];
  for (const c of parsed.toolCalls) c.component = null;
  for (const r of parsed.retries) r.component = null;
  for (const c of parsed.corrections) c.component = null;
  const s = { sessionId: 'fixture-1', cwd: '/work/demo', transcript: FIXTURE, tier: 'light' };
  const text = digestOf(s, parsed, metricsOf(1, s, parsed)).join('\n');
  assert.match(text, /## Friction/);
  assert.match(text, /unknown flag --week/);
  assert.doesNotMatch(text, /## Tool calls/);
});

test('a missing transcript gives a short digest', () => {
  const s = { sessionId: 'gone', cwd: '/x', transcript: '/nope.jsonl' };
  assert.match(digestOf(s, null, metricsOf(1, s, null)).join('\n'), /Transcript missing/);
});
