# My agent extensions

Personal extensions written against the [Pi coding agent](https://github.com/earendil-works/pi)
extension API. I run them in the Explyt CLI, whose extensions directory is `~/.explyt/extensions`,
and that is the only place they are tested.

Two of them are mine. Three directories and one file are forks of other people's work, changed for
my setup; each one names its original below, and [`NOTICE.md`](NOTICE.md) gives the exact base
version and the license of every original.

| Extension | What it does | Status | Origin |
|---|---|---|---|
| [`privateer-speak/`](#privateer-speak) | Reads the agent's answers aloud, with a local Russian voice | in use | fork of [privateer-agent/privateer-speak](https://github.com/privateer-agent/privateer-speak) |
| [`pi-scoped-models-extra-info/`](#pi-scoped-models-extra-info) | Model picker ranked by benchmark score, with automatic fallback | in use | fork of [kdejaeger/pi-scoped-models-extra-info](https://github.com/kdejaeger/pi-scoped-models-extra-info) |
| [`pi-note.ts`](#pi-notets) | A note pinned above the prompt | in use | copy of a file from [AVGVSTVS96/dotfiles](https://github.com/AVGVSTVS96/dotfiles) |
| [`orca-subagent-bridge.ts`](#orca-subagent-bridgets) | Keeps an Orca pane "working" while subagents run | in use | mine |
| [`harness-retro/`](#harness-retro) | Reviews finished sessions and fixes the skills, rules and extensions they used | **WIP** | adapted from [ac8318740/agentic-retro](https://github.com/ac8318740/agentic-retro) |
| [`at-include-ignored.ts`](#at-include-ignoredts) | `@` completion that also offers git-ignored files | **WIP** | mine |

## Installation

Copy the file or the directory of the extension you want into `~/.explyt/extensions`, then restart
the agent. A top-level `*.ts` file is one extension; a directory is one extension, loaded through
the `pi.extensions` field of its `package.json` or its `index.ts`. No `npm install` is needed: the
extensions import only the agent's own packages and Node built-ins. `privateer-speak` additionally
needs a Python environment and a config entry, described in [its README](privateer-speak/README.md).

If your extensions directory is empty you can clone the whole repository into it instead:

```bash
git clone https://github.com/Columpio/pi-extensions ~/.explyt/extensions
```

A clone loads everything, the two WIP extensions included. Before the restart, turn them off in
`~/.explyt/settings.json`:

```json
{ "extensions": { "disabled": ["harness-retro", "at-include-ignored.ts"] } }
```

This matters for `harness-retro`: it is on by default once loaded, starts background agent runs
with permission prompts bypassed, and applies its changes to your skills, rules and extensions
without asking unless you change its settings.

For plain Pi the directory is `~/.pi/agent/extensions`. I have not run these there, and some will
not work as they are: `harness-retro` and `orca-subagent-bridge.ts` read Explyt session entries,
`privateer-speak` and `pi-scoped-models-extra-info` keep their settings under `~/.explyt`, and
`router/auto` needs a host that lets an extension register a virtual model.

## Extensions

### `privateer-speak/`

`/speak` reads the agent's answers aloud. Speech is off in every new chat until you turn it on.

- Speaks sentence by sentence while the answer is still streaming: synthesis runs ahead of
  playback, and the order is kept.
- Local Russian voice with no API key: once the Silero provider is set up, its server starts on the
  first utterance, is shared by every open session and exits after an idle timeout. Without that
  setup the extension speaks with the system voice.
- Russian text is prepared before synthesis: numbers, units and currency are spelled out, English
  words are transliterated with stress through espeak-ng, and stress and «ё» are resolved by
  RUAccent.
- On Windows one hidden player process serves the whole session, which removes about a second of
  start-up per utterance and lets the voice stop at once.
- `/speak settings` changes voice, volume, rate and the server timeout, playing a sample with the
  new value; an option stops the voice on the first keystroke.

**Origin.** Fork of [privateer-agent/privateer-speak](https://github.com/privateer-agent/privateer-speak)
by Patrick (zahnno), MIT, based on `v0.8.0`. This is a cut-down rework for speech output only. The
original also has voice input (`/talk`, dictation, moods, spoken commands, a voice browser) and a
test suite. The voice-input commands and the tests are removed here; some speech-to-text provider
code is still in the tree, unused. The Silero provider and its Python server are added, and the
`/speak` command, its menu and Windows playback are rewritten. If you want the full package, use
the original.

### `pi-scoped-models-extra-info/`

`/scoped-models-extra-info` (`Alt+E`) opens a table of the models enabled in your settings.

- One row per model per reasoning level, ranked by the
  [Artificial Analysis](https://artificialanalysis.ai) Intelligence Index; Enter switches the model
  and the reasoning level together.
- When Artificial Analysis has no score for a level, the table shows an estimate bounded by the
  neighbouring scored levels instead of a blank.
- A model that returned an error in any session during the last hour is shown in red; a provider
  capacity error marks every model of that provider on the same gateway.
- Adds a virtual model `router/auto` that sends each of your requests to the top healthy row and
  moves to the next one after a model error; tool calls within a request stay on the same model.
- Works without a key, with `—` in the index column. With a key, the catalog is fetched again only
  when a model it has not seen appears.

**Origin.** Fork of [kdejaeger/pi-scoped-models-extra-info](https://github.com/kdejaeger/pi-scoped-models-extra-info)
by Koen de Jaeger, based on `v1.3.0`. The original shows prices, context window and thinking levels
and sorts by price; this fork drops those columns in favour of the per-level ranking, error marking
and `router/auto`, and reads the Artificial Analysis key from a file. The original carries no
license at this version (it was MIT up to 1.0.5), so see [`NOTICE.md`](NOTICE.md) before reusing
it. Error marking by provider assumes a gateway that names models as `<creator>/<model>`. A
gateway's router models get a score only if you list their bounds in a local file, described in
[its README](pi-scoped-models-extra-info/README.md).

### `pi-note.ts`

`/note <text>` pins one note above the input editor.

- The note is stored as a custom session entry, so it never enters the model's context.
- It belongs to the session, not to a branch: switching branches with `/tree` cannot lose it.
- Prefixes get colours that follow the theme: `/note :recap: …` or `/note [TODO] …`, with a
  per-note override such as `[recap:orange]`. `/note` with no text opens a multi-line editor.
- `/notes` browses notes of this session, this project or all projects and restores the chosen
  one; `/note-pop` puts the note text into the prompt; `/note-clear` removes it.

**Origin.** A copy of [`pi-note.ts`](https://github.com/AVGVSTVS96/dotfiles/blob/main/pi/.pi/agent/extensions/pi-note.ts)
by Bassim Shahidy, version 1.5. The only change is a few added lines that publish the first line of
the note as a `pi-note:title` event, for an extension that sets the terminal title. The original
has no license; see [`NOTICE.md`](NOTICE.md).

### `orca-subagent-bridge.ts`

Makes [Orca](https://github.com/stablyai/orca) show a pane as working for as long as the agent's
subagents run.

- Explyt records a subagent's start and exit only as session entries, while Orca's status extension
  listens for events. The bridge replays those entries as the events Orca expects.
- It scans right after each tool result, so Orca sees a child before the turn can settle, and once
  a second in between.
- It cannot break the agent: every emit is guarded, and children recorded before the process
  started are not reported as running.

**Origin.** Mine.

### `harness-retro/`

**WIP.** The goal: the agent should not repeat a session's mistakes and detours next time.

- Reviews finished sessions in the background and edits the components they used: skills,
  workflows, `AGENTS.md` and global rules, MCP servers and the user's own extensions.
- Triage costs no model call: a session with no component and no errors, retries or corrections is
  marked processed and never reaches a review.
- The reviewing agent is instructed not to change the target files itself. It stages complete
  files through a CLI that checks the target, the format and secrets, keeps a backup of each file,
  and applies or queues the change according to the setting for that kind of change; an undo
  restores the exact files. The instruction is a rule in its prompt, not a sandbox: the review run
  has permission prompts bypassed.
- It tracks whether a fix held: a proposal stores the error signatures of its component, and a
  recurrence sends it back for revision.
- Extensions, this one included, change only through gates: protected blocks stay unchanged, a code
  change needs a test change, the tests and a load check run on a copy, and an extension that fails
  after a restart is reverted.

**Why WIP.** It works only with Explyt sessions and starts its reviews with `explyt -p`. Two of its
84 tests fail against the current agent version: one expects a hint text of the settings screen
that has changed, and the other fails because the self-improvement gate reruns the suite and sees
that failure. While they fail, the gate refuses every code change to the extension itself. It is
switched off in my own setup. There is no user guide yet; [`harness-retro/AGENTS.md`](harness-retro/AGENTS.md)
is the design document.

**Origin.** Adapted from [agentic-retro](https://github.com/ac8318740/agentic-retro) by Alex Coote,
MIT, `v0.1.4`. The session queue, the digest and the ledger of proposals with an inbox are its
design. Most of the code is rewritten for Explyt sessions; the extension pipeline, the
self-improvement gates and the settings screen are new. The original also supports Claude Code and
Codex and opens GitHub pull requests; that is removed here.

### `at-include-ignored.ts`

**WIP.** `@` file completion that also offers files excluded by `.gitignore`.

- The built-in completion never shows a build output, a vendored directory or a local `.env`,
  because it honours the ignore rules. This provider answers `@` itself and ignores only the
  version-control rules.
- Directories that are never worth mentioning stay hidden: `.git`, `node_modules`, `.gradle`,
  `.idea`, `.kotlin`, `.venv`, `target`.
- It uses the `fd` binary the agent already ships. The candidates are picked by name (an exact
  name, then a prefix, then a substring) and shown in fuzzy-match order.
- Every other completion, slash commands included, is passed to the built-in provider unchanged.

**Why WIP.** It is switched off in my own setup and has no tests.

**Origin.** Mine.

## Earlier extensions

`notify-on-idle`, `tab-title-status`, `auto-collapse` and a fork of
[JoshTickles/pi-failover](https://github.com/JoshTickles/pi-failover) (Josh Angel, MIT) used to
live here. I no longer use them; they remain in the history, last present at commit
[`a270585`](https://github.com/Columpio/pi-extensions/tree/a270585).

## License

My own code and my changes to the forks are under the MIT license, see [`LICENSE`](LICENSE). The
forked code stays under the terms of its authors: `privateer-speak/` and `harness-retro/` are MIT
and keep their original license files; `pi-scoped-models-extra-info/` and `pi-note.ts` come from
originals with no license. [`NOTICE.md`](NOTICE.md) has the details.
