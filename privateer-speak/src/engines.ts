/**
 * Engines you add yourself: any entry under speak.json `providers` with a `type` becomes
 * a speech provider of that id, next to the built-ins and whatever the host registers.
 *
 *   "providers": {
 *     "kokoro": { "type": "openai-compatible", "label": "Kokoro (this machine)",
 *                 "baseUrl": "http://localhost:8880/v1", "model": "kokoro", "privacy": "local" },
 *     "elevenlabs": { "type": "elevenlabs", "apiKeyEnv": "ELEVENLABS_API_KEY" }
 *   }
 *
 * An engine speaks unless it says `"speech": false`, and transcribes when it names an
 * `sttModel`, so one OpenAI entry can do both while Groq only listens.
 *
 * Entries without a `type` stay what they always were: your voice and rate for a
 * provider someone else registered. Presets are what the "add a provider" picker offers,
 * so nobody has to know a base URL or a model id to get started.
 */

import type { ProviderPrefs, SpeakConfig } from "./config.ts";
import { registerSpeechProvider, registerTranscriptionProvider } from "./registry.ts";
import {
  elevenLabsProvider,
  elevenLabsSttProvider,
  ELEVENLABS_DEFAULT_MODEL,
  ELEVENLABS_DEFAULT_STT_MODEL,
} from "./providers/elevenlabs.ts";
import { openAICompatibleProvider } from "./providers/openaiCompatible.ts";
import { sileroLocalProvider } from "./providers/sileroLocal.ts";
import { openAICompatibleSttProvider } from "./providers/openaiCompatibleStt.ts";

export interface EnginePreset {
  /** Suggested provider id (and the config key it's saved under). */
  id: string;
  label: string;
  /** One line for the picker: what it is and what it costs you. */
  blurb: string;
  engine: ProviderPrefs;
  /** The env var most people already have for it. */
  keyEnv?: string;
  /** Asked for when adding: a URL the user's own server listens on. */
  asksForUrl?: boolean;
  /** Asked for when adding: the transcription model id the server expects. */
  asksForSttModel?: boolean;
}

export const ENGINE_PRESETS: EnginePreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    blurb: "gpt-4o-mini-tts, 11 voices · cloud, needs an API key",
    keyEnv: "OPENAI_API_KEY",
    engine: { type: "openai-compatible", label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini-tts", privacy: "standard" },
  },
  {
    id: "elevenlabs",
    label: "ElevenLabs",
    blurb: "your voice library, with descriptions and free previews · cloud, needs an API key",
    keyEnv: "ELEVENLABS_API_KEY",
    engine: { type: "elevenlabs", label: "ElevenLabs", model: ELEVENLABS_DEFAULT_MODEL, privacy: "standard" },
  },
  {
    id: "kokoro",
    label: "Kokoro on this machine",
    blurb: "54 voices, runs locally (Kokoro-FastAPI) · free, nothing leaves the machine",
    asksForUrl: true,
    engine: { type: "openai-compatible", label: "Kokoro (local)", baseUrl: "http://localhost:8880/v1", model: "kokoro", privacy: "local" },
  },
  {
    id: "custom",
    label: "Another OpenAI-compatible endpoint",
    blurb: "anything serving POST /audio/speech: LocalAI, openedai-speech, a proxy…",
    asksForUrl: true,
    engine: { type: "openai-compatible", privacy: "standard" },
  },
];

/** What "add a transcription provider" offers. Same shape; the engine names an sttModel. */
export const STT_PRESETS: EnginePreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    blurb: "gpt-4o-mini-transcribe, gpt-4o-transcribe, whisper-1 · cloud, needs an API key",
    keyEnv: "OPENAI_API_KEY",
    engine: { type: "openai-compatible", label: "OpenAI", baseUrl: "https://api.openai.com/v1", sttModel: "gpt-4o-mini-transcribe", privacy: "standard" },
  },
  {
    id: "groq",
    label: "Groq",
    blurb: "Whisper Large v3 (Turbo), very fast · cloud, needs an API key",
    keyEnv: "GROQ_API_KEY",
    engine: { type: "openai-compatible", label: "Groq", baseUrl: "https://api.groq.com/openai/v1", sttModel: "whisper-large-v3-turbo", speech: false, privacy: "standard" },
  },
  {
    id: "elevenlabs",
    label: "ElevenLabs",
    blurb: "Scribe · cloud, needs an API key",
    keyEnv: "ELEVENLABS_API_KEY",
    engine: { type: "elevenlabs", label: "ElevenLabs", sttModel: ELEVENLABS_DEFAULT_STT_MODEL, privacy: "standard" },
  },
  {
    id: "whisper-local",
    label: "Whisper on this machine",
    blurb: "a local server (speaches, faster-whisper-server, LocalAI) · free, nothing leaves the machine",
    asksForUrl: true,
    asksForSttModel: true,
    engine: { type: "openai-compatible", label: "Whisper (local)", baseUrl: "http://localhost:8000/v1", sttModel: "Systran/faster-whisper-small", speech: false, privacy: "local" },
  },
  {
    id: "custom-stt",
    label: "Another OpenAI-compatible endpoint",
    blurb: "anything serving POST /audio/transcriptions",
    asksForUrl: true,
    asksForSttModel: true,
    engine: { type: "openai-compatible", speech: false, privacy: "standard" },
  },
];

/**
 * Register every engine declared in config, and drop the ones that were removed since.
 * Cheap and idempotent, so callers run it whenever a picker opens. `readConfig` is read
 * at call time by each provider, so edits to an engine apply without re-registering.
 */
export function createEngineSync(readConfig: () => SpeakConfig, fetchImpl: typeof fetch = fetch): () => string[] {
  // Keyed by id and role, with the shape that decides what gets built: a change of
  // type, label or privacy rebuilds the provider; everything else is read per call.
  const live = new Map<string, { shape: string; unregister: () => void }>();
  const put = (key: string, shape: string, register: () => () => void): void => {
    if (live.get(key)?.shape === shape) return;
    live.get(key)?.unregister();
    live.set(key, { shape, unregister: register() });
  };
  return () => {
    const declared = Object.entries(readConfig().providers ?? {}).filter(
      ([, p]) => p?.type === "openai-compatible" || p?.type === "elevenlabs" || p?.type === "silero-local",
    );
    const seen = new Set<string>();
    for (const [id, prefs] of declared) {
      const read = (): ProviderPrefs => readConfig().providers?.[id] ?? {};
      const identity = { id, label: prefs.label ?? id, privacy: prefs.privacy ?? "standard" } as const;
      const shape = JSON.stringify([prefs.type, identity.label, identity.privacy]);
      if (prefs.speech !== false) {
        seen.add(`speech:${id}`);
        put(`speech:${id}`, shape, () =>
          registerSpeechProvider(
            prefs.type === "elevenlabs" ? elevenLabsProvider(read, fetchImpl, identity)
              : prefs.type === "silero-local" ? sileroLocalProvider(read, fetchImpl, identity)
              : openAICompatibleProvider(read, fetchImpl, identity),
          ),
        );
      }
      if (prefs.sttModel) {
        seen.add(`stt:${id}`);
        put(`stt:${id}`, shape, () =>
          registerTranscriptionProvider(
            prefs.type === "elevenlabs" ? elevenLabsSttProvider(read, fetchImpl, identity) : openAICompatibleSttProvider(read, fetchImpl, identity),
          ),
        );
      }
    }
    for (const [key, entry] of live) {
      if (seen.has(key)) continue;
      entry.unregister();
      live.delete(key);
    }
    return declared.map(([id]) => id);
  };
}
