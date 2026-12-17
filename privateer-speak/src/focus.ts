/**
 * Is this terminal the one in front? Asked of the terminal itself: with focus reporting
 * on (DECSET 1004), it sends ESC [ I when the window gains focus and ESC [ O when it
 * loses it. Terminal.app, iTerm2, kitty, WezTerm, Ghostty, Windows Terminal and the
 * VS Code terminal all do; tmux passes it through with `focus-events on`.
 *
 * Why voice cares: with two agents in two windows, a mic that opens on its own
 * (dictation, conversation mode) would open in BOTH, and both would hear you. So the
 * mic only opens itself in the window you're looking at, and a window you've left
 * pauses its mic until you come back.
 *
 * Unknown is focused. A terminal that never reports keeps today's behaviour exactly,
 * and any keystroke is proof of focus whatever was reported last — keys only ever go
 * to the focused window — so a lost focus-in can't leave the mic parked for good.
 *
 * But unknown is not KNOWN: a terminal says nothing when reporting is switched on, so a
 * window that has just started can't tell yet. Opening a mic needs known focus (a
 * report, a keystroke, or the host asking the terminal app — see assume()).
 */

export const FOCUS_IN = "\x1b[I";
export const FOCUS_OUT = "\x1b[O";
export const ENABLE_FOCUS_REPORTING = "\x1b[?1004h";
export const DISABLE_FOCUS_REPORTING = "\x1b[?1004l";

// What counts as typing is what's left once escape sequences are taken out. Mouse
// reports (hover, wheel) and the terminal's answers to queries (colours, cell size)
// reach a window in the background too, several to a chunk when read raw, so none of
// them is proof of focus. Arrow keys go with them, which costs nothing: this is only
// the fallback for a focus-in that never came.
const ESCAPES =
  /\x1b\[M[\s\S]{3}|\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\]P_^][\s\S]*?(?:\x07|\x1b\\)|\x1bO[\s\S]|\x1b/g;
const typed = (data: string): boolean => data.replace(ESCAPES, "").length > 0;

/** Printable text left after escape sequences and control bytes are removed: someone
 * is composing a prompt, not navigating (arrows, Enter) or answering a terminal query. */
export const typedText = (data: string): boolean => /[^\x00-\x1f\x7f]/.test(data.replace(ESCAPES, ""));

export interface FocusTracker {
  /** True unless the terminal has said it lost focus (and nothing has said otherwise). */
  readonly focused: boolean;
  /** Whether anything has actually said so — a report, a keystroke, or assume(). */
  readonly known: boolean;
  /** Take the host's word for it (it asked the terminal app directly). */
  assume(focused: boolean): void;
  /**
   * Called each time the window is known to have come to the front — by a report or the
   * host's word, not by a keystroke: someone typing has taken the floor and isn't asking
   * for the mic. Returns an unsubscribe.
   */
  onGained(listener: () => void): () => void;
  /**
   * Note what a chunk of terminal input says about focus, and return it with the focus
   * reports taken out — they are for us, not the composer.
   */
  feed(data: string): string;
  /** Called with the new state on every change. Returns an unsubscribe. */
  onChange(listener: (focused: boolean) => void): () => void;
  /** Resolves when the terminal is focused (at once if it is), or when released. */
  whenFocused(): Promise<void>;
  /** Wake everything waiting in whenFocused, e.g. at shutdown. */
  release(): void;
}

export function createFocusTracker(): FocusTracker {
  let focused = true;
  let known = false;
  const listeners = new Set<(focused: boolean) => void>();
  const gained = new Set<() => void>();
  let waiters: Array<() => void> = [];

  const set = (next: boolean, byKey = false): void => {
    const wasKnown = known;
    known = true;
    const announce = (): void => {
      if (!byKey) for (const g of [...gained]) g();
    };
    if (next === focused) {
      if (next && !wasKnown) announce(); // unknown → known to be in front
      return;
    }
    focused = next;
    if (focused) wake();
    for (const l of [...listeners]) l(focused);
    if (focused) announce();
  };
  const wake = (): void => {
    const ready = waiters;
    waiters = [];
    for (const w of ready) w();
  };

  return {
    get focused() {
      return focused;
    },
    get known() {
      return known;
    },
    assume: (next) => set(next),
    onGained(listener) {
      gained.add(listener);
      return () => gained.delete(listener);
    },
    feed(data) {
      const last = Math.max(data.lastIndexOf(FOCUS_IN), data.lastIndexOf(FOCUS_OUT));
      if (last < 0) {
        if ((!focused || !known) && typed(data)) set(true, true); // a keystroke: we have focus
        return data;
      }
      // Several reports in one chunk (a quick alt-tab and back): the last one stands,
      // unless something was typed after it.
      const typedAfter = typed(data.slice(last + FOCUS_IN.length));
      set(data.startsWith(FOCUS_IN, last) || typedAfter, !data.startsWith(FOCUS_IN, last) && typedAfter);
      return data.split(FOCUS_IN).join("").split(FOCUS_OUT).join("");
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    whenFocused() {
      return focused ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve));
    },
    release: wake,
  };
}
