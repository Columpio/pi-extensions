// Runs the extension inside the installed agent's real engine, with a scripted provider and throwaway home and agent folders.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXTENSION = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.ts');

function engineModules() {
  const install = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'explyt-ai-agent', 'install');
  try {
    const { release } = JSON.parse(readFileSync(join(install, 'current.json'), 'utf8'));
    return join(install, 'releases', release, 'node_modules');
  } catch {
    return null;
  }
}

// Resolved before the home folder is redirected below.
const modules = engineModules();
export const haveEngine = !!modules && existsSync(join(modules, '@earendil-works', 'pi-coding-agent', 'dist', 'index.js'));

// The extension reads its key, score cache and tiers file from the home folder, and recent errors from the agent folder.
const box = realpathSync(mkdtempSync(join(tmpdir(), 'scoped-models-test-')));
const agentDir = join(box, 'agent');
const cwd = join(box, 'project');
for (const dir of [join(box, 'home'), agentDir, cwd]) mkdirSync(dir, { recursive: true });
process.env.HOME = process.env.USERPROFILE = join(box, 'home');
process.env.PI_CODING_AGENT_DIR = agentDir;

const MODEL_IDS = ['alpha', 'beta', 'gamma'];
// Without benchmark scores the rows rank by name, so router/auto tries alpha, then beta, then gamma.
writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ enabledModels: MODEL_IDS.map((id) => `gw/${id}`) }));

const load = (...path) => import(pathToFileURL(join(modules, ...path)).href);

/**
 * One session whose provider answers through `respond(modelId, ai)`; `selected` is the model the user picked.
 * Returns the models the provider was asked, in order, and the assistant messages left in the context.
 */
export async function runPrompt({ selected = 'router/auto', respond, tools = [] }) {
  const pi = await load('@earendil-works', 'pi-coding-agent', 'dist', 'index.js');
  const ai = await load('@earendil-works', 'pi-ai', 'dist', 'index.js');
  const { Type } = await load('typebox', 'build', 'index.mjs');

  const faux = ai.fauxProvider({ provider: 'gw', api: 'faux-gw', models: MODEL_IDS.map((id) => ({ id })) });
  const modelRuntime = await pi.ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('gw', 'test-key');
  // The extension reads the availability snapshot, which this call brings up to date.
  await modelRuntime.getAvailable();

  const asked = [];
  const step = (_context, _options, _state, model) => {
    asked.push(model.id);
    return respond(model.id, ai, asked.length);
  };
  faux.setResponses(Array.from({ length: 40 }, () => step));

  const settingsManager = pi.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd, agentDir, settingsManager, additionalExtensionPaths: [EXTENSION],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: 'You are a test assistant.',
  });
  await resourceLoader.reload();
  const { errors } = resourceLoader.getExtensions();
  if (errors.length > 0) throw new Error(`the extension did not load: ${JSON.stringify(errors)}`);

  const customTools = tools.map((name) => ({
    name, label: name, description: name, parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'done' }], details: {} }),
  }));
  const { session } = await pi.createAgentSession({
    cwd, agentDir, modelRuntime, model: faux.getModel('alpha'), thinkingLevel: 'off', resourceLoader, settingsManager,
    sessionManager: pi.SessionManager.inMemory(cwd), noTools: 'builtin', customTools,
  });
  try {
    await session.bindExtensions({});
    const [provider, id] = selected.split('/');
    await session.setModel(modelRuntime.getModel(provider, id));
    await session.prompt('hello');
    const answers = session.messages.filter((message) => message.role === 'assistant').map((message) => ({
      model: `${message.provider}/${message.model}`,
      stopReason: message.stopReason,
      text: message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''),
    }));
    return { asked, answers };
  } finally {
    session.dispose();
  }
}
