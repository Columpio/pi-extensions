// The real engine TUI components, loaded headlessly from the installed agent, for screen tests and previews.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentDir } from '../lib/paths.js';

function engineRoot() {
  const base = join(dirname(agentDir()), 'install');
  try {
    const { release } = JSON.parse(readFileSync(join(base, 'current.json'), 'utf8'));
    return join(base, 'releases', release, 'node_modules');
  } catch {
    return null;
  }
}

const modules = engineRoot();
export const haveEngine = modules && existsSync(join(modules, '@earendil-works', 'pi-tui', 'dist', 'index.js'));

export async function engineUi() {
  const tui = await import(pathToFileURL(join(modules, '@earendil-works', 'pi-tui', 'dist', 'index.js')).href);
  const themeMod = await import(pathToFileURL(join(modules, '@earendil-works', 'pi-coding-agent', 'dist', 'modes', 'interactive', 'theme', 'theme.js')).href);
  const border = await import(pathToFileURL(join(modules, '@earendil-works', 'pi-coding-agent', 'dist', 'modes', 'interactive', 'components', 'dynamic-border.js')).href);
  themeMod.initTheme('dark', false);
  return {
    ui: { ...tui, DynamicBorder: border.DynamicBorder, getSettingsListTheme: themeMod.getSettingsListTheme, getSelectListTheme: themeMod.getSelectListTheme },
    theme: themeMod.theme, keybindings: tui.getKeybindings(), tui,
  };
}

export async function renderScreen(width = 90, keys = []) {
  const { ui, theme, keybindings, tui } = await engineUi();
  const { createSettingsScreen } = await import('../lib/settings-ui.js');
  let closed;
  const screen = createSettingsScreen({
    ui, theme, keybindings, tui: { requestRender() {} }, done: (r) => { closed = r ?? 'cancel'; },
    context: { cwd: 'C:/work/demo', sessionModel: 'demo/alpha', models: [{ provider: 'demo', id: 'alpha' }, { provider: 'anthropic', id: 'claude-sonnet-4-6' }],
      extensions: [{ name: 'orca-subagent-bridge.ts', root: 'C:/Users/me/.explyt/extensions/orca-subagent-bridge.ts', single: true, loads: true, improve: true }] },
  });
  for (const key of keys) screen.handleInput(key);
  return { lines: screen.render(width), closed, theme, tui, screen };
}

