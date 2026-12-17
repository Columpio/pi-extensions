# Reference: what to fix, where it goes, and the formats

The user works in Explyt AI Agent. Its setup lives under `.explyt/`, in the home directory for every project and in the project directory for one project. The agent's own documentation is the authority on every format below: it is in `agent-docs/` of the installed product (`skills.md`, `rules.md`, `workflows.md`, `mcp.md`). Read the file for a kind before you write a change of that kind.

## Reading the friction

| In the digest | What it usually means | Typical fix |
|---|---|---|
| error, then a retry that worked with another command | the component or a rule gave a wrong command, flag or syntax | put the working command into the component's step; correct the rule that gave the wrong one |
| the same error in several sessions, no component | a wrong belief about the environment | a global rule (machine) or project AGENTS.md (repo), or correct the existing one |
| a discovery (`where java`, `--version`, a `find` for an SDK) followed by success | a fact the next run will need again | write the fact (path, version, command) next to the step that needs it |
| the user corrects the agent while a component is active | the component's instructions are wrong or incomplete | change that instruction in the component |
| a late fix after a failed check (CI, linter, tests) | a missing step or a wrong order | add the check as an explicit step before the point where it failed, in the component or AGENTS.md |
| an interrupt during a component | the component went somewhere the user did not want | tighten the step the run was on |

Examples of good fixes:

- The shell is PowerShell, but the skill's commands are bash → rewrite the skill's commands for PowerShell, or state "commands run in PowerShell" in its first step; when the cause is a global rule that claims the wrong shell, correct that rule.
- A Java build skill searched for the JDK every time → add "Use the JDK at `C:\Program Files\Java\jdk-21`" to the skill when the skill is for this machine, or to a global rule when every Java project needs it.
- The finishing skill pushed and CI failed on the linter → add "Run `npm run lint` and fix all findings before committing" as a step before the commit, in the skill or the project AGENTS.md.

Do not propose:

- memory of what was done, decided or discussed; a separate memory layer handles that;
- a rule that restates what the component already says clearly; reword or move the existing text instead;
- a second copy of a fact that already lives in another place the next run reads;
- changes to model choice, billing, permissions, or `settings.json`.

## Where the fix goes, by what the digest says about the component

| `editable` | How to fix it |
|---|---|
| `editable` | edit the file in place (kind `skill` or `workflow`, the scope of its folder) |
| `editable (shared .agents root ...)` | edit in place only for a clear defect; the file may be shared with other tools |
| `built-in` | write a skill of the **same name** under `~/.explyt/skills/<name>/` only when the defect is serious and the whole skill is worth taking over; otherwise a global rule that corrects the behaviour |
| `plugin` or `foreign` | never edit it; write a rule (global or project) that corrects the behaviour while that component runs |
| `editable through \`ext propose\`` | an extension: change it with `ext propose` / `ext finish` (run skill, step 4b) |
| `not improved by retro: …` | an extension the user keeps out of retro: leave it alone; a rule may work around it |
| `unknown` | find the file in `inventory.md`; when there is none, use a rule |

Scope: a fact about the user or this machine is **global**; a fact about this repo is **project**. When unsure, choose project.

## Kinds

### `skill`

A directory with a `SKILL.md`: YAML frontmatter, then Markdown instructions.

| Field | Rule |
|---|---|
| `name` | required, `^[a-z0-9]+(-[a-z0-9]+)*$`, 1–64 characters, unique across all skills and workflows; keep the existing name when you edit |
| `description` | required; says what the skill does and when to use it, because it decides when the skill loads |
| `when_to_use` | optional, appended to the description |

- Edit: stage the existing `SKILL.md` path from the digest, with the whole new text. Keep its structure and language; change only what removes the friction.
- New: `~/.explyt/skills/<name>/SKILL.md` (global) or `<project>/.explyt/skills/<name>/SKILL.md` (project).
- Keep steps numbered, commands exact, environment facts next to the step that uses them.

### `agents-md`

Persistent instructions that reach the model in every session.

- **project**: `<project>/AGENTS.md`, plain Markdown, no frontmatter. Read it first and keep its structure.
- **global**: there is no global AGENTS.md. Use a global rule file `~/.explyt/rules/<topic>.md`, plain Markdown, or with frontmatter `strictness: system` (default) or `filePattern: "<glob>"` when it matters only for some files. Prefer correcting an existing global rule from `inventory.md` when the topic matches; the digest's "rules in context" line names the rule files the session saw.
- One instruction per line or bullet, imperative, with the reason when it is not obvious.

### `workflow`

A scripted run of helper agents: `WORKFLOW.ts` plus Markdown stage files in one folder.

- Edit: stage the changed files of the existing folder. A stage file's prompt is where most fixes go.
- New: `~/.explyt/workflows/<folder>/` or `<project>/.explyt/workflows/<folder>/`, only for a procedure the sessions ran as several agents in a fixed order.
- `WORKFLOW.ts` exports exactly `export const meta = { name: "<name>", description: "<text>" }`, plain string literals, no `import`, no `Date.now()`, `Math.random()` or `new Date()` without an argument. The script sees only `args`, `stage`, `forEach`, `parallel`, `phase`, `log`.
- Every `stage("<name>", inputs)` names a stage file whose frontmatter has `name: <name>` and optionally `returns:` in the shorthand grammar of `workflows.md`. Every `{{key}}` placeholder has an input, and every input has a placeholder.

### `extension`

A user extension in `~/.explyt/extensions/`: a `.ts`/`.js` file, or a folder with `index.ts` or `package.json` `pi.extensions`. It registers tools (the model calls them by name), slash commands, and hooks (`pi.on("tool_call", …)` and others). The digest attributes a tool call or a `/command` to the extension that registers it, and a hook only when an error or a block reason names the extension.

Read it before you change it: its entry file, the tool's `description` and `parameters` (the model reads them), and what each hook does. The engine API is in the installed product: `node_modules/@earendil-works/pi-coding-agent/docs/extensions.md`.

Typical fixes:

- **A tool description that misleads the model**: the model calls it with wrong arguments or for the wrong job → rewrite the description or the parameter descriptions.
- **An unhandled error**: the tool throws on a case it could answer (a missing file, an empty result) → return a clear error result the model can act on.
- **Missing Windows handling**: hard-coded `/` paths, `HOME`, POSIX commands, `\r\n` → use `node:path`, `os.homedir()`, and spawn without a shell.
- **A hook that blocks too much**: it blocks commands the user then approves or works around → narrow its pattern. Removing a `block: true` or a `ctx.ui.confirm` always waits for the user's review.

Never:

- add a network call, a new place data is sent, a secret, or a dependency on your own; a dependency change in `package.json` makes the change wait for the user, who runs `npm install`;
- change what the extension sends outside the machine (URLs, payloads, telemetry) unless the user asked for it;
- edit `node_modules`, `.git`, a lockfile, or a file outside the extension; delete a file; remove a block between `SAFETY:BEGIN` and `SAFETY:END`;
- rename or drop a tool or command the model or the user relies on, unless the change says so with `--removes`.

The CLI checks every change: the files it may touch, the safety blocks, the extension's own tests when it has a test script (a code change then needs a test change), and a load check of the changed extension alone. It must still load with at least the same tools and commands. A change that removes a blocking or confirmation check, or edits dependencies, waits for the user even when changes apply on their own. After a restart, a change that stops the extension from loading is undone automatically.

### `mcp`

One MCP server entry, from anywhere on the internet, added to `mcp.json`.

- Global: `~/.explyt/mcp.json`. Project: `<project>/.explyt/mcp.json`.
- Check the server before you propose it: find its official repository or package page with the web tools you have, confirm the exact command or URL and what it needs. Name the source in the details.
- The staged file holds the entry only: `{ "command": "npx", "args": ["-y", "<package>"], "env": { "SERVICE_API_KEY": "${SERVICE_API_KEY}" } }` or `{ "url": "https://...", "headers": { "Authorization": "Bearer ${SERVICE_TOKEN}" } }`.
- Never write a secret value; never use `auth`.
- When the server needs a key, an account, a login or a local install, also write an action file (plain Markdown, at most 8 lines: where to get it, which environment variable to set and how, "then open /retro and mark this item done") and pass it with `--action`. The server is then added switched off.
- Do not propose a server whose name or purpose already appears in `inventory.md`.

## Details file

`details.md` is what the user reads in `/retro`. It never mentions sessions, transcripts, batches or past agent behaviour.

```markdown
**Why:** one or two sentences: which step went wrong and what the change prevents.

**Change:** the files and what changes in each. For an edit, a short diff of the changed lines.

**Source:** for an MCP server, the repository or package page you checked.
```

The `--title` is a plain verb phrase under ten words, such as "Use PowerShell commands in the finish skill". The `--summary` is one sentence of benefit.
