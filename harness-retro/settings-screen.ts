// /retro → Settings with the engine's own SettingsList, SelectList and Input, the components /settings
// is built from. They load only when the screen opens, so the rest of retro runs in plain node too.
import { join } from "node:path";
import { listExtensions } from "./lib/extensions.js";
import { stateDir } from "./lib/paths.js";
import { openSettings as open } from "./lib/settings-ui.js";

async function loadUi() {
  const tui = await import("@earendil-works/pi-tui");
  const agent = await import("@earendil-works/pi-coding-agent");
  return {
    SettingsList: tui.SettingsList, SelectList: tui.SelectList, Input: tui.Input, Container: tui.Container,
    Text: tui.Text, Spacer: tui.Spacer, fuzzyFilter: tui.fuzzyFilter,
    DynamicBorder: agent.DynamicBorder, getSettingsListTheme: agent.getSettingsListTheme, getSelectListTheme: agent.getSelectListTheme,
  };
}

export function openSettings(ctx: any, sessionModel?: string) {
  return open(ctx, { sessionModel, listExtensions, loadUi, configPath: join(stateDir(), "config.json") });
}
