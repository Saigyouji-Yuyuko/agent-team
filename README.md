# Agent Team

A self-hosted panel for running a team of coding agents. Each project has a
long-lived **lead** you plan the work with; when you decide on something, the
lead starts **workers** in the repository or a git worktree, and every one of
them is a conversation you can open and join — from a browser, or from a phone
where the panel installs as a home-screen app.

It drives the agent CLIs you already have: **Claude** through
`@anthropic-ai/claude-agent-sdk` and **Codex** through `codex app-server`,
and **Cursor**'s agents (Composer, Gemini, Grok, ...) through `@cursor/sdk`,
whose agent loop runs inside the server against Cursor's hosted models.
Three more speak the [Agent Client Protocol](https://agentclientprotocol.com)
on their stdio, each your own install on its own login: Google's
**Antigravity** CLI (`agy acp`), **DeepSeek Harness** (`dsh --profile acp`)
and Tencent's **CodeBuddy Code** (`codebuddy --acp`).
There is no model of its own here; this is the orchestration and the UI around
them.

## How the team works

- **Projects and leads** — a project is a repository with a lead session. You
  talk the work over with the lead; it starts worker sessions with a
  complete, self-contained task through the panel's own MCP tools, in the
  repository or one of a few worktrees it reuses rather than making one per
  session. It never starts work you did not ask for.
- **Autonomous workers** — a worker decides what it can itself and asks you,
  in its own session, what is yours to decide; the sidebar marks it
  "your turn". When the task is done it reports to the lead with
  `finish_task`; `report_progress` is only for news that changes the lead's
  plans. The lead steps back: it does not relay, chase or poll.
- **Isolated workers** — for one self-contained task the lead can start a
  worker that sees its own task and nothing else of the project: only
  `report_progress`, `finish_task` and `current_task`, no board, notes,
  issues, history or other sessions. Tagged "isolated" in the sidebar.
- **An objectives board** — objectives with tasks, decisions and dependencies,
  kept current by the workers as they go and read by the lead to talk things
  over with you. A list by area and a dependency graph; each objective is a
  TOML file under `.agent-team/projects/`, editable by hand, with the
  project's notes beside it.
- **A shared, searchable history** — every message, thinking block, tool call
  (input, output and how long it ran) and subagent run of every session is
  stored in `history.db`. Leads and workers search it like grep
  (`search_history`, `read_entry`, `read_session`) and query it with
  read-only SQL (`query_history`): counts, grouping, one tool's calls across
  sessions.
- **Across projects** — leads message each other's projects
  (`list_projects`, `message_project`).
- **Surviving restarts and limits** — with `AGENT_TEAM_WORKERS=1` each
  agent's session runs in a process of its own: a server restart cuts no
  turn, and a session that crashes takes only its own agent down. A turn
  that was cut anyway (that crash, or a restart in single-process mode) is
  carried on by the panel itself, whoever started it (told so a start slot
  after the server is back; not what you stopped or wrote to since); a turn
  stopped by the five-hour limit is retried after the window resets; a
  weekly limit on the default account fails over to another configured
  account.
- Leads and workers write to you in Simplified Chinese (code, identifiers
  and commits stay English); the instruction is in
  `service/src/project/tools.ts`.

## The panel

- **Workspaces** — a folder plus the agents working in it, project or not.
  Each agent keeps a separate session, so two agents in the same repo do not
  share context.
- **A transcript that shows the work**, not just the answer: thinking blocks,
  tool calls with their run times, subagent and background-task cards, and a
  per-message row with effort level and context usage. Long histories page
  in lazily.
- **Side panels**, floating or pinned beside the chat:
  - _Agents_ — from a lead, every session of the project in a two-line card
    to unfold; from any other session, that session alone: its agents'
    models and context, background tasks and wake-ups, and the buttons to
    stop them.
  - _Files_ — the workspace's tree and its uncommitted changes as diffs; a
    file a reply names opens here.
  - _Objectives_ — the project's board.
- **Run state per agent** — idle, working, waiting on background work, or
  sleeping until a scheduled wake-up. The context figure is the size of the
  turn's last request against the model's window (Cursor reports none), not
  a running total. A message to a working Codex or agy agent goes into
  its running turn.
- **Slash commands** handled by the panel itself, on top of whatever the
  Claude CLI offers: `/effort <level>`, `/fast [on|off]` (Claude fast mode /
  Codex priority tier / a Cursor model's `fast` parameter), `/goal <objective>` (Codex goals: the agent keeps
  working toward it across turns; `/goal clear` ends it), `/context`,
  `/usage`. The CLI's own command list is remembered across restarts.
- **Scheduled wake-ups** — an agent can put itself to sleep and come back
  later; the banner says what it is waiting for and when it returns.
- **Git awareness** — branch, dirty count and open PRs per folder.
- **Search** across every workspace's messages from the sidebar.
- **Mobile-first UI** — installable PWA, safe-area aware, composer pinned above
  the keyboard. Coming back from the background re-syncs the open transcript
  and replaces a socket the phone silently dropped, so a turn that finished
  while the screen was off shows as finished. One bundled font (Sarasa Mono
  SC) for Latin and Chinese, so both line up the same on every device.
- **Housekeeping** — workspaces idle past `archive_after_days` are archived:
  history leaves memory (still on disk) and idle CLI processes shut down.
  Sending a message restores them.

## Requirements

- Node.js 26+ (the history is stored with `node:sqlite`)
- [`claude`](https://docs.claude.com/en/docs/claude-code/overview) on `PATH`, if
  you use Claude
- A [Codex](https://developers.openai.com/codex/cli) login, if you use Codex
  (your own `codex login`; with no `codex` installed, `npx codex login` in
  the repository runs the bundled CLI)
- For Cursor models, a Cursor API key (`[cursor]` below); the SDK is an npm
  dependency, nothing to install on `PATH`. Without a key the picker lists
  no Cursor model
- For the `agy/`, `dsh/` and `codebuddy/` models, that CLI on `PATH` or in
  `~/.local/bin` (`agy`; `dsh`; `codebuddy` or `cbc`), signed in as you use
  it yourself: the panel only starts it and never touches its login

Claude and Codex sessions run your own `claude` and `codex` (on `PATH` or in
`~/.local/bin`), the ones you keep current and signed in. With none
installed they run the copies the npm packages ship (the Agent SDK's CLI,
`@openai/codex`'s binary). `[executables]` in `config.toml` picks otherwise,
per backend: `"bundled"` when a new release of your CLI streams something the
panel does not read right yet, or a path. The server logs what each backend
runs, with its version, when it starts.

[pixi](https://pixi.sh) is used for the Node toolchain but is optional; plain
`npm` works too.

## Getting started

```bash
git clone https://github.com/16bit-ykiko/agent-team.git
cd agent-team
npm install

cp config.example.toml config.toml
$EDITOR config.toml          # see "Configuration" below

npm run build                # webview, then service
node dist/server.js          # http://localhost:9800
```

With pixi, `pixi run serve` builds and starts in one step.

### Development

```bash
pixi run dev-webview         # Vite dev server with HMR
npm run check                # tsc (strict) + ESLint + prettier, zero tolerance
npm test                     # service + webview (vitest)
npm run fmt                  # prettier
```

To try the UI without touching your own data, seed a demo — a project with a
lead, workers, history and a board; no session is started — into a separate
base directory and run a second instance on it:

```bash
npm run demo -- .agent-team/dev
cp config.example.toml .agent-team/dev/config.toml
AGENT_TEAM_PORT=9801 AGENT_TEAM_BASE_DIR=$PWD/.agent-team/dev node dist/server.js
```

CI (`.github/workflows/ci.yml`) runs `check`, `test` and `build` on every push
and pull request. Agent-facing project rules live in `.claude/CLAUDE.md`, with
task-specific playbooks under `.claude/skills/` (deploy, capture-sdk,
stream-debug, add-model, review).

Every backend's event mapping is tested against recorded real interactions
(`service/tests/snap/{claude,codex,cursor,agy,dsh}/`): each fixture is a script (`<name>.ts`,
which also states what it verifies), the recording it produced
(`<name>.jsonl`) and the transcript the replay pins (`<name>.snap.md`).
`npm run capture -- <backend> <name>` records a fixture with your own login;
`npm run summarize -- <file.jsonl>` prints one line per frame. When a CLI
changes shape, re-record rather than guess.

## Configuration

Everything lives in `config.toml` (gitignored — `config.example.toml` is the
template). Accounts, providers and presets reload live on change; the port and
the auth cookie secret need a restart.

```toml
[auth]                       # omit the section to disable auth entirely
username = "agent"
password = "..."             # compared in plain text; use a long random one
session_secret = "..."       # openssl rand -hex 32
max_age_days = 30

[workspace]
archive_after_days = 14      # 0 disables archiving

[hosts.local]
label = "Local"
type = "local"

[accounts.work]              # extra Claude accounts, picked per agent
oauth_token = "sk-ant-oat01-..."   # from `claude setup-token`

[providers.deepseek]         # any Anthropic-compatible endpoint
api_key = "..."
base_url = "https://api.deepseek.com/anthropic"

[projects]                   # what new leads (and workers started without a model) run on
model = "cursor/gemini-4-argon"   # any model in the picker; Opus 5.5 when unset
effort = "high"

[cursor]                     # the cursor/ models
api_key = "..."              # a Cursor user or service account key, billed to its plan
```

A provider name must be a prefix of the model ids routed to it, so
`[providers.deepseek]` serves `deepseek-v4-pro`.

### Environment

| Variable                          | Default   | Meaning                                |
| --------------------------------- | --------- | -------------------------------------- |
| `AGENT_TEAM_PORT`                 | `9800`    | HTTP + WebSocket port                  |
| `AGENT_TEAM_HOST`                 | `0.0.0.0` | Address the server listens on          |
| `AGENT_TEAM_BASE_DIR`             | cwd       | Where `.agent-team/` is stored         |
| `AGENT_TEAM_WEB_DIR`              | bundled   | Where the built UI is served from      |
| `AGENT_TEAM_DEBUG`                | unset     | `1` logs raw CLI payloads              |
| `AGENT_TEAM_CLAUDE_EXECUTABLE`    | `local`   | The `claude` Claude sessions run       |
| `AGENT_TEAM_CODEX_EXECUTABLE`     | `local`   | The `codex` Codex sessions run         |
| `AGENT_TEAM_AGY_EXECUTABLE`       | on `PATH` | The `agy` agy sessions run             |
| `AGENT_TEAM_DSH_EXECUTABLE`       | on `PATH` | The `dsh` launcher dsh sessions run    |
| `AGENT_TEAM_CODEBUDDY_EXECUTABLE` | on `PATH` | The `codebuddy` CodeBuddy sessions run |

The `…_EXECUTABLE` variables take what `[executables]` takes (`local`,
`bundled` or a path) and win over it.

State (workspaces, `history.db` and its search index, projects and their
boards, debug snapshots) lives under `.agent-team/` in the base directory.

## Available models

The picker lists what each backend itself offers. Claude and Codex are
asked when the server starts, every six hours after, and when `config.toml`
names another binary or another default account (the CLI's own model list,
from a short-lived process that runs no turn; only where that CLI was ever
run on the machine), agy, dsh and CodeBuddy say theirs whenever one of
their sessions starts (the session's model option, with the effort levels
of the model it runs on). The last answer of each is kept in
`.agent-team/cache/settings.json`, so a restart starts from it. Updating a
CLI, or a change in what the account is served, shows up without a change
here.

[`service/src/config/presets.ts`](service/src/config/presets.ts) holds a
list kept by hand next to that: what a backend lists until it was first
heard from (and all there is for Cursor, which is not asked), and what no
backend says of a model: a label, the effort a new agent starts at, for
Codex the context window, for Cursor the model parameters effort and fast
mode are sent as, the `[1m]` ids, and the models a configured provider
serves through the Claude CLI. A model its backend no longer lists leaves
the picker; agents still on it keep their settings, and a `[projects] model`
that left the picker stays what new leads run on.

A `[1m]` suffix selects the large context window: for Claude it is part of
the model id the CLI accepts; for Codex (`gpt-6-astra[1m]`, `gpt-5.6-*[1m]`)
the id is stripped and the 872K window is set through `model_context_window`.
The numbers come from `~/.codex/models_cache.json`.

Cursor models are `cursor/` + the id in Cursor's catalog
(`Cursor.models.list()`, which also lists each model's parameters and
default variant); the prefix keeps them apart from the Claude and GPT ids
that catalog shares. They are in the picker only while there is a key to
run them on (`[cursor] api_key`, or `CURSOR_API_KEY` in the server's
environment); a config reload adds or removes them.

dsh models are `dsh/` + the model id in dsh's own catalog and CodeBuddy's
`codebuddy/` + the id its model option lists; `codebuddy/default` runs on
whatever model CodeBuddy itself is set to. Both are plain ACP sessions
(`service/src/session/acp-agent.ts`): the model and the reasoning effort
are the session's config options, Stop is `session/cancel`, the panel's
tools reach the agent as an MCP server and their instructions with the
prompt. dsh is tested against recordings; CodeBuddy has none yet (it needs
a signed-in CLI to record one), so its calls render by the protocol's own
fields.

Agent identities (name, avatar, colour) are presets in the same file.

## Running it as a service

`scripts/start-server.sh` builds a `PATH` that works under systemd. A user unit
is enough:

```ini
[Service]
ExecStart=%h/workspace/agent-team/scripts/start-server.sh
Environment=AGENT_TEAM_WORKERS=1
KillMode=process
Restart=always
```

`AGENT_TEAM_WORKERS=1` puts each agent's session in a process of its own
(`dist/worker.js`); `KillMode=process` lets those outlive a restart of the
server, which takes them up again. A rebuilt `dist/worker.js` replaces each
of them once its agent is idle. `scripts/drain-upgrade.sh` moves a server
that still runs single-process to a new commit and to this mode once
nothing runs, and puts the old one back if anything fails.

If you expose it beyond localhost, put it behind TLS and keep `[auth]` on —
agents here run with full filesystem access to the folders you give them.

To redeploy from inside a session, `scripts/deploy-deferred.sh [seconds]` builds and restarts after a delay,
detached from the caller; it logs to `~/.cache/agent-team-deploy.log`.

## Layout

```
service/src/     Node server
  server/        HTTP + WebSocket, auth, uploads, quota
  session/       one adapter per backend (claude.ts, codex.ts, cursor.ts, agy.ts;
                 acp-agent.ts for dsh.ts and codebuddy.ts); host.ts / remote.ts
                 run them here or each in a worker process
  host/          the worker process: one agent's session behind a socket
  workspace/     message list, event aggregation, persistence, search
  project/       project leads, worker sessions, objectives, the panel's MCP tools
  config/        config.toml, agent presets, the models (presets.ts: what the backends offer + a hand-kept list)
  repo/          git status, PR lookups, directory completion
webview/src/     React UI (Vite)
  state/         WebSocket client and client-side aggregation
  chat/          transcript rendering, markdown, input helpers
  panels/        the side panels: agents, files, background work
  project/       the objectives board and dependency graph
  sidebar/ workspace/ viewport/ dev/ fonts/
scripts/         start script, deferred deploy, drain upgrade, chaos test, SDK capture
                 + smoke tests, demo seed, font and file-icon import
.claude/         CLAUDE.md + skills: the rules and playbooks agents load when working here
```

## License

[Apache-2.0](LICENSE)
