import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Why: Explyt records subagent lifecycle only as `subagent-event` session entries, while Orca's
// status extension keeps a pane "working" only for children announced on `pi.events`.
// This bridge replays those entries as the events Orca listens to.

type SubagentEventData = { subagentId?: unknown; event?: unknown; kind?: unknown; name?: unknown };
type SessionEntryLike = { type?: string; customType?: string; data?: SubagentEventData };
type SessionManagerLike = { getEntries?: () => SessionEntryLike[] };

const POLL_MS = 1000;

export default function (pi: ExtensionAPI) {
  let sessionManager: SessionManagerLike | undefined;
  let cursor = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const active = new Set<string>();

  function entries(): SessionEntryLike[] {
    try {
      return sessionManager?.getEntries?.() ?? [];
    } catch {
      return [];
    }
  }

  function emit(name: string, payload: Record<string, unknown>): void {
    try {
      pi.events.emit(name, payload);
    } catch {
      // Why: status mirroring must never break the agent.
    }
  }

  function scan(): void {
    const all = entries();
    if (all.length < cursor) cursor = 0;
    for (; cursor < all.length; cursor++) {
      const entry = all[cursor];
      if (entry?.type !== "custom" || entry.customType !== "subagent-event") continue;
      const data = entry.data ?? {};
      const id = typeof data.subagentId === "string" ? data.subagentId : "";
      if (!id) continue;
      if (data.event === "spawned" && !active.has(id)) {
        active.add(id);
        emit("subagent:async-started", {
          id,
          agent: typeof data.kind === "string" ? data.kind : undefined,
          description: typeof data.name === "string" ? data.name : undefined,
        });
      } else if (data.event === "exit" && active.delete(id)) {
        emit("subagent:async-complete", { id });
      }
    }
  }

  function stop(): void {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }

  pi.on("session_start", (_event, ctx) => {
    stop();
    for (const id of active) emit("subagent:async-complete", { id });
    active.clear();
    sessionManager = ctx.sessionManager as unknown as SessionManagerLike;
    // Why: children recorded before this process started are not running anymore.
    cursor = entries().length;
    timer = setInterval(scan, POLL_MS);
    if (typeof timer.unref === "function") timer.unref();
  });

  // Why: scan at once after a spawn so Orca sees the child before the turn can settle.
  pi.on("tool_result", () => scan());
  pi.on("turn_end", () => scan());
  pi.on("agent_end", () => scan());

  pi.on("session_shutdown", () => {
    stop();
    sessionManager = undefined;
  });
}
