/**
 * Turn a markdown answer into something worth hearing. The failure mode this exists to
 * prevent is the screen-reader experience: "backtick src slash config dot t s backtick,
 * pipe, pipe, dash dash dash". So: code blocks, tables, images and bare URLs are dropped
 * entirely (speech should carry the conclusion, not the artifacts), markdown syntax is
 * unwrapped to its text, and the result is cut at a sentence boundary near `maxChars` —
 * a spoken summary is a courtesy, not a full reading.
 *
 * Pure function, no I/O — the whole speech pipeline's testable core.
 */

export const DEFAULT_MAX_CHARS = 400;

/**
 * How much text one streamed utterance carries before it is sent for synthesis.
 * Sentence-at-a-time is the lowest latency but chops the prosody and multiplies TTS
 * requests; a small floor groups "Done." + "Tests green." into one breath.
 */
export const STREAM_MIN_CHARS = 80;

export function stripMarkdown(text: string): string {
  let t = text;
  t = t.replace(/```[\s\S]*?(?:```|$)/g, " "); // fenced code blocks (incl. unterminated)
  t = t.replace(/^ {0,3}\|.*\|\s*$/gm, " "); // table rows
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, " "); // images
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"); // links → their text
  t = t.replace(/`([^`\n]*)`/g, "$1"); // inline code → its text
  t = t.replace(/^ {0,3}#{1,6}\s+/gm, ""); // heading markers
  t = t.replace(/^ {0,3}>\s?/gm, ""); // blockquote markers
  t = t.replace(/^ {0,3}[-*+]\s+/gm, ""); // unordered bullets; ordered numbers stay to be spoken
  t = t.replace(/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/gm, " "); // horizontal rules
  t = t.replace(/(\*\*|__|\*|_|~~)(\S(?:[\s\S]*?\S)?)\1/g, "$2"); // emphasis
  t = t.replace(/https?:\/\/\S+/g, " "); // bare URLs
  return t.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").trim();
}

/** Split on sentence-ending punctuation, keeping the punctuation with its sentence.
 * A line-initial list number ("1.") is a marker, not a sentence end: its dot is
 * protected so the number stays attached to its item instead of speaking alone. */
export function sentences(text: string): string[] {
  const guarded = text.replace(/(^|\n)([ \t]*\d+)\.(?=[ \t])/g, "$1$2\u2024");
  const out = guarded.match(/[^.!?]+[.!?]+(?:["')\]]+)?|[^.!?]+$/g);
  return (out ?? []).map((s) => s.replace(/\u2024/g, ".").trim()).filter(Boolean);
}

/**
 * The spoken form of a turn's final text, or "" when there is nothing worth saying
 * (empty answer, or an answer that was all code/tables). `maxChars: 0` means no cap —
 * what you want when speech is the channel you're actually using, rather than a glance.
 */
export function distill(text: string, maxChars: number = DEFAULT_MAX_CHARS): string {
  const plain = stripMarkdown(text ?? "");
  if (!plain) return "";
  if (maxChars <= 0) return plain;
  const parts = sentences(plain);
  let out = "";
  for (const s of parts) {
    if (out && out.length + s.length + 1 > maxChars) break;
    out = out ? `${out} ${s}` : s;
  }
  // A single monster sentence still gets spoken — truncated hard rather than skipped.
  if (out.length > maxChars * 1.5) out = out.slice(0, maxChars * 1.5).trimEnd() + "…";
  return out;
}

const ENDS_SENTENCE = /[.!?][")'\]]*$/;

export interface StreamCut {
  /** Utterances ready to speak now, in order. */
  texts: string[];
  /** Sentences consumed so far — pass back as `consumed` on the next call. */
  consumed: number;
}

/**
 * The streaming counterpart of distill: given the assistant text SO FAR, return the part
 * that is safe to speak now. This is what drops time-to-first-word from "the whole turn
 * plus the whole synthesis" to roughly one sentence.
 *
 * Two rules keep it from speaking nonsense mid-stream:
 *  - a trailing fragment is held back until it ends a sentence (or `final` flushes it),
 *    so half-written markdown and cut-off clauses never reach the engine;
 *  - short sentences are grouped up to STREAM_MIN_CHARS so the voice breathes normally.
 *
 * Sentence counting is stable across calls because stripMarkdown drops the same prefix
 * every time (an unterminated code fence stays dropped once it closes).
 */
export function distillStream(
  text: string,
  consumed = 0,
  final = false,
  minChars: number = STREAM_MIN_CHARS,
): StreamCut {
  const parts = sentences(stripMarkdown(text ?? ""));
  const complete = final || (parts.length > 0 && ENDS_SENTENCE.test(parts[parts.length - 1]!))
    ? parts.length
    : parts.length - 1;
  const texts: string[] = [];
  let emitted = consumed; // sentences actually handed over
  let at = consumed;
  let buffer = "";
  while (at < complete) {
    buffer = buffer ? `${buffer} ${parts[at]}` : parts[at]!;
    at++;
    // The FIRST sentence of an answer goes out on its own, however short: time to the
    // first spoken word is what makes the reply feel like an answer rather than a wait.
    // Grouping only starts once the voice is already talking.
    if (buffer.length >= minChars || (consumed === 0 && texts.length === 0)) {
      texts.push(buffer);
      buffer = "";
      emitted = at;
    }
  }
  // A leftover under the floor waits for more text — unless this is the last call.
  if (buffer && final) {
    texts.push(buffer);
    emitted = at;
  }
  return { texts, consumed: Math.max(consumed, emitted) };
}
