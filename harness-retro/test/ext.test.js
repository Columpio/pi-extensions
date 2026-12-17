import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readState, run, sandbox, writeFile } from './helpers.js';
import { parseCheck } from '../lib/extensions.js';
import { readSession } from '../lib/transcript.js';

const TOOL_EXT = `export default function (pi) {
  pi.registerTool({ name: "orca_status", label: "Orca", description: "Show Orca status", parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } });
  pi.registerCommand("orca", { description: "Orca", handler: async () => {} });
}
`;

const GUARD_EXT = `export default function (pi) {
  pi.registerCommand("guard", { handler: async () => {} });
  pi.on("tool_call", async (event, ctx) => {
    if (String(event.input?.command ?? "").includes("rm -rf") && !(await ctx.ui.confirm("Run rm -rf?", "really"))) {
      return { block: true, reason: "guard: rm -rf needs approval" };
    }
  });
}
`;

function extBox() {
  const box = sandbox();
  box.exts = join(box.home, '.explyt', 'extensions');
  mkdirSync(box.exts, { recursive: true });
  return box;
}

const listed = (box) => Object.fromEntries(run(box, ['ext', 'list']).stdout.split('\n').map((l) => [l.split(/[: ]/)[0], l]));

test('inventory: files, folders, package.json entries; .off/.bak, disabled and foreign ones are skipped', () => {
  const box = extBox();
  writeFile(join(box.exts, 'tool.ts'), TOOL_EXT);
  writeFile(join(box.exts, 'folder', 'index.ts'), TOOL_EXT);
  writeFile(join(box.exts, 'manifest', 'package.json'), JSON.stringify({ pi: { extensions: ['./src/main.ts'] } }));
  writeFile(join(box.exts, 'manifest', 'src', 'main.ts'), TOOL_EXT);
  writeFile(join(box.exts, 'old.ts.off'), TOOL_EXT);
  writeFile(join(box.exts, 'tool.ts.bak'), TOOL_EXT);
  writeFile(join(box.exts, 'empty', 'README.md'), 'x');
  writeFile(join(box.exts, 'off.ts'), TOOL_EXT);
  writeFile(join(box.home, '.explyt', 'settings.json'), JSON.stringify({ extensions: { disabled: ['off.ts'] } }));
  writeFile(join(box.exts, 'cloned', 'index.ts'), TOOL_EXT);
  mkdirSync(join(box.exts, 'cloned', '.git'));
  writeFile(join(box.exts, 'published', 'index.ts'), TOOL_EXT);
  writeFile(join(box.exts, 'published', 'package.json'), JSON.stringify({ name: 'p', author: 'Someone Else <x@example.com>' }));
  const rows = listed(box);
  assert.match(rows['tool.ts'], /improved by retro/);
  assert.match(rows.folder, /improved by retro/);
  assert.match(rows.manifest, /improved by retro/);
  assert.match(rows['old.ts.off'], /not loaded: ends in \.off or \.bak/);
  assert.match(rows['tool.ts.bak'], /not loaded/);
  assert.match(rows.empty, /not loaded: no index/);
  assert.match(rows['off.ts'], /not loaded: listed in extensions.disabled/);
  assert.match(rows.cloned, /not improved: not user-made: a git checkout/);
  assert.match(rows.published, /not improved: not user-made: package.json author/);
  assert.match(rows['harness-retro'], /improved by retro/);
  run(box, ['config', 'set', 'extensions.exclude', '["tool.ts"]']);
  assert.match(listed(box)['tool.ts'], /not improved: listed in extensions.exclude/);
  run(box, ['config', 'set', 'extensions.improve', '["folder","cloned"]']);
  const only = listed(box);
  assert.match(only.manifest, /not improved: not listed/);
  assert.match(only.cloned, /improved by retro/, 'listing a foreign extension opts it in');
});

test('parseCheck reads loads, skipped and last-restart lines', () => {
  const parsed = parseCheck([
    'dirext loads: tools=my_tool,other flags=- commands=hello handlers=session_start',
    'broken.ts skipped: Failed to load extension: boom',
    'off.ts disabled (settings: extensions.disabled)',
    'last restart: C:\\Users\\x\\.explyt\\extensions\\dirext: Cannot find module',
    'reserved: tools=bash flags=x',
  ].join('\n'));
  assert.deepEqual(parsed.dirext.tools, ['my_tool', 'other']);
  assert.deepEqual(parsed.dirext.commands, ['hello']);
  assert.equal(parsed.dirext.lastRestart, 'Cannot find module');
  assert.equal(parsed['broken.ts'].status, 'skipped');
  assert.equal(parsed['off.ts'].status, 'disabled');
});

test('a tool call, its error and the correction after it are attributed to the extension that registers the tool', async () => {
  const box = extBox();
  const file = writeFile(join(box.root, 's.jsonl'), [
    { type: 'session', id: 's', cwd: box.project },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'show orca status' }] } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'orca_status', arguments: {} }] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 't1', toolName: 'orca_status', content: [{ type: 'text', text: 'ENOENT C:/x' }], isError: true } },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'no, it must read the Windows path' }] } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 't2', name: 'bash', arguments: { command: 'rm -rf x' } }] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 't2', toolName: 'bash', content: [{ type: 'text', text: 'blocked by orca-bridge: rm -rf needs approval' }], isError: true } },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '/orca' }] } },
  ].map((l) => JSON.stringify(l)).join('\n'));
  const extensions = { tools: { orca_status: 'orca.ts' }, commands: { orca: 'orca.ts' }, roots: { 'orca.ts': join(box.exts, 'orca.ts'), 'orca-bridge.ts': join(box.exts, 'orca-bridge.ts') }, stems: { orca: 'orca.ts', 'orca-bridge': 'orca-bridge.ts' } };
  const s = await readSession(file, { extensions });
  const orca = s.components.find((c) => c.name === 'orca.ts');
  assert.equal(orca.kind, 'extension');
  assert.deepEqual(orca.events.map((e) => e.type), ['error', 'correction']);
  assert.equal(orca.invocations, 2, 'the tool call and the /orca command');
  const bridge = s.components.find((c) => c.name === 'orca-bridge.ts');
  assert.deepEqual(bridge.events.map((e) => e.type), ['hook-error'], 'a hook only on explicit evidence');
  assert.equal(s.toolCalls[1].component, null, 'the bash call itself belongs to no component');
});

function proposeChange(box, name, change, args = []) {
  const out = run(box, ['ext', 'propose', '--extension', name, '--title', `Fix ${name}`, ...args]);
  assert.equal(out.code, 0, out.stderr);
  const [id, workLine] = out.stdout.split('\n');
  const work = workLine.replace('work copy: ', '');
  change(work);
  return { id, work, details: writeFile(join(box.root, 'w', `${id}.md`), '**Why:** x') };
}

const editFile = (path, fn) => writeFileSync(path, fn(readFileSync(path, 'utf8')));

test('a single-file extension: the change applies with foo.ts.bak and undo restores it', () => {
  const box = extBox();
  const file = writeFile(join(box.exts, 'tool.ts'), TOOL_EXT);
  const { id, details } = proposeChange(box, 'tool.ts', (work) => editFile(work, (t) => t.replace('Show Orca status', 'Show the status of the Orca terminal app')));
  const out = run(box, ['ext', 'finish', id, '--details', details]);
  assert.equal(out.stdout, `${id} applied (restart needed)`, out.stderr);
  assert.match(readFileSync(file, 'utf8'), /Orca terminal app/);
  assert.equal(readFileSync(`${file}.bak`, 'utf8'), TOOL_EXT, 'the .bak holds the version before');
  assert.match(readState(box, 'ledger.json').proposals[0].gate.load, /^passed/);
  assert.match(run(box, ['ext', 'log', 'tool.ts']).stdout, /applied: Fix tool\.ts/);
  assert.match(run(box, ['ledger']).stdout, /extension tool\.ts/);
  assert.equal(run(box, ['undo', id]).stdout, `${id} reverted`);
  assert.equal(readFileSync(file, 'utf8'), TOOL_EXT);
});

test('a folder extension: the change applies with <dir>.bak and undo restores it', () => {
  const box = extBox();
  const index = writeFile(join(box.exts, 'folder', 'index.ts'), TOOL_EXT);
  const { id, details } = proposeChange(box, 'folder', (work) => editFile(join(work, 'index.ts'), (t) => t.replace('"ok"', '"all good"')));
  assert.equal(run(box, ['ext', 'finish', id, '--details', details]).stdout, `${id} applied (restart needed)`);
  assert.ok(existsSync(join(box.exts, 'folder.bak', 'index.ts')));
  assert.match(readFileSync(index, 'utf8'), /all good/);
  run(box, ['undo', id]);
  assert.equal(readFileSync(index, 'utf8'), TOOL_EXT);
});

test('gates: an extra file next to a single file, a lockfile, and a dropped tool are refused', () => {
  const box = extBox();
  writeFile(join(box.exts, 'tool.ts'), TOOL_EXT);
  const a = proposeChange(box, 'tool.ts', (work) => writeFileSync(join(work, '..', 'evil.ts'), 'x'));
  assert.match(run(box, ['ext', 'finish', a.id, '--details', a.details]).stderr, /may hold only tool\.ts/);

  writeFile(join(box.exts, 'folder', 'index.ts'), TOOL_EXT);
  const b = proposeChange(box, 'folder', (work) => writeFileSync(join(work, 'package-lock.json'), '{}'));
  assert.match(run(box, ['ext', 'finish', b.id, '--details', b.details]).stderr, /lockfiles are never changed/);

  const c = proposeChange(box, 'folder', (work) => editFile(join(work, 'index.ts'), (t) => t.replace(/pi\.registerCommand[^\n]*\n/, '')));
  assert.match(run(box, ['ext', 'finish', c.id, '--details', c.details]).stderr, /drops command:orca/);
  const d = proposeChange(box, 'folder', (work) => editFile(join(work, 'index.ts'), (t) => t.replace(/pi\.registerCommand[^\n]*\n/, '')));
  assert.equal(run(box, ['ext', 'finish', d.id, '--details', d.details, '--removes', 'command:orca']).stdout, `${d.id} applied (restart needed)`);
  assert.ok(readState(box, 'self/signals.json').signals.some((s) => s.type === 'gate-refused'));
});

test('gates: a change that stops the extension from loading is not applied', () => {
  const box = extBox();
  const file = writeFile(join(box.exts, 'tool.ts'), TOOL_EXT);
  const { id, details } = proposeChange(box, 'tool.ts', (work) => editFile(work, (t) => t.replace('export default function (pi) {', 'export default function (pi) { throw new Error("broken");')));
  const out = run(box, ['ext', 'finish', id, '--details', details]);
  assert.match(out.stderr, /does not load .*broken/);
  assert.equal(readFileSync(file, 'utf8'), TOOL_EXT);
  assert.equal(readState(box, 'ledger.json').proposals[0].status, 'rejected');
});

test('gates: removing a confirmation or a block waits for the user even in auto', () => {
  const box = extBox();
  const file = writeFile(join(box.exts, 'guard.ts'), GUARD_EXT);
  const { id, details } = proposeChange(box, 'guard.ts', (work) => editFile(work, (t) => t.replace(/ && !\(await ctx\.ui\.confirm\([^)]*\)\)/, '')));
  assert.equal(run(box, ['ext', 'finish', id, '--details', details]).stdout, `${id} open (restart needed)`);
  assert.equal(readFileSync(file, 'utf8'), GUARD_EXT, 'nothing applied');
  assert.match(readState(box, 'ledger.json').proposals[0].gate.forceAsk[0], /confirmation check/);
  assert.equal(run(box, ['accept', id]).stdout, `${id} accepted`);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /confirm/);
});

test('gates: a SAFETY block in a user extension may not be removed', () => {
  const box = extBox();
  writeFile(join(box.exts, 'safe.ts'), `export default function (pi) {\n  // SAFETY:BEGIN keep\n  pi.registerCommand("safe", { handler: async () => {} });\n  // SAFETY:END keep\n}\n`);
  const { id, details } = proposeChange(box, 'safe.ts', (work) => editFile(work, (t) => t.replace(/\/\/ SAFETY:BEGIN keep\n/, '')));
  assert.match(run(box, ['ext', 'finish', id, '--details', details]).stderr, /protected block "keep"/);
});

test('gates: a dependency change goes to the user as needs-action', () => {
  const box = extBox();
  writeFile(join(box.exts, 'folder', 'index.ts'), TOOL_EXT);
  writeFile(join(box.exts, 'folder', 'package.json'), JSON.stringify({ name: 'folder', dependencies: {} }, null, 2));
  const { id, details } = proposeChange(box, 'folder', (work) => editFile(join(work, 'package.json'), () => JSON.stringify({ name: 'folder', dependencies: { chalk: '^5.0.0' } }, null, 2)));
  assert.equal(run(box, ['ext', 'finish', id, '--details', details]).stdout, `${id} needs-action (restart needed)`);
  const p = readState(box, 'ledger.json').proposals[0];
  assert.match(p.action, /npm install/);
  assert.doesNotMatch(readFileSync(join(box.exts, 'folder', 'package.json'), 'utf8'), /chalk/);
});

test('gates: a tested extension needs a test change with a code change, and its tests run', () => {
  const box = extBox();
  writeFile(join(box.exts, 'tested', 'index.ts'), TOOL_EXT);
  writeFile(join(box.exts, 'tested', 'package.json'), JSON.stringify({ name: 'tested', scripts: { test: 'node --test "test/*.test.js"' } }));
  writeFile(join(box.exts, 'tested', 'test', 'a.test.js'), "import { test } from 'node:test';\ntest('ok', () => {});\n");
  const a = proposeChange(box, 'tested', (work) => editFile(join(work, 'index.ts'), (t) => t.replace('"ok"', '"fine"')));
  assert.match(run(box, ['ext', 'finish', a.id, '--details', a.details]).stderr, /without a test change/);
  const b = proposeChange(box, 'tested', (work) => {
    editFile(join(work, 'index.ts'), (t) => t.replace('"ok"', '"fine"'));
    writeFileSync(join(work, 'test', 'b.test.js'), "import { test } from 'node:test';\ntest('fails', () => { throw new Error('no'); });\n");
  });
  assert.match(run(box, ['ext', 'finish', b.id, '--details', b.details]).stderr, /tests failed/);
});

test('after apply, a background check that sees the extension fail undoes the change and records a signal', () => {
  const box = extBox();
  const file = writeFile(join(box.exts, 'tool.ts'), TOOL_EXT);
  const { id, details } = proposeChange(box, 'tool.ts', (work) => editFile(work, (t) => t.replace('"ok"', '"fine"')));
  run(box, ['ext', 'finish', id, '--details', details]);
  assert.equal(readState(box, 'ledger.json').proposals[0].verify, 'pending');
  // The extension breaks at the next start, for a reason the gate could not see.
  writeFileSync(file, 'export default function () { throw new Error("needs a newer engine"); }\n');
  const verified = JSON.parse(run(box, ['ext', 'verify']).stdout);
  assert.deepEqual(verified.reverted, [id]);
  const p = readState(box, 'ledger.json').proposals[0];
  assert.equal(p.status, 'reverted');
  assert.equal(p.autoReverted, true);
  assert.equal(readFileSync(file, 'utf8'), TOOL_EXT);
  assert.ok(readState(box, 'self/signals.json').signals.some((s) => s.type === 'auto-reverted' && s.component === 'extension:tool.ts'));
});

test('a change that loads keeps its place after the background check', () => {
  const box = extBox();
  writeFile(join(box.exts, 'tool.ts'), TOOL_EXT);
  const { id, details } = proposeChange(box, 'tool.ts', (work) => editFile(work, (t) => t.replace('"ok"', '"fine"')));
  run(box, ['ext', 'finish', id, '--details', details]);
  assert.deepEqual(JSON.parse(run(box, ['ext', 'verify']).stdout).reverted, []);
  assert.equal(readState(box, 'ledger.json').proposals[0].verify, 'passed');
});

// Stands in for `explyt extensions check`: an extension listed in extensions.disabled is reported as disabled, not loaded.
const FAKE_CHECK = `const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const home = process.env.USERPROFILE || process.env.HOME;
let disabled = [];
try { disabled = JSON.parse(readFileSync(join(home, '.explyt', 'settings.json'), 'utf8')).extensions.disabled; } catch {}
for (const name of readdirSync(join(home, '.explyt', 'extensions'))) {
  console.log(disabled.includes(name) ? name + ' disabled: (settings: extensions.disabled)' : name + ' loads: tools=orca_status flags=- commands=orca handlers=-');
}
`;

test('a change to an extension the user then disabled is checked alone, not undone', () => {
  const box = extBox();
  box.env.HARNESS_RETRO_CHECK = 'check';
  box.env.AGENT_CLI_ENTRY = writeFile(join(box.root, 'fake-explyt.cjs'), FAKE_CHECK);
  writeFile(join(box.exts, 'tool.ts'), TOOL_EXT);
  const { id, details } = proposeChange(box, 'tool.ts', (work) => editFile(work, (t) => t.replace('"ok"', '"fine"')));
  assert.equal(run(box, ['ext', 'finish', id, '--details', details]).code, 0);
  writeFile(join(box.home, '.explyt', 'settings.json'), JSON.stringify({ extensions: { disabled: ['tool.ts'] } }));
  assert.deepEqual(JSON.parse(run(box, ['ext', 'verify']).stdout).reverted, []);
  const p = readState(box, 'ledger.json').proposals[0];
  assert.equal(p.verify, 'passed');
  assert.match(readFileSync(join(box.exts, 'tool.ts'), 'utf8'), /"fine"/);
});

test('an extension the user excluded cannot be changed', () => {
  const box = extBox();
  writeFile(join(box.exts, 'tool.ts'), TOOL_EXT);
  run(box, ['config', 'set', 'extensions.exclude', '["tool.ts"]']);
  assert.match(run(box, ['ext', 'propose', '--extension', 'tool.ts', '--title', 't']).stderr, /not improved by retro/);
});

test('a ledger from before the extension kind reads self changes as changes to extension harness-retro', () => {
  const box = extBox();
  mkdirSync(box.state, { recursive: true });
  writeFileSync(join(box.state, 'ledger.json'), JSON.stringify({ nextId: 2, batchCount: 1, proposals: [{ id: 'P1', kind: 'self', status: 'open', title: 'Old self change', scope: 'global', signalIds: ['S1'] }] }));
  assert.match(run(box, ['ledger']).stdout, /P1 {2}open {2}self {2}Old self change/);
  writeFileSync(join(box.state, 'self-signals-check'), '');
  assert.match(run(box, ['self', 'status']).stdout, /"component": "extension:harness-retro"/);
});
