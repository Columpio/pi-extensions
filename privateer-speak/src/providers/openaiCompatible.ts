/**
 * Any endpoint speaking the de facto standard: POST {baseUrl}/audio/speech with
 * { model, input, voice, response_format } → audio bytes. That covers OpenAI itself,
 * Tinfoil, Kokoro/openedai-speech/LocalAI self-hosts, and most proxies — one config
 * block instead of one provider file per vendor.
 *
 * One factory, many instances: the built-in "openai-compatible" entry, plus one per
 * endpoint the user adds under speak.json `providers` (see engines.ts), each with its own
 * id, label, privacy badge and voice list.
 *
 * The key is read at CALL time, preferably from the env var named in `apiKeyEnv` —
 * pointing at an env var keeps the secret out of speak.json; a literal `apiKey` works
 * for setups that don't care. A local server needs neither. `fetchImpl` is injectable so
 * tests assert exact request shape without a network.
 */

import type { SpeechAudio, SpeechProvider, VoiceInfo } from "../types.ts";
import type { OpenAICompatibleConfig, VoiceEntry } from "../config.ts";
import { kokoroVoice, OPENAI_VOICES } from "../voices.ts";

export { OPENAI_VOICES };

export function isOpenAIEndpoint(baseUrl: string | undefined): boolean {
  try {
    return baseUrl ? new URL(baseUrl).hostname === "api.openai.com" : false;
  } catch {
    return false;
  }
}

export interface OpenAICompatibleIdentity {
  id?: string;
  label?: string;
  privacy?: SpeechProvider["privacy"];
  /**
   * Whether calls need a key. The built-in entry always did (it's for cloud endpoints);
   * an added endpoint needs one only if its config names one, so a local Kokoro works
   * with nothing but a baseUrl.
   */
  requireKey?: boolean;
}

type EndpointConfig = OpenAICompatibleConfig & { voice?: string; voices?: VoiceEntry[]; volume?: number };

export function openAICompatibleProvider(
  getConfig: () => EndpointConfig,
  fetchImpl: typeof fetch = fetch,
  identity: OpenAICompatibleIdentity = {},
): SpeechProvider {
  const key = (cfg: OpenAICompatibleConfig): string | undefined =>
    (cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined) ?? cfg.apiKey;
  const needsKey = (cfg: OpenAICompatibleConfig): boolean =>
    identity.requireKey ?? Boolean(cfg.apiKeyEnv || cfg.apiKey);
  const model = (cfg: OpenAICompatibleConfig): string => cfg.model ?? "tts-1";
  // A server's own voice list (Kokoro-FastAPI publishes one) is read once per session.
  let served: Promise<string[]> | undefined;

  const listServed = (cfg: EndpointConfig): Promise<string[]> =>
    (served ??= (async () => {
      try {
        const res = await fetchImpl(`${cfg.baseUrl!.replace(/\/+$/, "")}/audio/voices`, {
          headers: key(cfg) ? { Authorization: `Bearer ${key(cfg)}` } : {},
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return [];
        const body = (await res.json()) as { voices?: unknown };
        return Array.isArray(body.voices) ? body.voices.filter((v): v is string => typeof v === "string") : [];
      } catch {
        return [];
      }
    })());

  return {
    id: identity.id ?? "openai-compatible",
    label: identity.label ?? "OpenAI-compatible endpoint",
    privacy: identity.privacy ?? "standard",
    model: () => model(getConfig()),
    voices: async (): Promise<Array<string | VoiceInfo>> => {
      const cfg = getConfig();
      const m = model(cfg);
      // Voices the user listed win: they know their server.
      if (cfg.voices?.length) {
        return cfg.voices.map((v) => (typeof v === "string" ? { id: v, model: m } : { model: m, ...v }));
      }
      if (isOpenAIEndpoint(cfg.baseUrl)) return OPENAI_VOICES.map((id) => ({ id, model: m }));
      if (!cfg.baseUrl) return [];
      const ids = await listServed(cfg);
      return ids.map((id) => (/^[a-z][fm]_/.test(id) ? kokoroVoice(id, m) : { id, model: m }));
    },
    available: () => {
      const cfg = getConfig();
      return Boolean(cfg.baseUrl && (!needsKey(cfg) || key(cfg)));
    },
    fetchSpeech: async (text, { voice, rate, signal, model: picked }): Promise<SpeechAudio> => {
      const cfg = getConfig();
      if (!cfg.baseUrl) throw new Error(`${identity.id ?? "openai-compatible"}: no baseUrl configured`);
      const apiKey = key(cfg);
      if (needsKey(cfg) && !apiKey) {
        throw new Error(`${identity.id ?? "openai-compatible"}: no API key (set apiKeyEnv or apiKey)`);
      }
      const url = `${cfg.baseUrl.replace(/\/+$/, "")}/audio/speech`;
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({
          model: picked ?? model(cfg),
          input: text,
          response_format: cfg.responseFormat ?? "mp3",
          ...(voice ? { voice } : {}),
          // Playback gain (0..1) for servers that apply it server-side (e.g. silero-local).
          // Sent only when set, so endpoints that ignore it aren't handed a no-op.
          ...(typeof cfg.volume === "number" ? { volume: Math.min(1, Math.max(0, cfg.volume)) } : {}),
          // The endpoint's own speed knob — 0.25..4 is the documented range. Sent only
          // when it isn't 1, so servers that don't implement it aren't handed a no-op.
          ...(rate && rate !== 1 ? { speed: Math.min(4, Math.max(0.25, rate)) } : {}),
        }),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        let detail = "";
        try {
          detail = (await res.text()).slice(0, 200);
        } catch {
          /* body unreadable — status alone will do */
        }
        throw new Error(`speech endpoint returned ${res.status}${detail ? `: ${detail}` : ""}`);
      }
      return { data: new Uint8Array(await res.arrayBuffer()), format: cfg.responseFormat ?? "mp3" };
    },
  };
}
