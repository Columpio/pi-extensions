// Config: defaults merged with config.json, read and written through dotted keys.
import { readJson, writeJson, withLock } from './paths.js';

export const KINDS = ['skill', 'agents-md', 'workflow', 'mcp', 'extension'];
export const AUTONOMY = ['auto', 'ask'];
export const THINKING = ['current', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export const DEFAULTS = {
  enabled: true,
  batch: { size: 3, maxWaitHours: 24, idleMinutes: 20, scanIntervalMinutes: 30, backfillDays: 7, maxRunMinutes: 60 },
  // deep: a used skill or workflow, or this much friction; light: some friction; the rest costs no model call.
  triage: {
    deepOnComponent: true, deepErrors: 3, deepRetries: 2, deepCorrections: 1,
    lightErrors: 1, lightMode: 'batch', lightBatchSize: 10, lightMaxWaitDays: 7,
  },
  runner: { model: 'current', thinking: 'current', command: '' },
  autonomy: { skill: 'auto', 'agents-md': 'auto', workflow: 'auto', mcp: 'auto', extension: 'auto' },
  // The user's own extensions in ~/.explyt/extensions: improve "all", "off", or a list of names.
  // userMadeOnly skips a git checkout or a package with a repository or another author unless it is listed.
  extensions: { improve: 'all', exclude: [], userMadeOnly: true },
  // The extension reviews its own behaviour and fixes its prompts and code (see lib/self.js).
  selfImprove: true,
  self: {
    autonomy: 'auto', minSignals: 3, maxWaitHours: 24, minIntervalHours: 24, maxRunMinutes: 30,
    expensiveTokens: 1500000, expensiveMinutes: 15,
  },
  excludedProjects: [],
  expireAfterBatches: 3,
  notes: '',
};

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

function merge(base, over) {
  const result = { ...base };
  for (const [key, value] of Object.entries(over ?? {})) {
    result[key] = isObject(base[key]) && isObject(value) ? merge(base[key], value) : value;
  }
  return result;
}

export function loadConfig() {
  return merge(DEFAULTS, readJson('config.json', {}));
}

export function getKey(config, key) {
  return key.split('.').reduce((node, part) => (isObject(node) ? node[part] : undefined), config);
}

const CHOICES = {
  'runner.thinking': THINKING,
  'triage.lightMode': ['batch', 'skip'],
  'self.autonomy': AUTONOMY,
  ...Object.fromEntries(KINDS.map((kind) => [`autonomy.${kind}`, AUTONOMY])),
};

// "5" -> 5, "true" -> true, '["a"]' -> ["a"]; keys whose default is text stay text.
export function parseValue(key, text) {
  if (typeof text !== 'string') return text;
  if (key === 'extensions.improve' && text.trim().startsWith('[')) { try { return JSON.parse(text); } catch { return text; } }
  if (typeof getKey(DEFAULTS, key) === 'string') return text;
  try { return JSON.parse(text); } catch { return text; }
}

function validate(key, value) {
  const fallback = getKey(DEFAULTS, key);
  if (fallback === undefined) throw new Error(`unknown config key: ${key}`);
  if (key === 'extensions.improve') {
    if (value === 'all' || value === 'off' || (Array.isArray(value) && value.every((v) => typeof v === 'string'))) return;
    throw new Error('extensions.improve must be "all", "off" or a JSON array of extension names');
  }
  // Setting a whole section, e.g. "batch", would replace every key inside it.
  if (isObject(fallback)) throw new Error(`${key} is a section; set one of its keys, e.g. ${key}.<key>`);
  if (Array.isArray(fallback) !== Array.isArray(value) || (!Array.isArray(value) && typeof value !== typeof fallback)) {
    throw new Error(`${key} must be ${Array.isArray(fallback) ? 'a JSON array' : `a ${typeof fallback}`}`);
  }
  if (typeof value === 'number' && !(value > 0)) throw new Error(`${key} must be greater than 0`);
  if (CHOICES[key] && !CHOICES[key].includes(value)) throw new Error(`${key} must be one of: ${CHOICES[key].join(', ')}`);
  if (key === 'runner.model' && value !== 'current' && !/^[^/\s]+\/\S+$/.test(value)) {
    throw new Error('runner.model must be "current" or <provider>/<model id>');
  }
}

export function setKey(key, text) {
  const value = parseValue(key, text);
  validate(key, value);
  withLock(() => {
    const stored = readJson('config.json', {});
    const parts = key.split('.');
    const last = parts.pop();
    const parent = parts.reduce((node, part) => (node[part] = isObject(node[part]) ? node[part] : {}), stored);
    parent[last] = value;
    writeJson('config.json', stored);
  });
  return value;
}
