/**
 * The provider registries — module-level singletons, which is the whole hook mechanism:
 * a host extension that imports THIS module instance (normal node_modules resolution
 * gives everyone in one process the same copy) registers its provider before or after
 * the pi-speak extension loads, and resolution sees it either way. Speech (out) and
 * transcription (in) are separate registries with identical mechanics — a host usually
 * registers into both, but nothing couples them.
 *
 * Resolution order is the UX contract ("the provider is something users never think
 * about unless they want to"):
 *
 *   1. The user's explicit pick (config `provider`), if that provider is available.
 *      A deliberate choice is never stomped by a later registration — same lesson as
 *      privateer-agent's model persistence fix.
 *   2. The most recently registered provider whose `preferWhen()` returns true. Hosts
 *      register after the built-ins, so "prefer when signed in" naturally outranks the
 *      built-in cloud provider without any priority numbers.
 *   3. The first available provider in registration order — the built-in local engine
 *      registers first, so an unconfigured install still talks.
 */

import type { SpeechProvider, TranscriptionProvider } from "./types.ts";

export interface RegisterOptions {
  /** When true at resolution time, this provider wins over non-preferred ones. */
  preferWhen?: () => boolean;
}

interface HasIdAvailable {
  id: string;
  available?: () => boolean;
}

interface Entry<T extends HasIdAvailable> {
  provider: T;
  preferWhen?: () => boolean;
}

function makeRegistry<T extends HasIdAvailable>() {
  const entries: Entry<T>[] = [];

  const usable = (e: Entry<T>): boolean => {
    try {
      return e.provider.available ? e.provider.available() : true;
    } catch {
      return false;
    }
  };

  return {
    /** Register a provider. Re-registering an id replaces it (keeps its position). Returns an unregister function. */
    register(provider: T, opts: RegisterOptions = {}): () => void {
      const entry: Entry<T> = { provider, preferWhen: opts.preferWhen };
      const at = entries.findIndex((e) => e.provider.id === provider.id);
      if (at >= 0) entries[at] = entry;
      else entries.push(entry);
      return () => {
        const i = entries.indexOf(entry);
        if (i >= 0) entries.splice(i, 1);
      };
    },
    list(): T[] {
      return entries.map((e) => e.provider);
    },
    get(id: string): T | undefined {
      return entries.find((e) => e.provider.id === id)?.provider;
    },
    /**
     * Pick the provider for the next call. `explicitId` is the user's persisted pick;
     * pass undefined (or "auto") to let preference and availability decide.
     */
    resolve(explicitId?: string): T | undefined {
      if (explicitId && explicitId !== "auto") {
        const picked = entries.find((e) => e.provider.id === explicitId);
        if (picked && usable(picked)) return picked.provider;
        // Explicit pick missing or unavailable: fall through to auto rather than go silent.
      }
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        try {
          if (e.preferWhen?.() && usable(e)) return e.provider;
        } catch {
          /* a throwing preferWhen never blocks resolution */
        }
      }
      return entries.find(usable)?.provider;
    },
    /** Test hook — resolution is order-sensitive, so tests need a clean slate. */
    clear(): void {
      entries.length = 0;
    },
  };
}

// ── speech (text → audio) ────────────────────────────────────────────────────
const speech = makeRegistry<SpeechProvider>();
export const registerSpeechProvider = speech.register;
export const listSpeechProviders = speech.list;
export const getSpeechProvider = speech.get;
export const resolveSpeechProvider = speech.resolve;
export const clearSpeechProviders = speech.clear;

// ── transcription (audio → text) ─────────────────────────────────────────────
const transcription = makeRegistry<TranscriptionProvider>();
export const registerTranscriptionProvider = transcription.register;
export const listTranscriptionProviders = transcription.list;
export const getTranscriptionProvider = transcription.get;
export const resolveTranscriptionProvider = transcription.resolve;
export const clearTranscriptionProviders = transcription.clear;
