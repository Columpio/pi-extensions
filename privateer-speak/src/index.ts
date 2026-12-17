/**
 * Public API. Hosts embedding pi-speak (e.g. privateer-agent) import from here:
 * the extension factory to load it, and the registry to hook their own provider in.
 */

export { default, makePiSpeakExtension, type PiSpeakOptions } from "./extension.ts";
export {
  registerSpeechProvider,
  listSpeechProviders,
  getSpeechProvider,
  resolveSpeechProvider,
  clearSpeechProviders,
  registerTranscriptionProvider,
  listTranscriptionProviders,
  getTranscriptionProvider,
  resolveTranscriptionProvider,
  clearTranscriptionProviders,
  type RegisterOptions,
} from "./registry.ts";
export type {
  SpeechAudio,
  SpeechProvider,
  SpeakHandle,
  SpeakOptions,
  VoiceInfo,
  RecordedAudio,
  TranscriptionProvider,
  TranscribeOptions,
  TranscriptionModelInfo,
} from "./types.ts";
export { distill, distillStream, DEFAULT_MAX_CHARS, STREAM_MIN_CHARS, type StreamCut } from "./distill.ts";
export { assistantText, lastAssistantText } from "./messages.ts";
export { playAudio, playSound, stopSpeech, track, pickPlayer, binaryExists, warmupPlayer, NoPlayerError } from "./playback.ts";
export { SpeechStream, type Prepare, type SpeechStreamOptions } from "./stream.ts";
export {
  createDetector,
  createGate,
  isPhantomTranscript,
  periodicity,
  meter,
  rms,
  wav,
  wavHeader,
  durationMs,
  SAMPLE_RATE,
  GATE_DEFAULTS,
  type Detector,
  type DetectorOptions,
  type GateOptions,
  type GateVerdict,
} from "./audio.ts";
export { BUILTIN_CHIMES, chimeAudio, chimeProblem, describeChime, synthesize } from "./chime.ts";
export { localProvider } from "./providers/local.ts";
export { openAICompatibleProvider, OPENAI_VOICES, isOpenAIEndpoint, type OpenAICompatibleIdentity } from "./providers/openaiCompatible.ts";
export { elevenLabsProvider, describeLibraryVoice, ELEVENLABS_API, ELEVENLABS_DEFAULT_MODEL } from "./providers/elevenlabs.ts";
export { createEngineSync, ENGINE_PRESETS, type EnginePreset } from "./engines.ts";
export { voiceInfos, voiceName, voiceSummary, languageName, kokoroVoice } from "./voices.ts";
export { openAICompatibleSttProvider } from "./providers/openaiCompatibleStt.ts";
export {
  defaultConfigFile,
  loadConfig,
  saveConfig,
  providerPrefs,
  saveProviderPrefs,
  writeJsonFile,
  type SpeakConfig,
  type ProviderPrefs,
  type OpenAICompatibleConfig,
} from "./config.ts";
