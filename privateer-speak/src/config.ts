/**
 * Persisted state, one small JSON file. Default OFF: speech is a presence in the room,
 * not a hint in a loader line, so the user opts in with /speak (per chat, in memory).
 *
 * The file lives at ~/.pi/speak.json unless the host says otherwise (privateer-agent
 * points it into ~/.privateer). Voice is stored PER provider id — voice names don't
 * port across engines, and a global voice key would break every provider switch with a
 * confusing API error. Read-modify-write preserves keys this version doesn't know.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface OpenAICompatibleConfig {
  /** Base URL up to (not including) /audio/speech — e.g. "https://api.openai.com/v1". */
  baseUrl?: string;
  /** Name of the env var holding the API key. Preferred over a literal key on disk. */
  apiKeyEnv?: string;
  /** Literal API key. Works, but apiKeyEnv keeps secrets out of this file. */
  apiKey?: string;
  model?: string;
  /** Audio format to request from the endpoint (default mp3). Local Silero serves wav. */
  responseFormat?: "mp3" | "wav";
  /** Transcription model for the same endpoint (default "whisper-1"). */
  sttModel?: string;
}

/** A voice in a user-declared list: an id, or an id with what it sounds like. */
export type VoiceEntry = string | { id: string; name?: string; description?: string; language?: string };

export interface ProviderPrefs extends OpenAICompatibleConfig {
  voice?: string;
  /** Speaking rate as a multiple of this engine's normal pace (1 = normal). */
  rate?: number;
  /** Playback volume 0..1 (1 = full). Sent to the engine; the server applies it. */
  volume?: number;
  /**
   * An engine you added (see engines.ts): "openai-compatible" for any endpoint that
   * speaks POST /audio/speech, "elevenlabs" for ElevenLabs' own API. Absent on the
   * entries that only hold your voice and rate for a built-in or host provider.
   */
  type?: "openai-compatible" | "elevenlabs" | "silero-local";
  /** Name in the pickers, e.g. "Kokoro (this machine)". */
  label?: string;
  /** Where the text goes: "local" (this machine), "standard" (a cloud API), … */
  privacy?: "local" | "confidential" | "zdr" | "standard";
  /** The engine's voices, when it can't list them itself. */
  voices?: VoiceEntry[];
  /** false: a transcription-only engine (Groq, a local Whisper server). Default true. */
  speech?: boolean;
  /** Its transcription models, when it can't list them itself. `sttModel` is the default. */
  sttModels?: Array<string | { id: string; name?: string; description?: string }>;
}

export interface SpeakConfig {
  enabled?: boolean;
  /** Deliberate provider pick; absent or "auto" lets the registry decide. */
  provider?: string;
  /** Spoken-summary length cap, in characters, before the sentence-boundary cut. 0 = no cap. */
  maxChars?: number;
  /**
   * Speak sentences as they stream instead of waiting for the turn to end (default on).
   * This is what makes the exchange feel like a conversation rather than a report, and
   * it means you also hear the "I'll check the tests" line before the tool runs.
   */
  stream?: boolean;
  /**
   * Say what the agent is doing when it uses a tool ("Running bash", "Editing config").
   * Off by default; conversation mode turns it on, because with your eyes off the screen
   * a silent two-minute tool run is indistinguishable from a crash.
   */
  announce?: boolean;
  /**
   * Which of a turn's messages are spoken. "all" (the default) speaks every assistant
   * message as it streams, including the "let me check the tests" lines between tool
   * calls. "last" speaks only the message the turn ends on — the answer, not the running
   * commentary — once it is complete.
   */
  scope?: "all" | "last";
  /**
   * A sound when the agent finishes a turn: "off" (default), a built-in name (see
   * chime.ts), or a path to your own .wav/.mp3/.aiff/.ogg. Plays whether or not speech
   * is on — after any speech, so it never talks over the answer.
   */
  chime?: string;
  /**
   * What a window in the background does with its answers: "speak" (the default) keeps
   * talking, "quiet" leaves it to the focused one — for running several agents at once.
   * Needs a terminal that reports focus (see focus.ts); the chime plays either way.
   */
  unfocused?: "speak" | "quiet";
  /**
   * Stop the voice the moment you start typing a prompt (default off). With it on, the
   * first printable keystroke cuts the current answer — you've taken the floor. Off keeps
   * today's behaviour: speech plays on while you type. Navigation keys (arrows, Enter,
   * Esc) and terminal chatter don't count as typing.
   */
  stopOnType?: boolean;
  providers?: Record<string, ProviderPrefs>;
}

export function defaultConfigFile(): string {
  return join(homedir(), ".pi", "speak.json");
}

export function loadConfig(file: string): SpeakConfig {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Merge a partial update into the file, best-effort (a failed write still holds for the session). */
export function saveConfig(file: string, patch: Partial<SpeakConfig>): SpeakConfig {
  const cfg = { ...loadConfig(file), ...patch };
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  } catch {
    /* best effort */
  }
  return cfg;
}

export function providerPrefs(cfg: SpeakConfig, id: string): ProviderPrefs {
  return cfg.providers?.[id] ?? {};
}

export function saveProviderPrefs(file: string, id: string, patch: Partial<ProviderPrefs>): SpeakConfig {
  const cfg = loadConfig(file);
  const providers = { ...(cfg.providers ?? {}) };
  providers[id] = { ...(providers[id] ?? {}), ...patch };
  return saveConfig(file, { providers });
}

/** Write JSON with parent dirs; throws on failure so callers can surface it. */
export function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
