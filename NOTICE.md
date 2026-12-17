# Third-party code in this repository

Three directories and one file here started as other people's work. This file records where each
came from, the exact version it is based on, and the terms it is under. The root `LICENSE` (MIT,
Yurii Kostyukov) covers only the code written in this repository and the modifications listed
below; it does not change the terms of the original code.

| Path | Original | Author | Based on | Original license |
|---|---|---|---|---|
| `privateer-speak/` | [privateer-agent/privateer-speak](https://github.com/privateer-agent/privateer-speak) | Patrick (zahnno) | tag `v0.8.0`, commit `714b712` | MIT |
| `harness-retro/` | [ac8318740/agentic-retro](https://github.com/ac8318740/agentic-retro) | Alex Coote | tag `v0.1.4`, commit `2379e43` | MIT |
| `pi-scoped-models-extra-info/` | [kdejaeger/pi-scoped-models-extra-info](https://github.com/kdejaeger/pi-scoped-models-extra-info) | Koen de Jaeger | tag `v1.3.0`, commit `e9d32cb` | none at this version, see below |
| `pi-note.ts` | [AVGVSTVS96/dotfiles](https://github.com/AVGVSTVS96/dotfiles/blob/main/pi/.pi/agent/extensions/pi-note.ts) | Bassim Shahidy | commit `5c0b099` | none, see below |

## MIT-licensed originals

`privateer-speak/LICENSE` and `harness-retro/LICENSE` are the original license files with the
original copyright notices. They stay with the code, as MIT requires. The modifications made in
this repository are under the root `LICENSE`.

- **`privateer-speak/`** is a cut-down, speech-output-only rework. Removed: the voice-input
  commands (`/talk`, dictation, moods, spoken commands, the voice browser) and the test suite; some
  speech-to-text provider code remains, unused. Added: the local Silero
  provider and its Python server (`src/providers/sileroLocal.ts`, `server/`). Rewritten: the
  `/speak` command and its settings menu, Windows playback.
- **`harness-retro/`** keeps the design of agentic-retro: a queue of finished sessions, a digest, a
  background review and a ledger of proposals. Most of the code is rewritten for Explyt sessions;
  the extension pipeline, the self-improvement gates and the settings screen are new. The readers
  for Claude Code and Codex, the hooks, the GitHub pull request output and the setup and review
  skills are removed. `harness-retro/AGENTS.md` lists the differences in full.

## Originals without a license

These two are published with attribution, but their authors have not granted a license for the
version used here, and that includes the right to redistribute it. They are here as public forks
of public code, in good faith and without the authors' explicit permission. The MIT license of
this repository applies only to the lines changed here. If you want to reuse the original code,
ask its author. If you are the author and want the code removed or attributed differently, open an
issue and it will be done.

- **`pi-scoped-models-extra-info/`**. The original was MIT-licensed up to version 1.0.5 (a
  `LICENSE` file in tags `v1.0.0` and `v1.0.1`, `"license": "MIT"` in `package.json` and on npm).
  The author later removed the license file and the field; version 1.3.0, which this copy is based
  on, carries no license. Changed here: `index.ts` and `README.md`. `package.json`,
  `package-lock.json` and `screenshot.png` are the original files.
- **`pi-note.ts`**. The original is a file in a personal dotfiles repository with no license. This
  copy adds sixteen lines: it publishes the first line of the note as the `pi-note:title` event.
  The 531 lines of the original are unchanged.

## Not included, but downloaded when you set up `privateer-speak`

Nothing below is stored in this repository. The local speech server fetches or imports it on your
machine, under its own terms:

- Silero TTS models: [snakers4/silero-models](https://github.com/snakers4/silero-models),
  CC BY-NC-SA 4.0, non-commercial use only.
- RUAccent models and the `ruaccent`, `ru-normalizr`, `razdel` packages: see each package.
- `phonemizer`: GPL-3.0. `espeak-ng`, loaded through `espeakng-loader`: GPL-3.0.
