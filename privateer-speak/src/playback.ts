/**
 * Play provider-returned audio bytes through whatever the OS has. Bytes land in a temp
 * file (players want files; keeping audio out of argv keeps it out of `ps`) and a player
 * child is spawned with an args ARRAY — never a shell string — so text can't inject.
 *
 * Player choice is a pure function (pickPlayer) over platform × format × which binaries
 * exist, so tests cover the matrix without spawning anything. macOS is the easy case
 * (afplay decodes everything); Linux is a hunt across common players; Windows leans on
 * PowerShell's MediaPlayer.
 *
 * On Windows speech uses ONE persistent hidden PowerShell per session: it reads file
 * paths from stdin, plays them, and acks DONE on stdout. Spawning a fresh powershell +
 * Add-Type per utterance cost ~1s of startup overhead each; the persistent loop pays it
 * once. STOP on stdin cuts the current clip immediately (barge-in). If the persistent
 * player fails to start, speech falls back to the per-process one-liner. Cues (playSound)
 * always use a separate per-process player so they never take the speech floor.
 *
 * One utterance at a time, module-wide: starting a new one stops the old. A fresh turn
 * talking over a stale one is exactly the overlap this rule exists to prevent.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, unlink, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpeakHandle, SpeechAudio } from "./types.ts";

export interface PlayerCommand {
  cmd: string;
  args: (file: string) => string[];
}

/** `command -v`-style existence check, cached — players don't appear mid-session. */
const existsCache = new Map<string, boolean>();
export function binaryExists(cmd: string): boolean {
  const hit = existsCache.get(cmd);
  if (hit !== undefined) return hit;
  let ok = false;
  try {
    ok = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore", windowsHide: true }).status === 0;
  } catch {
    ok = false;
  }
  existsCache.set(cmd, ok);
  return ok;
}

// Per-process fallback one-liner: MediaPlayer decodes mp3/wav; Play() is async, so wait
// (bounded) for the media to open, then poll position against duration. The file path is
// embedded single-quoted with quotes doubled — and it's OUR tmpdir path, not text.
function powershellPlay(file: string): string[] {
  const p = file.replace(/'/g, "''");
  return [
    "-NoProfile",
    "-WindowStyle",
    "Hidden",
    "-Command",
    `Add-Type -AssemblyName presentationCore; $m = New-Object System.Windows.Media.MediaPlayer; ` +
      `$m.Open('${p}'); $m.Play(); ` +
      `$dl = (Get-Date).AddSeconds(10); ` +
      `while (-not $m.NaturalDuration.HasTimeSpan -and (Get-Date) -lt $dl) { Start-Sleep -Milliseconds 50 }; ` +
      `if ($m.NaturalDuration.HasTimeSpan) { ` +
      `$end = (Get-Date).AddSeconds($m.NaturalDuration.TimeSpan.TotalSeconds + 15); ` +
      `while ($m.Position -lt $m.NaturalDuration.TimeSpan -and (Get-Date) -lt $end) { Start-Sleep -Milliseconds 100 } ` +
      `}; $m.Close()`,
  ];
}

/**
 * The player to use, or undefined when the box has none. `exists` is injectable for
 * tests; callers use the real binaryExists.
 */
export function pickPlayer(
  platform: NodeJS.Platform,
  format: SpeechAudio["format"],
  exists: (cmd: string) => boolean = binaryExists,
): PlayerCommand | undefined {
  if (platform === "darwin") return { cmd: "afplay", args: (f) => [f] };
  if (platform === "win32") return { cmd: "powershell", args: powershellPlay };
  // Linux/BSD: wav has simple dedicated players; compressed formats need a decoder.
  const candidates: PlayerCommand[] =
    format === "wav"
      ? [
          { cmd: "paplay", args: (f) => [f] },
          { cmd: "aplay", args: (f) => ["-q", f] },
        ]
      : [];
  candidates.push(
    { cmd: "mpg123", args: (f) => ["-q", f] },
    { cmd: "ffplay", args: (f) => ["-nodisp", "-autoexit", "-loglevel", "quiet", f] },
    { cmd: "mpv", args: (f) => ["--no-video", "--really-quiet", f] },
  );
  return candidates.find((c) => exists(c.cmd));
}

let tempDir: string | undefined;
let counter = 0;
let current: SpeakHandle | undefined;

/** Stop whatever is speaking right now (from any provider style routed through track()). */
export function stopSpeech(): void {
  current?.stop();
  current = undefined;
}

/**
 * Adopt a handle as THE current utterance, stopping the previous one. The returned
 * handle makes stop() genuinely idempotent, which matters now that an utterance can be
 * stopped from two directions at once (the queue cancelling, and stopSpeech()).
 */
export function track(handle: SpeakHandle): SpeakHandle {
  stopSpeech();
  let stopped = false;
  const tracked: SpeakHandle = {
    stop: () => {
      if (stopped) return;
      stopped = true;
      handle.stop();
    },
    done: handle.done,
  };
  current = tracked;
  void handle.done.then(() => {
    if (current === tracked) current = undefined;
  });
  return tracked;
}

export class NoPlayerError extends Error {
  constructor() {
    super("no audio player found (looked for mpg123/ffplay/mpv/paplay)");
  }
}

/** Write the bytes to a temp file and play them. The file is unlinked when playback ends. */
export function playAudio(audio: SpeechAudio): SpeakHandle {
  return track(spawnPlayer(audio, true));
}

/**
 * Play a short sound WITHOUT taking the floor: unlike playAudio it is not tracked, so it
 * neither stops the utterance in progress nor gets stopped by the next one. For cues
 * (the end-of-turn chime), never for speech. Always a separate per-process player so it
 * can sound over speech without disturbing the persistent player's serial protocol.
 */
export function playSound(audio: SpeechAudio): SpeakHandle {
  return spawnPlayer(audio, false);
}

function spawnPlayer(audio: SpeechAudio, usePersistent: boolean): SpeakHandle {
  const player = pickPlayer(process.platform, audio.format);
  if (!player) throw new NoPlayerError();
  tempDir ??= mkdtempSync(join(tmpdir(), "pi-speak-"));
  const file = join(tempDir, `u${++counter}.${audio.format}`);
  writeFileSync(file, audio.data);
  if (usePersistent && process.platform === "win32") return persistentHandle(file);
  return perProcessHandle(file, player);
}

/** The original per-utterance player: spawn, play, unlink on exit. Used for cues/fallback. */
function perProcessHandle(file: string, player: PlayerCommand): SpeakHandle {
  const child = spawn(player.cmd, player.args(file), { stdio: "ignore", windowsHide: true });
  let settle!: () => void;
  const done = new Promise<void>((res) => (settle = res));
  const finish = (): void => {
    unlink(file, () => {});
    settle();
  };
  child.on("exit", finish);
  child.on("error", finish);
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

// --- Persistent Windows player: one hidden powershell, paths in on stdin, DONE out ---

const PERSISTENT_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName presentationCore
$m = New-Object System.Windows.Media.MediaPlayer
$out = [Console]::Out
$q = New-Object System.Collections.Concurrent.ConcurrentQueue[string]
$rs = [runspacefactory]::CreateRunspace()
$rs.Open()
$rs.SessionStateProxy.SetVariable('q', $q)
$ps = [powershell]::Create()
$ps.Runspace = $rs
[void]$ps.AddScript('while ($true) { $l = [Console]::In.ReadLine(); if ($null -eq $l) { $q.Enqueue("EOF"); break }; $q.Enqueue($l) }')
[void]$ps.BeginInvoke()
$out.WriteLine('READY'); $out.Flush()
while ($true) {
  $line = $null
  while (-not $q.TryDequeue([ref]$line)) { Start-Sleep -Milliseconds 10 }
  if ($line -eq 'EOF') { break }
  if ($line -eq 'STOP') { $m.Stop(); $out.WriteLine('DONE'); $out.Flush(); continue }
  $m.Open([Uri]$line)
  $m.Play()
  $dl = (Get-Date).AddSeconds(10)
  $stopped = $false
  while (-not $m.NaturalDuration.HasTimeSpan -and (Get-Date) -lt $dl) {
    Start-Sleep -Milliseconds 20
    $c = $null
    if ($q.TryDequeue([ref]$c)) { if ($c -eq 'STOP' -or $c -eq 'EOF') { $stopped = $true; break } }
  }
  if (-not $stopped -and $m.NaturalDuration.HasTimeSpan) {
    $end = (Get-Date).AddSeconds($m.NaturalDuration.TimeSpan.TotalSeconds + 15)
    while ((Get-Date) -lt $end) {
      Start-Sleep -Milliseconds 30
      $c = $null
      if ($q.TryDequeue([ref]$c)) { if ($c -eq 'STOP' -or $c -eq 'EOF') { $stopped = $true; break } }
      if ($m.Position -ge $m.NaturalDuration.TimeSpan) { break }
    }
  }
  $m.Stop(); $m.Close()
  $out.WriteLine('DONE'); $out.Flush()
}
$m.Close()
`;

interface Ack {
  file: string;
  settle: () => void;
}

class PersistentPlayer {
  readonly child: ChildProcess;
  ready = false;
  dead = false;
  private acks: Ack[] = [];
  private buf = "";

  constructor() {
    this.child = spawn("powershell", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", PERSISTENT_SCRIPT], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (d: string) => this.onData(d));
    this.child.on("exit", () => this.die());
    this.child.on("error", () => this.die());
    this.child.stdin!.on("error", () => this.die());
  }

  private onData(d: string): void {
    this.buf += d;
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (line === "READY") this.ready = true;
      else if (line === "DONE") {
        const a = this.acks.shift();
        if (a) {
          unlink(a.file, () => {});
          a.settle();
        }
      }
    }
  }

  private die(): void {
    if (this.dead) return;
    this.dead = true;
    for (const a of this.acks) {
      unlink(a.file, () => {});
      a.settle();
    }
    this.acks = [];
  }

  waitReady(timeoutMs: number): Promise<boolean> {
    return new Promise((res) => {
      const t0 = Date.now();
      const tick = (): void => {
        if (this.ready && !this.dead) return res(true);
        if (this.dead || Date.now() - t0 > timeoutMs) return res(false);
        setTimeout(tick, 25);
      };
      tick();
    });
  }

  play(file: string): SpeakHandle {
    let settle!: () => void;
    const done = new Promise<void>((res) => (settle = res));
    let finished = false;
    this.acks.push({
      file,
      settle: () => {
        finished = true;
        settle();
      },
    });
    try {
      this.child.stdin!.write(file + "\n");
    } catch {
      this.die();
    }
    return {
      // A late stop (after DONE) must not cut the NEXT clip — guard on finished.
      stop: () => {
        if (finished || this.dead) return;
        try {
          this.child.stdin!.write("STOP\n");
        } catch {
          /* already gone */
        }
      },
      done,
    };
  }

  dispose(): void {
    this.die();
    try {
      this.child.kill();
    } catch {
      /* already gone */
    }
  }
}

let persistentPromise: Promise<PersistentPlayer | undefined> | undefined;

/** Start the persistent player ahead of the first utterance, so its ~1s PowerShell
 * startup doesn't delay the first spoken word. No-op off Windows. */
export function warmupPlayer(): void {
  if (process.platform === "win32") void ensurePersistent();
}

/** Start (once) the persistent player; undefined means "use the per-process fallback". */
function ensurePersistent(): Promise<PersistentPlayer | undefined> {
  return (persistentPromise ??= (async () => {
    try {
      const p = new PersistentPlayer();
      const ok = await p.waitReady(3000);
      if (ok && !p.dead) return p;
      p.dispose();
      return undefined;
    } catch {
      return undefined;
    }
  })());
}

/**
 * A speech handle backed by the persistent player. The temp file is written synchronously;
 * startup is awaited inside, so the handle is returned immediately (playAudio is sync).
 * stop() before playback begins cancels it; after, it forwards STOP to the player.
 */
function persistentHandle(file: string): SpeakHandle {
  let outerSettle!: () => void;
  const done = new Promise<void>((res) => (outerSettle = res));
  let stopped = false;
  let inner: SpeakHandle | undefined;
  const finish = (): void => {
    unlink(file, () => {});
    outerSettle();
  };
  void (async () => {
    const p = await ensurePersistent();
    if (stopped) return finish();
    if (p && !p.dead) {
      inner = p.play(file);
    } else {
      const fallback = pickPlayer("win32", "wav");
      if (!fallback) return finish();
      inner = perProcessHandle(file, fallback);
    }
    void inner.done.then(finish);
  })();
  return {
    stop: () => {
      stopped = true;
      inner?.stop();
    },
    done,
  };
}
