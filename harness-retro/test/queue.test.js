import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSession, existsSync, join, readState, run, sandbox } from './helpers.js';

test('scan queues finished sessions and skips child, idle-young and excluded ones', () => {
  const box = sandbox();
  addSession(box, { id: 's1' });
  addSession(box, { id: 's2', minutesAgo: 5 });
  addSession(box, { id: 'child', parent: true });
  addSession(box, { id: 'other', cwd: join(box.root, 'excluded'), slug: '--excluded--' });
  run(box, ['config', 'set', 'excludedProjects', JSON.stringify([join(box.root, 'excluded')])]);
  assert.equal(run(box, ['scan']).stdout, 'queued 1');
  assert.deepEqual(readState(box, 'queue.json').map((s) => s.sessionId), ['s1']);
  assert.equal(run(box, ['scan']).stdout, 'queued 0', 'a second scan adds nothing');
});

test('scan skips the current session and sessions run by the analyzer', () => {
  const box = sandbox();
  const current = addSession(box, { id: 'now' });
  addSession(box, { id: 'analyzer', cwd: join(box.state, 'batches', '1'), slug: '--state--' });
  assert.equal(run(box, ['scan', '--current', current]).stdout, 'queued 0');
});

test('enqueue queues a just-ended session and keeps its model', () => {
  const box = sandbox();
  const file = addSession(box, { id: 's1', minutesAgo: 0 });
  assert.match(run(box, ['enqueue', '--transcript', file, '--model', 'demo/alpha', '--thinking', 'high']).stdout, /queued s1/);
  const [entry] = readState(box, 'queue.json');
  assert.equal(entry.model, 'demo/alpha');
  assert.equal(entry.thinking, 'high');
});

test('enqueue does nothing inside a batch run or when disabled', () => {
  const box = sandbox();
  const file = addSession(box, { id: 's1' });
  assert.equal(run(box, ['enqueue', '--transcript', file], { env: { HARNESS_RETRO_RUN: '1' } }).stdout, 'skipped');
  run(box, ['config', 'set', 'enabled', 'false']);
  assert.equal(run(box, ['enqueue', '--transcript', file]).stdout, 'skipped');
});

test('a batch starts at batch.size sessions of one project, not before', () => {
  const box = sandbox();
  addSession(box, { id: 's1' });
  addSession(box, { id: 's2' });
  assert.equal(run(box, ['tick']).stdout, 'nothing to do');
  addSession(box, { id: 's3' });
  assert.equal(run(box, ['tick']).stdout, 'batch 1 started');
  const batch = JSON.parse(readFileSafe(join(box.state, 'batches', '1', 'batch.json')));
  assert.deepEqual(batch.sessions.map((s) => s.sessionId).sort(), ['s1', 's2', 's3']);
  for (const id of ['s1', 's2', 's3']) assert.ok(existsSync(join(box.state, 'batches', '1', `${id}.md`)));
  assert.ok(existsSync(join(box.state, 'batches', '1', 'inventory.md')));
  assert.ok(existsSync(join(box.state, 'batches', '1', 'past-proposals.md')));
  assert.deepEqual(readState(box, 'queue.json'), []);
  assert.equal(run(box, ['tick']).stdout, 'nothing to do', 'processed sessions are not queued again');
});

test('a smaller batch starts once the oldest session waited maxWaitHours', () => {
  const box = sandbox();
  addSession(box, { id: 's1', minutesAgo: 25 * 60 });
  assert.equal(run(box, ['tick']).stdout, 'batch 1 started');
});

test('run starts a batch now with whatever is queued, including the current session', () => {
  const box = sandbox();
  const current = addSession(box, { id: 'now', minutesAgo: 1 });
  assert.equal(run(box, ['run', '--project', box.project, '--current', current]).stdout, 'batch 1 started');
  assert.match(run(box, ['run', '--project', box.project]).stdout, /nothing new/);
});

test('a session that grew after its batch is reviewed again from where the batch stopped', () => {
  const box = sandbox();
  const file = addSession(box, { id: 's1', minutesAgo: 25 * 60 });
  run(box, ['tick']);
  const processed = readState(box, 'processed.json');
  assert.ok(processed.s1.size > 0);
  // Simulate a finished batch that recorded how far it read.
  writeProcessed(box, { s1: { ...processed.s1, entries: 21 } });
  appendLine(file, { type: 'message', id: 'm9', timestamp: '2026-10-02T10:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'one more thing' }] } }, 25 * 60);
  run(box, ['scan']);
  const [entry] = readState(box, 'queue.json');
  assert.equal(entry.fromEntry, 21);
});

test('triage: a clean session is marked processed with no model call; light and deep stay queued', () => {
  const box = sandbox();
  addSession(box, { id: 'clean', tier: 'none' });
  addSession(box, { id: 'bumpy', tier: 'light' });
  addSession(box, { id: 'skilled' });
  run(box, ['scan']);
  assert.deepEqual(JSON.parse(run(box, ['triage']).stdout), { deep: 1, light: 1, none: 1, self: 0 });
  const queue = readState(box, 'queue.json');
  assert.deepEqual(queue.map((s) => [s.sessionId, s.tier]).sort(), [['bumpy', 'light'], ['skilled', 'deep']]);
  assert.equal(readState(box, 'processed.json').clean.tier, 'none');
  assert.ok(queue.find((s) => s.sessionId === 'skilled').signals.components.includes('skill:finish'));
});

test('triage: lightMode skip drops light sessions too', () => {
  const box = sandbox();
  run(box, ['config', 'set', 'triage.lightMode', 'skip']);
  addSession(box, { id: 'bumpy', tier: 'light' });
  run(box, ['scan']);
  run(box, ['triage']);
  assert.deepEqual(readState(box, 'queue.json'), []);
});

test('light sessions wait for lightBatchSize, then go in one batch across projects', () => {
  const box = sandbox();
  run(box, ['config', 'set', 'triage.lightBatchSize', '3']);
  addSession(box, { id: 'l1', tier: 'light' });
  addSession(box, { id: 'l2', tier: 'light', cwd: join(box.root, 'other'), slug: '--other--' });
  assert.equal(run(box, ['tick']).stdout, 'nothing to do');
  addSession(box, { id: 'l3', tier: 'light' });
  assert.equal(run(box, ['tick']).stdout, 'batch 1 started');
  const batch = JSON.parse(readFileSafe(join(box.state, 'batches', '1', 'batch.json')));
  assert.equal(batch.mode, 'light');
  assert.equal(batch.sessions.length, 3);
  assert.match(readFileSafe(join(box.state, 'batches', '1', 'l1.md')), /## Friction/);
});

test('a deep batch writes the component table', () => {
  const box = sandbox();
  for (const id of ['s1', 's2', 's3']) addSession(box, { id });
  run(box, ['tick']);
  const table = JSON.parse(readFileSafe(join(box.state, 'batches', '1', 'components.json')));
  assert.deepEqual(Object.keys(table).sort(), ['skill:analyze-logs', 'skill:finish']);
  assert.equal(table['skill:finish'].sessions.length, 3);
  assert.ok(table['skill:finish'].signatures.length >= 1);
});

import { appendFileSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
function readFileSafe(path) { return readFileSync(path, 'utf8'); }
function writeProcessed(box, data) { writeFileSync(join(box.state, 'processed.json'), JSON.stringify(data)); }
function appendLine(file, entry, minutesAgo) {
  appendFileSync(file, JSON.stringify(entry) + '\n');
  const time = new Date(Date.now() - minutesAgo * 60_000);
  utimesSync(file, time, time);
}
