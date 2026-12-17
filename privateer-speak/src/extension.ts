/**
 * The Pi extension: /speak — spoken answers. One command, two modes:
 * /speak toggles speech for this chat, /speak settings opens the settings menu.
 *
 * Shape rules, in order of importance:
 *  - OFF by default, per chat: every session_start (new chat, /resume, /reload) begins
 *    muted; the toggle lives in memory only and is never written to disk.
 *  - UI sessions only (ctx.hasUI) — a headless host (-p, rpc, json) never speaks.
 *  - Speech plays to the end across turns. Only /speak (off) or session shutdown stops
 *    it; a new agent_start does NOT cancel — the answer you heard stays heard.
 *  - Sentences are spoken as they stream (distillStream + SpeechStream) so the reply
 *    starts while it is still being written. Synthesis latency never holds the turn.
 *  - Speech failures are a notify, never a throw: the answer is already on screen; the
 *    voice is a courtesy. Each provider warns once per session, not once per turn.
 *
 * Structural Pi typing (pi: any) on purpose — the events and ui surface used here are
 * stable, and staying decoupled keeps the package loadable without the peer dep.
 */

import { basename, join } from "node:path";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Container, SettingsList, matchesKey, type Component, type SettingItem, type SettingsListTheme } from "@earendil-works/pi-tui";
import { defaultConfigFile, loadConfig, providerPrefs, saveConfig, saveProviderPrefs, writeJsonFile, type SpeakConfig } from "./config.ts";
import { distill, distillStream, DEFAULT_MAX_CHARS } from "./distill.ts";
import { assistantText, lastAssistantText } from "./messages.ts";
import { createFocusTracker, typedText, DISABLE_FOCUS_REPORTING, ENABLE_FOCUS_REPORTING, FOCUS_IN, FOCUS_OUT } from "./focus.ts";
import { playAudio, playSound, stopSpeech, track, warmupPlayer } from "./playback.ts";
import { chimeAudio } from "./chime.ts";
import { registerSpeechProvider, resolveSpeechProvider } from "./registry.ts";
import { SpeechStream } from "./stream.ts";
import { createEngineSync } from "./engines.ts";
import { voiceInfos, voiceName } from "./voices.ts";
import type { SpeakHandle, SpeechAudio, SpeechProvider, VoiceInfo } from "./types.ts";
import { localProvider } from "./providers/local.ts";
import { openAICompatibleProvider } from "./providers/openaiCompatible.ts";

export interface PiSpeakOptions {
  /** HTTP for the engines you add (tests pass a fake). Default: global fetch. */
  fetchImpl?: typeof fetch;
  /** The command to register — default "speak" (invoked as /speak). */
  commandName?: string;
  /** Where the settings persist — default ~/.pi/speak.json. */
  configFile?: string;
  /** Skip the built-in local + openai-compatible providers (host brings its own set). */
  registerBuiltins?: boolean;
  /** Test hook: replace how the end-of-turn chime is played. */
  playSoundImpl?: (audio: SpeechAudio) => SpeakHandle;
  /** Test hook: where terminal control sequences go. Default: stdout, when it's a TTY. */
  writeTerminal?: (sequence: string) => void;
  /**
   * Report every time this window comes to the front or goes behind, for terminals that
   * never send focus reports themselves. Used by the "unfocused: quiet" setting.
   */
  watchFocus?: (report: (focused: boolean) => void) => (() => void) | void;
  /** Test hook: raw terminal input to watch for focus reports. Default: stdin when it is a TTY; null: none. */
  focusInput?: { on(event: "data", fn: (chunk: unknown) => void): unknown; off(event: "data", fn: (chunk: unknown) => void): unknown } | null;
}

/** A short spoken cue for a tool call, so eyes-off work isn't silent. */
export function toolPhrase(name: string, input: any): string {
  const path = typeof input?.path === "string" ? basename(input.path) : undefined;
  switch (name) {
    case "bash": {
      const cmd = String(input?.command ?? "").trim().split(/\s+/)[0];
      return cmd ? `Running ${cmd}.` : "Running a command.";
    }
    case "read":
      return path ? `Reading ${path}.` : "Reading a file.";
    case "write":
      return path ? `Writing ${path}.` : "Writing a file.";
    case "edit":
      return path ? `Editing ${path}.` : "Editing a file.";
    default:
      return `Using ${name.replace(/[_-]+/g, " ")}.`;
  }
}

export function makePiSpeakExtension(options: PiSpeakOptions = {}): (pi: any) => void {
  const file = options.configFile ?? defaultConfigFile();
  const command = options.commandName ?? "speak";
  const playCue = options.playSoundImpl ?? playSound;
  const writeTerminal =
    options.writeTerminal ??
    ((sequence: string) => {
      if (process.stdout.isTTY) process.stdout.write(sequence);
    });

  return (pi: any): void => {
    if (options.registerBuiltins !== false) {
      registerSpeechProvider(localProvider());
      registerSpeechProvider(
        openAICompatibleProvider(() => providerPrefs(loadConfig(file), "openai-compatible"), fetch, { requireKey: true }),
      );
    }

    let uiRef: any;
    let hasUI = false;
    let cwd = process.cwd();
    const warned = new Set<string>();

    // message_update fires per token, so the config can't be a readFileSync per call.
    // A short TTL keeps hand-edits to speak.json live without the syscall storm; our own
    // writes invalidate immediately, so a command's effect is never a beat late.
    let cached: { at: number; cfg: SpeakConfig } | undefined;
    // Speech is per-chat: every session starts muted; the toggle lives in memory only.
    let sessionEnabled = false;
    const config = (): SpeakConfig => {
      const now = Date.now();
      if (!cached || now - cached.at > 500) cached = { at: now, cfg: loadConfig(file) };
      return { ...cached.cfg, enabled: sessionEnabled };
    };
    const save = (patch: Partial<SpeakConfig>): void => {
      cached = undefined;
      saveConfig(file, patch);
    };
    const savePrefs = (id: string, patch: Record<string, unknown>): void => {
      cached = undefined;
      saveProviderPrefs(file, id, patch);
    };

    // Last assistant answer, tracked regardless of scope so /speak can voice it on toggle.
    let lastAnswer = "";
    let ctxRef: any;
    const lastSessionAnswer = (): string => {
      try {
        const entries = ctxRef?.sessionManager?.getBranch?.() ?? [];
        for (let i = entries.length - 1; i >= 0; i--) {
          const e = entries[i];
          if (e.type === "message" && e.message?.role === "assistant") {
            const t = assistantText(e.message);
            if (t) return t;
          }
        }
      } catch { /* session not ready */ }
      return "";
    };

    // Live demo for the settings screen: synthesizes with the current voice, rate and
    // volume so the user hears the real result. Debounced (a held arrow key must not
    // queue dozens of syntheses), a new demo aborts the previous one, and closing the
    // menu / switching speech off / shutdown aborts it too — no voice after the door.
    let previewAbort: AbortController | undefined;
    let previewSeq = 0;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    const stopPreview = (): void => {
      if (previewTimer) { clearTimeout(previewTimer); previewTimer = undefined; }
      previewAbort?.abort();
      previewAbort = undefined;
    };
    const runPreview = async (): Promise<void> => {
      const provider = resolveSpeechProvider(config().provider);
      if (!provider) return;
      previewAbort?.abort();
      const ctl = new AbortController();
      previewAbort = ctl;
      const seq = ++previewSeq;
      const prefs = providerPrefs(config(), provider.id);
      cancel(); // the demo owns the floor while settings are open
      try {
        const audio = await provider.fetchSpeech("Привет! Так звучит этот голос. Выбери тот, который тебе нравится.", {
          voice: prefs.voice,
          rate: prefs.rate ?? 1,
          signal: ctl.signal,
        });
        if (seq === previewSeq && !ctl.signal.aborted) playAudio(audio);
      } catch (e) {
        if (!ctl.signal.aborted) {
          uiRef?.notify?.(`speech (${provider.id}): ${e instanceof Error ? e.message : String(e)}`, "warning");
        }
      }
    };
    const previewDemo = (): void => {
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        previewTimer = undefined;
        void runPreview();
      }, 350);
    };

    const toggleSpeak = (): void => {
      const cfg = config();
      const enabled = cfg.enabled !== true;
      sessionEnabled = enabled;
      if (!enabled) {
        stopPreview();
        cancel();
      } else {
        warmupSpeech();
        const utterance = distill(lastSessionAnswer() || lastAnswer, cfg.maxChars ?? DEFAULT_MAX_CHARS);
        if (utterance) {
          spokeThisTurn = true; // agent_end must not repeat what the toggle just said
          speak(utterance, cfg);
        }
      }
      uiRef?.notify?.(enabled ? "Озвучка включена — следующие ответы будут звучать." : "Озвучка выключена.");
    };

    const serverConfigFile = join(homedir(), ".explyt", "silero-tts.json");
    const readServerConfig = (): any => {
      try {
        return JSON.parse(readFileSync(serverConfigFile, "utf8"));
      } catch (e) {
        if ((e as any)?.code !== "ENOENT") {
          uiRef?.notify?.("silero-tts.json повреждён — используются значения по умолчанию.", "warning");
        }
        return {};
      }
    };
    const writeServerConfig = (patch: Record<string, unknown>): void => {
      try {
        writeJsonFile(serverConfigFile, { ...readServerConfig(), ...patch });
      } catch (e) {
        uiRef?.notify?.(`Не удалось сохранить silero-tts.json: ${e instanceof Error ? e.message : String(e)}`, "warning");
      }
    };

    // Engines the user added in speak.json become providers now, and again whenever a
    // picker opens, so an edit to the file shows up without a reload.
    const syncEngines = createEngineSync(() => loadConfig(file), options.fetchImpl ?? fetch);
    syncEngines();

    const warn = (providerId: string, message: string): void => {
      if (warned.has(providerId)) return;
      warned.add(providerId);
      uiRef?.notify?.(`speech (${providerId}): ${message}`, "warning");
    };

    // ── focus ─────────────────────────────────────────────────────────────────
    // Only for "unfocused: quiet": a background window leaves its answers to the front one.
    const focus = createFocusTracker();
    let unwatchFocus: (() => void) | undefined;
    let unwatchHost: (() => void) | undefined;
    let closed = false;
    const watchFocus = (ui: any): void => {
      if (!unwatchHost && !closed && options.watchFocus) {
        try {
          unwatchHost = options.watchFocus((now) => void (closed || focus.assume(now))) ?? (() => undefined);
        } catch (e) {
          uiRef?.notify?.(`pi-speak: can't watch window focus (${e instanceof Error ? e.message : String(e)})`, "warning");
          unwatchHost = () => undefined;
        }
      }
      if (unwatchFocus || closed || typeof ui?.onTerminalInput !== "function") return;
      const offInput = ui.onTerminalInput((data: string) => {
        const rest = focus.feed(data);
        noteTyping(rest);
        if (rest === data) return undefined;
        return rest ? { data: rest } : { consume: true };
      });
      const input = options.focusInput !== undefined ? options.focusInput : process.stdin.isTTY ? process.stdin : null;
      const onData = (chunk: unknown): void => {
        const data = String(chunk);
        focus.feed(data);
        noteTyping(data);
      };
      input?.on("data", onData);
      writeTerminal(ENABLE_FOCUS_REPORTING);
      unwatchFocus = () => {
        offInput?.();
        input?.off("data", onData);
        writeTerminal(DISABLE_FOCUS_REPORTING);
        unwatchFocus = undefined;
      };
    };
    focus.onChange((now) => {
      if (!now && config().unfocused === "quiet") cancel();
    });

    // ── speaking ──────────────────────────────────────────────────────────────
    // One queue for the whole session: synthesis runs ahead, playback stays serial and
    // in order, and cancel() reaches both halves at once.
    const stream = new SpeechStream({
      maxAhead: 2,
      onError: (e) => warn("playback", e instanceof Error ? e.message : String(e)),
      prepare: async (text, signal) => {
        const cfg = config();
        const provider = resolveSpeechProvider(cfg.provider);
        if (!provider) {
          warn("none", "no speech provider available");
          return undefined;
        }
        const prefs = providerPrefs(cfg, provider.id);
        const opts = {
          ...(prefs.voice ?? provider.defaultVoice ? { voice: prefs.voice ?? provider.defaultVoice } : {}),
          ...(prefs.rate ? { rate: prefs.rate } : {}),
          ...(prefs.model && !prefs.type ? { model: prefs.model } : {}),
        };
        try {
          if (provider.fetchSpeech) {
            const audio = await provider.fetchSpeech(text, { ...opts, signal });
            if (signal.aborted) return undefined;
            return () => playAudio(audio);
          }
          if (provider.speak) return () => track(provider.speak!(text, opts));
          return undefined;
        } catch (e) {
          if (signal.aborted) return undefined; // cancellation isn't an error
          warn(provider.id, e instanceof Error ? e.message : String(e));
          return undefined;
        }
      },
    });

    const cancel = (): void => {
      stream.cancel();
      stopSpeech();
    };

    // Barge-in by keyboard: with stopOnType on, the first printable keystroke takes the
    // floor — the user is composing the next prompt, not listening to the old answer.
    // Escapes, arrows and Enter are navigation, not typing (see typedText).
    const noteTyping = (data: string): void => {
      if (!stream.busy) return;
      const cfg = config();
      if (cfg.enabled !== true || cfg.stopOnType !== true) return;
      if (typedText(data)) cancel();
    };

    // A cold server takes tens of seconds to load its models. Starting it when speech is
    // enabled and when a turn begins overlaps that with the agent's work, instead of
    // stacking it on top of the wait for the first spoken word.
    const warmupSpeech = (): void => {
      if (config().enabled !== true) return;
      warmupPlayer();
      const provider = resolveSpeechProvider(config().provider);
      if (!provider?.warmup) return;
      void provider.warmup().catch((e) => warn(provider.id, e instanceof Error ? e.message : String(e)));
    };

    /**
     * Per-message streaming cursor: which sentences of the current answer are spoken.
     * Keys on the text itself (Pi hands message_update a fresh object each time).
     */
    const NEW_MESSAGE = { text: "", consumed: 0, chars: 0 };
    let cursor = { ...NEW_MESSAGE };
    let spokeThisTurn = false;

    const speak = (text: string, cfg: SpeakConfig): void => {
      if (!text) return;
      if (cfg.unfocused === "quiet" && !focus.focused) return; // a window in the background
      // One request per sentence group: the server returns audio only after synthesizing
      // the WHOLE request, so a full answer pushed as one blob keeps the voice silent
      // through the entire synthesis. Small pushes pipeline synthesis with playback.
      for (const part of distillStream(text, 0, true).texts) stream.push(part);
    };

    const onAssistantChunk = (message: any, final: boolean): void => {
      if (!hasUI || message?.role !== "assistant") return;
      const cfg = config();
      // "last" can't stream: until the turn ends, any message might still be followed
      // by a tool call, which would make it commentary. agent_end speaks the last one.
      if (cfg.enabled !== true || cfg.stream === false || cfg.scope === "last") return;
      const text = assistantText(message);
      if (!text.startsWith(cursor.text)) cursor = { ...NEW_MESSAGE };
      const added = text.slice(cursor.text.length);
      cursor.text = text;
      if (!final && !/[.!?]/.test(added)) return;
      const cap = cfg.maxChars ?? DEFAULT_MAX_CHARS;
      if (cap > 0 && cursor.chars >= cap) return;
      const { texts, consumed } = distillStream(text, cursor.consumed, final);
      cursor.consumed = consumed;
      for (const text of texts) {
        if (cap > 0 && cursor.chars > 0 && cursor.chars + text.length > cap) break;
        cursor.chars += text.length;
        spokeThisTurn = true;
        speak(text, cfg);
      }
    };

    // ── the chime ─────────────────────────────────────────────────────────────
    const ring = async (audio: SpeechAudio): Promise<void> => {
      try {
        await playCue(audio).done;
      } catch (e) {
        warn("chime", e instanceof Error ? e.message : String(e));
      }
    };

    // ── events ────────────────────────────────────────────────────────────────
    let turn = 0;
    pi.on("session_start", (_e: any, ctx: any) => {
      closed = false;
      sessionEnabled = false; // every chat starts muted
      lastAnswer = "";        // never voice another chat's answer
      if (!ctx?.hasUI) return;
      if (ctx.ui) uiRef = ctx.ui;
      ctxRef = ctx;
      watchFocus(ctx.ui);
    });

    pi.on("agent_start", (_e: any, ctx: any) => {
      turn++;
      hasUI = Boolean(ctx?.hasUI);
      if (ctx?.ui) uiRef = ctx.ui;
      if (hasUI) ctxRef = ctx;
      if (hasUI) watchFocus(ctx?.ui);
      if (ctx?.cwd) cwd = ctx.cwd;
      spokeThisTurn = false;
      cursor = { ...NEW_MESSAGE };
      warmupSpeech();
      // Speech plays to the end across turns; only /speak off or shutdown stops it.
    });

    pi.on("message_start", () => void (cursor = { ...NEW_MESSAGE }));
    pi.on("message_update", (e: any) => onAssistantChunk(e?.message, false));
    pi.on("message_end", (e: any) => {
      if (e?.message?.role === "assistant") {
        const t = assistantText(e.message);
        if (t) lastAnswer = t;
      }
      onAssistantChunk(e?.message, true);
    });

    // Tool cues are for eyes-off work, so they must not become a monologue: the same
    // cue twice in a row (ten parallel reads, a retry loop) is said once.
    let lastCue = { phrase: "", at: 0 };
    pi.on("tool_execution_start", (e: any) => {
      if (!hasUI || !e?.toolName) return;
      const cfg = config();
      if (cfg.enabled !== true || cfg.announce !== true) return;
      const phrase = toolPhrase(String(e.toolName), e.args);
      const now = Date.now();
      if (phrase === lastCue.phrase && now - lastCue.at < 10_000) return;
      lastCue = { phrase, at: now };
      speak(phrase, cfg);
    });

    pi.on("agent_end", (e: any, _ctx: any) => {
      if (!hasUI) return; // headless (print/rpc/json): never speak to nobody
      const cfg = config();
      if (cfg.enabled === true && !spokeThisTurn) {
        const utterance = distill(lastAssistantText(e?.messages), cfg.maxChars ?? DEFAULT_MAX_CHARS);
        if (utterance) speak(utterance, cfg);
      }
      // The chime is independent of speech: it's "your turn", voice or no voice.
      const cue = chimeAudio(cfg.chime);
      const thisTurn = turn;
      void (async () => {
        await stream.idle();
        if (thisTurn !== turn) return; // a new turn began; its own end will chime
        if (cue) await ring(cue);
      })();
    });

    pi.on("session_shutdown", () => {
      closed = true;
      stopPreview();
      focus.release();
      unwatchFocus?.();
      unwatchHost?.();
      unwatchHost = undefined;
      cancel();
    });

    // ── settings ──────────────────────────────────────────────────────────────
    /** Save a voice pick: the provider becomes a deliberate choice, with this voice. */
    const chooseVoice = (providerId: string, voice: VoiceInfo): string => {
      const provider = resolveSpeechProvider(providerId);
      const engineModel = provider?.model?.();
      save({ provider: providerId });
      savePrefs(providerId, {
        voice: voice.id || undefined,
        ...(providerPrefs(config(), providerId).type ? {} : { model: voice.model && voice.model !== engineModel ? voice.model : undefined }),
      });
      const where = [provider?.label ?? providerId, voice.modelName ?? voice.model].filter(Boolean).join(" · ");
      return `Голос: ${voice.id ? voiceName(voice) : "default"} (${where}).`;
    };

    /**
     * The settings menu: one implementation, TUI only. ↑/↓ select, ←/→ change any value,
     * Esc closes. Every item carries a description so the list never jumps. Voice, rate
     * and volume play a live demo of the real synthesis; a new demo aborts the previous.
     */
    const openSettings = async (ctx: any, notify: (m: string, kind?: "info" | "warning") => void): Promise<void> => {
      if (ctx?.mode !== "tui" || typeof ctx?.ui?.custom !== "function") {
        notify(`Меню настроек доступно в TUI. Настройки вручную: ${file} (голос, скорость, громкость, scope, stream, stopOnType) и ~/.explyt/silero-tts.json (таймаут сервера).`, "warning");
        return;
      }
      const cfg = config();
      const provider = resolveSpeechProvider(cfg.provider);
      const prefs = provider ? providerPrefs(cfg, provider.id) : {};
      const known = provider ? await voiceInfos(provider) : [];
      const specs: SettingItem[] = [
        { id: "voice", label: "Голос", currentValue: String(prefs.voice ?? provider?.defaultVoice ?? "—"), values: known.map((v) => v.id), description: "Женский голос Silero v5_6" },
        { id: "volume", label: "Громкость", currentValue: `${Math.round((prefs.volume ?? 1) * 100)}%`, values: Array.from({ length: 20 }, (_, i) => `${(i + 1) * 5}%`), description: "Громкость озвучки, шаг 5%" },
        { id: "rate", label: "Скорость", currentValue: String(prefs.rate ?? 1), values: ["0.8", "1", "1.2", "1.5", "2"], description: "Множитель темпа речи (1 — обычный)" },
        { id: "scope", label: "Озвучивать", currentValue: cfg.scope === "last" ? "финальный ответ" : "все сообщения", values: ["финальный ответ", "все сообщения"], description: "Только итог ответа или все сообщения" },
        { id: "stream", label: "Потоково", currentValue: cfg.stream === false ? "выкл" : "вкл", values: ["вкл", "выкл"], description: "По предложениям во время генерации" },
        { id: "stopOnType", label: "Стоп при вводе", currentValue: cfg.stopOnType === true ? "вкл" : "выкл", values: ["вкл", "выкл"], description: "Обрывать озвучку, когда начинаешь печатать промпт" },
        { id: "idle", label: "Таймаут сервера, мин", currentValue: String(readServerConfig().idleMinutes ?? 10), values: ["5", "10", "20", "30"], description: "Выгружать сервер после простоя" },
      ];
      const HEADER_LINES = 3;
      // Mirror of the list cursor, maintained from the keys and clicks we route ourselves:
      // SettingsList keeps its selection private, and the arrow handler needs the item.
      let cursorIdx = 0;
      await ctx.ui.custom<void>((tui: any, theme: any, _kb: any, done: any) => {
        const slTheme: SettingsListTheme = {
          label: (t, sel) => theme.fg(sel ? "accent" : "text", t),
          value: (t, sel) => theme.fg(sel ? "accent" : "muted", t),
          description: (t) => theme.fg("dim", t),
          cursor: theme.fg("accent", "❯"),
          hint: (t) => theme.fg("dim", t),
        };
        let list: SettingsList;
        const applySetting = (id: string, newValue: string): void => {
          const spec = specs.find((s) => s.id === id);
          if (spec) spec.currentValue = newValue;
          if (id === "voice" && provider) {
            chooseVoice(provider.id, { id: newValue });
            previewDemo();
          } else if (id === "volume" && provider) {
            savePrefs(provider.id, { volume: Number(newValue.replace("%", "")) / 100 });
            previewDemo();
          } else if (id === "rate" && provider) {
            savePrefs(provider.id, { rate: Number(newValue) });
            previewDemo();
          } else if (id === "scope") save({ scope: newValue === "финальный ответ" ? "last" : "all" });
          else if (id === "stream") save({ stream: newValue === "вкл" });
          else if (id === "stopOnType") save({ stopOnType: newValue === "вкл" });
          else if (id === "idle") writeServerConfig({ idleMinutes: Number(newValue) });
          list.updateValue(id, newValue);
        };
        list = new SettingsList(specs, 10, slTheme, applySetting, () => { stopPreview(); done(undefined); });
        const header: Component = {
          render: () => [theme.fg("accent", theme.bold("Озвучка — настройки")), theme.fg("dim", "↑/↓ — выбор, ←/→ — изменить, Esc — закрыть"), ""],
          invalidate() {},
        };
        const container = new Container();
        container.addChild(header);
        container.addChild(list);
        return {
          capturesViewportInput: list.capturesViewportInput,
          render: (w: number) => container.render(w),
          invalidate: () => container.invalidate(),
          handleInput: (data: string) => {
            const right = matchesKey(data, "right");
            const left = matchesKey(data, "left");
            if (left || right) {
              const item = specs[cursorIdx];
              if (item?.values?.length) {
                const idx = item.values.indexOf(item.currentValue);
                // A value outside the list (hand-edited config, old mood): step to the
                // nearest end instead of jumping from a clamped -1.
                const next = idx < 0
                  ? (right ? item.values[0] : item.values[item.values.length - 1])
                  : item.values[(idx + (right ? 1 : -1) + item.values.length) % item.values.length];
                applySetting(item.id, next!);
              }
              tui.requestRender();
              return;
            }
            if (matchesKey(data, "up")) cursorIdx = Math.max(0, cursorIdx - 1);
            else if (matchesKey(data, "down")) cursorIdx = Math.min(specs.length - 1, cursorIdx + 1);
            list.handleInput?.(data);
            tui.requestRender();
          },
          handleMouse: (ev: any) => {
            // The header occupies the first rows: shift events into list coordinates.
            if (typeof ev?.y === "number") {
              const y = ev.y - HEADER_LINES;
              if (y < 0) { tui.requestRender(); return; }
              if (ev.type === "press" && y < specs.length) cursorIdx = y;
              const r = list.handleMouse?.({ ...ev, y });
              tui.requestRender();
              return r;
            }
            const r = list.handleMouse?.(ev);
            tui.requestRender();
            return r;
          },
        };
      });
    };

    pi.registerCommand?.(command, {
      description: `Озвучка ответов: /${command} — вкл/выкл, /${command} settings — меню настроек`,
      getArgumentCompletions: (prefix: string) => {
        const text = String(prefix ?? "").toLowerCase();
        return "settings".startsWith(text) ? [{ value: "settings", label: "settings", description: "меню настроек озвучки" }] : null;
      },
      handler: async (args: string, ctx: any) => {
        if (ctx?.ui) uiRef = ctx.ui;
        const notify = (m: string, kind: "info" | "warning" = "info"): void => ctx?.ui?.notify?.(m, kind);
        const [sub] = String(args ?? "").trim().split(/\s+/).filter(Boolean);
        switch ((sub ?? "").toLowerCase()) {
          case "":
            toggleSpeak();
            return;
          case "settings":
            await openSettings(ctx, notify);
            return;
          default:
            notify(`Доступно только два режима: /${command} — вкл/выкл озвучки, /${command} settings — настройки.`);
        }
      },
    });
  };
}

/** The extension entry a `pi.extensions` discovery or a factory list loads directly. */
export default function piSpeak(pi: any): void {
  makePiSpeakExtension()(pi);
}
