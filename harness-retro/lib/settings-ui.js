// The /retro settings screen. Rows come from lib/settings-schema.js; the TUI shows them with the engine's
// own SettingsList, SelectList and Input (the components /settings is built from), and any other UI
// gets the same rows as select options with their descriptions.
// Engine classes are passed in (`ui`), so this file loads in plain node for tests.
import { loadConfig, setKey } from './config.js';
import { current, describe, formatValue, SCHEMA, SECTIONS } from './settings-schema.js';

const ON_OFF = ['on', 'off'];
const SELF_NAME = 'harness-retro';

// --- the rows ------------------------------------------------------------------------------------

// context: { cwd, sessionModel: "provider/id" | null, extensions: listExtensions() }
export function settingsRows(context, config = loadConfig()) {
  const rows = [];
  for (const section of SECTIONS) {
    rows.push({ id: `section:${section.id}`, header: true, label: section.title, value: '', description: '' });
    for (const entry of SCHEMA.filter((s) => s.section === section.id)) {
      if (entry.key === 'extensions.exclude') continue; // one row per extension below says it better
      if (entry.key === 'excludedProjects') {
        rows.push(...projectRows(context, config, entry));
        continue;
      }
      rows.push(schemaRow(entry, config, context));
      if (entry.key === 'extensions.userMadeOnly') rows.push(...extensionRows(context, config));
    }
  }
  return rows;
}

function schemaRow(entry, config, context) {
  const value = current(config, entry);
  const row = { id: entry.key, key: entry.key, entry, label: entry.label, value: formatValue(entry, value), description: describe(entry) };
  if (entry.type === 'bool') return { ...row, cycle: ON_OFF, toValue: (shown) => String(shown === 'on') };
  if (entry.type === 'choice' && entry.choices.length <= 2) return { ...row, cycle: entry.choices.map((c) => c.value), toValue: (shown) => shown };
  if (entry.type === 'choice') return { ...row, pick: { options: marked(entry.choices, value), active: value } };
  if (entry.type === 'improve') {
    const active = Array.isArray(value) ? 'listed' : value;
    const listed = (context.extensions ?? []).filter((e) => e.loads && e.improve && e.name !== SELF_NAME).map((e) => e.name);
    return { ...row, pick: { options: marked(entry.choices, active), active }, toValue: (choice) => (choice === 'listed' ? JSON.stringify(listed) : choice) };
  }
  if (entry.type === 'model') {
    const now = context.sessionModel ? ` (now ${context.sessionModel})` : '';
    return { ...row, value: value === 'current' ? `current${now}` : value, pick: { options: modelOptions(context, value), active: value, searchable: true } };
  }
  if (entry.type === 'number') return { ...row, input: { initial: String(value), hint: entry.unit ? `a number of ${entry.unit}` : 'a number' } };
  if (entry.type === 'text') return { ...row, input: { initial: String(value ?? ''), hint: 'empty finds it on its own' } };
  if (entry.type === 'notes') return { ...row, editor: true };
  return row;
}

// The active value gets a ✓, as in the engine's own pickers.
const marked = (options, active) => options.map((o) => ({ ...o, label: `${o.value === active ? '✓ ' : '  '}${o.label}` }));

// The model list of /model: the analysed session's model first ("current"), then every available model.
export function modelOptions(context, active) {
  const models = context.models ?? [];
  const session = context.sessionModel;
  const sorted = [...models].sort((a, b) => {
    const ka = `${a.provider}/${a.id}`;
    const kb = `${b.provider}/${b.id}`;
    if (ka === session) return -1;
    if (kb === session) return 1;
    return a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
  });
  return [
    { value: 'current', label: 'current', description: `The model of the analysed session${session ? `; this one uses ${session}` : ''}` },
    ...sorted.map((m) => {
      const key = `${m.provider}/${m.id}`;
      return { value: key, label: `${m.id} [${m.provider}]`, description: key === session ? 'the model of this session' : m.name && m.name !== m.id ? m.name : undefined };
    }),
  ].map((o) => ({ ...o, label: `${o.value === active ? '✓ ' : '  '}${o.label}` }));
}

// What the screen needs to know about the session and the machine.
export function screenContext(ctx, sessionModel, listExtensions) {
  let models = [];
  try { models = ctx.modelRegistry?.getAvailable?.() ?? []; } catch {}
  let extensions = [];
  try { extensions = listExtensions(); } catch {}
  return { cwd: ctx.cwd, sessionModel: sessionModel ?? null, models, extensions };
}

function extensionRows(context, config) {
  const exts = (context.extensions ?? []).filter((e) => e.loads && e.name !== SELF_NAME);
  if (!exts.length) {
    return [{ id: 'ext:none', label: '  (no extensions of yours)', value: '', description: 'Extensions you put in ~/.explyt/extensions appear here, one row each.' }];
  }
  const listMode = Array.isArray(config.extensions.improve);
  return exts.map((e) => {
    const where = e.single ? 'a single file' : 'a folder';
    const reason = e.improve ? '' : ` Now skipped: ${e.why}.`;
    const how = listMode
      ? 'Improved means it is on the list in "Improve my extensions".'
      : 'Skipped puts it on the never-touch list.';
    return {
      id: `ext:${e.name}`, ext: e, label: `  ${e.name}`, value: e.improve ? 'improved' : 'skipped', cycle: ['improved', 'skipped'],
      description: `Your extension, ${where}: ${e.root}. Improved: retro may fix it after its tests and a load check pass.${reason} ${how}`,
    };
  });
}

function projectRows(context, config, entry) {
  const here = context.cwd;
  const excluded = config.excludedProjects ?? [];
  const rows = [];
  if (here) {
    rows.push({
      id: 'project:here', label: 'This project', value: excluded.includes(here) ? 'never analysed' : 'analysed', cycle: ['analysed', 'never analysed'],
      description: `${here}. Never analysed: its sessions are skipped, and nothing is proposed for it. Default: analysed.`,
    });
  }
  const others = excluded.filter((p) => p !== here);
  rows.push({
    id: entry.key, key: entry.key, entry, label: entry.label, value: formatValue(entry, excluded), description: describe(entry),
    ...(others.length ? { pick: { options: others.map((p) => ({ value: p, label: p, description: 'Enter analyses it again' })), active: null, title: 'Analyse a project again' } } : {}),
  });
  return rows;
}

// --- saving --------------------------------------------------------------------------------------

// Saves a value chosen on the screen through the same path and checks as `cli.js config set`.
// Returns an error message, or null when it was saved.
export function applyRow(row, shown, context, config = loadConfig()) {
  try {
    if (row.id.startsWith('ext:')) {
      const name = row.ext.name;
      const on = shown === 'improved';
      if (Array.isArray(config.extensions.improve)) {
        const list = config.extensions.improve.filter((n) => n !== name);
        setKey('extensions.improve', JSON.stringify(on ? [...list, name] : list));
      } else {
        const list = config.extensions.exclude.filter((n) => n !== name);
        setKey('extensions.exclude', JSON.stringify(on ? list : [...list, name]));
        // An extension skipped as not user-made needs listing; "only extensions I made" decides that.
        if (on && row.ext.why?.startsWith('not user-made')) setKey('extensions.userMadeOnly', 'false');
      }
      return null;
    }
    if (row.id === 'project:here') {
      const list = (config.excludedProjects ?? []).filter((p) => p !== context.cwd);
      setKey('excludedProjects', JSON.stringify(shown === 'never analysed' ? [...list, context.cwd] : list));
      return null;
    }
    if (row.id === 'excludedProjects') {
      setKey('excludedProjects', JSON.stringify((config.excludedProjects ?? []).filter((p) => p !== shown)));
      return null;
    }
    const value = row.toValue ? row.toValue(shown) : shown;
    setKey(row.key, typeof value === 'string' ? value.trim() : value);
    return null;
  } catch (error) {
    return error.message;
  }
}

// --- the fallback: plain selects with the descriptions in the options --------------------------

const firstSentence = (text) => String(text).split(/(?<=\.)\s/)[0];

export function fallbackOption(row) {
  if (row.header) return `── ${row.label} ──`;
  return `${row.label.trim()}: ${row.value || '—'} — ${firstSentence(row.description)}`;
}

async function editNotes(ctx) {
  const notes = await ctx.ui.editor('Notes for the analyzer: every analysis reads them first', loadConfig().notes);
  if (notes !== undefined) setKey('notes', notes);
}

// IDE and RPC have no custom screens: one select per step, every option with its value and what it does.
export async function fallbackSettings(ctx, makeContext) {
  for (;;) {
    const context = makeContext();
    const rows = settingsRows(context);
    const options = [...rows.map(fallbackOption), 'Done'];
    const choice = await ctx.ui.select('Harness retro · settings (saved at once; pick one to change it)', options);
    if (!choice || choice === 'Done') return;
    const row = rows[options.indexOf(choice)];
    if (!row || row.header) continue;
    const error = await changeInFallback(ctx, row, context);
    if (error) ctx.ui.notify(`retro: ${error}`, 'error');
  }
}

async function changeInFallback(ctx, row, context) {
  const title = `${row.label.trim()} — ${row.description}`;
  if (row.editor) return editNotes(ctx);
  if (row.cycle) {
    const options = row.cycle.map((v) => `${v === row.value ? '✓ ' : '  '}${v}`);
    const picked = await ctx.ui.select(title, options);
    return picked ? applyRow(row, row.cycle[options.indexOf(picked)], context) : null;
  }
  if (row.pick) {
    const options = row.pick.options.map((o) => `${o.label}${o.description ? ` — ${o.description}` : ''}`);
    const picked = await ctx.ui.select(title, options);
    return picked ? applyRow(row, row.pick.options[options.indexOf(picked)].value, context) : null;
  }
  if (row.input) {
    const typed = await ctx.ui.input(title, row.input.initial);
    return typed === undefined ? null : applyRow(row, typed, context);
  }
  return null;
}

// /retro → Settings. loadUi() returns the engine classes; it runs only in the terminal UI.
export async function openSettings(ctx, { sessionModel, listExtensions, loadUi, configPath }) {
  const makeContext = () => screenContext(ctx, sessionModel, listExtensions);
  if (ctx.mode !== 'tui') return fallbackSettings(ctx, makeContext);
  const ui = await loadUi();
  // The notes editor is a separate dialog: close the screen, edit, and open it again.
  for (;;) {
    const result = await ctx.ui.custom((tui, theme, keybindings, done) =>
      createSettingsScreen({ ui, tui, theme, keybindings, done, context: makeContext(), configPath }));
    if (!result?.editNotes) return;
    await editNotes(ctx);
  }
}

// --- the TUI screen ------------------------------------------------------------------------------

// ui: { SettingsList, SelectList, Input, Container, Text, Spacer, fuzzyFilter, DynamicBorder, getSettingsListTheme, getSelectListTheme }
export function createSettingsScreen({ ui, tui, theme, keybindings, done, context, configPath }) {
  let rows = settingsRows(context);
  const sectionLabel = (title) => theme.bold(theme.fg('accent', title)) + theme.fg('borderMuted', ` ${'─'.repeat(Math.max(2, 33 - title.length))}`);
  const toItem = (row) => ({
    id: row.id, header: !!row.header,
    label: row.header ? sectionLabel(row.label) : row.label,
    currentValue: row.value, description: row.description || undefined,
    ...(row.cycle ? { values: row.cycle } : {}),
    ...(row.pick || row.input ? { submenu: (_value, close) => submenuFor(row, close) } : {}),
  });

  const refresh = () => {
    rows = settingsRows(context);
    for (const row of rows) {
      const item = items.find((i) => i.id === row.id);
      if (!item) continue;
      item.currentValue = row.value;
      item.description = row.description || undefined;
      if (row.cycle) item.values = row.cycle;
    }
  };

  const save = (id, shown) => {
    const row = rows.find((r) => r.id === id);
    if (!row) return;
    const error = applyRow(row, shown, context);
    refresh();
    if (error) {
      const item = items.find((i) => i.id === id);
      if (item) item.description = `${theme.fg('error', error)}  ${row.description}`;
    }
  };

  function submenuFor(row, close) {
    if (row.pick) {
      return choiceSubmenu({
        ui, theme, kb: keybindings, title: row.pick.title ?? row.label, description: row.description, options: row.pick.options,
        active: row.pick.active, searchable: row.pick.searchable,
        onSelect: (value) => close(value), onCancel: () => close(),
      });
    }
    return inputSubmenu({
      ui, theme, title: row.label, description: row.description, initial: row.input.initial, placeholder: row.input.hint,
      onSubmit: (value) => {
        const error = applyRow(row, value, context);
        if (error) return error;
        refresh();
        close();
        return null;
      },
      onCancel: () => close(),
    });
  }

  const items = rows.map(toItem);
  const isUp = (data) => keybindings.matches(data, 'tui.select.up');

  // SettingsList with section rows that the cursor steps over.
  class SectionedList extends ui.SettingsList {
    handleInput(data) {
      const up = isUp(data);
      super.handleInput(data);
      this.skipHeaders(up);
    }
    skipHeaders(up = false) {
      const shown = this.searchEnabled ? this.filteredItems : this.items;
      if (!Array.isArray(shown) || typeof this.selectedIndex !== 'number' || this.submenuComponent) return;
      for (let step = 0; step < shown.length && shown[this.selectedIndex]?.header; step++) {
        this.selectedIndex = up ? (this.selectedIndex - 1 + shown.length) % shown.length : (this.selectedIndex + 1) % shown.length;
      }
    }
  }

  const list = new SectionedList(items, 12, ui.getSettingsListTheme(), (id, shown) => {
    const row = rows.find((r) => r.id === id);
    if (row?.editor) return;
    if (row?.pick || row?.cycle) save(id, shown);
    else refresh();
  }, () => done(undefined), { enableSearch: true });
  list.skipHeaders(false);

  const container = new ui.Container();
  container.addChild(new ui.DynamicBorder());
  container.addChild(new ui.Text(theme.bold(theme.fg('accent', 'Harness retro · settings')), 1, 0));
  container.addChild(new ui.Text(theme.fg('muted', `Changes save at once${configPath ? ` to ${configPath}` : ''}. Defaults apply to everything you have not changed.`), 1, 0));
  container.addChild(new ui.Spacer(1));
  container.addChild(list);
  container.addChild(new ui.DynamicBorder());

  return {
    list,
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput(data) {
      // Notes open the multi-line editor, which lives outside this screen.
      const shownItems = list.searchEnabled ? list.filteredItems : list.items;
      const selected = shownItems?.[list.selectedIndex];
      const row = selected && rows.find((r) => r.id === selected.id);
      if (row?.editor && !list.submenuComponent && (keybindings.matches(data, 'tui.select.confirm') || data === ' ')) {
        done({ editNotes: true, selectId: row.id });
        return;
      }
      list.handleInput(data);
      tui.requestRender();
    },
    // Inputs draw their cursor only when focused; the TUI focuses this screen, which passes it on.
    get focused() { return this._focused ?? false; },
    set focused(value) {
      this._focused = value;
      if (list.searchInput) list.searchInput.focused = value;
      const input = list.submenuComponent?.input;
      if (input) input.focused = value;
    },
  };
}

// The engine's SelectSubmenu, rebuilt from the same parts: it is not exported to extensions.
export function choiceSubmenu({ ui, theme, kb, title, description, options, active, searchable, onSelect, onCancel }) {
  const container = new ui.Container();
  container.addChild(new ui.Text(theme.bold(theme.fg('accent', title)), 0, 0));
  if (description) {
    container.addChild(new ui.Spacer(1));
    container.addChild(new ui.Text(theme.fg('muted', description), 0, 0));
  }
  let search = null;
  if (searchable) {
    container.addChild(new ui.Spacer(1));
    search = new ui.Input();
    search.focused = true;
    container.addChild(search);
  }
  container.addChild(new ui.Spacer(1));
  const build = (shown) => {
    const list = new ui.SelectList(shown, Math.min(Math.max(shown.length, 1), 10), ui.getSelectListTheme(), { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 46 });
    const index = shown.findIndex((o) => o.value === active);
    if (index !== -1) list.setSelectedIndex(index);
    list.onSelect = (item) => onSelect(item.value);
    list.onCancel = onCancel;
    return list;
  };
  let list = build(options);
  const listIndex = container.children.length;
  container.addChild(list);
  container.addChild(new ui.Spacer(1));
  container.addChild(new ui.Text(theme.fg('dim', searchable ? '  Type to filter · Enter to select · Esc to go back' : '  Enter to select · Esc to go back'), 0, 0));
  if (search) search.onSubmit = () => list.handleInput('\r');
  return {
    input: search,
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput(data) {
      const nav = ['tui.select.up', 'tui.select.down', 'tui.select.confirm', 'tui.select.cancel'].some((k) => kb.matches(data, k));
      if (!search || nav) return list.handleInput(data);
      search.handleInput(data);
      const query = search.getValue();
      const shown = query ? ui.fuzzyFilter(options, query, (o) => `${o.label} ${o.description ?? ''}`) : options;
      list = build(shown);
      container.children[listIndex] = list;
    },
  };
}

// A one-line input in the same frame: title, grey description, the field, an error line, the key hint.
export function inputSubmenu({ ui, theme, title, description, initial, placeholder, onSubmit, onCancel }) {
  const container = new ui.Container();
  container.addChild(new ui.Text(theme.bold(theme.fg('accent', title)), 0, 0));
  if (description) {
    container.addChild(new ui.Spacer(1));
    container.addChild(new ui.Text(theme.fg('muted', description), 0, 0));
  }
  container.addChild(new ui.Spacer(1));
  const input = new ui.Input({ placeholder, placeholderStyle: (t) => theme.fg('dim', t) });
  input.setValue(initial ?? '');
  input.focused = true;
  container.addChild(input);
  const error = new ui.Text('', 0, 0);
  container.addChild(error);
  container.addChild(new ui.Spacer(1));
  container.addChild(new ui.Text(theme.fg('dim', '  Enter to save · Esc to go back'), 0, 0));
  input.onSubmit = (value) => {
    const message = onSubmit(value);
    error.setText?.(message ? theme.fg('error', `  ${message}`) : '');
  };
  input.onEscape = onCancel;
  return {
    input,
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data) => input.handleInput(data),
  };
}
