#!/usr/bin/env node
// harness-retro CLI: the extension, the batch agent and the user all go through these commands.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { getKey, loadConfig, setKey } from './lib/config.js';
import { settingsText } from './lib/settings-schema.js';
import { fixedComponents, formatProposal, listProposals, loadLedger, markIneffective } from './lib/ledger.js';
import { details, done, finish, propose, stage, stageDir } from './lib/changes.js';
import { acceptAny, addFeedback, collectSignals, finishExtension, listSignals, proposeExtension, rejectAny, selfChangelog, selfStatus, startPass, undoAny, verifyApplied } from './lib/self.js';
import { listExtensions, refreshCheck, SELF, SELF_COMPONENT } from './lib/extensions.js';
import { enqueueFile, scan, triage } from './lib/queue.js';
import { startBatch, supervise, tick } from './lib/runner.js';
import { summary, statusText } from './lib/status.js';
import { stateDir } from './lib/paths.js';

const USAGE = `usage: harness-retro <command>
  status [--json]
  config list [--json] | get <key> | set <key> <value>   list shows every setting with what it does
  enqueue --transcript <file> [--model <provider/id>] [--thinking <level>]   (then starts a batch if one is due)
  scan [--current <file>]
  tick [--current <file>]                 queue finished sessions, start a batch if one is due
  run [--project <dir>] [--current <file>] start a batch now, including the current session
  triage                                  sort queued sessions into deep / light / none, locally
  propose --kind skill|agents-md|workflow|mcp --scope global|project [--project <dir>] --title <t> [--summary <s>]
          [--component skill:<name>|workflow:<name>] [--revises <id>]
  ineffective <id> [--note <text>]        an earlier fix did not stop its error
  stage <id> --target <path> --from <file>          (skill, agents-md, workflow; once per file)
  stage <id> --mcp-server <name> --from <entry.json> (mcp)
  finish <id> --details <file> [--action <file>]
  ledger [--status <s>[,<s>...]]
  show <id>
  accept <id> [--force] | reject <id> [--force] [--reason <text>] | undo <id> [--force] [--reason <text>] | done <id>
  stats
  feedback <text> [--about <id>] [--extension <name>]   tell retro what it (or an extension) did wrong
  ext list                                the user's extensions: what each registers, whether retro improves it
  ext check [--force]                     run the load check now and cache what each extension registers
  ext verify                              check that applied extension changes still load; undo the ones that broke
  ext status <name> | signals [<name>] [--all] | run <name> | log <name>
  ext propose --extension <name> --title <t> [--summary <s>] [--signals S1,S2] [--revises <id>]   prints the id and the work copy
  ext finish <id> --details <file> [--removes tool:x,command:y]   gates (scope, safety, tests, load check), then apply or queue
  self status | signals [--all] | collect | run | log             the same for extension harness-retro
  self propose --title <t> --signals S1,S2 [--summary <s>] [--revises <id>]
  self finish <id> --details <file>`;

const STRING_FLAGS = ['transcript', 'current', 'model', 'thinking', 'project', 'kind', 'scope', 'title', 'summary', 'target', 'from',
  'mcp-server', 'details', 'action', 'status', 'batch', 'component', 'revises', 'note', 'reason', 'about', 'signals', 'extension', 'removes'];
const options = Object.fromEntries(STRING_FLAGS.map((flag) => [flag, { type: 'string' }]));
options.json = { type: 'boolean' };
options.force = { type: 'boolean' };
options.all = { type: 'boolean' };

const batchOf = (flags) => (flags.batch ? Number(flags.batch) : process.env.HARNESS_RETRO_BATCH ? Number(process.env.HARNESS_RETRO_BATCH) : undefined);

// `self …` is `ext …` for the extension harness-retro.
async function ext([action, sub], flags, { self = false } = {}) {
  const name = self ? SELF : sub;
  const component = name ? `extension:${name}` : null;
  const label = self ? 'self' : `extension ${name}`;
  switch (action) {
    case 'list': return listExtensions().forEach((e) => console.log(`${e.name}${e.single ? ' (file)' : ''}: ${e.loads ? (e.improve ? 'improved by retro' : `not improved: ${e.why}`) : `not loaded: ${e.skip}`}`));
    case 'check': {
      const r = refreshCheck({ force: flags.force });
      return console.log(`${r.method}${r.fresh ? '' : ' (cached)'}\n${Object.entries(r.results).map(([n, x]) => `${n} ${x.status}${x.status === 'loads' ? `: tools=${x.tools.join(',') || '-'} commands=${x.commands.join(',') || '-'}` : `: ${x.reason}`}`).join('\n')}`);
    }
    case 'verify': return console.log(JSON.stringify(verifyApplied({ force: flags.force }), (k, v) => (k === 'results' ? undefined : v), 2));
    case 'status': return console.log(JSON.stringify(selfStatus(component ?? undefined), null, 2));
    case 'signals': return console.log(listSignals({ all: flags.all, component: self ? SELF_COMPONENT : component }).join('\n') || 'no open signals');
    case 'collect': return console.log(`collected ${(await collectSignals()).length} new signal(s)`);
    case 'run': {
      if (!name) throw new Error('ext run <name>');
      const { started, why } = await startPass(component, { force: true });
      return console.log(started ? `${self ? 'self' : 'extension'} batch ${started} started (${why})` : `no ${label} pass: ${why}`);
    }
    case 'log': return console.log(selfChangelog(name ?? SELF));
    case 'propose': {
      const { proposal, work } = proposeExtension({ ...flags, extension: self ? SELF : flags.extension, batch: batchOf(flags) });
      return console.log(`${proposal.id}\nwork copy: ${work}`);
    }
    case 'finish': {
      const p = await finishExtension(sub?.toUpperCase(), { detailsFile: flags.details, removes: flags.removes });
      return console.log(`${p.id} ${p.status}${p.needsRestart ? ' (restart needed)' : ''}`);
    }
    default: throw new Error(USAGE);
  }
}

function config([action, key, value], flags) {
  const current = loadConfig();
  if (action === 'list') return console.log(flags.json ? JSON.stringify(current, null, 2) : settingsText(current));
  if (action === 'set') return console.log(JSON.stringify(setKey(key, value)));
  if (action !== 'get') throw new Error(USAGE);
  const found = getKey(current, key);
  if (found === undefined) throw new Error(`unknown config key: ${key}`);
  console.log(typeof found === 'object' ? JSON.stringify(found) : String(found));
}

function finishCommand(id, flags) {
  if (!flags.details || !existsSync(flags.details)) throw new Error('finish needs --details <markdown file>');
  mkdirSync(stageDir(id.toUpperCase()), { recursive: true });
  copyFileSync(flags.details, join(stageDir(id.toUpperCase()), 'details.md'));
  const p = finish(id.toUpperCase(), { actionFile: flags.action });
  console.log(`${p.id} ${p.status}`);
}

function stats() {
  const { proposals } = loadLedger();
  const kinds = {};
  for (const p of proposals) {
    kinds[p.kind] ??= {};
    kinds[p.kind][p.status] = (kinds[p.kind][p.status] ?? 0) + 1;
  }
  const lines = Object.entries(kinds).map(([kind, counts]) =>
    `${kind}: ${Object.entries(counts).map(([status, n]) => `${n} ${status}`).join(', ')}`);
  const fixed = fixedComponents();
  lines.push(`fixed components: ${fixed.components} (${fixed.held} confirmed by a later clean run)`);
  console.log(lines.length > 1 ? lines.join('\n') : `no proposals yet\n${lines[0]}`);
}

const print = (p) => console.log(`${p.id} ${p.status}`);

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help') return console.log(USAGE);
  const { values: flags, positionals } = parseArgs({ args: rest, options, allowPositionals: true });
  const id = positionals[0]?.toUpperCase();

  switch (command) {
    case 'status': {
      const s = summary();
      return console.log(flags.json ? JSON.stringify({ ...s, text: statusText(s), stateDir: stateDir() }, null, 2) : statusText(s));
    }
    case 'config': return config(positionals, flags);
    case 'enqueue': {
      const entry = enqueueFile(flags.transcript, { model: flags.model, thinking: flags.thinking });
      console.log(entry ? `queued ${entry.sessionId}` : 'skipped');
      const n = await tick();
      return n && console.log(`batch ${n} started`);
    }
    case 'scan': return console.log(`queued ${scan({ currentFile: flags.current }).length}`);
    case 'triage': return console.log(JSON.stringify(await triage()));
    case 'ineffective': {
      const p = markIneffective(id, flags.note);
      return console.log(`${p.id} ineffective`);
    }
    case 'tick': {
      const n = await tick({ currentFile: flags.current });
      return console.log(n ? `batch ${n} started` : 'nothing to do');
    }
    case 'run': {
      scan({ currentFile: flags.current, includeCurrent: true, ignoreIdle: true });
      await triage();
      const n = await startBatch({ force: true, project: flags.project }) ?? (flags.project ? await startBatch({ force: true }) : null);
      return console.log(n ? `batch ${n} started` : 'nothing new to analyze, or a batch is already running');
    }
    case 'supervise': return console.log(JSON.stringify(supervise(Number(positionals[0]))));
    case 'propose': {
      const p = propose({ ...flags, batch: batchOf(flags) });
      return console.log(p.id);
    }
    case 'stage': {
      const manifest = stage(id, { target: flags.target, from: flags.from, mcpServer: flags['mcp-server'] });
      return console.log(`${id} staged: ${manifest.files.length} file(s)${manifest.mcp ? `, MCP server ${manifest.mcp.server}` : ''}`);
    }
    case 'finish': return finishCommand(positionals[0], flags);
    case 'ledger': return listProposals(flags.status).forEach((p) => console.log(formatProposal(p)));
    case 'show': {
      const { proposal, text } = details(id);
      return console.log(`${formatProposal(proposal)}\n\n${text}${proposal.action ? `\n\n## What you need to do\n\n${proposal.action}` : ''}`);
    }
    case 'accept': return print(await acceptAny(id, { force: flags.force }));
    case 'reject': return print(rejectAny(id, { force: flags.force, reason: flags.reason }));
    case 'undo': return print(undoAny(id, { force: flags.force, reason: flags.reason }));
    case 'done': return print(done(id));
    case 'stats': return stats();
    case 'feedback': return console.log(`recorded ${addFeedback(positionals.join(' '), flags.about, flags.extension)?.id ?? '(duplicate)'}`);
    case 'self': return ext(positionals, flags, { self: true });
    case 'ext': return ext(positionals, flags);
    default: throw new Error(USAGE);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
