import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sandbox } from './helpers.js';

async function load(box) {
  Object.assign(process.env, box.env);
  delete process.env.AGENT_CLI_ENTRY;
  return import(`../lib/runner.js?${Math.random()}`);
}

test('buildCommand runs explyt headless with the run skill, bypass mode and its own session dir', async () => {
  const box = sandbox();
  const { buildCommand } = await load(box);
  const { DEFAULTS } = await import('../lib/config.js');
  const config = { ...DEFAULTS, runner: { model: 'current', thinking: 'current', command: 'C:/agent/cli/index.js' } };
  const sessions = [{ endedAt: '2026-10-01T10:00:00Z', model: 'demo/alpha', thinking: 'medium' }];
  const cmd = buildCommand(config, 7, 'C:/state/batches/7', sessions);
  assert.equal(cmd.args[0], 'C:/agent/cli/index.js');
  const flag = (name) => cmd.args[cmd.args.indexOf(name) + 1];
  assert.match(flag('-p'), /batch 7/);
  assert.equal(flag('--model'), 'demo/alpha');
  assert.equal(flag('--thinking'), 'medium');
  assert.match(flag('--skill'), /skills[\\/]run$/);
  assert.equal(flag('--permission-mode'), 'bypassPermissions');
  assert.equal(flag('--session-dir'), join(box.state, 'runs', '7'));
  assert.equal(cmd.env.HARNESS_RETRO_RUN, '1');
  assert.equal(cmd.cwd, 'C:/state/batches/7');
});

test('resolveModel: settings win over the session, the newest session wins over older ones', async () => {
  const box = sandbox();
  const { resolveModel } = await load(box);
  const sessions = [
    { endedAt: '2026-10-01T10:00:00Z', model: 'a/old', thinking: 'low' },
    { endedAt: '2026-10-02T10:00:00Z', sessionModel: 'b/new', sessionThinking: 'high' },
  ];
  assert.deepEqual(resolveModel({ runner: { model: 'current', thinking: 'current' } }, sessions), { model: 'a/old', thinking: 'low' });
  assert.deepEqual(resolveModel({ runner: { model: 'current', thinking: 'current' } }, [sessions[1]]), { model: 'b/new', thinking: 'high' });
  assert.deepEqual(resolveModel({ runner: { model: 'x/fixed', thinking: 'max' } }, sessions), { model: 'x/fixed', thinking: 'max' });
});

test('resolveModel: a session model the last batch failed on gives way to the agent default', async () => {
  const box = sandbox();
  const agent = join(box.root, 'agent');
  const { writeFile } = await import('./helpers.js');
  writeFile(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'demo', defaultModel: 'alpha' }));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  try {
    const { resolveModel, buildCommand } = await load(box);
    const current = { runner: { model: 'current', thinking: 'current' } };
    const sessions = [{ endedAt: '2026-10-01T10:00:00Z', model: 'backup/alpha', thinking: 'medium' }];
    assert.equal(resolveModel(current, sessions).model, 'backup/alpha');
    assert.equal(resolveModel(current, sessions, { failedModel: 'backup/alpha' }).model, 'demo/alpha');
    assert.equal(resolveModel(current, sessions, { failedModel: 'other/model' }).model, 'backup/alpha');
    assert.equal(resolveModel({ runner: { model: 'x/fixed', thinking: 'current' } }, sessions, { failedModel: 'x/fixed' }).model, 'x/fixed');

    writeFile(join(box.state, 'status.json'), JSON.stringify({ failures: 2, lastBatch: { ok: false, model: 'backup/alpha' } }));
    const { DEFAULTS } = await import('../lib/config.js');
    const cmd = buildCommand({ ...DEFAULTS, runner: { ...current.runner, command: 'C:/agent/cli/index.js' } }, 8, 'C:/state/batches/8', sessions);
    assert.equal(cmd.args[cmd.args.indexOf('--model') + 1], 'demo/alpha');
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});

test('cleanEnv drops what ties a batch to the session that started it, so --permission-mode applies', async () => {
  const box = sandbox();
  const { cleanEnv } = await load(box);
  const saved = { ...process.env };
  Object.assign(process.env, { EXPLYT_SUBAGENT_KIND: 'fork', EXPLYT_SUBAGENT_ID: 'sa-1', EXPLYT_PERMISSION_MODE: 'default', EXPLYT_PERMISSION_GRANTS: '[]', PI_SESSION_FILE: 'x', PI_SESSION_ID: 'y', PI_MODEL: 'm', EXPLYT_NODE: 'node.exe' });
  try {
    const env = cleanEnv({ HARNESS_RETRO_RUN: '1' });
    for (const key of ['EXPLYT_SUBAGENT_KIND', 'EXPLYT_SUBAGENT_ID', 'EXPLYT_PERMISSION_MODE', 'EXPLYT_PERMISSION_GRANTS', 'PI_SESSION_FILE', 'PI_SESSION_ID', 'PI_MODEL']) assert.equal(env[key], undefined, key);
    assert.equal(env.EXPLYT_NODE, 'node.exe');
    assert.equal(env.HARNESS_RETRO_RUN, '1');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('findCli prefers AGENT_CLI_ENTRY, then the managed installation', async () => {
  const box = sandbox();
  const { findCli } = await load(box);
  const { DEFAULTS } = await import('../lib/config.js');
  process.env.AGENT_CLI_ENTRY = process.argv[1];
  assert.deepEqual(findCli(DEFAULTS).args, [process.argv[1]]);
  delete process.env.AGENT_CLI_ENTRY;
  assert.ok(findCli(DEFAULTS).file);
});
