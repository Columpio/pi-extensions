/**
 * Voices as something you can choose between: which provider and model a voice is on,
 * what it sounds like, and how to hear it.
 *
 * THE DESCRIPTION RULE. A description is the voice's maker speaking: ElevenLabs'
 * labels, Kokoro's author grades, Qwen's one-liners. It is never our impression, and
 * never inferred from a name ("Serena" says nothing about how Serena sounds). A voice
 * with no published description gets none, and the picker offers the sample instead.
 * What an id states outright (Kokoro's `af_` = American English, female) is fair to
 * restate; it's the maker's own naming scheme.
 */

import type { SpeechProvider, VoiceInfo } from "./types.ts";

/** A provider's voices as VoiceInfo, with the provider's model filled in. */
export async function voiceInfos(provider: SpeechProvider): Promise<VoiceInfo[]> {
  let raw: Array<string | VoiceInfo> = [];
  try {
    raw = (await provider.voices?.()) ?? [];
  } catch {
    raw = [];
  }
  let model: string | undefined;
  try {
    model = provider.model?.();
  } catch {
    model = undefined;
  }
  return raw.map((v) => {
    const info = typeof v === "string" ? { id: v } : v;
    return info.model || !model ? info : { ...info, model };
  });
}

/** What to call a voice in a list. */
export function voiceName(v: VoiceInfo): string {
  return v.name ?? v.id;
}

/** "female · young · warm, gentle · Chinese" — the description plus language. */
export function voiceSummary(v: VoiceInfo): string {
  return [v.description, v.language].filter(Boolean).join(" · ");
}

// ── language names ───────────────────────────────────────────────────────────

let languages: Intl.DisplayNames | undefined;
let regions: Intl.DisplayNames | undefined;
const SHORT_REGION: Record<string, string> = { US: "US", GB: "UK", AU: "AU", IE: "Ireland", IN: "India", ZA: "South Africa" };

/**
 * "en_US" → "English (US)", "fr_CA" → "French (Canada)", "it_IT" → "Italian", "ja" →
 * "Japanese". The region is shown only when it isn't the language's home one, except
 * for English, where US and UK voices sound different enough to always say which.
 */
export function languageName(locale: string): string {
  try {
    const tag = new Intl.Locale(locale.replace("_", "-"));
    languages ??= new Intl.DisplayNames(["en"], { type: "language" });
    regions ??= new Intl.DisplayNames(["en"], { type: "region" });
    const name = languages.of(tag.language) ?? tag.language;
    const region = tag.region;
    if (!region) return name;
    const home = new Intl.Locale(tag.language).maximize().region;
    if (region === home && tag.language !== "en") return name;
    return `${name} (${SHORT_REGION[region] ?? regions.of(region) ?? region})`;
  } catch {
    return locale;
  }
}

// ── OpenAI ───────────────────────────────────────────────────────────────────

/**
 * OpenAI's speakers. OpenAI publishes the names and nothing per voice, so these carry
 * no description: the picker's sample is how you tell them apart.
 */
export const OPENAI_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];

// ── Kokoro ───────────────────────────────────────────────────────────────────

/** Kokoro ids are `<language><gender>_<name>`: the maker's own naming scheme. */
const KOKORO_LANGUAGE: Record<string, string> = {
  a: "English (US)",
  b: "English (UK)",
  e: "Spanish",
  f: "French",
  h: "Hindi",
  i: "Italian",
  j: "Japanese",
  p: "Portuguese (BR)",
  z: "Chinese",
};

/**
 * The author's quality grade per voice (hexgrad/Kokoro-82M VOICES.md), the single most
 * useful fact about a Kokoro voice: it's the difference between af_heart (A) and am_adam
 * (F+). Same table the Privateer app uses.
 */
const KOKORO_GRADES: Record<string, string> = Object.fromEntries(
  (
    "af_heart=A af_bella=A- af_nicole=B- bf_emma=B- ff_siwis=B- af_aoede=C+ af_kore=C+ af_sarah=C+ " +
    "am_fenrir=C+ am_michael=C+ am_puck=C+ jf_alpha=C+ af_alloy=C af_nova=C bf_isabella=C bm_fable=C " +
    "bm_george=C hf_alpha=C hf_beta=C hm_omega=C hm_psi=C if_sara=C im_nicola=C jf_gongitsune=C " +
    "jf_tebukuro=C af_sky=C- jf_nezumi=C- jm_kumo=C- bm_lewis=D+ af_jessica=D af_river=D am_echo=D " +
    "am_eric=D am_liam=D am_onyx=D bf_alice=D bf_lily=D bm_daniel=D zf_xiaobei=D zf_xiaoni=D " +
    "zf_xiaoxiao=D zf_xiaoyi=D zm_yunjian=D zm_yunxi=D zm_yunxia=D zm_yunyang=D am_santa=D- am_adam=F+"
  )
    .split(" ")
    .map((pair) => pair.split("=") as [string, string]),
);

/** A Kokoro voice described by its id and its author's grade. */
export function kokoroVoice(id: string, model = "kokoro"): VoiceInfo {
  const m = /^([a-z])([fm])_([a-z0-9]+)$/.exec(id);
  if (!m) return { id, model };
  const [, lang, gender, name] = m;
  const grade = KOKORO_GRADES[id];
  return {
    id,
    name: name!.charAt(0).toUpperCase() + name!.slice(1),
    model,
    description: [gender === "f" ? "female" : "male", grade ? `grade ${grade}` : ""].filter(Boolean).join(" · "),
    ...(KOKORO_LANGUAGE[lang!] ? { language: KOKORO_LANGUAGE[lang!] } : {}),
  };
}
