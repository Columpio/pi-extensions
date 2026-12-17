/**
 * `@` completion that also offers files excluded by `.gitignore`.
 *
 * The built-in provider walks the project with `fd`, which honours `.gitignore`, `.ignore` and
 * `.fdignore`, so a build output, a vendored directory or a local `.env` never appears after `@`.
 * This provider keeps the built-in behaviour for every other case and answers `@` itself with
 * `fd --no-ignore-vcs`, so version-control rules stop hiding anything, while `node_modules` and
 * the other directories listed below still do.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

interface Entry {
  path: string;
  isDirectory: boolean;
}

/** Never offered after `@`, whatever the ignore rules say: too many entries, never worth mentioning. */
const ALWAYS_EXCLUDED_ARGS = [
  ".git",
  "node_modules",
  ".gradle",
  ".idea",
  ".kotlin",
  ".venv",
  "target",
].flatMap((name) => ["--exclude", name]);

const MAX_RESULTS = 300;
const MAX_SUGGESTIONS = 20;

function toDisplay(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * The `fd` the engine itself uses: it keeps managed tools in `<agent dir>/bin` and the agent
 * directory is the one the engine resolved, which it passes to this process.
 */
function fdPath(): string | null {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const candidates = [join(agentDir, "bin", "fd.exe"), join(agentDir, "bin", "fd")];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** The `@…` token under the cursor: its query, without the `@` and an opening quote. */
function atPrefix(text: string): { query: string; quoted: boolean } | null {
  const match = text.match(/(?:^|[\s"'=])(@[^\s"'=]*)$/u);
  if (!match) {
    return null;
  }
  const token = match[1] ?? "";
  return { query: token.slice(1).replace(/^"/, ""), quoted: token.startsWith('@"') };
}

function runFd(fd: string, baseDir: string, query: string, signal: AbortSignal): Promise<Entry[]> {
  if (signal.aborted) {
    return Promise.resolve([]);
  }
  const slash = query.lastIndexOf("/");
  // `@dir/rest` searches inside `dir`; the prefix is put back on the paths fd reports.
  const scope = slash === -1 ? "" : query.slice(0, slash + 1);
  const name = slash === -1 ? query : query.slice(slash + 1);
  const searchDir = /^([A-Za-z]:)?[/\\]/u.test(scope) ? scope : resolve(baseDir, scope);
  if (!existsSync(searchDir)) {
    return Promise.resolve([]);
  }
  const args = [
    "--base-directory", searchDir,
    "--max-results", String(MAX_RESULTS),
    "--type", "f", "--type", "d",
    "--hidden",
    "--follow",
    "--no-ignore-vcs",
    "--max-depth", slash === -1 ? "8" : "1",
    ...ALWAYS_EXCLUDED_ARGS,
  ];
  if (name) {
    args.push(name);
  }
  return new Promise((done) => {
    const child = spawn(fd, args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const finish = (entries: Entry[]) => {
      signal.removeEventListener("abort", onAbort);
      done(entries);
    };
    const onAbort = () => {
      if (child.exitCode === null) {
        child.kill();
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    child.on("error", () => finish([]));
    child.on("close", (code) => {
      const entries = (code === 0 ? out.split("\n").filter(Boolean) : []).map((line) => {
        const display = toDisplay(line);
        return {
          path: scope + (display.endsWith("/") ? display.slice(0, -1) : display),
          isDirectory: display.endsWith("/"),
        };
      });
      finish(signal.aborted ? [] : entries);
    });
  });
}

/** The built-in ranking: an exact name first, then a prefix, then any substring; directories lead. */
function rank(entries: Entry[], query: string): Entry[] {
  const lower = query.toLowerCase();
  const inName = (entry: Entry, test: (name: string) => boolean) => test(basename(entry.path).toLowerCase());
  const groups = lower
    ? [
        entries.filter((entry) => inName(entry, (name) => name === lower)),
        entries.filter((entry) => inName(entry, (name) => name.startsWith(lower))),
        entries.filter((entry) => inName(entry, (name) => name.includes(lower))),
        entries.filter((entry) => entry.path.toLowerCase().includes(lower)),
      ]
    : [entries];
  const seen = new Set<string>();
  return groups
    .flat()
    .filter((entry) => !seen.has(entry.path) && seen.add(entry.path))
    .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory));
}

export default function (pi: ExtensionAPI) {
  let cwd = process.cwd();

  pi.on("session_start", (_event, ctx) => {
    cwd = ctx.cwd;
    ctx.ui.addAutocompleteProvider((current) => ({
      async getSuggestions(lines, line, col, options) {
        const typed = atPrefix((lines[line] ?? "").slice(0, col));
        const fd = fdPath();
        if (!typed || !fd) {
          return current.getSuggestions(lines, line, col, options);
        }
        const suggestions = rank(await runFd(fd, cwd, typed.query, options.signal), typed.query)
          .slice(0, MAX_SUGGESTIONS)
          .map((entry) => entry.path + (entry.isDirectory ? "/" : ""));
        const matches = fuzzyFilter(suggestions, typed.query, (path) => path);
        if (matches.length === 0) {
          return current.getSuggestions(lines, line, col, options);
        }
        const quoted = typed.quoted || matches.some((path) => /[\s"']/u.test(path));
        return {
          prefix: quoted ? `@"${typed.query}` : `@${typed.query}`,
          items: matches.map((path) => ({
            value: `${quoted ? '@"' : "@"}${path}`,
            label: basename(path),
            description: dirname(path) === "." ? "" : path,
          })),
        };
      },
      applyCompletion(lines, line, col, item, prefix) {
        // Slash commands and other built-in completions keep the built-in insertion rules.
        if (!prefix.startsWith("@")) {
          return current.applyCompletion(lines, line, col, item, prefix);
        }
        // A directory keeps the cursor after the slash so the next level completes at once.
        const isDirectory = item.value.endsWith("/");
        const before = (lines[line] ?? "").slice(0, col - prefix.length);
        const after = (lines[line] ?? "").slice(col);
        const next = [...lines];
        next[line] = `${before}${item.value}${isDirectory ? "" : " "}${after}`;
        return {
          lines: next,
          cursorLine: line,
          cursorCol: before.length + item.value.length + (isDirectory ? 0 : 1),
        };
      },
      shouldTriggerFileCompletion(lines, line, col) {
        return current.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
      },
    }));
  });
}
