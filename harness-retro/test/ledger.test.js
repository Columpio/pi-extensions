import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSession, existsSync, join, readFileSync, readState, run, sandbox, writeFile } from './helpers.js';

const SKILL = '---\nname: weekly-report\ndescription: Build the weekly telemetry report\n---\n\n1. Run `python scripts/report.py --period week`.\n';

function newSkill(box, { scope = 'project', text = SKILL, env = {} } = {}) {
  const projectArgs = scope === 'project' ? ['--project', box.project] : [];
  const id = run(box, ['propose', '--kind', 'skill', '--scope', scope, ...projectArgs, '--title', 'Add a weekly report skill', '--summary', 'One command instead of trial and error'], { env }).stdout;
  const base = scope === 'project' ? box.project : box.home;
  const target = join(base, '.explyt', 'skills', 'weekly-report', 'SKILL.md');
  const from = writeFile(join(box.root, 'work', id, 'SKILL.md'), text);
  const staged = run(box, ['stage', id, '--target', target, '--from', from]);
  const details = writeFile(join(box.root, 'work', id, 'details.md'), '**Why:** faster.\n');
  return { id, target, staged, details };
}

const ledger = (box) => readState(box, 'ledger.json')?.proposals ?? [];

test('auto autonomy applies a proposal at finish and keeps a backup for undo', () => {
  const box = sandbox();
  const { id, target, staged, details } = newSkill(box);
  assert.equal(staged.code, 0, staged.stderr);
  assert.equal(id, 'P1');
  assert.ok(!existsSync(target), 'nothing is written before finish');
  assert.equal(run(box, ['finish', id, '--details', details]).stdout, 'P1 applied');
  assert.equal(readFileSync(target, 'utf8'), SKILL);
  assert.equal(run(box, ['undo', id]).stdout, 'P1 reverted');
  assert.ok(!existsSync(target), 'undo removes a file the proposal created');
});

test('undo restores the previous content of an edited file', () => {
  const box = sandbox();
  const agents = writeFile(join(box.project, 'AGENTS.md'), '# Rules\n- old\n');
  const id = run(box, ['propose', '--kind', 'agents-md', '--scope', 'project', '--project', box.project, '--title', 'Name the report flag']).stdout;
  run(box, ['stage', id, '--target', agents, '--from', writeFile(join(box.root, 'w', 'AGENTS.md'), '# Rules\n- old\n- new\n')]);
  run(box, ['finish', id, '--details', writeFile(join(box.root, 'w', 'd.md'), 'x')]);
  assert.match(readFileSync(agents, 'utf8'), /- new/);
  run(box, ['undo', id]);
  assert.equal(readFileSync(agents, 'utf8'), '# Rules\n- old\n');
});

test('ask autonomy queues the proposal; accept applies it, reject never writes', () => {
  const box = sandbox();
  run(box, ['config', 'set', 'autonomy.skill', 'ask']);
  const a = newSkill(box);
  assert.equal(run(box, ['finish', a.id, '--details', a.details]).stdout, 'P1 open');
  assert.ok(!existsSync(a.target));
  assert.equal(run(box, ['accept', a.id]).stdout, 'P1 accepted');
  assert.ok(existsSync(a.target));

  const box2 = sandbox();
  run(box2, ['config', 'set', 'autonomy.skill', 'ask']);
  const b = newSkill(box2);
  run(box2, ['finish', b.id, '--details', b.details]);
  assert.equal(run(box2, ['reject', b.id]).stdout, 'P1 rejected');
  assert.ok(!existsSync(b.target));
});

test('stage refuses wrong places, .pi folders and bad skill frontmatter', () => {
  const box = sandbox();
  const id = run(box, ['propose', '--kind', 'skill', '--scope', 'project', '--project', box.project, '--title', 't']).stdout;
  const from = writeFile(join(box.root, 'w', 'SKILL.md'), SKILL);
  assert.notEqual(run(box, ['stage', id, '--target', join(box.project, 'src', 'SKILL.md'), '--from', from]).code, 0);
  assert.notEqual(run(box, ['stage', id, '--target', join(box.home, '.explyt', 'skills', 'x', 'SKILL.md'), '--from', from]).code, 0, 'project scope cannot write global');
  assert.notEqual(run(box, ['stage', id, '--target', join(box.project, '.pi', 'skills', 'x', 'SKILL.md'), '--from', from]).code, 0);
  const bad = writeFile(join(box.root, 'w', 'bad.md'), '---\nname: Bad Name\ndescription: x\n---\n');
  assert.match(run(box, ['stage', id, '--target', join(box.project, '.explyt', 'skills', 'x', 'SKILL.md'), '--from', bad]).stderr, /name must match/);
});

test('global agents-md goes to ~/.explyt/rules, never to a home AGENTS.md', () => {
  const box = sandbox();
  const id = run(box, ['propose', '--kind', 'agents-md', '--scope', 'global', '--title', 't']).stdout;
  const from = writeFile(join(box.root, 'w', 'r.md'), 'Answer in Russian.\n');
  assert.notEqual(run(box, ['stage', id, '--target', join(box.home, 'AGENTS.md'), '--from', from]).code, 0);
  assert.equal(run(box, ['stage', id, '--target', join(box.home, '.explyt', 'rules', 'language.md'), '--from', from]).code, 0);
});

test('an MCP server that needs a key is added switched off, then switched on by done', () => {
  const box = sandbox();
  const id = run(box, ['propose', '--kind', 'mcp', '--scope', 'global', '--title', 'Add the Linear MCP server']).stdout;
  const literal = writeFile(join(box.root, 'w', 'bad.json'), JSON.stringify({ url: 'https://mcp.linear.app/sse', headers: { Authorization: 'Bearer lin_api_1234567890abcdef' } }));
  assert.match(run(box, ['stage', id, '--mcp-server', 'linear', '--from', literal]).stderr, /secret/);
  const entry = writeFile(join(box.root, 'w', 'ok.json'), JSON.stringify({ url: 'https://mcp.linear.app/sse', headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' } }));
  assert.equal(run(box, ['stage', id, '--mcp-server', 'linear', '--from', entry]).code, 0);
  const action = writeFile(join(box.root, 'w', 'action.md'), '1. Create a key.\n2. setx LINEAR_API_KEY <key>\n');
  assert.equal(run(box, ['finish', id, '--details', writeFile(join(box.root, 'w', 'd.md'), 'x'), '--action', action]).stdout, 'P1 needs-action');
  const mcp = () => JSON.parse(readFileSync(join(box.home, '.explyt', 'mcp.json'), 'utf8')).mcpServers.linear;
  assert.equal(mcp().disabled, true);
  assert.equal(run(box, ['done', id]).stdout, 'P1 accepted');
  assert.equal(mcp().disabled, undefined);
  run(box, ['undo', id]);
  assert.equal(JSON.parse(readFileSync(join(box.home, '.explyt', 'mcp.json'), 'utf8')).mcpServers.linear, undefined);
});

test('an existing mcp.json keeps its other servers', () => {
  const box = sandbox();
  writeFile(join(box.home, '.explyt', 'mcp.json'), JSON.stringify({ mcpServers: { github: { url: 'https://x', disabled: true } } }));
  const id = run(box, ['propose', '--kind', 'mcp', '--scope', 'global', '--title', 't']).stdout;
  run(box, ['stage', id, '--mcp-server', 'fetch', '--from', writeFile(join(box.root, 'w', 'e.json'), JSON.stringify({ command: 'uvx', args: ['mcp-server-fetch'] }))]);
  assert.equal(run(box, ['finish', id, '--details', writeFile(join(box.root, 'w', 'd.md'), 'x')]).stdout, 'P1 applied');
  const servers = JSON.parse(readFileSync(join(box.home, '.explyt', 'mcp.json'), 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(servers).sort(), ['fetch', 'github']);
});

test('apply refuses a target that changed after staging', () => {
  const box = sandbox();
  run(box, ['config', 'set', 'autonomy.skill', 'ask']);
  const a = newSkill(box);
  run(box, ['finish', a.id, '--details', a.details]);
  writeFile(a.target, 'someone else wrote this');
  assert.match(run(box, ['accept', a.id]).stderr, /changed after/);
  assert.equal(run(box, ['accept', a.id, '--force']).code, 0);
});

test('a draft cannot be accepted and needs details to finish', () => {
  const box = sandbox();
  const a = newSkill(box);
  assert.notEqual(run(box, ['accept', a.id]).code, 0);
  assert.match(run(box, ['finish', a.id]).stderr, /--details/);
  assert.equal(ledger(box)[0].status, 'draft');
});

test('a fix tied to a component is checked in later batches: the same error coming back marks it recurred', () => {
  const box = sandbox();
  for (const id of ['a1', 'a2', 'a3']) addSession(box, { id });
  run(box, ['tick']);
  const id = run(box, ['propose', '--batch', '1', '--kind', 'skill', '--scope', 'project', '--project', box.project, '--component', 'skill:finish', '--title', 'Use PowerShell commands in finish']).stdout;
  assert.equal(id, 'P1');
  assert.ok(ledger(box)[0].signatures.length >= 1, 'the component errors are recorded');
  const target = join(box.project, '.explyt', 'skills', 'finish', 'SKILL.md');
  run(box, ['stage', id, '--target', target, '--from', writeFile(join(box.root, 'w', 'SKILL.md'), SKILL.replace('weekly-report', 'finish'))]);
  assert.equal(run(box, ['finish', id, '--details', writeFile(join(box.root, 'w', 'd.md'), 'x')]).stdout, 'P1 applied');

  for (const s of ['b1', 'b2', 'b3']) addSession(box, { id: s, fresh: true });
  assert.equal(run(box, ['tick']).stdout, 'batch 2 started');
  assert.equal(ledger(box)[0].effect, 'recurred');
  assert.match(readFileSync(join(box.state, 'batches', '2', 'b1.md'), 'utf8'), /earlier fix P1 .*THE SAME ERROR CAME BACK/);
  assert.equal(run(box, ['ineffective', 'P1', '--note', 'still bash']).stdout, 'P1 ineffective');
  assert.match(run(box, ['stats']).stdout, /fixed components: 0/);
  assert.match(run(box, ['ledger']).stdout, /fixes skill:finish \(ineffective\)/);
});

test('propose refuses a component the batch did not use and non-rule kinds in a light batch', () => {
  const box = sandbox();
  for (const id of ['a1', 'a2', 'a3']) addSession(box, { id });
  run(box, ['tick']);
  assert.match(run(box, ['propose', '--batch', '1', '--kind', 'skill', '--scope', 'global', '--component', 'skill:nope', '--title', 't']).stderr, /was not used/);

  const light = sandbox();
  run(light, ['config', 'set', 'triage.lightBatchSize', '1']);
  addSession(light, { id: 'l1', tier: 'light' });
  run(light, ['tick']);
  assert.match(run(light, ['propose', '--batch', '1', '--kind', 'skill', '--scope', 'global', '--title', 't']).stderr, /light batch/);
  assert.equal(run(light, ['propose', '--batch', '1', '--kind', 'agents-md', '--scope', 'global', '--title', 't']).code, 0);
});

test('an existing skill under .agents/skills can be edited, a new one there cannot be created', () => {
  const box = sandbox();
  const existing = writeFile(join(box.home, '.agents', 'skills', 'orca-cli', 'SKILL.md'), SKILL.replace('weekly-report', 'orca-cli'));
  const id = run(box, ['propose', '--kind', 'skill', '--scope', 'global', '--title', 't']).stdout;
  const from = writeFile(join(box.root, 'w', 'SKILL.md'), SKILL.replace('weekly-report', 'orca-cli'));
  assert.equal(run(box, ['stage', id, '--target', existing, '--from', from]).code, 0);
  assert.notEqual(run(box, ['stage', id, '--target', join(box.home, '.agents', 'skills', 'new-one', 'SKILL.md'), '--from', from]).code, 0);
});

test('status shows the indicator in every state', () => {
  const box = sandbox();
  assert.equal(run(box, ['status']).stdout, 'retro ✓');
  const a = newSkill(box);
  run(box, ['finish', a.id, '--details', a.details]);
  assert.equal(run(box, ['status']).stdout, 'retro 1 new');
  run(box, ['config', 'set', 'enabled', 'false']);
  assert.equal(run(box, ['status']).stdout, 'retro off');
});
