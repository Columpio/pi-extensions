import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, sandbox } from './helpers.js';
import { DEFAULTS, getKey } from '../lib/config.js';
import { defaultKeys, describe, INTERNAL, SCHEMA, SECTIONS, settingsText } from '../lib/settings-schema.js';
import { applyRow, fallbackOption, openSettings, settingsRows } from '../lib/settings-ui.js';

test('the schema describes every config key, once, with the default the code uses', () => {
  const keys = SCHEMA.map((s) => s.key);
  assert.deepEqual([...new Set(keys)].length, keys.length, 'no key twice');
  assert.deepEqual([...defaultKeys()].filter((k) => !INTERNAL.includes(k)).sort(), [...keys].sort());
  for (const entry of SCHEMA) {
    assert.deepEqual(entry.default, getKey(DEFAULTS, entry.key), `${entry.key} default`);
    assert.ok(SECTIONS.some((s) => s.id === entry.section), `${entry.key} section`);
    assert.ok(entry.label.length <= 32, `${entry.key} label fits the column`);
    assert.ok(entry.description.length >= 30 && entry.description.length <= 260, `${entry.key} description length`);
    assert.match(describe(entry), /Default: /);
  }
});

test('sections come in the agreed order and every section has rows', () => {
  assert.deepEqual(SECTIONS.map((s) => s.title), ['General', 'When analysis runs', 'What it may change without asking', 'Self-improvement and extensions', 'Notes']);
  const rows = settingsRows({ cwd: 'C:/p', sessionModel: 'demo/alpha', models: [], extensions: [] }, DEFAULTS);
  const headers = rows.filter((r) => r.header).map((r) => r.label);
  assert.deepEqual(headers, SECTIONS.map((s) => s.title));
  const autonomy = rows.filter((r) => r.key?.startsWith('autonomy.') || r.key === 'self.autonomy').map((r) => r.key);
  assert.deepEqual(autonomy, ['autonomy.skill', 'autonomy.agents-md', 'autonomy.workflow', 'autonomy.mcp', 'autonomy.extension', 'self.autonomy']);
});

test('rows: on/off cycles, numbers and text are inputs, choices and the model are pickers with the session model first', () => {
  const context = { cwd: 'C:/p', sessionModel: 'demo/alpha', models: [{ provider: 'a', id: 'zeta' }, { provider: 'demo', id: 'alpha' }], extensions: [] };
  const rows = settingsRows(context, DEFAULTS);
  const row = (key) => rows.find((r) => r.key === key);
  assert.deepEqual(row('enabled').cycle, ['on', 'off']);
  assert.deepEqual(row('autonomy.mcp').cycle, ['auto', 'ask']);
  assert.equal(row('batch.size').input.initial, '3');
  assert.equal(row('batch.size').value, '3 sessions');
  assert.ok(row('runner.thinking').pick.options.some((o) => o.value === 'xhigh' && o.description));
  const models = row('runner.model').pick.options;
  assert.deepEqual(models.slice(0, 2).map((o) => o.value), ['current', 'demo/alpha']);
  assert.match(models[0].label, /^✓ current/, 'the active value is marked');
  assert.equal(row('runner.model').value, 'current (now demo/alpha)');
  assert.ok(row('notes').editor);
});

test('extension and project rows toggle through the same checks as the CLI', () => {
  const box = sandbox();
  Object.assign(process.env, box.env);
  const ext = { name: 'tool.ts', root: 'C:/x/tool.ts', single: true, loads: true, improve: true, why: null };
  const context = { cwd: box.project, sessionModel: null, models: [], extensions: [ext] };
  const rows = settingsRows(context, DEFAULTS);
  const extRow = rows.find((r) => r.id === 'ext:tool.ts');
  assert.match(extRow.description, /single file/);
  assert.equal(applyRow(extRow, 'skipped', context, DEFAULTS), null);
  assert.equal(run(box, ['config', 'get', 'extensions.exclude']).stdout, '["tool.ts"]');
  const here = rows.find((r) => r.id === 'project:here');
  assert.equal(applyRow(here, 'never analysed', context, DEFAULTS), null);
  assert.match(run(box, ['config', 'get', 'excludedProjects']).stdout, /project/);
  const size = rows.find((r) => r.key === 'batch.size');
  assert.match(applyRow(size, 'many', context), /must be a number/);
  assert.match(applyRow(size, '0', context), /greater than 0/);
  assert.equal(applyRow(size, '5', context), null);
  assert.equal(run(box, ['config', 'get', 'batch.size']).stdout, '5');
});

test('the fallback puts value and description in each option; the text list covers every key', () => {
  const rows = settingsRows({ cwd: 'C:/p', sessionModel: null, models: [], extensions: [] }, DEFAULTS);
  const option = fallbackOption(rows.find((r) => r.key === 'batch.size'));
  assert.equal(option, 'Batch size: 3 sessions — How many finished sessions of one project start an analysis.');
  assert.equal(fallbackOption(rows[0]), '── General ──');
  const text = settingsText(DEFAULTS);
  for (const entry of SCHEMA) assert.ok(text.includes(`[${entry.key}]`), entry.key);
  const box = sandbox();
  assert.match(run(box, ['config', 'list']).stdout, /Batch size: 3 sessions {3}\[batch\.size\]\n {2}How many finished sessions/);
  assert.equal(JSON.parse(run(box, ['config', 'list', '--json']).stdout).batch.size, 3);
});

import { haveEngine, renderScreen } from './engine-ui.js';

test('without a terminal UI, Settings is a select whose options carry the value and what it does', async () => {
  const box = sandbox();
  Object.assign(process.env, box.env);
  const asked = [];
  const answers = [
    (options) => options.find((o) => o.startsWith('Batch size:')),
    () => '4',
    (options) => options.find((o) => o.startsWith('MCP servers:')),
    (options) => options.find((o) => o.includes('ask')),
    () => 'Done',
  ];
  const ctx = {
    mode: 'rpc', cwd: box.project,
    ui: {
      select: async (title, options) => { asked.push({ title, options }); return answers.shift()(options); },
      input: async (title) => { asked.push({ title }); return answers.shift()(); },
      notify: (message) => asked.push({ notify: message }),
    },
  };
  await openSettings(ctx, { listExtensions: () => [], loadUi: () => { throw new Error('no custom UI here'); } });
  assert.ok(asked[0].options.includes('Batch size: 3 sessions — How many finished sessions of one project start an analysis.'));
  assert.ok(asked[0].options.includes('── When analysis runs ──'));
  assert.match(asked[1].title, /^Batch size — How many finished sessions/);
  assert.match(asked[3].options.join('\n'), /✓ auto/);
  assert.equal(run(box, ['config', 'get', 'batch.size']).stdout, '4');
  assert.equal(run(box, ['config', 'get', 'autonomy.mcp']).stdout, 'ask');
  assert.ok(!asked.some((a) => a.notify), 'no errors');
});

test('the settings screen renders with the engine SettingsList: sections, values, a grey description, the key hint', { skip: !haveEngine && 'the agent is not installed here' }, async () => {
  const { lines, theme, tui } = await renderScreen(90);
  for (const line of lines) assert.ok(tui.visibleWidth(line) <= 90, `fits: ${line}`);
  const plain = lines.map((l) => tui.stripTerminalSequences(l));
  assert.ok(plain.some((l) => l.includes('Harness retro · settings')));
  assert.ok(plain.some((l) => /^→ Background analysis\s+on$/.test(l.trim()) || /→ Background analysis\s+on/.test(l)), 'the cursor starts on the first setting, not on a header');
  assert.ok(plain.some((l) => l.includes('General')));
  const description = lines.find((l) => tui.stripTerminalSequences(l).includes('Reviews your finished sessions'));
  assert.ok(description, 'the selected setting shows its description');
  assert.ok(description.includes(theme.fg('dim', 'x').split('x')[0]), 'the description uses the dim colour');
  assert.ok(plain.some((l) => l.includes('Type to search · Enter/Space to change · Esc to cancel')));
});

test('the cursor skips section rows, Enter cycles on/off and opens pickers and inputs', { skip: !haveEngine && 'the agent is not installed here' }, async () => {
  const box = sandbox();
  Object.assign(process.env, box.env);
  const DOWN = '\x1b[B';
  const UP = '\x1b[A';
  // Up from the first setting wraps past the Notes header to the notes row.
  let { lines, tui } = await renderScreen(90, [UP]);
  assert.ok(lines.some((l) => /→ Notes for the analyzer/.test(tui.stripTerminalSequences(l))));
  ({ lines } = await renderScreen(90, [DOWN, '\r']));
  const plain = lines.map((l) => tui.stripTerminalSequences(l));
  assert.ok(plain.some((l) => l.includes('Analysis model')), 'the model picker opened');
  assert.ok(plain.some((l) => l.includes('✓ current')), 'the active value is marked');
  assert.ok(plain.some((l) => l.includes('alpha [demo]')));
  assert.ok(plain.some((l) => l.includes('Type to filter · Enter to select · Esc to go back')));
  // Space on "Background analysis" turns it off and saves it.
  await renderScreen(90, [' ']);
  assert.equal(run(box, ['config', 'get', 'enabled']).stdout, 'false');
});
