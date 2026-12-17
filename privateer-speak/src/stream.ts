/**
 * The utterance queue: many short texts arriving over a turn, one voice.
 *
 * Speaking a turn used to be a single call at agent_end — you heard nothing until the
 * answer was finished AND fully synthesized. Streaming inverts that, which needs two
 * things this class provides:
 *
 *  - synthesis runs AHEAD of playback (up to maxAhead), so the next clip is usually
 *    ready the moment the current one ends and the voice doesn't stutter between
 *    sentences. `prepare` returns a thunk: HTTP providers do the network round trip
 *    inside it and hand back "play these bytes", local engines return instantly and do
 *    the work when the thunk runs.
 *  - playback stays strictly serial and in order — two clips talking over each other is
 *    worse than latency.
 *
 * cancel() is the barge-in path: abort every in-flight synthesis, drop the queue, stop
 * what's playing. It has to be immediate, because the user is talking over the machine.
 */

import type { SpeakHandle } from "./types.ts";

/** Synthesize (or arrange to synthesize) one utterance; the thunk starts playback. */
export type Prepare = (text: string, signal: AbortSignal) => Promise<(() => SpeakHandle) | undefined>;

export interface SpeechStreamOptions {
  prepare: Prepare;
  /** Reported once per failing utterance; the caller decides how loudly to complain. */
  onError?: (error: unknown) => void;
  /** How many utterances may be synthesized ahead of the one playing. */
  maxAhead?: number;
}

/** A tiny counting semaphore — bounds how far synthesis may run ahead of the voice. */
function semaphore(limit: number): { acquire: () => Promise<void>; release: () => void; drain: () => void } {
  let inUse = 0;
  const waiting: Array<() => void> = [];
  return {
    acquire: (): Promise<void> => {
      if (inUse < limit) {
        inUse++;
        return Promise.resolve();
      }
      return new Promise<void>((res) =>
        waiting.push(() => {
          inUse++;
          res();
        }),
      );
    },
    release: () => {
      inUse = Math.max(0, inUse - 1);
      waiting.shift()?.();
    },
    drain: () => {
      inUse = 0;
      while (waiting.length) waiting.shift()!();
    },
  };
}

export class SpeechStream {
  private chain: Promise<void> = Promise.resolve();
  private readonly live = new Set<AbortController>();
  private readonly gate: ReturnType<typeof semaphore>;
  private current: SpeakHandle | undefined;
  private queued = 0;

  constructor(private readonly opts: SpeechStreamOptions) {
    this.gate = semaphore(Math.max(1, opts.maxAhead ?? 2));
  }

  /** Anything queued, synthesizing, or playing right now. */
  get busy(): boolean {
    return this.queued > 0;
  }

  /** Queue one utterance. Returns immediately; order of speech follows order of push. */
  push(text: string): void {
    if (!text.trim()) return;
    const ac = new AbortController();
    this.live.add(ac);
    this.queued++;
    // A permit must be released exactly once per successful acquire — even when cancel()
    // drains the gate and clears `live` before this item's chain thunk runs. Tying release
    // to live.delete() leaked permits on barge-in and wedged the queue forever.
    let acquired = false;

    const prepared = (async (): Promise<(() => SpeakHandle) | undefined> => {
      await this.gate.acquire();
      acquired = true;
      if (ac.signal.aborted) {
        acquired = false;
        this.gate.release();
        return undefined;
      }
      try {
        return await this.opts.prepare(text, ac.signal);
      } catch (e) {
        if (!ac.signal.aborted) this.opts.onError?.(e);
        return undefined;
      }
    })();

    this.chain = this.chain.then(async () => {
      try {
        const start = await prepared;
        if (!start || ac.signal.aborted) return;
        const handle = start();
        this.current = handle;
        await handle.done;
      } catch (e) {
        if (!ac.signal.aborted) this.opts.onError?.(e);
      } finally {
        if (acquired) {
          acquired = false;
          this.gate.release();
        }
        this.live.delete(ac);
        this.current = undefined;
        this.queued = Math.max(0, this.queued - 1);
      }
    });
  }

  /** Stop everything now: in-flight synthesis, the queue, and the current utterance. */
  cancel(): void {
    for (const ac of this.live) ac.abort();
    this.live.clear();
    this.gate.drain();
    this.queued = 0;
    try {
      this.current?.stop();
    } catch {
      /* already gone */
    }
    this.current = undefined;
    this.chain = Promise.resolve();
    // Wake idle() now. Waiting for the stopped utterance to report itself finished would
    // trust every engine's stop() to settle its promise, and one that didn't would leave
    // whoever waits (dialogue's mic, the chime) waiting forever.
    const wake = this.wakeIdle;
    this.cancelled = new Promise<void>((res) => (this.wakeIdle = res));
    wake();
  }

  private wakeIdle!: () => void;
  private cancelled = new Promise<void>((res) => (this.wakeIdle = res));

  /** Resolves when everything queued so far has finished (or been cancelled). */
  async idle(): Promise<void> {
    let last: Promise<void> | undefined;
    // Utterances queued while we wait extend the chain, so settle repeatedly.
    while (last !== this.chain) {
      last = this.chain;
      await Promise.race([last, this.cancelled]);
    }
  }
}
