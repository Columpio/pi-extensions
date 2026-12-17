# privateer-speak

Voice for [Pi](https://pi.dev) coding agents: `/speak` reads the agent's answers aloud.
One command, two modes — a per-chat toggle and a settings menu. Speech is local-first:
the bundled Silero provider auto-spawns a local Python server, so nothing leaves the
machine and no API key is needed.

> **This is a fork.** The original is
> [privateer-agent/privateer-speak](https://github.com/privateer-agent/privateer-speak) by
> Patrick (zahnno), MIT; this copy is based on its `v0.8.0`. It is a cut-down rework for speech
> output only: the voice-input commands (`/talk`, dictation, moods, spoken commands, the voice
> browser) and the test suite are removed, the local Silero provider and its server are added, and
> `/speak`, its menu and Windows playback are rewritten. For the full package use the original.

- **Per chat, off by default**: every new chat, `/resume` and `/reload` starts muted.
  `/speak` switches this chat on (and immediately reads the last answer); `/speak` again
  switches it off and stops the voice at once.
- **Streaming**: sentences are spoken as they are written, not after the whole turn —
  synthesis runs ahead of playback, playback stays in order.
- **Plays to the end**: a new turn does not cut the previous answer off. Only `/speak`
  (off), closing the CLI or, with `stopOnType` on, your first keystroke stops it.
- **UI sessions only**: headless runs (`-p`, rpc, json) and subagents never speak.
- **Failures are a notify, never a throw**: the answer is already on screen.

## Install

Copy this directory into the agent's extensions directory. In Explyt CLI that is
`~/.explyt/extensions/privateer-speak`, with the config at `~/.explyt/speak.json`.

Out of the box the extension speaks with the system voice. For the Silero voice, set the server
up as described below and add the provider to `~/.explyt/speak.json`:

```json
{
  "provider": "silero",
  "providers": { "silero": { "type": "silero-local", "voice": "kseniya", "responseFormat": "wav" } }
}
```

`pi install npm:privateer-speak` installs the original package, not this fork.

## Use

```
/speak              toggle speech for this chat (on: reads the last answer right away)
/speak settings     the settings menu
```

The menu: ↑/↓ select, ←/→ change any value, Esc closes. Every item has a description.
Voice, volume and rate play a **live demo** — real synthesis with the current settings;
a new demo aborts the previous one.

| item | values |
|---|---|
| Голос | the provider's voices (Silero: baya, kseniya, xenia) |
| Громкость | 5–100%, step 5% |
| Скорость | 0.8 / 1 / 1.2 / 1.5 / 2× |
| Озвучивать | финальный ответ / все сообщения |
| Потоково | вкл / выкл |
| Стоп при вводе | вкл / выкл |
| Таймаут сервера | 5 / 10 / 20 / 30 мин простоя до выгрузки |

Without a TUI the menu is unavailable; edit the config files directly (below).

## The local Silero server

The `silero-local` provider (`server/silero_server.py`) runs Silero v5_6_ru on
`127.0.0.1:8765`:

- **Auto-spawn** on the first speech of any CLI; several CLIs share one server.
- **Auto-unload** after the idle timeout (default 10 min, configurable in the menu or
  `~/.explyt/silero-tts.json`); the next speech spawns it again.
- **No windows**: the server runs under `pythonw.exe`, hidden.
- **Russian front-end** (`server/normalize.py`): numbers, units, roman numerals, currency,
  percentages and case agreement via `ru-normalizr`; English words via espeak-ng IPA →
  Cyrillic adaptation with stress; stress/ё/homographs via RUAccent; markdown, paths and
  punctuation become spoken pauses. Long texts are chunked at sentence boundaries.

`~/.explyt/silero-tts.json`: `{ "port": 8765, "idleMinutes": 10, "threads": 4, "model": "v5_6_ru" }`.
An optional `"python"` key names the interpreter to run the server with; the default is the
one in `server/.venv`.

### Setting the server up

The Python environment and the models are not in the repository. Create the environment in
`server/.venv` and install what the server imports:

```
cd server
python -m venv .venv
.venv/Scripts/pip install torch silero soundfile numpy razdel ruaccent ru-normalizr phonemizer espeakng-loader onnxruntime
```

(`.venv/bin/pip` outside Windows.) There is no pinned requirements file yet; the list above is
what `silero_server.py` and `normalize.py` import, and it runs for me on Python 3.13. The first
utterance downloads the Silero and RUAccent models, about 500 MB.

The models and some of these packages have their own terms: the Silero models are
CC BY-NC-SA 4.0 (non-commercial use only), `phonemizer` and espeak-ng are GPL-3.0.

## Config

`~/.pi/speak.json` (Explyt: `~/.explyt/speak.json`):

```json
{
  "provider": "silero",
  "maxChars": 0,
  "stream": true,
  "announce": false,
  "scope": "all",
  "chime": "off",
  "unfocused": "speak",
  "providers": {
    "silero": { "type": "silero-local", "voice": "kseniya", "rate": 1, "volume": 1 },
    "local": { "voice": "Samantha", "rate": 1.3 },
    "openai-compatible": {
      "baseUrl": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "model": "tts-1",
      "voice": "alloy",
      "rate": 1.2
    }
  }
}
```

The on/off state is **not** in this file — it is per-chat, in memory. `enabled` in the
file is ignored.

- `maxChars`: spoken-summary cap in characters, cut at a sentence boundary; `0` = full.
- `stream`: speak sentences as they arrive (default) vs once the turn ends.
- `scope`: `"all"` speaks every assistant message as it streams; `"last"` only the
  message the turn ends on.
- `announce`: say what tools are running ("Running npm.").
- `chime`: a sound when the turn ends, speech or no speech, after any speech: `"off"`,
  a built-in (`ping`, `chime`, `knock`), or a path to your `.wav`/`.mp3`/`.aiff`/`.ogg`.
- `unfocused`: `"speak"` (default) or `"quiet"` — a background window leaves its answers
  to the focused one (needs a terminal that reports focus).
- `stopOnType`: `true` cuts the voice on your first printable keystroke — you start typing
  the next prompt and the old answer stops. Default `false`: speech plays on while you type.
- Per provider: `voice`, `rate`, `volume` (0..1), and for endpoints `baseUrl`,
  `apiKeyEnv` (preferred — keeps the key out of the file) or `apiKey`, `model`,
  `responseFormat` (`wav` for the local Silero server, `mp3` default).

### Adding a provider

Add an entry under `providers` with a `type` and reload; engines are synced from the file
on load and whenever settings open:

| type | what it is |
|---|---|
| `silero-local` | the bundled local Silero server (auto-spawn) |
| `openai-compatible` | anything serving `POST /audio/speech`: OpenAI, LocalAI, openedai-speech, a proxy |
| `elevenlabs` | ElevenLabs' own API (`ELEVENLABS_API_KEY`) |

## Provider resolution

1. Your explicit `provider` pick, if it's available.
2. The most recently registered provider whose `preferWhen()` is true (how a host makes
   "signed in → use the account's TTS" automatic without stomping your pick).
3. The first available provider — the local engine, so an unconfigured install talks.

## Registering a provider (hosts)

```ts
import { registerSpeechProvider } from "privateer-speak";

registerSpeechProvider(
  {
    id: "my-tts",
    label: "My TTS",
    privacy: "local", // "local" | "confidential" | "zdr" | "standard"
    defaultVoice: "ada",
    voices: async () => [{ id: "ada", description: "female · warm" }],
    available: () => true,
    fetchSpeech: async (text, { voice, rate, signal }) => ({
      data: await synthesize(text, voice, rate, signal), // Uint8Array
      format: "mp3",
    }),
  },
  { preferWhen: () => haveCredentials() },
);
```

Providers implement either `fetchSpeech` (return bytes; pi-speak plays them) or `speak`
(own the utterance; return a stoppable handle). A streaming answer arrives as several
short utterances, so `fetchSpeech` is called repeatedly and its `signal` matters:
pi-speak synthesizes up to two clips ahead of the voice and aborts the rest on cancel.

## License

MIT. The original code is copyright (c) 2026 Patrick (zahnno), see `LICENSE`; the changes of
this fork are copyright (c) 2026 Yurii Kostyukov, under the MIT license in the repository root.
