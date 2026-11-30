# SpecKit Companion web

The SpecKit Companion spec board in a plain browser, with steps run by an AI CLI (Claude Code, Codex or Gemini) instead of the Copilot chat. It opens on a hub that lists every project under a folder, gives each its own board, and runs projects in parallel.

## Run

From the repo root:

```sh
npm install
npm run web:dev -- --root /path/to/folder
```

Open the URL it prints. The URL carries a one-time token, so use it exactly as printed. With no `--root`, the hub scans the folder you ran npm from.

| Flag | Default | What it does |
|---|---|---|
| `--board` | off | Serves a single board for `--root` instead of the hub; Browse… on the board switches projects |
| `--port <n>` | random | The hub's port |
| `--provider` | `claude` | `claude`, `codex` or `gemini` |
| `--permission-mode` | `acceptEdits` | Claude's permission mode: `acceptEdits`, `auto`, `dontAsk`, `plan` or `bypassPermissions` |
| `--allow-tool <rule>` | none | Adds a Claude `--allowedTools` rule, such as `'Bash(npm test)'`. Repeatable |
| `--no-speckit-allowlist` | off | Drops the built-in SpecKit rules described below |
| `--sandbox` | off | Runs Claude's shell commands in its sandbox, with network limited to the package registries |
| `--strict-permissions` | off | Loads only the project's and local Claude settings, so `~/.claude/settings.json` cannot widen a run |
| `--user-mcp` | off | Also loads your own and claude.ai MCP servers. Without it a run gets only the project's `.mcp.json` servers |
| `--quiet` | off | Keeps run output out of the server's terminal (the page still shows it) |

## The hub

The hub finds, under the start folder:

- an XNOR harness (`workspace.yaml`) and its client repos under `repos/<name>`;
- every folder with a `.specify/` folder, to three levels deep (monorepo packages, sibling repos);
- the git worktrees of each.

Picking a project opens its board in the page. Each project has its own board and its own run queue, so two projects (or two worktrees of one) run at the same time; inside one project, runs queue. A dot marks projects with a board open and projects running now.

**Worktrees.** For a Spec Kit repo, New worktree runs `git worktree add -b <name> .claude/worktrees/<name>`. In an XNOR harness, worktrees come from `claude -w <type-name>` and the harness hook; the hub lists them, it doesn't make them.

**Changes.** A project with an `intent/` folder (an XNOR harness or one of its change worktrees) gets a Changes tab. It lists each `intent/<change>/` record, renders its intent, spec, plan and handoffs, and has buttons that run the `change-workflow` skills on it: Write spec, Review spec, Plan, Check in and Close unit. On the harness itself, New request sends the request to `choosing-a-workflow`, which picks the lane and starts capturing the intent.

**Replies.** A headless run that ends on a question can be answered: the reply box under the run log continues that run's Claude session (`--resume`). It appears on the board and in the Changes tab.

## Claude Code permissions

A run is headless (`claude -p`), so nothing can answer a permission prompt: a tool call that needs approval is denied, and the run log lists each denial with the `--allow-tool` rule that would allow it.

What a run may do comes from four places, and the run log names each at the start of the run:

1. **Deny and ask rules**, passed with `--settings`. Inside an XNOR harness they are the harness's own `.claude/settings.json` `deny` and `ask` lists (its `allow` list is not used). Elsewhere they are the built-in lists in `server/permissions.ts`: no hard resets, force pushes, `--no-verify`, `.env` or credential reads, or edits to Claude settings. Ask rules (push, `gh pr create`, publishing) cannot be answered headless, so they are refused. Deny rules hold in every permission mode.
2. **The SpecKit allow list**: the `.specify/` scripts, the Companion context writer, and local git (status, diff, log, branch, checkout, switch, fetch, add, commit).
3. **The harness toolchain**: in an XNOR harness, each repo's `workspace.yaml` `toolchain.commands` (setup, build, test, lint, format, typecheck, check; not dev) become allow rules. A run in `repos/<name>` gets that repo's; a run at the harness level gets every repo's. A command with shell operators (`&&`, `|`, `;`) is refused and reported, because a rule for it would allow more than it says.
4. **`.speckit-web.json`** at the project root:

   ```json
   { "allowTools": ["Bash(npm test)", "Bash(npm run build*)"] }
   ```

   The file comes with the repository, so it may only name commands: `Bash`, `Bash(*)` and other rules that grant a whole tool are refused and reported. The project's `.claude/settings.json` is a second way a repository can grant permissions, so check both in a repository you don't trust.

Your own Claude settings still apply unless you pass `--strict-permissions`. A `defaultMode` in `~/.claude/settings.json` can widen what a run may do. In testing, `defaultMode: auto` let `git push` through an allow list that left it out; the deny and ask rules above are what stop it.

**Sandbox.** With `--sandbox`, shell commands run in Claude Code's sandbox with network limited to npm, Yarn, PyPI and Google Fonts (inside a harness, the harness's own `sandbox` block). A run fails rather than running unsandboxed on a host without sandbox support. In testing on macOS, `curl https://example.com` was blocked and `curl https://registry.npmjs.org/` went through.

## How it works

The canvas board is written against a chat session: it calls `send(prompt)` to run a step, and expects `began(prompt)` when a turn starts and `settle()` when it ends, so it can time and record the step. `server/runner.ts` plays that session. It queues prompts, runs them one at a time with the CLI as a child process (no shell, the prompt is one argument), and reports each run's start and end. For a CLI host, the board's `agent`, `stop`, `reply`, `output` and `agentStatus` hooks drive the page's wording and run log. `server/claudeStream.ts` turns Claude's `stream-json` output into the log's lines, collects the denials and keeps the session id a reply resumes.

- `server/hub.ts`: the hub's server, one board and one runner per project, opened on first use.
- `server/workspace.ts` and `server/yaml.ts`: project discovery and the `workspace.yaml` subset.
- `server/permissions.ts` and `server/runExtras.ts`: the deny and ask rules, the sandbox and the toolchain rules for one run.
- `server/changes.ts`: XNOR change records and the skill each button runs.
- `public/`: the hub page.
- `server/canvas.d.ts`: the slice of the canvas server's API this host uses.
- `tests/`: `node:test` suites (`npm test`).

The board itself (page, API, token guard, run instructions, `.spec-context.json` writes) lives in the canvas and is shared with it. A change to the board goes there, and `npm run test:canvas` covers it.
