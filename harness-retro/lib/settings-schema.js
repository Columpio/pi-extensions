// Every setting of harness-retro in one place: its section, label, description, type and default.
// The /retro settings screen, its text fallback, `/retro settings` and `cli.js config list` all read
// from here, so the words cannot drift apart. lib/config.js keeps the defaults the code runs with;
// a test checks that both agree.
import { DEFAULTS, getKey, KINDS, THINKING } from './config.js';

export const SECTIONS = [
  { id: 'general', title: 'General' },
  { id: 'timing', title: 'When analysis runs' },
  { id: 'autonomy', title: 'What it may change without asking' },
  { id: 'self', title: 'Self-improvement and extensions' },
  { id: 'notes', title: 'Notes' },
];

const AUTONOMY_CHOICES = [
  { value: 'auto', label: 'auto', description: 'Apply at once, keep a backup, undo any time in /retro' },
  { value: 'ask', label: 'ask', description: 'Wait in /retro until you apply or reject it' },
];

const THINKING_TEXT = {
  current: 'The thinking level of the analysed session',
  off: 'No reasoning',
  minimal: 'Very brief reasoning',
  low: 'Light reasoning',
  medium: 'Moderate reasoning',
  high: 'Deep reasoning',
  xhigh: 'Extra-high reasoning',
  max: 'Maximum reasoning',
};

const KIND_TEXT = {
  skill: ['Skills', 'New skills and fixes to the SKILL.md files your sessions used.'],
  'agents-md': ['AGENTS.md and rules', 'Project AGENTS.md and the global rules in ~/.explyt/rules.'],
  workflow: ['Workflows', 'New workflows and fixes to the workflows your sessions ran.'],
  mcp: ['MCP servers', 'Servers added to mcp.json. A server that needs a key is always added switched off and waits for you.'],
  extension: ['Your extensions', 'Changes to your extensions in ~/.explyt/extensions, after their tests and a load check pass. Removing a confirmation or a dependency change always waits for you.'],
};

// type: bool | number | choice | model | text | notes | list | improve
// unit: shown after a number; min: the smallest number accepted.
export const SCHEMA = [
  { key: 'enabled', section: 'general', type: 'bool', default: true, label: 'Background analysis',
    description: 'Reviews your finished sessions in the background and fixes the skills, rules and extensions they used. Off stops all automatic analysis; /retro still works.' },
  { key: 'runner.model', section: 'general', type: 'model', default: 'current', label: 'Analysis model',
    description: 'The model that runs each analysis. "current" uses the model of the analysed session, so an analysis costs what that session cost per token.' },
  { key: 'runner.thinking', section: 'general', type: 'choice', default: 'current', label: 'Analysis thinking level',
    choices: THINKING.map((value) => ({ value, label: value, description: THINKING_TEXT[value] })),
    description: 'How hard the analysis model reasons. Higher finds subtler problems and costs more. "current" uses the level of the analysed session.' },
  { key: 'runner.command', section: 'general', type: 'text', default: '', label: 'Agent command (advanced)',
    description: 'The command that starts the agent for an analysis. Empty finds the installed Explyt CLI on its own; set it only when that fails.' },

  { key: 'batch.size', section: 'timing', type: 'number', unit: 'sessions', default: 3, label: 'Batch size',
    description: 'How many finished sessions of one project start an analysis. More means fewer, cheaper runs and slower feedback.' },
  { key: 'batch.maxWaitHours', section: 'timing', type: 'number', unit: 'h', default: 24, label: 'Max wait',
    description: 'The longest a finished session waits for a full batch. After that a smaller batch runs anyway.' },
  { key: 'batch.idleMinutes', section: 'timing', type: 'number', unit: 'min', default: 20, label: 'Idle time that ends a session',
    description: 'A session with no change for this long counts as finished. IDE sessions rarely close cleanly, so this is how they are found.' },
  { key: 'batch.scanIntervalMinutes', section: 'timing', type: 'number', unit: 'min', default: 30, label: 'Scan interval',
    description: 'How often an open session looks for finished sessions and starts a due analysis. Lower picks up work sooner.' },
  { key: 'batch.backfillDays', section: 'timing', type: 'number', unit: 'days', default: 7, label: 'Look back',
    description: 'Sessions older than this are never analysed. Matters mostly on the first start.' },
  { key: 'batch.maxRunMinutes', section: 'timing', type: 'number', unit: 'min', default: 60, label: 'Analysis time limit',
    description: 'An analysis that runs longer is stopped; its sessions wait for the next one.' },
  { key: 'triage.deepOnComponent', section: 'timing', type: 'bool', default: true, label: 'Full review when a skill ran',
    description: 'A session that used a skill, workflow or extension gets a full review even without errors, so that component can be improved.' },
  { key: 'triage.deepErrors', section: 'timing', type: 'number', unit: 'errors', default: 3, label: 'Full review after tool errors',
    description: 'Tool errors in one session that make it worth a full review.' },
  { key: 'triage.deepRetries', section: 'timing', type: 'number', unit: 'retries', default: 2, label: 'Full review after retries',
    description: 'Commands that failed and then worked in another form, in one session, that make it worth a full review.' },
  { key: 'triage.deepCorrections', section: 'timing', type: 'number', unit: 'corrections', default: 1, label: 'Full review after corrections',
    description: 'Times you corrected the agent in one session that make it worth a full review.' },
  { key: 'triage.lightErrors', section: 'timing', type: 'number', unit: 'errors', default: 1, label: 'Light review from tool errors',
    description: 'A session with at least this many errors, but too few for a full review, goes to the cheap bulk review. Clean sessions cost nothing.' },
  { key: 'triage.lightMode', section: 'timing', type: 'choice', default: 'batch', label: 'Sessions with little friction',
    choices: [
      { value: 'batch', label: 'batch', description: 'Reviewed together in one cheap run (rules and MCP only)' },
      { value: 'skip', label: 'skip', description: 'Never reviewed' },
    ],
    description: 'What happens to sessions with a few errors and no skill: a cheap bulk review now and then, or nothing.' },
  { key: 'triage.lightBatchSize', section: 'timing', type: 'number', unit: 'sessions', default: 10, label: 'Bulk review size',
    description: 'Low-friction sessions collected, across projects, before one bulk review runs.' },
  { key: 'triage.lightMaxWaitDays', section: 'timing', type: 'number', unit: 'days', default: 7, label: 'Bulk review max wait',
    description: 'The longest a low-friction session waits for the bulk review.' },
  { key: 'expireAfterBatches', section: 'timing', type: 'number', unit: 'analyses', default: 3, label: 'Unanswered proposals expire',
    description: 'A proposal waiting for you expires after this many later analyses and is never proposed again.' },

  ...KINDS.map((kind) => ({
    key: `autonomy.${kind}`, section: 'autonomy', type: 'choice', default: 'auto', label: KIND_TEXT[kind][0], choices: AUTONOMY_CHOICES,
    description: `${KIND_TEXT[kind][1]} auto applies at once with a backup; ask waits for you in /retro.`,
  })),
  { key: 'self.autonomy', section: 'autonomy', type: 'choice', default: 'auto', label: 'Retro itself', choices: AUTONOMY_CHOICES,
    description: 'Changes retro makes to its own prompts and code, after its tests and a load check pass. auto applies at once with a backup; ask waits for you.' },

  { key: 'selfImprove', section: 'self', type: 'bool', default: true, label: 'Self-improvement',
    description: 'Retro reviews its own failed runs, the proposals you rejected or undid, and your feedback, then fixes its prompts and code.' },
  { key: 'self.minSignals', section: 'self', type: 'number', unit: 'points', default: 3, label: 'Fix pass after problems worth',
    description: 'Problems about retro or one of your extensions that start a pass to fix it. Your feedback counts 3, a failed run 2, a rejection 1.' },
  { key: 'self.maxWaitHours', section: 'self', type: 'number', unit: 'h', default: 24, label: 'Fix pass max wait',
    description: 'A pass also starts when the oldest open problem waited this long.' },
  { key: 'self.minIntervalHours', section: 'self', type: 'number', unit: 'h', default: 24, label: 'Time between fix passes',
    description: 'At most one fix pass per extension in this period, except right after your feedback.' },
  { key: 'self.maxRunMinutes', section: 'self', type: 'number', unit: 'min', default: 30, label: 'Fix pass time limit',
    description: 'A fix pass that runs longer is stopped.' },
  { key: 'self.expensiveTokens', section: 'self', type: 'number', unit: 'tokens', default: 1500000, label: 'Costly analysis above',
    description: 'An analysis that uses more tokens counts as a problem with retro\'s cost and is looked at in the next self pass.' },
  { key: 'self.expensiveMinutes', section: 'self', type: 'number', unit: 'min', default: 15, label: 'Slow analysis above',
    description: 'An analysis that runs longer counts as a problem with retro\'s cost.' },
  { key: 'extensions.improve', section: 'self', type: 'improve', default: 'all', label: 'Improve my extensions',
    choices: [
      { value: 'all', label: 'all', description: 'Every extension you made, except the ones excluded below' },
      { value: 'off', label: 'off', description: 'None of your extensions' },
      { value: 'listed', label: 'only listed', description: 'Only the extensions you switch on below' },
    ],
    description: 'Which of your extensions in ~/.explyt/extensions retro may fix. Each one is listed below with its state.' },
  { key: 'extensions.userMadeOnly', section: 'self', type: 'bool', default: true, label: 'Only extensions I made',
    description: 'Skip git checkouts and packages with another author or a repository, unless you switch them on below.' },
  { key: 'extensions.exclude', section: 'self', type: 'list', default: [], label: 'Never touch these extensions',
    description: 'Extensions retro never changes, whatever the setting above says. Toggle them in the list below.' },
  { key: 'excludedProjects', section: 'self', type: 'list', default: [], label: 'Projects never analysed',
    description: 'Sessions in these folders are never analysed. Use the "This project" item to add or remove the current one.' },

  { key: 'notes', section: 'notes', type: 'notes', default: '', label: 'Notes for the analyzer',
    description: 'Free text every analysis reads first, such as "never touch the deploy skill" or "answers in Russian are intended".' },
];

// Keys in DEFAULTS that are tuned in code, not by the user, so they have no row on the screen.
export const INTERNAL = [];

export const schemaFor = (key) => SCHEMA.find((s) => s.key === key);

const plain = (value) => (Array.isArray(value) ? (value.length ? value.join(', ') : 'none') : value === '' ? 'empty' : String(value));

export function formatValue(entry, value) {
  if (entry.type === 'bool') return value ? 'on' : 'off';
  if (entry.type === 'number') return `${Number(value).toLocaleString('en-US')}${entry.unit ? ` ${entry.unit}` : ''}`;
  if (entry.type === 'improve') return Array.isArray(value) ? `only ${value.join(', ') || 'none'}` : value;
  if (entry.type === 'list') return Array.isArray(value) && value.length ? `${value.length}: ${value.join(', ')}` : 'none';
  if (entry.type === 'notes') return value ? `${String(value).split('\n')[0].slice(0, 30)}${String(value).length > 30 ? '…' : ''}` : 'none';
  if (entry.type === 'text') return value || 'automatic';
  return plain(value);
}

// The description with its default, as one sentence group; the default comes from the schema itself.
export function describe(entry) {
  const fallback = entry.type === 'list' ? 'none' : formatValue(entry, entry.default);
  return `${entry.description} Default: ${fallback}.`;
}

export function current(config, entry) {
  return getKey(config, entry.key);
}

// Text for `/retro settings`, `cli.js config list` and any UI without a custom screen.
export function settingsText(config) {
  const lines = [];
  for (const section of SECTIONS) {
    lines.push(`## ${section.title}`, '');
    for (const entry of SCHEMA.filter((s) => s.section === section.id)) {
      lines.push(`${entry.label}: ${formatValue(entry, current(config, entry))}   [${entry.key}]`);
      lines.push(`  ${describe(entry)}`);
    }
    lines.push('');
  }
  lines.push('Change one with /retro set <key> <value>, or `cli.js config set <key> <value>`.');
  return lines.join('\n');
}

// Every leaf key of DEFAULTS, dotted.
export function defaultKeys(node = DEFAULTS, prefix = '') {
  return Object.entries(node).flatMap(([key, value]) => (value && typeof value === 'object' && !Array.isArray(value)
    ? defaultKeys(value, `${prefix}${key}.`)
    : [`${prefix}${key}`]));
}

export { DEFAULTS };
