import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addSession, FIXTURE, readState, ROOT, run, sandbox, tempDir, writeFile } from './helpers.js';
import { checkSelfChange, protectedBlocks } from '../lib/self-guard.js';

// Gate tests that run the whole suite again would recurse when they run inside a gate.
const nested = process.env.HARNESS_RETRO_NESTED === '1';

function copyOfExtension() {
  const dir = join(tempDir('harness-retro-ext-'), 'harness-retro');
  cpSync(ROOT, dir, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src.slice(ROOT.length)) });
  return dir;
}

function selfBox() {
  const box = sandbox();
  box.ext = copyOfExtension();
  box.env.HARNESS_RETRO_EXT_ROOT = box.ext;
  return box;
}

const edit = (root, rel, fn) => {
  const file = join(root, ...rel.split('/'));
  writeFileSync(file, fn(readFileSync(file, 'utf8')));
};

test('the guard refuses a change that removes or edits a protected block', async () => {
  const current = copyOfExtension();
  const next = copyOfExtension();
  assert.ok(protectedBlocks(readFileSync(join(current, 'skills/run/SKILL.md'), 'utf8')).has('run-rules'));
  edit(next, 'skills/run/SKILL.md', (t) => t.replace(/- Never write anything under `\.pi\/`[^\n]*\n/, ''));
  const problems = await checkSelfChange({ currentRoot: current, nextRoot: next, changed: ['skills/run/SKILL.md'] });
  assert.match(problems.join('\n'), /protected block "run-rules"/);
});

test('the guard allows an edit outside the protected blocks', async () => {
  const current = copyOfExtension();
  const next = copyOfExtension();
  edit(next, 'skills/run/reference.md', (t) => `${t}\n- One more hint.\n`);
  assert.deepEqual(await checkSelfChange({ currentRoot: current, nextRoot: next, changed: ['skills/run/reference.md'] }), []);
});

test('the guard refuses protected files, paths outside the allowlist and higher cost limits', async () => {
  const current = copyOfExtension();
  const next = copyOfExtension();
  edit(next, 'lib/config.js', (t) => t.replace('maxRunMinutes: 60', 'maxRunMinutes: 600'));
  const problems = (await checkSelfChange({ currentRoot: current, nextRoot: next, changed: ['lib/self-guard.js', 'package.json', 'node_modules/x.js', 'lib/config.js'] })).join('\n');
  assert.match(problems, /lib\/self-guard\.js is protected/);
  assert.match(problems, /package\.json is protected/);
  assert.match(problems, /node_modules\/x\.js is outside/);
  assert.match(problems, /batch\.maxRunMinutes may not move from 60 to 600/);
});

function fakeAnalyzerRun(box, n, { ok = true, proposals = 0 } = {}) {
  const dir = join(box.state, 'batches', String(n));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'batch.json'), JSON.stringify({ batch: n, mode: 'deep', sessions: [{}] }));
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ batch: n, ok, exitCode: ok ? 0 : 1, signal: null, minutes: 1, proposals }));
  writeFileSync(join(dir, 'run.log'), 'Batch: something broke\n');
  const runs = join(box.state, 'runs', String(n));
  mkdirSync(runs, { recursive: true });
  cpSync(FIXTURE, join(runs, 'run.jsonl'));
}

test('signals: analyzer failures, tool errors, empty batches and ledger outcomes, each recorded once', () => {
  const box = selfBox();
  fakeAnalyzerRun(box, 1, { ok: false });
  fakeAnalyzerRun(box, 2, { ok: true, proposals: 0 });
  const out = run(box, ['self', 'collect']);
  assert.equal(out.code, 0, out.stderr);
  const types = (readState(box, 'self/signals.json').signals).map((s) => s.type);
  assert.ok(types.includes('batch-failed'));
  assert.ok(types.includes('empty-batch'));
  assert.equal(types.filter((t) => t === 'run-error').length, 4, 'two tool errors in each of two runs');
  assert.ok(!types.includes('expensive'), 'a cheap run is not a cost signal');
  assert.equal(run(box, ['self', 'collect']).stdout, 'collected 0 new signal(s)');
});

test('a diff that finds differences or a grep with no match is not a run error', () => {
  const box = selfBox();
  fakeAnalyzerRun(box, 1);
  const call = (id, command, text) => [
    JSON.stringify({ type: 'message', id: `a${id}`, timestamp: '2026-10-01T10:01:00.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id, name: 'bash', arguments: { command } }] } }),
    JSON.stringify({ type: 'message', id: `r${id}`, timestamp: '2026-10-01T10:01:01.000Z', message: { role: 'toolResult', toolCallId: id, toolName: 'bash', content: [{ type: 'text', text }], isError: true } }),
  ].join('\n') + '\n';
  appendFileSync(join(box.state, 'runs', '1', 'run.jsonl'),
    call('d1', 'cd x && sha256sum a.js; diff a.js b.js', '3a4\n> x\n\n\nCommand exited with code 1')
    + call('d2', 'grep -n foo lib/a.js', '\n\nCommand exited with code 1')
    + call('d3', 'diff a.js b.js; npm test', 'not ok 1\n\nCommand exited with code 1'));
  assert.equal(run(box, ['self', 'collect']).code, 0);
  const errors = readState(box, 'self/signals.json').signals.filter((s) => s.type === 'run-error');
  assert.equal(errors.length, 3, 'the two fixture errors and the failed npm test');
  assert.ok(errors.some((s) => /npm test/.test(s.text)));
});

test('an extension the user disabled is not a load failure; a skipped one is', () => {
  const box = selfBox();
  const check = (status, reason) => writeFile(join(box.state, 'ext', 'check.json'), JSON.stringify({ fingerprint: status, results: { 'harness-retro': { status, reason } } }));
  check('disabled', '(settings: extensions.disabled)');
  run(box, ['self', 'collect']);
  assert.ok(!(readState(box, 'self/signals.json')?.signals ?? []).some((s) => s.type === 'load-failed'));
  check('skipped', 'Failed to load extension: boom');
  run(box, ['self', 'collect']);
  assert.ok(readState(box, 'self/signals.json').signals.some((s) => s.type === 'load-failed' && /boom/.test(s.text)));
});

test('feedback: a reason on reject is stored and becomes an urgent signal; /retro feedback too', () => {
  const box = selfBox();
  run(box, ['config', 'set', 'autonomy.skill', 'ask']);
  const id = run(box, ['propose', '--kind', 'skill', '--scope', 'global', '--title', 'Add x']).stdout;
  run(box, ['stage', id, '--target', join(box.home, '.explyt', 'skills', 'x', 'SKILL.md'), '--from', writeFile(join(box.root, 'w', 'S.md'), '---\nname: x\ndescription: x\n---\n')]);
  run(box, ['finish', id, '--details', writeFile(join(box.root, 'w', 'd.md'), 'x')]);
  assert.equal(run(box, ['reject', id, '--reason', 'too generic']).stdout, 'P1 rejected');
  assert.equal(readState(box, 'ledger.json').proposals[0].feedback, 'too generic');
  run(box, ['feedback', 'it', 'proposes', 'too', 'much']);
  run(box, ['self', 'collect']);
  const signals = readState(box, 'self/signals.json').signals;
  assert.ok(signals.some((s) => s.type === 'feedback' && /too generic/.test(s.text)));
  assert.ok(signals.some((s) => s.type === 'feedback' && /proposes too much/.test(s.text)));
  assert.match(run(box, ['self', 'status']).stdout, /"why": "feedback"/);
});

test('a session about retro goes to the self pass, not to a normal batch', () => {
  const box = selfBox();
  const file = addSession(box, { id: 'meta', tier: 'none' });
  appendFileSync(file, JSON.stringify({ type: 'message', id: 'u9', timestamp: '2026-10-01T11:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'the /retro menu shows the wrong count' }] } }) + '\n');
  const old = new Date(Date.now() - 120 * 60_000);
  utimesSync(file, old, old);
  run(box, ['scan']);
  assert.deepEqual(JSON.parse(run(box, ['triage']).stdout), { deep: 0, light: 0, none: 0, self: 1 });
  assert.deepEqual(readState(box, 'queue.json'), []);
  assert.match(readState(box, 'self/signals.json').signals[0].text, /wrong count/);
});

test('a self pass is due on enough signals, writes its batch, and handles them; then waits a day', () => {
  const box = selfBox();
  fakeAnalyzerRun(box, 1, { ok: false });
  const started = run(box, ['self', 'run']);
  assert.match(started.stdout, /self batch \d+ started/, started.stderr);
  const n = /batch (\d+)/.exec(started.stdout)[1];
  const dir = join(box.state, 'batches', n);
  for (const f of ['signals.md', 'self-changes.md', 'extension.md', 'command.json']) assert.ok(existsSync(join(dir, f)), f);
  assert.ok(existsSync(join(dir, 'snapshot', 'AGENTS.md')));
  assert.match(readFileSync(join(dir, 'command.json'), 'utf8'), /skills\\\\self|skills\/self/);
  assert.match(run(box, ['self', 'status']).stdout, /ran within minIntervalHours|no unhandled/);
});

function proposeSelfChange(box, change) {
  fakeAnalyzerRun(box, 1, { ok: false });
  run(box, ['self', 'collect']);
  const out = run(box, ['self', 'propose', '--title', 'Clarify the run skill', '--signals', 'S1']);
  assert.equal(out.code, 0, out.stderr);
  const [id, workLine] = out.stdout.split('\n');
  const work = workLine.replace('work copy: ', '');
  change(work);
  return { id, work, details: writeFile(join(box.root, 'w', 'd.md'), '**Why:** x') };
}

test('a prompt change passes the gates, applies with a backup, logs, and undo restores it', () => {
  const box = selfBox();
  const before = readFileSync(join(box.ext, 'skills', 'run', 'reference.md'), 'utf8');
  const { id, details } = proposeSelfChange(box, (work) => edit(work, 'skills/run/reference.md', (t) => `${t}\n- Quote every path.\n`));
  const out = run(box, ['self', 'finish', id, '--details', details]);
  assert.equal(out.stdout, `${id} applied`, out.stderr);
  assert.match(readFileSync(join(box.ext, 'skills', 'run', 'reference.md'), 'utf8'), /Quote every path/);
  assert.ok(!existsSync(`${box.ext}.bak`), 'a prompt change needs no whole-folder backup');
  assert.match(run(box, ['self', 'log']).stdout, new RegExp(`${id} applied: Clarify the run skill`));
  assert.match(run(box, ['ledger']).stdout, /self .*Clarify the run skill/);
  assert.equal(run(box, ['undo', id, '--reason', 'made it worse']).stdout, `${id} reverted`);
  assert.equal(readFileSync(join(box.ext, 'skills', 'run', 'reference.md'), 'utf8'), before);
  assert.equal(readState(box, 'ledger.json').proposals[0].feedback, 'made it worse');
});

test('a change that removes a safety block is refused and recorded as a signal', () => {
  const box = selfBox();
  const before = readFileSync(join(box.ext, 'lib', 'changes.js'), 'utf8');
  const { id, details } = proposeSelfChange(box, (work) => edit(work, 'lib/changes.js', (t) => t.replace(/\/\/ SAFETY:BEGIN no-pi[\s\S]*?\/\/ SAFETY:END no-pi/, '')));
  const out = run(box, ['self', 'finish', id, '--details', details]);
  assert.notEqual(out.code, 0);
  assert.match(out.stderr, /protected block "no-pi"/);
  assert.equal(readFileSync(join(box.ext, 'lib', 'changes.js'), 'utf8'), before);
  assert.ok(readState(box, 'self/signals.json').signals.some((s) => s.type === 'gate-refused'));
  assert.equal(readState(box, 'ledger.json').proposals[0].status, 'rejected');
});

test('a code change without a test is refused', () => {
  const box = selfBox();
  const { id, details } = proposeSelfChange(box, (work) => edit(work, 'lib/status.js', (t) => t.replace("'retro ✓'", "'retro ok'")));
  assert.match(run(box, ['self', 'finish', id, '--details', details]).stderr, /without a test change/);
});

test('a code change whose tests fail is not applied', { skip: nested }, () => {
  const box = selfBox();
  const before = readFileSync(join(box.ext, 'lib', 'status.js'), 'utf8');
  const { id, details } = proposeSelfChange(box, (work) => {
    edit(work, 'lib/status.js', (t) => t.replace("'retro ✓'", "'retro ok'"));
    writeFileSync(join(work, 'test', 'zz-broken.test.js'), "import { test } from 'node:test';\ntest('fails', () => { throw new Error('no'); });\n");
  });
  const out = run(box, ['self', 'finish', id, '--details', details]);
  assert.match(out.stderr, /tests failed/);
  assert.equal(readFileSync(join(box.ext, 'lib', 'status.js'), 'utf8'), before);
});

test('a passing code change backs up the whole folder, applies, and undo restores the code', { skip: nested }, () => {
  const box = selfBox();
  const before = readFileSync(join(box.ext, 'lib', 'status.js'), 'utf8');
  const { id, details } = proposeSelfChange(box, (work) => {
    edit(work, 'lib/status.js', (t) => t.replace("if (s.failures) return 'retro ✗ last run failed';", "if (s.failures) return `retro ✗ ${s.failures} failed run(s)`;"));
    writeFileSync(join(work, 'test', 'zz-status.test.js'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { statusText } from '../lib/status.js';\ntest('failed runs are counted', () => assert.equal(statusText({ enabled: true, failures: 2 }), 'retro ✗ 2 failed run(s)'));\n");
  });
  const out = run(box, ['self', 'finish', id, '--details', details]);
  assert.equal(out.stdout, `${id} applied (restart needed)`, out.stderr);
  assert.ok(existsSync(join(`${box.ext}.bak`, 'lib', 'status.js')), 'harness-retro.bak holds the previous version');
  assert.equal(readFileSync(join(`${box.ext}.bak`, 'lib', 'status.js'), 'utf8'), before);
  assert.ok(readdirSync(join(box.ext, 'test')).includes('zz-status.test.js'));
  const gate = readState(box, 'ledger.json').proposals[0].gate;
  assert.match(gate.tests, /^passed/);
  assert.match(gate.load, /^passed/);
  run(box, ['undo', id]);
  assert.equal(readFileSync(join(box.ext, 'lib', 'status.js'), 'utf8'), before);
  assert.ok(!existsSync(join(box.ext, 'test', 'zz-status.test.js')));
});

test('the status bar shows a running self pass', async () => {
  const { statusText } = await import('../lib/status.js');
  assert.equal(statusText({ enabled: true, running: { mode: 'self' } }), 'retro ⟳ self');
  assert.equal(statusText({ enabled: true, running: { mode: 'deep' } }), 'retro ⟳ analyzing');
});
