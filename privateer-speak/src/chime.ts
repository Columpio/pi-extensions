/**
 * The end-of-turn cue: a short sound when the agent finishes, so you can look away while
 * it works and still know when it's your turn. Independent of /speak on|off — plenty of
 * people want the ding without the voice.
 *
 * The built-in sounds are SYNTHESIZED here, not shipped as files and not borrowed from
 * the OS: /System/Library/Sounds exists only on macOS, and a bundled asset is one more
 * thing for a package manager to lose. A few hundred milliseconds of decaying sine is a
 * few KB of WAV, which every player in playback.ts's matrix handles.
 *
 * The setting is one string: "off" (or absent), a built-in name, or a path to the user's
 * own sound file — so "however they'd like" includes a sound we never thought of.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, resolve } from "node:path";
import { wav } from "./audio.ts";
import type { SpeechAudio } from "./types.ts";

const RATE = 44_100;

/** A partial of a tone: frequency (Hz), start offset (s), peak amplitude, decay time constant (s). */
interface Partial {
  hz: number;
  at: number;
  amp: number;
  decay: number;
}

/** Built-in cues, by name. Order here is the order the picker shows. */
const TONES: Record<string, { description: string; seconds: number; partials: Partial[] }> = {
  ping: {
    description: "one short, bright ping",
    seconds: 0.45,
    partials: [
      { hz: 1760, at: 0, amp: 0.32, decay: 0.09 },
      { hz: 3520, at: 0, amp: 0.06, decay: 0.04 },
    ],
  },
  chime: {
    description: "a soft two-note rising chime",
    seconds: 1.1,
    partials: [
      { hz: 1046.5, at: 0, amp: 0.26, decay: 0.28 },
      { hz: 2093, at: 0, amp: 0.05, decay: 0.12 },
      { hz: 1568, at: 0.16, amp: 0.24, decay: 0.34 },
      { hz: 3136, at: 0.16, amp: 0.04, decay: 0.14 },
    ],
  },
  knock: {
    description: "a low, quiet double knock",
    seconds: 0.4,
    partials: [
      { hz: 440, at: 0, amp: 0.34, decay: 0.03 },
      { hz: 440, at: 0.14, amp: 0.3, decay: 0.03 },
    ],
  },
};

export const BUILTIN_CHIMES = Object.keys(TONES);

export function describeChime(name: string): string {
  return TONES[name]?.description ?? `your file ${name}`;
}

/** Render a built-in cue to WAV bytes. Exported for tests; the result is cached below. */
export function synthesize(name: string): Uint8Array | undefined {
  const tone = TONES[name];
  if (!tone) return undefined;
  const n = Math.round(tone.seconds * RATE);
  const pcm = new Uint8Array(n * 2);
  const view = new DataView(pcm.buffer);
  const attack = 0.004 * RATE; // a 4 ms ramp in, so the first sample doesn't click
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    let s = 0;
    for (const p of tone.partials) {
      const local = t - p.at;
      if (local < 0) continue;
      const ramp = Math.min(1, (local * RATE) / attack);
      s += p.amp * ramp * Math.exp(-local / p.decay) * Math.sin(2 * Math.PI * p.hz * local);
    }
    // Fade the last 20 ms to zero so the tail never ends on a click either.
    const tail = Math.min(1, (n - i) / (0.02 * RATE));
    view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, s * tail)) * 32767), true);
  }
  return wav([pcm], RATE);
}

const cache = new Map<string, Uint8Array>();

const FILE_FORMATS: Record<string, SpeechAudio["format"]> = {
  ".wav": "wav",
  ".mp3": "mp3",
  ".aiff": "aiff",
  ".aif": "aiff",
  ".ogg": "ogg",
};

/** "~/x.wav" → absolute. Relative paths resolve against the home directory, not cwd. */
export function expandPath(raw: string): string {
  const p = raw.trim();
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return resolve(homedir(), p);
}

/**
 * Why a setting can't be used, or undefined when it can. Checked when the user sets it,
 * so a typo is caught at the command rather than as a silent turn end.
 */
export function chimeProblem(setting: string): string | undefined {
  if (TONES[setting.toLowerCase()]) return undefined;
  const file = expandPath(setting);
  if (!FILE_FORMATS[extname(file).toLowerCase()]) {
    return `"${setting}" isn't a built-in sound (${BUILTIN_CHIMES.join(", ")}) or a .wav/.mp3/.aiff/.ogg file`;
  }
  if (!existsSync(file)) return `no file at ${file}`;
  return undefined;
}

/** The audio for a chime setting; undefined for off, unknown, or an unreadable file. */
export function chimeAudio(setting: string | undefined): SpeechAudio | undefined {
  if (!setting || setting === "off") return undefined;
  const name = setting.toLowerCase();
  if (TONES[name]) {
    let data = cache.get(name);
    if (!data) {
      data = synthesize(name)!;
      cache.set(name, data);
    }
    return { data, format: "wav" };
  }
  const file = expandPath(setting);
  const format = FILE_FORMATS[extname(file).toLowerCase()];
  if (!format) return undefined;
  try {
    return { data: readFileSync(file), format };
  } catch {
    return undefined;
  }
}
