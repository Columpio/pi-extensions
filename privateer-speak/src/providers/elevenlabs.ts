/**
 * ElevenLabs, through its own API (it doesn't speak the OpenAI shape):
 *
 *   POST /v1/text-to-speech/{voice_id}   xi-api-key, { text, model_id } → mp3
 *   GET  /v1/voices                       the account's voice library
 *
 * The library is what makes this provider pleasant to pick from: every voice carries
 * the maker's own labels (gender, age, accent, a description, what it's for) and a
 * preview_url, a published sample that costs nothing to play. So the picker can say
 * how each voice sounds AND let you hear it without spending characters.
 *
 * Voice ids are opaque ("21m00Tcm…"), so VoiceInfo.name carries the human name and
 * config stores the id.
 */

import type { SpeechAudio, SpeechProvider, TranscriptionProvider, VoiceInfo } from "../types.ts";
import type { OpenAICompatibleConfig } from "../config.ts";

export const ELEVENLABS_API = "https://api.elevenlabs.io/v1";
export const ELEVENLABS_DEFAULT_MODEL = "eleven_flash_v2_5";

interface LibraryVoice {
  voice_id?: string;
  name?: string;
  description?: string;
  preview_url?: string;
  labels?: Record<string, string | undefined>;
}

/** "female · young · American · calm, clear · narration", from the library's labels. */
export function describeLibraryVoice(v: LibraryVoice): string {
  const l = v.labels ?? {};
  const words = (s: string | undefined) => s?.replace(/[_-]+/g, " ").trim();
  return [words(l.gender), words(l.age), words(l.accent), words(l.description) ?? words(v.description), words(l.use_case ?? l["use case"])]
    .filter((s): s is string => Boolean(s))
    .join(" · ");
}

export function elevenLabsProvider(
  getConfig: () => OpenAICompatibleConfig,
  fetchImpl: typeof fetch = fetch,
  identity: { id?: string; label?: string; privacy?: SpeechProvider["privacy"] } = {},
): SpeechProvider {
  const id = identity.id ?? "elevenlabs";
  const key = (cfg: OpenAICompatibleConfig): string | undefined =>
    (cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined) ?? cfg.apiKey;
  const base = (cfg: OpenAICompatibleConfig): string => (cfg.baseUrl ?? ELEVENLABS_API).replace(/\/+$/, "");
  const model = (cfg: OpenAICompatibleConfig): string => cfg.model ?? ELEVENLABS_DEFAULT_MODEL;
  let library: Promise<VoiceInfo[]> | undefined;

  const loadLibrary = (): Promise<VoiceInfo[]> =>
    (library ??= (async () => {
      const cfg = getConfig();
      const apiKey = key(cfg);
      if (!apiKey) return [];
      const res = await fetchImpl(`${base(cfg)}/voices`, {
        headers: { "xi-api-key": apiKey },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        library = undefined; // let the next open try again
        throw new Error(`ElevenLabs voice list returned ${res.status}`);
      }
      const body = (await res.json()) as { voices?: LibraryVoice[] };
      const m = model(cfg);
      return (body.voices ?? [])
        .filter((v) => v.voice_id)
        .map((v) => ({
          id: v.voice_id!,
          name: v.name ?? v.voice_id!,
          model: m,
          description: describeLibraryVoice(v),
          ...(v.preview_url
            ? {
                preview: async (signal?: AbortSignal): Promise<SpeechAudio> => {
                  const clip = await fetchImpl(v.preview_url!, signal ? { signal } : {});
                  if (!clip.ok) throw new Error(`preview returned ${clip.status}`);
                  return { data: new Uint8Array(await clip.arrayBuffer()), format: "mp3" };
                },
              }
            : {}),
        }));
    })());

  return {
    id,
    label: identity.label ?? "ElevenLabs",
    privacy: "standard",
    model: () => model(getConfig()),
    voices: () => loadLibrary(),
    available: () => Boolean(key(getConfig())),
    fetchSpeech: async (text, { voice, rate, signal, model: picked }): Promise<SpeechAudio> => {
      const cfg = getConfig();
      const apiKey = key(cfg);
      if (!apiKey) throw new Error(`${id}: no API key (set apiKeyEnv or apiKey)`);
      // No voice picked yet: the first in the library, rather than failing.
      const voiceId = voice ?? (await loadLibrary())[0]?.id;
      if (!voiceId) throw new Error(`${id}: no voice — pick one with /speak voice`);
      const res = await fetchImpl(`${base(cfg)}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "xi-api-key": apiKey },
        body: JSON.stringify({
          text,
          model_id: picked ?? model(cfg),
          // ElevenLabs' speed setting spans 0.7–1.2; pace outside that is clamped.
          ...(rate && rate !== 1 ? { voice_settings: { speed: Math.min(1.2, Math.max(0.7, rate)) } } : {}),
        }),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        let detail = "";
        try {
          detail = (await res.text()).slice(0, 200);
        } catch {
          /* status alone will do */
        }
        throw new Error(`ElevenLabs returned ${res.status}${detail ? `: ${detail}` : ""}`);
      }
      return { data: new Uint8Array(await res.arrayBuffer()), format: "mp3" };
    },
  };
}

export const ELEVENLABS_DEFAULT_STT_MODEL = "scribe_v1";

/**
 * ElevenLabs Scribe: POST /v1/speech-to-text, multipart { file, model_id,
 * language_code? } → { text }. It takes no vocabulary prompt, so the hint is unsent.
 */
export function elevenLabsSttProvider(
  getConfig: () => OpenAICompatibleConfig,
  fetchImpl: typeof fetch = fetch,
  identity: { id?: string; label?: string; privacy?: TranscriptionProvider["privacy"] } = {},
): TranscriptionProvider {
  const id = identity.id ?? "elevenlabs";
  const key = (cfg: OpenAICompatibleConfig): string | undefined =>
    (cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined) ?? cfg.apiKey;
  const model = (cfg: OpenAICompatibleConfig): string => cfg.sttModel ?? ELEVENLABS_DEFAULT_STT_MODEL;
  return {
    id,
    label: identity.label ?? "ElevenLabs",
    privacy: "standard",
    defaultModel: () => model(getConfig()),
    models: () => [{ id: ELEVENLABS_DEFAULT_STT_MODEL, name: "Scribe v1" }],
    available: () => Boolean(key(getConfig())),
    transcribe: async (audio, { language, signal, model: picked }) => {
      const cfg = getConfig();
      const apiKey = key(cfg);
      if (!apiKey) throw new Error(`${id}: no API key (set apiKeyEnv or apiKey)`);
      const form = new FormData();
      form.set("file", new Blob([audio.data]), `audio.${audio.format}`);
      form.set("model_id", picked ?? model(cfg));
      if (language) form.set("language_code", language);
      const res = await fetchImpl(`${(cfg.baseUrl ?? ELEVENLABS_API).replace(/\/+$/, "")}/speech-to-text`, {
        method: "POST",
        headers: { "xi-api-key": apiKey },
        body: form,
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        let detail = "";
        try {
          detail = (await res.text()).slice(0, 200);
        } catch {
          /* status alone will do */
        }
        throw new Error(`ElevenLabs returned ${res.status}${detail ? `: ${detail}` : ""}`);
      }
      const parsed = (await res.json()) as { text?: string };
      return typeof parsed.text === "string" ? parsed.text : "";
    },
  };
}
