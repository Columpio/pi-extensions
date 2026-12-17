/**
 * Pull the text a turn ended on out of Pi's agent_end message list. Structural typing on
 * purpose (same approach as privateer-workflow): the shapes we rely on are stable —
 * role, and content as a string or an array of typed blocks — and staying decoupled from
 * Pi's exact types keeps the package loadable without the peer dep.
 */

interface MessageLike {
  role?: string;
  content?: unknown;
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: any) => (b && b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * The text of one streaming assistant message, or "" for anything else. This is the
 * per-message counterpart of lastAssistantText: message_update hands us the message
 * being written, and the streaming speech path only ever cares about its text blocks.
 */
export function assistantText(message: unknown): string {
  const m = message as MessageLike | undefined;
  return m?.role === "assistant" ? textOf(m.content) : "";
}

/**
 * The last assistant message with any text, searching backward but never past the last
 * user message — a tool-call-only tail shouldn't resurrect text from a PREVIOUS turn.
 */
export function lastAssistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as MessageLike;
    if (m?.role === "user") return "";
    if (m?.role === "assistant") {
      const t = textOf(m.content).trim();
      if (t) return t;
    }
  }
  return "";
}
