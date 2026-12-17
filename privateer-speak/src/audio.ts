/**
 * The maths behind hands-free capture: level metering, a voice gate, and a WAV header.
 *
 * Recording used to mean "spawn a recorder onto a temp file and wait for the user to
 * press OK". For a conversation that's one keypress too many, so record.ts now streams
 * raw PCM from the recorder's stdout and this module decides, from the samples alone,
 * when the utterance ended. Two consequences worth stating: the audio never touches
 * disk, and the level is available live for a meter.
 *
 * Everything here is pure — a gate is a fold over (level, elapsed) pairs — so the whole
 * end-of-utterance policy is testable without a microphone.
 */

export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SAMPLE = 2; // s16le mono, the format every STT engine accepts

/**
 * Root-mean-square amplitude of a signed-16-bit little-endian mono buffer, 0..1.
 *
 * The chunk's mean (DC offset) is removed first: cheap mics often sit a few percent off
 * zero, and counting that bias as loudness is how a silent room reads as "speaking".
 */
export function rms(pcm: Uint8Array): number {
  const samples = Math.floor(pcm.length / BYTES_PER_SAMPLE);
  if (samples === 0) return 0;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    // Hand-rolled little-endian read: pcm may be a view into a larger pooled Buffer,
    // and DataView-per-chunk allocation shows up at 30+ chunks a second.
    const lo = pcm[i * 2]!;
    const hi = pcm[i * 2 + 1]!;
    const raw = (hi << 24) >> 16 | lo; // sign-extend the high byte, then splice the low
    const s = raw / 32768;
    sum += s;
    sumSq += s * s;
  }
  const mean = sum / samples;
  return Math.sqrt(Math.max(0, sumSq / samples - mean * mean));
}

/** How long a PCM buffer of this many bytes lasts, in milliseconds. */
export function durationMs(bytes: number, rate: number = SAMPLE_RATE): number {
  return (bytes / BYTES_PER_SAMPLE / rate) * 1000;
}

/** The 44-byte canonical WAV header for `dataBytes` of PCM that follows it. */
export function wavHeader(dataBytes: number, rate: number = SAMPLE_RATE, channels = 1, bits = 16): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const ascii = (at: number, s: string): void => {
    for (let i = 0; i < s.length; i++) header[at + i] = s.charCodeAt(i);
  };
  const byteRate = (rate * channels * bits) / 8;
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // format 1 = PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, (channels * bits) / 8, true); // block align
  view.setUint16(34, bits, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  return header;
}

/** Wrap captured PCM chunks in a WAV container, ready to hand to a transcriber. */
export function wav(chunks: readonly Uint8Array[], rate: number = SAMPLE_RATE): Uint8Array {
  const dataBytes = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(44 + dataBytes);
  out.set(wavHeader(dataBytes, rate), 0);
  let at = 44;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

export interface GateOptions {
  /**
   * RMS a frame must reach to count as speech. Measured on a MacBook's built-in mic
   * (with macOS auto-gain), a silent room peaks near 0.02 and normal speech runs
   * 0.03–0.3. Loudness alone can't tell those apart, which is why the detector also
   * requires pitch (see createDetector). The gate raises this to sit `noiseRatio`
   * above a noisy mic's floor.
   */
  threshold?: number;
  /** How far above the measured noise floor speech must be (2.5× ≈ 8 dB). 0 disables. */
  noiseRatio?: number;
  /** Silence after speech that ends the utterance. */
  hangoverMs?: number;
  /**
   * Speech needed within the last `windowMs` before the gate arms. Syllables come and
   * go, so this isn't one unbroken run; but scattered clicks, a cough or a door can't
   * add up to it.
   */
  minSpeechMs?: number;
  windowMs?: number;
  /** Give up if nothing was said at all within this long. 0 waits indefinitely. */
  leadInMs?: number;
}

/** "listening" = waiting for you; "speaking" = mid-utterance; the rest are terminal. */
export type GateVerdict = "listening" | "speaking" | "silence" | "quiet";

export const GATE_DEFAULTS: Required<GateOptions> = {
  threshold: 0.02,
  noiseRatio: 2.5,
  hangoverMs: 1200,
  // Short on purpose: a quick "send it" or "yes" carries only ~120 ms of voicing. Noise
  // can't use the shortcut, since it has to be pitched to count at all.
  minSpeechMs: 120,
  windowMs: 600,
  leadInMs: 8000,
};

// The noise floor follows quiet quickly and loudness slowly: speech has gaps between
// syllables that pull it back down, while a fan or hum that never stops is absorbed
// within a few seconds and stops counting as speech.
const FLOOR_FALL_MS = 100;
const FLOOR_RISE_MS = 3000;

/**
 * A voice gate as a fold: feed it (level, elapsedMs, voiced) per frame and it tells you
 * where the utterance is. Terminal verdicts stick, so a caller can keep feeding it.
 * `voiced` is the detector's pitch check; a frame without it never counts as speech,
 * however loud.
 *
 *  - "silence": you spoke and then stopped — the normal end of an utterance.
 *  - "quiet": nothing was ever said (mic muted, wrong device, walked away).
 */
export function createGate(
  opts: GateOptions = {},
): (level: number, elapsedMs: number, voiced?: boolean) => GateVerdict {
  const step = gateSteps(opts);
  return (level, elapsedMs, voiced = true) => step(level, elapsedMs, voiced).verdict;
}

/** The gate, also saying whether this frame counted as speech (what the meter shows). */
function gateSteps(
  opts: GateOptions,
): (level: number, elapsedMs: number, voiced: boolean) => { verdict: GateVerdict; speech: boolean } {
  const { threshold, noiseRatio, hangoverMs, minSpeechMs, windowMs, leadInMs } = { ...GATE_DEFAULTS, ...opts };
  const recent: Array<{ ms: number; speech: boolean }> = []; // the last windowMs
  let recentMs = 0;
  let speechMs = 0; // speech within `recent`
  let silentMs = 0;
  let totalMs = 0;
  let floor: number | undefined;
  let armed = false;
  let done: GateVerdict | undefined;

  const at = (verdict: GateVerdict, speech = false) => ({ verdict, speech });
  return (level: number, elapsedMs: number, voiced: boolean) => {
    if (done) return at(done);
    totalMs += elapsedMs;
    // Judge this frame against the floor as it stood BEFORE it, then fold it in.
    const speech = voiced && level >= Math.max(threshold, (floor ?? 0) * noiseRatio);
    if (floor === undefined) floor = level;
    else {
      const tau = level < floor ? FLOOR_FALL_MS : FLOOR_RISE_MS;
      floor += (level - floor) * Math.min(1, elapsedMs / tau);
    }
    recent.push({ ms: elapsedMs, speech });
    recentMs += elapsedMs;
    if (speech) speechMs += elapsedMs;
    while (recent.length > 1 && recentMs - recent[0]!.ms >= windowMs) {
      const old = recent.shift()!;
      recentMs -= old.ms;
      if (old.speech) speechMs -= old.ms;
    }
    if (speech) {
      silentMs = 0;
      if (speechMs >= minSpeechMs) armed = true;
    } else if (armed) {
      silentMs += elapsedMs;
      if (silentMs >= hangoverMs) return at((done = "silence"));
    }
    if (!armed && leadInMs > 0 && totalMs >= leadInMs) return at((done = "quiet"));
    return at(armed ? "speaking" : "listening", speech);
  };
}

/**
 * How periodic a frame is, 0..1: the peak normalised autocorrelation over pitch lags
 * of 80–400 Hz. Voiced speech is the vocal cords buzzing at a pitch, so it scores high
 * (0.6–0.95). Hiss, static, key clicks, bumps and breath have no pitch and score low.
 * This is what a loudness gate can't see, and why one kept firing in quiet rooms.
 */
export function periodicity(x: Float32Array, rate: number = SAMPLE_RATE): number {
  const n = x.length;
  const minLag = Math.floor(rate / 400);
  const maxLag = Math.min(n - 32, Math.ceil(rate / 80));
  // Prefix sums of energy, so each lag's normaliser is O(1).
  const energy = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) energy[i + 1] = energy[i]! + x[i]! * x[i]!;
  if (energy[n]! < 1e-9) return 0;
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let num = 0;
    for (let i = 0; i + lag < n; i++) num += x[i]! * x[i + lag]!;
    // Normalising by the two overlapping stretches alone lets a click score high: its
    // near-silent tail makes a tiny denominator. Half the frame's energy is the least a
    // real pitch period spans, even at 80 Hz, so nothing may divide by less.
    const den = Math.max(Math.sqrt(energy[n - lag]! * (energy[n]! - energy[lag]!)), 0.5 * energy[n]!);
    if (num / den > best) best = num / den;
  }
  return best;
}

export interface DetectorOptions extends GateOptions {
  /** How periodic a frame must be to count as voiced (see periodicity). */
  minPeriodicity?: number;
  /** Frames ignored while the recorder and the mic's auto-gain settle. */
  warmupMs?: number;
}

export interface Detector {
  /**
   * Feed raw s16le PCM, in whatever sizes the recorder delivers. Returns the verdict
   * after it, and a display level: the loudest frame in it that counted as speech, 0
   * when there was none, so a meter lies flat in a quiet room instead of dancing to the noise.
   */
  push(pcm: Uint8Array): { verdict: GateVerdict; level: number };
  /** Whether anything in the recording so far counted as speech. */
  readonly heardSpeech: boolean;
}

const FRAME_MS = 30;

/**
 * The voice detector: slices the stream into fixed 30 ms frames (recorders deliver
 * anything from 10 ms to 250 ms at a time, and ffmpeg on macOS sends ~11 ms slivers too
 * short to judge), checks each for pitch as well as loudness, and runs the gate on those.
 */
export function createDetector(opts: DetectorOptions = {}): Detector {
  const minPeriodicity = opts.minPeriodicity ?? 0.6;
  const warmupMs = opts.warmupMs ?? 150;
  const threshold = opts.threshold ?? GATE_DEFAULTS.threshold;
  const gate = gateSteps(opts);
  const size = Math.round((SAMPLE_RATE * FRAME_MS) / 1000);
  const frame = new Float32Array(size);
  const smooth = new Float32Array(size);
  let filled = 0;
  let lowpass = 0; // pitch lives below 1 kHz; the low-pass keeps hiss out of the check
  const alpha = 1 - Math.exp((-2 * Math.PI * 1000) / SAMPLE_RATE);
  let elapsed = 0;
  let verdict: GateVerdict = "listening";
  let heard = false;

  const judge = (): number => {
    elapsed += FRAME_MS;
    let mean = 0;
    for (let i = 0; i < size; i++) mean += frame[i]!;
    mean /= size;
    let sumSq = 0;
    for (let i = 0; i < size; i++) {
      const s = frame[i]! - mean;
      sumSq += s * s;
    }
    const level = Math.sqrt(sumSq / size);
    const warm = elapsed > warmupMs;
    // Only frames loud enough to matter pay for the pitch search.
    const voiced = warm && level >= threshold && periodicity(smooth) >= minPeriodicity;
    const step = gate(level, FRAME_MS, voiced);
    verdict = step.verdict;
    if (verdict === "speaking") heard = true;
    // Pitched but steady (a fan's whine, mains hum) is voiced yet not speech: the gate's
    // noise floor has absorbed it, and the meter shouldn't dance to it either.
    return step.speech ? level : 0;
  };

  return {
    push(pcm: Uint8Array) {
      let loudest = 0;
      const samples = Math.floor(pcm.length / BYTES_PER_SAMPLE);
      for (let i = 0; i < samples; i++) {
        const raw = ((pcm[i * 2 + 1]! << 24) >> 16) | pcm[i * 2]!;
        const s = raw / 32768;
        lowpass += alpha * (s - lowpass);
        frame[filled] = s;
        smooth[filled] = lowpass;
        if (++filled === size) {
          filled = 0;
          loudest = Math.max(loudest, judge());
        }
      }
      return { verdict, level: loudest };
    },
    get heardSpeech() {
      return heard;
    },
  };
}

/**
 * What speech-to-text engines (Whisper above all) say when handed noise instead of
 * speech: training-data subtitles, not anything the user said. A transcript that is
 * nothing but one of these is dropped rather than sent.
 */
const PHANTOM_TRANSCRIPTS = new Set([
  "",
  "you",
  "thank you",
  "thanks",
  "thank you very much",
  "thanks for watching",
  "thank you for watching",
  "thanks for watching and see you next time",
  "please subscribe",
  "like and subscribe",
  "bye",
  "bye bye",
  "music",
  "applause",
  "silence",
  "blank audio",
  "no speech",
  "inaudible",
]);

/** True when a transcript is what an STT engine hallucinates from noise or silence. */
export function isPhantomTranscript(text: string): boolean {
  const t = text
    .toLowerCase()
    .replace(/[♪♫*]/g, " ")
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (PHANTOM_TRANSCRIPTS.has(t)) return true;
  // "Subtitles by the Amara.org community" and friends.
  return /^(subtitles|captions|transcription|translated) by\b/.test(t) || /\bamara org\b/.test(t);
}

const BARS = "▁▂▃▄▅▆▇█";

/**
 * A level trace for the status line: one bar per recent slice of time, newest on the
 * right, so speech reads as a moving waveform and silence as a flat line. Levels are
 * the detector's speech-only levels, so noise never lifts it. The scale is in dB
 * (-36 to -6 dBFS): what's heard as "twice as loud" moves the same distance anywhere.
 */
export function meter(history: readonly number[], width = 12): string {
  const recent = history.slice(-width);
  const pad = BARS[0]!.repeat(width - recent.length);
  return (
    pad +
    recent
      .map((level) => {
        if (!(level > 0)) return BARS[0]!;
        const db = 20 * Math.log10(level);
        const at = Math.round(((db + 36) / 30) * (BARS.length - 1));
        return BARS[Math.max(1, Math.min(BARS.length - 1, at))]!;
      })
      .join("")
  );
}
