import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { CLI } from "./lib/paths.js";
import { loadConfig, setKey } from "./lib/config.js";
import { settingsText } from "./lib/settings-schema.js";
import { openSettings } from "./settings-screen.ts";
import { fixedComponents, formatProposal, groupOf, listProposals, markNotified, markSeen, PENDING } from "./lib/ledger.js";
import { details, done } from "./lib/changes.js";
import { acceptAny, addFeedback, rejectAny, selfChangelog, selfStatus, undoAny } from "./lib/self.js";
import { loadStatus } from "./lib/runner.js";
import { listExtensions } from "./lib/extensions.js";
import { noticeText, statusText, summary } from "./lib/status.js";

const STATUS_KEY = "retro";
const POLL_MS = 20_000;
const FIRST_TICK_MS = 15_000;

type Proposal = { id: string; status: string; kind: string; scope: string; project: string | null; title: string; summary: string; seen: boolean; action: string | null; notified?: boolean; component?: string | null; effect?: string | null; effectNote?: string | null; extension?: string; needsRestart?: boolean; autoReverted?: boolean; gate?: { forceAsk?: string[] } };
const SELF_NAME = "harness-retro";
const isExtension = (p: Proposal) => p.kind === "extension";
const isSelf = (p: Proposal) => isExtension(p) && p.extension === SELF_NAME;
type Ctx = Parameters<Parameters<ExtensionAPI["on"]>[1]>[1] & { ui: any; hasUI: boolean; cwd: string; sessionManager: any; model?: any; modelRegistry?: any };

// Heavy work (digests, batches) runs in a detached child, so the session never waits and quitting never cuts it short.
function runCli(args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, HARNESS_RETRO_RUN: "" } });
  child.on("error", () => {});
  child.unref();
}

const LABELS: Record<string, string> = {
  "needs-action": "needs your action", open: "waiting for review", applied: "applied", accepted: "accepted",
  rejected: "rejected", reverted: "undone", expired: "expired",
};

const EFFECTS: Record<string, string> = { held: "held", recurred: "error came back", ineffective: "did not help" };

function itemLabel(p: Proposal) {
  const effect = p.effect ? ` (${EFFECTS[p.effect] ?? p.effect})` : "";
  if (isExtension(p)) return `${p.seen ? " " : "●"} ${p.id} [${LABELS[p.status] ?? p.status}] ${isSelf(p) ? "retro itself" : `extension ${p.extension}`}: ${p.title}${effect}`;
  const where = p.scope === "global" ? "global" : "project";
  const fixes = p.component ? ` · fixes ${p.component}${effect}` : "";
  return `${p.seen ? " " : "●"} ${p.id} [${LABELS[p.status] ?? p.status}] ${p.kind}, ${where}: ${p.title}${fixes}`;
}

const idOf = (label: string) => /\b(P\d+)\b/.exec(label)?.[1];

export default function (pi: ExtensionAPI) {
  // SAFETY:BEGIN no-self-watch
  if (process.env.HARNESS_RETRO_RUN === "1") return; // the batch agent never watches itself
  // SAFETY:END no-self-watch

  let ctxRef: Ctx | undefined;
  let currentFile: string | undefined;
  let model: string | undefined;
  let thinking: string | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let firstTick: ReturnType<typeof setTimeout> | undefined;
  let lastTickAt = 0;
  let lastBatchEnd: string | undefined;

  const paint = (ctx = ctxRef) => {
    if (!ctx) return;
    try {
      const s = summary();
      const text = statusText(s);
      const theme = ctx.ui?.theme;
      const color = s.needsAction ? "warning" : s.unseen ? "accent" : "dim";
      ctx.ui?.setStatus?.(STATUS_KEY, theme?.fg ? theme.fg(color, text) : text);
    } catch {}
  };

  const notifyNew = (ctx = ctxRef) => {
    if (!ctx) return;
    try {
      const reverted = (listProposals("reverted") as Proposal[]).filter((p) => p.autoReverted && !p.notified);
      for (const p of reverted) ctx.ui?.notify?.(`Extension ${p.extension} did not load after “${p.title}”, so retro undid that change. Restart (/reload in the terminal) to load the previous version.`, "warning");
      if (reverted.length) markNotified(reverted.map((p) => p.id));
      const fresh = (listProposals(PENDING.join(",")) as Proposal[]).filter((p) => !p.seen && !p.notified);
      if (!fresh.length) return;
      for (const p of fresh.filter((x) => isExtension(x) && x.status === "applied")) {
        const restart = p.needsRestart ? " Restart (/reload in the terminal) to load." : "";
        ctx.ui?.notify?.(isSelf(p) ? `harness-retro updated itself: ${p.title}.${restart} /retro to review or undo.` : `Extension ${p.extension} updated: ${p.title}.${restart} /retro to review or undo.`, "info");
      }
      const text = noticeText();
      if (text) ctx.ui?.notify?.(text, fresh.some((p) => p.status === "needs-action") ? "warning" : "info");
      markNotified(fresh.map((p) => p.id));
    } catch {}
  };

  const tick = () => {
    lastTickAt = Date.now();
    runCli(["tick", ...(currentFile ? ["--current", currentFile] : [])]);
  };

  const onPoll = () => {
    paint();
    const end = loadStatus().lastBatch?.endedAt;
    if (end && end !== lastBatchEnd) {
      lastBatchEnd = end;
      notifyNew();
    }
    const every = loadConfig().batch.scanIntervalMinutes * 60_000;
    if (Date.now() - lastTickAt >= every) tick();
  };

  const capture = (ctx: Ctx) => {
    ctxRef = ctx;
    currentFile = ctx.sessionManager?.getSessionFile?.();
    if (ctx.model) model = `${ctx.model.provider}/${ctx.model.id}`;
    try { thinking = pi.getThinkingLevel(); } catch {}
  };

  pi.on("session_start", async (_event, ctx) => {
    capture(ctx as Ctx);
    lastBatchEnd = loadStatus().lastBatch?.endedAt;
    paint();
    notifyNew();
    clearInterval(poll);
    clearTimeout(firstTick);
    poll = setInterval(onPoll, POLL_MS);
    poll.unref?.();
    firstTick = setTimeout(tick, FIRST_TICK_MS);
    firstTick.unref?.();
  });

  pi.on("model_select", async (event) => {
    if (event.model) model = `${event.model.provider}/${event.model.id}`;
  });
  pi.on("thinking_level_select", async (event) => {
    if (event.level) thinking = event.level;
  });
  pi.on("agent_end", async () => paint());

  pi.on("session_shutdown", async (event, ctx) => {
    clearInterval(poll);
    clearTimeout(firstTick);
    if (event.reason === "reload") return;
    const file = (ctx as Ctx).sessionManager?.getSessionFile?.();
    if (!file) return; // nothing was said, so nothing was saved
    runCli(["enqueue", "--transcript", file, ...(model ? ["--model", model] : []), ...(thinking ? ["--thinking", thinking] : [])]);
  });

  pi.registerCommand("retro", {
    description: "Harness retro: review what the background analysis changed or proposes, run it now, or change its settings",
    getArgumentCompletions: (prefix: string) => ["run", "list", "history", "show", "accept", "reject", "undo", "done", "settings", "set", "status", "feedback", "self run", "self log", "self status"]
      .filter((c) => c.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args, rawCtx) => {
      const ctx = rawCtx as unknown as Ctx;
      capture(ctx);
      try {
        await command(ctx, args.trim());
      } catch (error: any) {
        ctx.ui.notify(`retro: ${error?.message ?? error}`, "error");
      }
      paint(ctx);
    },
  });

  const runNow = (ctx: Ctx) => {
    runCli(["run", "--project", ctx.cwd, ...(currentFile ? ["--current", currentFile] : [])]);
    lastTickAt = Date.now();
    ctx.ui.notify("Harness retro: analysis started in the background. The status bar shows when it is done.", "info");
    setTimeout(() => paint(), 3000).unref?.();
  };

  const pendingItems = () => (listProposals(PENDING.join(",")) as Proposal[])
    .sort((a, b) => PENDING.indexOf(a.status) - PENDING.indexOf(b.status) || Number(b.id.slice(1)) - Number(a.id.slice(1)));

  const textList = (items: Proposal[]) => items.length ? items.map((p) => formatProposal(p)).join("\n") : "Nothing waiting.";

  async function command(ctx: Ctx, args: string) {
    const [sub, ...rest] = args.split(/\s+/).filter(Boolean);
    const id = rest[0];
    switch (sub) {
      case undefined:
      case "": return ctx.hasUI ? mainMenu(ctx) : ctx.ui.notify(`${statusText()}\n${textList(pendingItems())}\nUse /retro show|accept|reject|undo|done <id>, /retro run, /retro set <key> <value>.`, "info");
      case "run": return runNow(ctx);
      case "status": return ctx.ui.notify(`${statusText()} · ${JSON.stringify(summary())}`, "info");
      case "list": return ctx.ui.notify(textList(pendingItems()), "info");
      case "history": {
      if (ctx.hasUI) return historyMenu(ctx);
      const fixed = fixedComponents();
      return ctx.ui.notify(`Fixed components: ${fixed.components} (${fixed.held} confirmed)\n${textList(listProposals().slice(-30) as Proposal[])}`, "info");
    }
      case "settings": return ctx.hasUI ? settingsMenu(ctx) : ctx.ui.notify(settingsText(loadConfig()), "info");
      case "set": return ctx.ui.notify(`${rest[0]} = ${JSON.stringify(setKey(rest[0], rest.slice(1).join(" ")))}`, "info");
      case "show": {
        const { proposal, text } = details(id);
        markSeen([proposal.id]);
        return ctx.ui.notify(`${formatProposal(proposal)}\n\n${text}${proposal.action ? `\n\nWhat you need to do:\n${proposal.action}` : ""}`, "info");
      }
      case "accept": return ctx.ui.notify(`${(await acceptAny(id)).id}: done`, "info");
      case "reject": return ctx.ui.notify(`${rejectAny(id, { reason: rest.slice(1).join(" ") }).id}: rejected`, "info");
      case "undo": return ctx.ui.notify(`${undoAny(id, { reason: rest.slice(1).join(" ") }).id}: undone`, "info");
      case "feedback": return sendFeedback(ctx, rest.join(" "));
      case "self": {
        if (id === "run") return runSelfNow(ctx);
        if (id === "log") return ctx.hasUI ? ctx.ui.editor("harness-retro self changes", selfChangelog()) : ctx.ui.notify(selfChangelog(), "info");
        if (id === "status") return ctx.ui.notify(JSON.stringify(selfStatus(), null, 2), "info");
        throw new Error("use /retro self run | log | status");
      }
      case "ext": {
        const name = rest[1];
        if (id === "list") return ctx.ui.notify(listExtensions().map((e) => `${e.name}: ${e.loads ? (e.improve ? "improved by retro" : `not improved: ${e.why}`) : `not loaded: ${e.skip}`}`).join("\n"), "info");
        if (id === "log" && name) return ctx.hasUI ? ctx.ui.editor(`Changes to ${name}`, selfChangelog(name)) : ctx.ui.notify(selfChangelog(name), "info");
        if (id === "run" && name) { runCli(["ext", "run", name]); return ctx.ui.notify(`Harness retro: a pass over ${name} started in the background.`, "info"); }
        throw new Error("use /retro ext list | log <name> | run <name>");
      }
      case "done": return ctx.ui.notify(`${done(id).id}: server switched on; restart the agent or open /mcp to load it`, "info");
      default: throw new Error(`unknown subcommand "${sub}"`);
    }
  }

  async function mainMenu(ctx: Ctx) {
    for (;;) {
      paint(ctx);
      const items = pendingItems();
      const s = summary();
      const state = s.running ? "analyzing now" : s.queued ? `${s.queued} session(s) queued` : "idle";
      const title = `Harness retro · ${state}${items.length ? "" : " · nothing new"}`;
      const menu: Record<string, string> = {
        run: "▶ Run analysis now — review the finished sessions of this project in the background",
        history: "History — every change retro made or proposed, grouped by what it changed",
        feedback: "Send feedback about retro — what it got wrong; its next self pass reads it",
        settings: "Settings — when it runs, what it may change on its own, which extensions it fixes",
        close: "Close",
      };
      const choice = await ctx.ui.select(title, [...items.map(itemLabel), ...Object.values(menu)]);
      if (!choice || choice === menu.close) return;
      if (choice === menu.run) return runNow(ctx);
      if (choice === menu.feedback) { await sendFeedback(ctx, ""); continue; }
      if (choice === menu.history) await historyMenu(ctx);
      else if (choice === menu.settings) await settingsMenu(ctx);
      else if (idOf(choice)) await itemMenu(ctx, idOf(choice)!);
    }
  }

  async function historyMenu(ctx: Ctx) {
    const all = (listProposals() as Proposal[]).filter((p) => p.status !== "draft").reverse();
    if (!all.length) return ctx.ui.notify("Harness retro has no history yet.", "info");
    const fixed = fixedComponents();
    const title = `Harness retro · history (newest first) · fixed components: ${fixed.components}, ${fixed.held} confirmed by a clean later run`;
    const order = ["skills", "workflows", "rules and AGENTS.md", "MCP servers", "extensions", "retro itself"];
    const groups = new Map<string, Proposal[]>();
    for (const p of all) groups.set(groupOf(p), [...(groups.get(groupOf(p)) ?? []), p]);
    const options: string[] = [];
    for (const name of [...order, ...[...groups.keys()].filter((g) => !order.includes(g))]) {
      const items = groups.get(name);
      if (items?.length) options.push(`── ${name} (${items.length}) ──`, ...items.slice(0, 20).map(itemLabel));
    }
    const logs = [...new Set(all.filter(isExtension).map((p) => p.extension!))].map((n) => `Change log: ${n === SELF_NAME ? "retro itself" : n} — every change to it, why, and the checks it passed`);
    const choice = await ctx.ui.select(title, [...options, ...logs, "Back"]);
    if (choice?.startsWith("Change log: ")) {
      const name = choice.slice("Change log: ".length).split(" — ")[0];
      const ext = name === "retro itself" ? SELF_NAME : name;
      await ctx.ui.editor(`Changes to ${ext}`, selfChangelog(ext));
    } else if (choice && idOf(choice)) await itemMenu(ctx, idOf(choice)!);
  }

  async function itemMenu(ctx: Ctx, id: string) {
    for (;;) {
      const { proposal, text } = details(id) as { proposal: Proposal; text: string };
      markSeen([proposal.id]);
      const where = isExtension(proposal) ? (isSelf(proposal) ? "retro itself" : `extension ${proposal.extension}`) : `${proposal.kind} · ${proposal.scope === "global" ? "global" : `project ${proposal.project}`}`;
      const head = [`${proposal.id} · ${where} · ${LABELS[proposal.status] ?? proposal.status}`, proposal.title];
      if (proposal.summary) head.push(proposal.summary);
      if (proposal.component) head.push(`Fixes ${proposal.component}${proposal.effect ? `: ${EFFECTS[proposal.effect] ?? proposal.effect}` : ""}${proposal.effectNote ? ` – ${proposal.effectNote}` : ""}`);
      if (proposal.action) head.push("", "What you need to do:", proposal.action);
      const actions: Record<string, () => unknown> = {};
      const DETAILS = "Show details — why, and exactly what changes in which files";
      actions[DETAILS] = () => ctx.ui.editor(`${proposal.id}: ${proposal.title}`, `${text}${proposal.action ? `\n\n## What you need to do\n\n${proposal.action}` : ""}`);
      if (isSelf(proposal)) head.push(proposal.needsRestart ? "Changes retro's own code: takes effect after a restart (/reload in the terminal)." : "Changes retro's own prompts or defaults.");
      else if (isExtension(proposal)) head.push("Changes your extension: takes effect after a restart (/reload in the terminal).");
      for (const why of proposal.gate?.forceAsk ?? []) head.push(`Waits for you: ${why}`);
      const applyLabel = isExtension(proposal) && proposal.status === "needs-action"
        ? "Apply — write the change, then run npm install in the extension"
        : "Apply — write the change now; a backup lets you undo it later";
      if (proposal.status === "open" || (isExtension(proposal) && proposal.status === "needs-action")) {
        actions[applyLabel] = async () => notifyResult(ctx, await acceptAny(id), isExtension(proposal) && proposal.needsRestart ? "applied; restart to load it (/reload in the terminal)" : "applied");
      }
      if (proposal.status === "applied") actions["Keep — it is already applied; this just marks it reviewed"] = async () => notifyResult(ctx, await acceptAny(id), "kept");
      if (proposal.status === "needs-action" && !isExtension(proposal)) actions["I did it — the key or login is set up; switch the server on"] = () => notifyResult(ctx, done(id), "switched on; restart the agent or open /mcp to load it");
      if (isExtension(proposal) && proposal.status === "needs-action") actions["Reject — drop it; it is never proposed again"] = async () => notifyResult(ctx, rejectAny(id, { reason: await askWhy(ctx) }), "rejected");
      if (["applied", "accepted"].includes(proposal.status) || (proposal.status === "needs-action" && !isExtension(proposal))) {
        actions["Undo — put the files back as they were; it is never proposed again"] = async () => {
          if (!(await ctx.ui.confirm("Undo this change?", `${proposal.title}\nThe files go back to how they were before.`))) return;
          notifyResult(ctx, undoAny(id, { reason: await askWhy(ctx) }), "undone");
        };
      }
      if (proposal.status === "open") actions["Reject — drop it; it is never proposed again"] = async () => notifyResult(ctx, rejectAny(id, { reason: await askWhy(ctx) }), "rejected; it will not be proposed again");
      actions[proposal.status === "open" ? "Later — keep it waiting; it expires after a few analyses" : "Back"] = () => "back";
      const choice = await ctx.ui.select(head.join("\n"), Object.keys(actions));
      if (!choice) return;
      const result = await actions[choice]();
      if (result === "back" || choice !== DETAILS) return;
    }
  }

  // Optional: an empty answer or Esc skips it. The reason teaches the self pass.
  async function askWhy(ctx: Ctx) {
    if (!loadConfig().selfImprove) return undefined;
    return (await ctx.ui.input("Why? (optional, Enter to skip)", "what was wrong with it"))?.trim() || undefined;
  }

  async function sendFeedback(ctx: Ctx, text: string) {
    const body = text.trim() || (ctx.hasUI ? (await ctx.ui.input("What did retro do wrong or could do better?", "one line"))?.trim() : "");
    if (!body) return ctx.ui.notify("Usage: /retro feedback <text>", "info");
    addFeedback(body);
    ctx.ui.notify("Thanks: retro will look at it in its next self pass.", "info");
    lastTickAt = 0;
  }

  const runSelfNow = (ctx: Ctx) => {
    runCli(["self", "run"]);
    ctx.ui.notify("Harness retro: self pass started in the background. The status bar shows ‘retro ⟳ self’ while it runs.", "info");
    setTimeout(() => paint(), 3000).unref?.();
  };

  function notifyResult(ctx: Ctx, p: Proposal, verb: string) {
    ctx.ui.notify(`${p.id} ${verb}.`, "info");
    paint(ctx);
  }

  const settingsMenu = (ctx: Ctx) => openSettings(ctx as any, model);

}
