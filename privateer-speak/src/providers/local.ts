/**
 * The zero-config provider: the OS's own speech engine, nothing leaves the machine.
 * This is what makes /speak on work before any account or API key exists — cloud
 * providers are an upgrade, never a prerequisite.
 *
 * All three engines are spawn()ed with args arrays (no shell), and all three play as
 * they synthesize, so this is a `speak`-style provider: the handle kills the child.
 *  - macOS: `say` (-v voice); voices parsed once from `say -v ?`.
 *  - Linux: `espeak-ng` (or `espeak`).
 *  - Windows: PowerShell System.Speech, text passed single-quoted with quotes doubled.
 */

import { spawn, spawnSync } from "node:child_process";
import type { SpeakHandle, SpeechProvider, VoiceInfo } from "../types.ts";
import { languageName } from "../voices.ts";
import { binaryExists } from "../playback.ts";

// No track() here: one-utterance-at-a-time is the CALLER's policy (extension.ts wraps
// every speak() handle in track()), so a host using this provider directly isn't
// surprised by its previous utterance being killed.
function spawnHandle(cmd: string, args: string[]): SpeakHandle {
  const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
  let settle!: () => void;
  const done = new Promise<void>((res) => (settle = res));
  child.on("exit", () => settle());
  child.on("error", () => settle());
  return {
    stop: () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    },
    done,
  };
}

/**
 * Rate mapping, one engine at a time. Words-per-minute engines take a plain multiple of
 * their default pace; SAPI's Rate dial is roughly geometric, each step ~1.3×. Clamped so
 * a fat-fingered "/speak rate 40" can't produce something unlistenable.
 */
export function wpm(rate: number | undefined, base: number): number {
  return Math.round(base * Math.min(3, Math.max(0.5, rate ?? 1)));
}

export function sapiRate(rate: number | undefined): number {
  const r = Math.min(3, Math.max(0.5, rate ?? 1));
  return Math.max(-10, Math.min(10, Math.round(Math.log(r) / Math.log(1.3))));
}

function linuxEngine(): string | undefined {
  if (binaryExists("espeak-ng")) return "espeak-ng";
  if (binaryExists("espeak")) return "espeak";
  return undefined;
}

let macVoices: VoiceInfo[] | undefined;
function listMacVoices(): VoiceInfo[] {
  if (macVoices) return macVoices;
  try {
    const out = spawnSync("say", ["-v", "?"], { encoding: "utf8" }).stdout ?? "";
    // Lines look like "Samantha            en_US    # Hello! ..." — the name may hold spaces.
    macVoices = out
      .split("\n")
      .map((l) => l.match(/^(.+?)\s{2,}([a-z]{2,3}[_-][A-Za-z0-9]+)\s/))
      .filter((m): m is RegExpMatchArray => Boolean(m))
      .map((m) => ({ id: m[1]!.trim(), model: "macOS say", language: languageName(m[2]!) }));
  } catch {
    macVoices = [];
  }
  return macVoices;
}

/** The engine that will speak, named for the picker's model column. */
function engineName(): string | undefined {
  if (process.platform === "darwin") return "macOS say";
  if (process.platform === "win32") return "Windows SAPI";
  return linuxEngine();
}

export function localProvider(): SpeechProvider {
  return {
    id: "local",
    label: "Local OS voice",
    privacy: "local",
    model: engineName,
    voices: () => (process.platform === "darwin" ? listMacVoices() : []),
    available: () => {
      if (process.platform === "darwin") return binaryExists("say");
      if (process.platform === "win32") return true; // System.Speech ships with Windows
      return linuxEngine() !== undefined;
    },
    speak: (text, { voice, rate }) => {
      if (process.platform === "darwin") {
        // say's default is ~175 wpm; -r takes words per minute.
        const pace = rate && rate !== 1 ? ["-r", String(wpm(rate, 175))] : [];
        return spawnHandle("say", [...(voice ? ["-v", voice] : []), ...pace, text]);
      }
      if (process.platform === "win32") {
        const t = text.replace(/'/g, "''");
        const dial = sapiRate(rate);
        return spawnHandle("powershell", [
          "-NoProfile",
          "-Command",
          `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
            `$s.Rate = ${dial}; $s.Speak('${t}')`,
        ]);
      }
      const engine = linuxEngine();
      if (!engine) throw new Error("no local speech engine (install espeak-ng)");
      // espeak's default is 175 wpm too, set with -s.
      const pace = rate && rate !== 1 ? ["-s", String(wpm(rate, 175))] : [];
      return spawnHandle(engine, [...(voice ? ["-v", voice] : []), ...pace, text]);
    },
  };
}
