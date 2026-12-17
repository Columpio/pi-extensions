/**
 * Transcription against the standard endpoint: multipart POST
 * {baseUrl}/audio/transcriptions with file + model (+ language) → { text }. Covers
 * OpenAI, Groq, and the whisper.cpp / faster-whisper / speaches / LocalAI self-host
 * servers that mimic it.
 *
 * One factory, many instances, like the speech side: the built-in "openai-compatible"
 * entry, plus one per engine under speak.json `providers` that has an `sttModel` (see
 * engines.ts). `sttModel` is the default model; the picker can choose another.
 */

import type { RecordedAudio, TranscriptionModelInfo, TranscriptionProvider } from "../types.ts";
import type { OpenAICompatibleConfig } from "../config.ts";
import type { OpenAICompatibleIdentity } from "./openaiCompatible.ts";

/**
 * Models of the two hosted endpoints people use most, listed because neither
 * enumerates transcription models separately from everything else it serves.
 */
const KNOWN_MODELS: Array<{ host: string; models: TranscriptionModelInfo[] }> = [
  {
    host: "api.openai.com",
    models: [
      { id: "gpt-4o-mini-transcribe", name: "GPT-4o mini Transcribe" },
      { id: "gpt-4o-transcribe", name: "GPT-4o Transcribe" },
      { id: "whisper-1", name: "Whisper" },
    ],
  },
  {
    host: "api.groq.com",
    models: [
      { id: "whisper-large-v3-turbo", name: "Whisper Large v3 Turbo" },
      { id: "whisper-large-v3", name: "Whisper Large v3" },
    ],
  },
];

function hostOf(baseUrl: string | undefined): string | undefined {
  try {
    return baseUrl ? new URL(baseUrl).hostname : undefined;
  } catch {
    return undefined;
  }
}

type SttConfig = OpenAICompatibleConfig & { sttModels?: Array<string | TranscriptionModelInfo> };

export function openAICompatibleSttProvider(
  getConfig: () => SttConfig,
  fetchImpl: typeof fetch = fetch,
  identity: OpenAICompatibleIdentity = {},
): TranscriptionProvider {
  const id = identity.id ?? "openai-compatible";
  const key = (cfg: OpenAICompatibleConfig): string | undefined =>
    (cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined) ?? cfg.apiKey;
  const needsKey = (cfg: OpenAICompatibleConfig): boolean =>
    identity.requireKey ?? Boolean(cfg.apiKeyEnv || cfg.apiKey);
  const model = (cfg: OpenAICompatibleConfig): string => cfg.sttModel ?? "whisper-1";
  let served: Promise<string[]> | undefined;

  return {
    id,
    label: identity.label ?? "OpenAI-compatible endpoint",
    privacy: identity.privacy ?? "standard",
    defaultModel: () => model(getConfig()),
    models: async () => {
      const cfg = getConfig();
      if (cfg.sttModels?.length) return cfg.sttModels;
      const known = KNOWN_MODELS.find((k) => k.host === hostOf(cfg.baseUrl));
      if (known) return known.models;
      // A self-hosted server lists what it has loaded (speaches, LocalAI).
      served ??= (async () => {
        try {
          const res = await fetchImpl(`${cfg.baseUrl!.replace(/\/+$/, "")}/models`, {
            headers: key(cfg) ? { Authorization: `Bearer ${key(cfg)}` } : {},
            signal: AbortSignal.timeout(4000),
          });
          if (!res.ok) return [];
          const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
          return (body.data ?? []).map((m) => m.id).filter((m): m is string => typeof m === "string");
        } catch {
          return [];
        }
      })();
      const ids = cfg.baseUrl ? await served : [];
      // Without a list, the configured model is still a choice.
      return ids.length ? ids : [model(cfg)];
    },
    available: () => {
      const cfg = getConfig();
      return Boolean(cfg.baseUrl && (!needsKey(cfg) || key(cfg)));
    },
    transcribe: async (audio: RecordedAudio, { language, prompt, signal, model: picked }): Promise<string> => {
      const cfg = getConfig();
      if (!cfg.baseUrl) throw new Error(`${id}: no baseUrl configured`);
      const apiKey = key(cfg);
      if (needsKey(cfg) && !apiKey) throw new Error(`${id}: no API key (set apiKeyEnv or apiKey)`);
      const form = new FormData();
      form.set("file", new Blob([audio.data]), `audio.${audio.format}`);
      form.set("model", picked ?? model(cfg));
      if (language) form.set("language", language);
      if (prompt) {
        // Whisper reads `prompt` as preceding context and biases decoding toward it —
        // this is what stops a terminal session's vocabulary coming back as prose.
        form.set("prompt", prompt);
        form.set("temperature", "0"); // a biased decode should be the deterministic one
      }
      const res = await fetchImpl(`${cfg.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
        method: "POST",
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        body: form,
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        let detail = "";
        try {
          detail = (await res.text()).slice(0, 200);
        } catch {
          /* body unreadable — status alone will do */
        }
        throw new Error(`transcription endpoint returned ${res.status}${detail ? `: ${detail}` : ""}`);
      }
      const parsed = (await res.json()) as { text?: string };
      return typeof parsed.text === "string" ? parsed.text : "";
    },
  };
}
