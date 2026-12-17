/**
 * The provider contract. Deliberately tiny and structural — no Pi imports — so a host
 * (privateer-agent, another Pi distribution, a user's own extension) can register a
 * provider without depending on anything but this file.
 *
 * A provider implements exactly one of two synthesis styles:
 *
 *  - `fetchSpeech`: return audio bytes (cloud/HTTP providers). pi-speak writes them to a
 *    temp file and plays them through the OS player (playback.ts). The format field is
 *    what makes players interchangeable: providers differ in WHERE synthesis happens,
 *    never in what comes back.
 *
 *  - `speak`: own the whole utterance (local engines like `say`/`espeak-ng` that play as
 *    they synthesize). Must return a handle so an interrupting turn can cut it off.
 *
 * Voice names are strictly per-provider (a qwen3-tts speaker means nothing to OpenAI and
 * vice versa), which is why config stores the chosen voice under the provider's id and
 * `voices()` lives on the provider rather than in shared config.
 */

export interface SpeechAudio {
  data: Uint8Array;
  format: "mp3" | "wav" | "aiff" | "ogg";
}

export interface SpeakHandle {
  /** Stop the utterance now. Idempotent. */
  stop(): void;
  /** Resolves when the utterance finishes or is stopped. Never rejects. */
  done: Promise<void>;
}

/** What a microphone capture produces (record.ts) and a transcriber consumes. */
export interface RecordedAudio {
  data: Uint8Array;
  format: "wav" | "mp3" | "m4a" | "ogg";
}

/**
 * Voice input's counterpart to SpeechProvider — same registry mechanics, same privacy
 * badge, opposite direction. `transcribe` returns plain text; empty string means the
 * engine heard nothing.
 */
export interface TranscribeOptions {
  /** BCP-47-ish hint, e.g. "en". Absent = let the engine detect. */
  language?: string;
  /**
   * Vocabulary hint. Whisper-style engines take previous-context text and bias decoding
   * toward it — the difference between "pie speak" and "pi-speak", "NPM run build" and
   * "npm run build". pi-speak builds this from the project and the user's glossary.
   */
  prompt?: string;
  /** For providers with several models: which one. Absent = the provider's default. */
  model?: string;
  signal?: AbortSignal;
}

/**
 * One transcription model, described for the picker. Same rules as VoiceInfo: the
 * description is the model maker's (or the catalog's) own words, and the privacy shield
 * says who vouches for it.
 */
export interface TranscriptionModelInfo {
  id: string;
  name?: string;
  description?: string;
  privacy?: "local" | "confidential" | "zdr" | "standard";
  attestedBy?: string;
}

export interface TranscriptionProvider {
  id: string;
  label: string;
  privacy?: "local" | "confidential" | "zdr" | "standard";
  /** Who attests a "confidential" engine (see VoiceInfo.attestedBy). */
  attestedBy?: string;
  /** The models it can use: ids, or TranscriptionModelInfo for a picker that explains them. */
  models?: () => Array<string | TranscriptionModelInfo> | Promise<Array<string | TranscriptionModelInfo>>;
  /** The model used when none is picked. */
  defaultModel?: () => string | undefined;
  available?: () => boolean;
  transcribe: (audio: RecordedAudio, opts: TranscribeOptions) => Promise<string>;
}

/**
 * One voice, described well enough to choose it without auditioning the whole list:
 * which model it belongs to, what it sounds like, and (optionally) a sample.
 *
 * `description` is the PROVIDER'S OWN account of the voice (gender, age, accent,
 * timbre, what it's for), never a guess from its name. A voice its maker says nothing
 * about gets no description, and the picker offers the sample instead.
 */
export interface VoiceInfo {
  /** The id the engine takes on the wire. */
  id: string;
  /** Display name, when the id is opaque (ElevenLabs ids are random strings). */
  name?: string;
  /** Model this voice belongs to, for providers that serve several. */
  model?: string;
  /** Display name for that model. */
  modelName?: string;
  /** How it sounds, in the provider's words: "female · young · warm, gentle". */
  description?: string;
  /** The language it speaks, as a name: "English (US)", "Japanese". */
  language?: string;
  /** Where the text goes for THIS voice, when a provider's models differ. */
  privacy?: "local" | "confidential" | "zdr" | "standard";
  /**
   * Who stands behind a "confidential" claim: the party that attests the enclave. The
   * picker names it ("TEE · attested by Privateer") rather than implying this machine
   * checked the enclave itself. Absent: "TEE · provider's claim".
   */
  attestedBy?: string;
  /**
   * A ready-made sample (a provider's published preview, or a server-cached clip).
   * Absent: the picker synthesizes a short sentence with the voice instead.
   */
  preview?: (signal?: AbortSignal) => Promise<SpeechAudio>;
}

export interface SpeakOptions {
  voice?: string;
  /** For providers with several models: which one. Absent = the provider's default. */
  model?: string;
  /**
   * Speaking rate as a multiple of the engine's normal pace (1 = normal, 1.5 = half
   * again as fast). Every engine expresses this differently — words per minute, a
   * -10..10 dial, a float — so providers map it; callers only ever think in multiples.
   */
  rate?: number;
  signal?: AbortSignal;
}

export interface SpeechProvider {
  /** Stable id — the config key for the user's per-provider voice pick. */
  id: string;
  /** Shown in the /speak provider list. */
  label: string;
  /**
   * Where the text goes, for the picker badge (same spirit as the /models privacy
   * shields): "local" never leaves the machine, "confidential" is attested confidential
   * compute, "standard" is an ordinary cloud API.
   */
  privacy?: "local" | "confidential" | "zdr" | "standard";
  /** Who attests a "confidential" provider (see VoiceInfo.attestedBy). */
  attestedBy?: string;
  defaultVoice?: string;
  /**
   * The engine's voices: plain ids, or VoiceInfo for a picker that can say what each
   * sounds like and which model it's on. Empty/absent = free-form names, or none.
   */
  voices?: () => Array<string | VoiceInfo> | Promise<Array<string | VoiceInfo>>;
  /** The model used when none is picked, for display ("qwen3-tts", "macOS say"). */
  model?: () => string | undefined;
  /** Usable right now? (binary on PATH, credentials present, …). Absent = always. */
  available?: () => boolean;
  /**
   * Bring the engine up before the first utterance (spawn a local server, load models).
   * Called when speech is enabled and when a turn starts, so cold-start latency overlaps
   * with the agent's work instead of delaying the first spoken word. Must be idempotent.
   */
  warmup?: () => Promise<void>;
  fetchSpeech?: (text: string, opts: SpeakOptions) => Promise<SpeechAudio>;
  speak?: (text: string, opts: SpeakOptions) => SpeakHandle;
}
