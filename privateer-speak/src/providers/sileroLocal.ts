/**
 * Silero v5_6 on this machine: an OpenAI-compatible provider whose local Python
 * server is spawned automatically on first use and unloads itself after an idle
 * timeout (server/silero_server.py, config ~/.explyt/silero-tts.json).
 * Nothing for the user to start or remember.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SpeechProvider } from "../types.ts";
import type { ProviderPrefs } from "../config.ts";
import { openAICompatibleProvider, type OpenAICompatibleIdentity } from "./openaiCompatible.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const SERVER_CONFIG = join(homedir(), ".explyt", "silero-tts.json");
const SERVER_LOG = join(SERVER_DIR, "server.log");
/** Offline fallback — the live list is synced from the server's /health when it starts. */
export const SILERO_VOICES = ["baya", "kseniya", "xenia"];

// TTL-cached config read: the file changes rarely, but every utterance used to re-read it.
let cfgCache: { at: number; val: { port?: number; python?: string } } | undefined;
function serverConfig(): { port?: number; python?: string } {
  const now = Date.now();
  if (cfgCache && now - cfgCache.at < 2000) return cfgCache.val;
  let val: { port?: number; python?: string } = {};
  try {
    val = JSON.parse(readFileSync(SERVER_CONFIG, "utf8"));
  } catch {
    /* missing/corrupt config → defaults */
  }
  cfgCache = { at: now, val };
  return val;
}

function pythonPath(): string {
  // pythonw.exe is the GUI-subsystem Python: fully detached, yet never opens a console.
  return serverConfig().python ?? join(SERVER_DIR, ".venv", process.platform === "win32" ? "Scripts/pythonw.exe" : "bin/python");
}

/** Voices the running server published, per origin (synced from /health). */
const syncedVoices = new Map<string, string[]>();

function effectiveConfig(getConfig: () => ProviderPrefs): () => ProviderPrefs {
  return () => {
    const c = getConfig();
    const port = serverConfig().port ?? 8765;
    const baseUrl = c.baseUrl ?? `http://127.0.0.1:${port}/v1`;
    let origin = "";
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      /* leave empty — fall back to the static list */
    }
    const live = syncedVoices.get(origin);
    return {
      ...c,
      baseUrl,
      responseFormat: "wav",
      model: c.model ?? "silero-v5_6_ru",
      voices: live?.length ? live : c.voices?.length ? c.voices : SILERO_VOICES,
    };
  };
}

// A recent successful health probe is reused for a few seconds: /health used to run before
// every single utterance. A failed probe is never cached as "up".
const healthCache = new Map<string, { at: number; ok: boolean }>();

async function probeHealth(origin: string, fetchImpl: typeof fetch): Promise<boolean> {
  const now = Date.now();
  const cached = healthCache.get(origin);
  if (cached?.ok && now - cached.at < 5000) return true;
  try {
    const res = await fetchImpl(`${origin}/health`, { signal: AbortSignal.timeout(1500) });
    healthCache.set(origin, { at: now, ok: res.ok });
    if (res.ok) {
      try {
        const body = (await res.json()) as { voices?: unknown };
        if (Array.isArray(body.voices)) {
          const vs = body.voices.filter((v): v is string => typeof v === "string");
          if (vs.length) syncedVoices.set(origin, vs);
        }
      } catch {
        /* body unreadable — health alone is enough */
      }
    }
    return res.ok;
  } catch {
    healthCache.set(origin, { at: now, ok: false });
    return false;
  }
}

// One startup promise PER ORIGIN: two endpoints on different ports must not await each
// other's server.
const starting = new Map<string, Promise<void>>();

async function ensureServer(baseUrl: string, fetchImpl: typeof fetch): Promise<void> {
  const origin = new URL(baseUrl).origin;
  if (await probeHealth(origin, fetchImpl)) return;
  let p = starting.get(origin);
  if (!p) {
    p = (async () => {
      const python = pythonPath();
      const script = join(SERVER_DIR, "silero_server.py");
      if (!existsSync(python)) throw new Error(`silero server python not found: ${python}`);
      // Append the child's stderr to server.log so startup tracebacks are diagnosable;
      // pythonw has no stdout worth keeping.
      let errFd: number | undefined;
      try {
        errFd = openSync(SERVER_LOG, "a");
      } catch {
        /* log unwritable — still try to start */
      }
      const child = spawn(python, [script], {
        stdio: ["ignore", errFd ?? "ignore", errFd ?? "ignore"],
        cwd: SERVER_DIR,
        windowsHide: true,
        detached: true,
      });
      child.unref();
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (fn: () => void): void => {
            if (!settled) {
              settled = true;
              fn();
            }
          };
          // Without this, a spawn failure (EACCES/EMFILE) emits an unhandled 'error' and
          // crashes the whole CLI.
          child.on("error", (e) => finish(() => reject(new Error(`silero server failed to start: ${e.message}`))));
          void (async () => {
            const deadline = Date.now() + 120_000;
            while (!settled && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 250));
              if (await probeHealth(origin, fetchImpl)) return finish(resolve);
            }
            finish(() => reject(new Error(`silero server not healthy within 120s — see ${SERVER_LOG}`)));
          })();
        });
      } finally {
        if (errFd !== undefined) {
          try {
            closeSync(errFd);
          } catch {
            /* already closed */
          }
        }
      }
    })().finally(() => {
      starting.delete(origin);
    });
    starting.set(origin, p);
  }
  await p;
}

export function sileroLocalProvider(
  getConfig: () => ProviderPrefs,
  fetchImpl: typeof fetch = fetch,
  identity: OpenAICompatibleIdentity = {},
): SpeechProvider {
  const cfg = effectiveConfig(getConfig);
  const inner = openAICompatibleProvider(cfg, fetchImpl, { privacy: "local", ...identity });
  return {
    ...inner,
    // Usable only if the bundled interpreter actually exists (not a constant true).
    available: () => existsSync(pythonPath()),
    // Start the server ahead of the first utterance: model load takes tens of seconds,
    // and the toggle/turn-start is tens of seconds before the first spoken word.
    warmup: () => ensureServer(cfg().baseUrl!, fetchImpl),
    fetchSpeech: async (text, opts) => {
      await ensureServer(cfg().baseUrl!, fetchImpl);
      return inner.fetchSpeech(text, opts);
    },
  };
}
