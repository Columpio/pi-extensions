import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, sandbox, readState } from './helpers.js';

test('defaults: everything auto, batch of 3, 24 h max wait, current model', () => {
  const box = sandbox();
  const config = JSON.parse(run(box, ['config', 'list', '--json']).stdout);
  assert.deepEqual(config.autonomy, { skill: 'auto', 'agents-md': 'auto', workflow: 'auto', mcp: 'auto', extension: 'auto' });
  assert.equal(config.batch.size, 3);
  assert.equal(config.batch.maxWaitHours, 24);
  assert.equal(config.runner.model, 'current');
  assert.equal(config.runner.thinking, 'current');
  assert.equal(config.enabled, true);
});

test('set stores only the changed key and parses its type', () => {
  const box = sandbox();
  assert.equal(run(box, ['config', 'set', 'batch.size', '5']).code, 0);
  assert.equal(run(box, ['config', 'set', 'autonomy.mcp', 'ask']).code, 0);
  assert.deepEqual(readState(box, 'config.json'), { batch: { size: 5 }, autonomy: { mcp: 'ask' } });
  assert.equal(run(box, ['config', 'get', 'batch.size']).stdout, '5');
  assert.equal(run(box, ['config', 'get', 'batch.maxWaitHours']).stdout, '24');
});

test('set refuses unknown keys, sections, wrong types and bad choices', () => {
  const box = sandbox();
  assert.notEqual(run(box, ['config', 'set', 'nope', '1']).code, 0);
  assert.notEqual(run(box, ['config', 'set', 'batch', '{}']).code, 0);
  assert.notEqual(run(box, ['config', 'set', 'batch.size', 'many']).code, 0);
  assert.notEqual(run(box, ['config', 'set', 'batch.size', '0']).code, 0);
  assert.notEqual(run(box, ['config', 'set', 'autonomy.skill', 'sometimes']).code, 0);
  assert.notEqual(run(box, ['config', 'set', 'runner.model', 'gpt']).code, 0);
  assert.equal(run(box, ['config', 'set', 'runner.model', 'anthropic/claude-sonnet-4-6']).code, 0);
  assert.equal(run(box, ['config', 'set', 'excludedProjects', '["C:/x"]']).code, 0);
});
