# pi-scoped-models-extra-info

> Interactive table of your pi coding agent's scoped models, one row per reasoning level, ranked by the optional Artificial Analysis Intelligence Index, with recent-error marking and an automatic fallback model.

> **This is a fork.** The original is [kdejaeger/pi-scoped-models-extra-info](https://github.com/kdejaeger/pi-scoped-models-extra-info) by Koen de Jaeger; this copy is based on its `v1.3.0`. The fork drops the price, context-window and thinking-level columns and the price sorts, and adds per-level rows with estimated scores, recent-error marking, the `router/auto` model and a key file. The original carries no license at this version; see `NOTICE.md` in the repository root.

![Screenshot](screenshot.png)

The screenshot is the original's and shows its table; the columns of this fork differ.

## Features

- **Rich model table** — shows all your enabled (scoped) models in one view
- **Columns**: model slug, reasoning level, the AA Intelligence Index, input modalities
- **Sortable** — press `m` (model) or `a` (AA index); the default is the AA index, highest first
- **Model switching** — press Enter on any row to switch to that model
- **All reasoning levels by default** — one row per model per supported reasoning level (Reasoning column); Enter switches both model and reasoning level. Press `r` to collapse to the session's current level only
- **Recent-error highlighting** — rows whose model returned an error in any session within the last hour are shown in red (read from the session JSONL logs). A "No provider is currently available" (503 capacity) error marks the whole sub-provider on the same gateway, e.g. all `o/OpenAI/*` when `o/OpenAI/gpt-6.1-terra` hits it (other gateways stay unaffected). Press `e` to hide all red rows
- **Auto fallback (`router/auto`)** — a virtual model that routes every user request to the top healthy row of this table (model + reasoning). After a model error it sends the request again to the next healthy row, skipping every model that has failed since your last message; this covers errors the agent does not retry by itself, such as a model the gateway refuses, and stops only when every model has failed or the context is too long. Tool continuations stay on the current model (prompt cache). Recovered models (errors older than 1 h) become eligible again. Select via `/model` → `router/auto`. While it is selected, the terminal status bar shows the model and reasoning level of the latest request as `⚠ fallback o/OpenAI/gpt-6.2-astra · high` in place of `router/auto` (it uses Explyt's `fallback` status slot, which its built-in model-fallback extension shares — enable only one of the two)
- **Keyboard navigation** — `↑↓/jk` to move, `Home`/`End` to jump, `q/Esc` to close
- **Optional AA index** — per-thinking-level [Artificial Analysis](https://artificialanalysis.ai) Intelligence Index (if a key is in `~/.explyt/secrets/artificial-analysis.key` or in `AA_API_KEY`); a level with no score shows an estimate bounded by the neighbouring levels

## Installation

### The original, without the changes of this fork

```bash
pi install git:github.com/kdejaeger/pi-scoped-models-extra-info
```

Then reload pi (`/reload`) or restart.

### This fork

Copy this directory into the agent's extensions directory (`~/.explyt/extensions` in Explyt CLI); it is loaded through its `package.json`. In plain Pi an extension can also be kept anywhere and added to `~/.pi/agent/settings.json` as below, but this fork is not tested there: it registers `router/auto` through an API that plain Pi may not have.

```json
{
  "extensions": [
    "~/pi-scoped-models-extra-info/index.ts"
  ]
}
```

## Usage

Run the command:

```
/scoped-models-extra-info
```

Or use the keyboard shortcut: **`Alt+E`**

### Navigation

| Key | Action |
|-----|--------|
| `↑` / `k` | Move selection up |
| `↓` / `j` | Move selection down |
| `Home` | Jump to first model |
| `End` | Jump to last model |
| `PageUp` | Page up through the model list |
| `PageDown` | Page down through the model list |
| `Enter` / `Space` | Switch to selected model |
| `m` | Sort by model |
| `a` | Sort by AA Intelligence Index |
| `f` | Toggle free-models-only filter |
| `e` | Toggle hiding rows with recent errors (red rows) |
| `r` | Toggle all-reasoning-levels view (one row per model per level) |
| `q` / `Esc` | Close table |

## Configuration

### AA Intelligence Index (optional)

The extension can show Artificial Analysis Intelligence Index scores per thinking level. To enable this:

1. Get an API key from [artificialanalysis.ai](https://artificialanalysis.ai)
2. Put the key into the file `~/.explyt/secrets/artificial-analysis.key`, which is read first, or set the environment variable before starting pi:

```bash
export AA_API_KEY="aa_your_key_here"
pi
```

Or add to your `~/.bashrc` / `~/.zshrc`:

```bash
export AA_API_KEY="aa_your_key_here"
```

Without a key the extension still works; the AA index column shows `—`.

### Score bounds for router models (optional)

A gateway's router model, one that picks the real model itself, has no entry in Artificial Analysis. To give it an estimated score, name the weakest and the strongest model it may answer with in `~/.explyt/scoped-models-tiers.json`:

```json
{
  "my-router": [["openai", "small-model", "low"], ["openai", "large-model", "high"]]
}
```

The key is the router's model id; each entry is the Artificial Analysis creator, the model and the reasoning level. The router's row then shows the midpoint with both bounds, and turns red when both bounds have recent errors. Without the file, router models show `—`.

Data credit: index values are sourced from [Artificial Analysis](https://artificialanalysis.ai) and shown under their API terms. Free-tier keys only cover the `/language/models/free` endpoint, which publishes the Intelligence Index and the six capability indices — the old Coding Index was retired by AA.

### What it shows

The table displays only the models you have **enabled/scoped** in your pi `settings.json` (`enabledModels`). If you haven't scoped any models, it shows all available models.

**Reasoning levels** are the ones pi reports as supported for each model.

## Package structure

```
pi-scoped-models-extra-info/
├── index.ts              # Extension source
├── package.json          # Pi package manifest
├── screenshot.png        # Table screenshot
├── test/                 # `npm test`: router/auto inside the installed agent's engine
└── README.md             # This file
```

