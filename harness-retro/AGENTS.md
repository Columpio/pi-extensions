# harness-retro

A local Explyt user extension. Its purpose: **the agent must not repeat a session's mistakes or detours next time.** In the background it reviews finished Explyt sessions and fixes the components those sessions used: skills, workflows, project `AGENTS.md` and global rules, MCP servers, and the user's own extensions in `~/.explyt/extensions/` – harness-retro itself among them.

It is not a memory system: a separate memory layer handles what was done and decided. This extension changes *how* the next run works.

## How it decides what to fix

1. **Attribution.** `lib/transcript.js` finds the components a session ran: `use_skill` calls (with the resolved `skill_dir` from the tool result), skills the user invoked (`explyt-skill-applied` entries), `/name` workflow and skill commands, `run_workflow` calls, and for extensions: a call of a tool an extension registers, a `/command` it registers, an error message or block reason that names it (hooks: only this explicit evidence), talk about it by name, and edits of its files. An extension tool's error and a user correction right after it go to that extension. Each tool error, retry streak (a failed command, then a changed command for the same executable that worked), user correction, interrupt and discovery (a `where`, `--version` or SDK lookup whose output the run used) goes to the component invoked most recently before it. The rule files whose text reached the system prompt are listed too.
2. **Triage, with no model call.** Each queued session gets a tier:
   - `deep`: a skill or workflow ran, or ≥ `triage.deepErrors` (3) errors, ≥ `deepRetries` (2) retry streaks or ≥ `deepCorrections` (1) user corrections. Reviewed per project in batches of `batch.size` (3), or after `maxWaitHours` (24).
   - `light`: no component, but ≥ `lightErrors` (1) error, a retry or an interrupt. Reviewed rarely, across projects, in one cheap batch of `lightBatchSize` (10) or after `lightMaxWaitDays` (7); only `agents-md` and `mcp` proposals. `lightMode: skip` drops them instead.
   - `none`: no component and no friction. Marked processed; it costs nothing.
3. **Order of work** in the run skill: earlier fixes that did not hold → the used component with friction (edit it in place; one session with a clear error → fix chain is enough) → environment facts in the narrowest place the next run reads → new skills or workflows (≥2 sessions) → MCP. Built-in skills are overridden by a same-name skill only when worth it; plugin and foreign skills are corrected through a rule.
4. **Effect tracking.** A proposal records the component it fixes and that component's error signatures. When the component runs again, the batch compares signatures: the digest says whether the error came back, the ledger marks the fix `held` or `recurred`, and the batch agent marks it `ineffective` and revises it with `--revises`. History shows the count of fixed components.

## Extensions as components

`lib/extensions.js` lists what the agent loads from `~/.explyt/extensions/` by the rules of extensions.md (a `.ts`/`.js` file, or a folder with `index.ts`/`index.js` or `package.json` `pi.extensions`; never a name ending in `.off`/`.bak` or one in `extensions.disabled`). What each registers comes from `explyt extensions check` (about 30 s, so only in the background on a tick; cached in `<state>/ext/check.json` and redone when an extension file changes), with a regex fallback (`registerTool({ name: … })`, `registerCommand("…")`).

Which extensions retro improves: `extensions.improve` `all` (default), `off`, or a list of names; `extensions.exclude` a list. With `extensions.userMadeOnly` (default `true`) a folder that is a git checkout, or whose `package.json` has a `repository` or an `author` that is not the user (git `user.name`/`user.email`, the OS user), is skipped unless listed in `improve`. `ext list` shows each decision and its reason. harness-retro itself is the component `extension:harness-retro`, governed by `selfImprove`.

Every extension changes through one pipeline (`lib/ext.js`, gates in `lib/ext-gates.js`):

- `ext propose --extension <name>` makes a work copy in `<state>/ext/<name>/<id>/work/` (for a single file, the file alone); the agent edits only that;
- `ext finish <id>` diffs it and runs the gates:
  - only files inside the extension (a single-file extension: that file); never `node_modules`, `.git`, lockfiles; no deleted files;
  - every `SAFETY:BEGIN/END <name>` block in any of its files stays the same;
  - removing a line with `block: true` or `ctx.ui.confirm(` forces status `open`, even with autonomy `auto`; so does a change of `package.json` `pi`;
  - a change of dependencies in `package.json` becomes `needs-action`: the user applies it in `/retro` and runs `npm install`;
  - with a test script in `package.json`: a code change needs a test change, and the tests run on the changed copy;
  - a load check of the changed extension alone: `explyt extensions check` with `HOME`/`USERPROFILE` pointed at a temporary home that holds only it (the import smoke test when that is unavailable; the method is in the changelog). It must load with the same tools and commands or more, unless `--removes tool:x,command:y` says otherwise;
  - for harness-retro also everything under "Self-improvement" below;
- apply: each touched file to `<state>/backups/<id>/`, the whole extension to `<name>.bak` (a single file: `foo.ts.bak`; an existing `.bak` is kept, per extensions.md); the user is told "Extension <name> updated: … Restart (/reload in the terminal) to load"; undo in `/retro` restores the files;
- after apply the change is `verify: pending`. The next tick checks the extensions in the background (`ext verify`); a change whose extension is now skipped or failed is undone at once, the user is told, and an `auto-reverted` signal goes to that extension;
- autonomy: `autonomy.extension` (default `auto`) for the user's extensions, `self.autonomy` for harness-retro;
- every change, refusal and undo goes to `<state>/ext/<name>/CHANGELOG.md` (`/retro ext log <name>`); harness-retro's own stay in `<state>/self/CHANGELOG.md`.

Session batches propose extension changes for the user's extensions (run skill, step 4b). Signals about an extension (`load-failed` from the check, `auto-reverted`, `ineffective`, feedback with `--extension`) start an extension pass for it (`skills/self/SKILL.md`, mode `extension`), by the same rules as the self pass below.

## Self-improvement (`selfImprove`, on by default)

The extension runs in its author's daily work, so it also reviews and fixes itself. Self-improvement is the extension pipeline above for `extension:harness-retro`, with more signals and stricter gates. `self …` commands are aliases of `ext …` for it; a ledger entry of kind `self` from before is read as `kind: extension, extension: harness-retro`.

1. **Signals** (`lib/self.js`, `lib/self-signals.js`; no model call), stored in `<state>/self/signals.json`, each recorded once:
   - analyzer runs (`<state>/runs/<n>`, `batches/<n>/result.json`, `run.log`): tool errors (`run-error`), failed calls of this CLI (`cli-refusal`), failed or timed-out batches (`batch-failed`), batches with no proposal (`empty-batch`, context only), runs above `self.expensiveTokens` or `self.expensiveMinutes` (`expensive`);
   - the ledger: `rejected`, `reverted`, `expired`, `ineffective`/recurred proposals, applied files the user edited by hand (`hand-edited`, a hash check);
   - the user: the optional "Why?" on Reject and Undo in `/retro` (stored as `feedback` on the proposal), `/retro feedback <text>` and the menu item "Send feedback about retro";
   - sessions that mention `/retro` or harness-retro, or edit files of the extension or its state: triage puts them in tier `self`, so they never reach a normal batch (`user-session`);
   - a refused self change (`gate-refused`).
2. **When.** `tick` runs the self pass only when no session batch is due: on user feedback at once, otherwise when the open signal weight is ≥ `self.minSignals` (3) or the oldest signal waited `self.maxWaitHours` (24), and at most once per `self.minIntervalHours` (24). `/retro self run` forces it. The status bar shows `retro ⟳ self`.
3. **The pass** (`skills/self/SKILL.md`) gets `signals.md`, `self-changes.md`, `extension.md` (file map and current config) and a `snapshot/` of the extension, with the same runner and model settings and a `self.maxRunMinutes` (30) limit. For each change it calls `self propose --signals S1,S2`, edits the printed work copy (`<state>/ext/harness-retro/<id>/work/`), runs the tests there, and calls `self finish`.
4. **Gates**, enforced by the CLI (`lib/ext-gates.js` with `lib/self-guard.js`), on top of the extension gates:
   - only these paths: `skills/*/*.md`, `lib/*.js`, `cli.js`, `index.ts`, `AGENTS.md`, `test/**`; never `lib/self-guard.js`, `lib/ext-gates.js`, `lib/self-gates.js`, `LICENSE`, `package.json`; no deleted files;
   - every block between `SAFETY:BEGIN <name>` and `SAFETY:END <name>` (in `skills/run/SKILL.md`, `skills/self/SKILL.md`, `lib/changes.js`, `lib/self.js`, `index.ts`) must stay byte-for-byte the same, whitespace aside: untrusted transcripts, no `.pi/`, secrets as `${VAR}`, backup before apply, the self gates and backups, no self-watching;
   - cost limits in `lib/config.js` defaults (`batch.maxRunMinutes`, `self.maxRunMinutes`, `self.minIntervalHours`, `batch.scanIntervalMinutes`) may only move the cheaper way;
   - a code change (`lib/*.js` except `config.js`, `cli.js`, `index.ts`) needs a test change in the same proposal;
   - with any `.js`/`.ts` change: the full test suite in a copy of the extension with the change applied, then the load check of that copy alone (it must still register `/retro`), then `cli.js help` must run.
   A refusal applies nothing, marks the proposal `rejected` with the reasons, and records a `gate-refused` signal.
5. **Apply.** `self.autonomy` `auto` (default) applies after the gates; `ask` leaves it `open` in `/retro`, and Apply runs the gates again. Before applying, each touched file is backed up to `<state>/backups/<id>/`; a change that needs a restart (code or `config.js`) also copies the whole extension to `harness-retro.bak` next to it, unless one exists (it holds the last confirmed version). Undo in `/retro` restores the files. Every change, refusal and undo is appended to `<state>/self/CHANGELOG.md` (`/retro self log`, History → "Self-change log"). History lists self changes in their own group.
6. **Effect.** A self change records the signal keys it addresses. When a signal with the same key arrives after it was applied, the next pass sees it `recurred` in `self-changes.md` and revises it with `--revises`.

**Roll back by hand**, when an extension no longer loads: close the agent, delete `~/.explyt/extensions/<name>` (or `<name>.ts`), rename `<name>.bak` (or `<name>.ts.bak`) back, start again. For harness-retro that is `harness-retro.bak`. Set `"selfImprove": false` or `"extensions": { "improve": "off" }` in `<state>/config.json` to stop further changes.

## UI

- **Status bar**: `retro ✓`, `retro ⟳ analyzing` / `⟳ self` / `⟳ extension`, `retro N new`, `retro ! N action(s)`, `retro N to review`, `retro ✗ last run failed`, `retro off`.
- **`/retro`**: a select of the waiting items, then Run analysis now, History, Send feedback, Settings. Every option says what it does after an em dash ("Undo — put the files back as they were; …"), because `ctx.ui.select` shows plain strings only. History is grouped by component kind; harness-retro's own changes are "retro itself".
- **Settings** reuse what `/settings` is built from: pi-tui `SettingsList` (search, Enter/Space cycles a value, the selected row's description in the theme's dim colour, the "Type to search · Enter/Space to change · Esc to cancel" hint), the engine's `getSettingsListTheme`/`getSelectListTheme` and `DynamicBorder`, hosted by `ctx.ui.custom`. Choices and the model open a submenu with the same layout as the engine's `SelectSubmenu` (title, muted description, `SelectList` with descriptions, ✓ on the active value, "Enter to select · Esc to go back"); the engine does not export that class, so `lib/settings-ui.js` rebuilds it from the exported parts. Numbers and text use pi-tui `Input` in the same frame, notes `ctx.ui.editor`. The model list is `/model`'s: "current" (the analysed session's model) first, then the registry's available models.
- The engine has no settings registry an extension can add rows to (`/settings` is a fixed list in `SettingsSelectorComponent`), so retro's settings live in `/retro → Settings`.
- **One source of text**: `lib/settings-schema.js` holds every setting's section, label, description, type, choices and default. The screen, the fallback, `/retro settings` and `cli.js config list` read it; a test checks it covers every key of `DEFAULTS` with the same default. Sections: General; When analysis runs; What it may change without asking; Self-improvement and extensions; Notes.
- **Without a terminal UI** (`ctx.mode !== "tui"`: the IDE over ACP, RPC): Settings is a select whose options read "Batch size: 3 sessions — How many finished sessions of one project start an analysis.", then a select or input whose title holds the full description. `/retro set <key> <value>` and `/retro settings` (the text list) work everywhere.
- Every change saves at once through `config.setKey`, with the CLI's checks; an invalid value shows the error in place and nothing is saved.

## Origin and license

- Adapted from **agentic-retro** by Alex Coote: https://github.com/ac8318740/agentic-retro (npm `agentic-retro` v0.1.4, last commit 2026-10-16).
- Why this one: in the pi package catalog it was the only package that reviews *past* sessions in the background and proposes skill and `AGENTS.md` changes through a ledger with an inbox. Rejected proposals never come back. It was the closest prototype; no package covered workflows or MCP.
- License: MIT. `LICENSE` is the original file and must stay with the code: MIT requires the copyright notice in every copy. MIT allows commercial use, modification and redistribution.

## What changed against the original

Removed:
- the Claude Code and Codex transcript readers, hooks and plugin manifests;
- herdr panes, the GitHub PR output and `gh` sync;
- the `clarity` and `repo-for-agents` categories, the setup and review skills;
- the per-repository opt-in through git config. All projects are on by default; `excludedProjects` opts out.

Changed or added:
- reads Explyt sessions only (`<agent dir>/sessions/<cwd-slug>/*.jsonl`), skips `subagents/` children and the analyzer's own runs, and strips `<system-reminder>` blocks and the "Delegation checkpoint" trailer from user messages;
- four proposal kinds (`skill`, `agents-md`, `workflow`, `mcp`), and the batch agent picks the scope: global (`~/.explyt/...`) or project (`<project>/.explyt/...`, `<project>/AGENTS.md`). It never writes `.pi/`;
- the batch agent never edits files itself. It stages complete files through the CLI, which checks the target, the format and secrets, then applies or queues the change according to the per-kind autonomy (`auto` by default). Every apply keeps a backup, so undo is exact;
- an MCP server that needs a key is added switched off, with `${VAR}` references, as `needs-action` with instructions for the user;
- triggers: `session_shutdown`, plus a scan on session start and every `scanIntervalMinutes`, for IDE sessions and terminals without a clean shutdown. A batch runs at `batch.size` sessions of one project or after `maxWaitHours`;
- the runner is headless `explyt -p` with the run skill, `bypassPermissions`, its own `--session-dir`, and the model and thinking level of the analysed session unless the settings name others. A detached supervisor settles the batch; failures back off;
- the `/retro` menu and the status bar indicator replace the PR and report review.

## Layout

| Path | Role |
|---|---|
| `index.ts` | extension entry: hooks, status bar, `/retro` menu; heavy work goes to the CLI in a detached process |
| `settings-screen.ts`, `lib/settings-ui.js`, `lib/settings-schema.js` | the Settings screen (engine components), its fallback, and the one description of every setting |
| `cli.js` | every operation; the batch agent uses `propose`, `stage`, `finish` |
| `lib/queue.js` | finds and queues finished sessions, triage, decides when a batch is due |
| `lib/runner.js` | prepares a batch folder, builds the `explyt -p` command, supervises the run |
| `lib/changes.js` | stages, checks, applies, undoes proposals; backups |
| `lib/ledger.js`, `lib/config.js`, `lib/status.js` | state files and labels |
| `lib/transcript.js` | session parsing, component attribution, retries, corrections, discoveries |
| `lib/components.js` | component files and editability, rules in context, earlier-fix checks |
| `lib/digest.js`, `lib/inventory.js` | what the batch agent reads |
| `lib/extensions.js` | the user's extensions: inventory, user-made check, what each registers, the cached load check |
| `lib/ext.js` | the change pipeline for any extension: propose, finish, apply, undo, verify after start |
| `lib/ext-gates.js`, `lib/self-guard.js` | the gates of an extension change, and harness-retro's extra ones; a self change may never edit them |
| `lib/self.js`, `lib/self-signals.js`, `lib/self-log.js` | signals per extension, the extension and self passes, the changelogs |
| `lib/self-gates.js` | copying and diffing extension trees |
| `skills/run/` | the batch agent's instructions (`SKILL.md`, `reference.md`) |
| `skills/self/` | the self pass's instructions |

State lives outside the extension in `~/.explyt/harness-retro/`: `config.json`, `ledger.json`, `queue.json`, `processed.json`, `batches/<n>/` (digests, `run.log`, `result.json`), `proposals/<id>/` (staged files, details), `backups/<id>/`, `runs/<n>/` (the analyzer's own sessions).

## Test

```bash
npm test                         # node --test, sandboxed: never touches ~/.explyt
explyt extensions check          # must print "harness-retro loads"
node cli.js status --json        # live state
node cli.js run --project <dir>  # start a batch now
node cli.js config list          # every setting with its description
```

`test/engine-ui.js` loads the installed agent's pi-tui and theme modules, so `test/settings.test.js` renders the real Settings screen headlessly and checks widths, the dim description and the keys; those tests are skipped where the agent is not installed.

After a code change run the tests, then `explyt extensions check`. A running terminal session picks up an edit with `/reload`; an IDE needs a restart.
