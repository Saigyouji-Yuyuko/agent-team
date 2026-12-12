---
name: deploy
description: Build and restart the production agent-team server safely from inside a session, watch the deploy log, and verify the server came back. Read BEFORE any build/restart/redeploy or when asked whether the server restarted.
---

# Deploy

Production is `node dist/server.js` on port 9800, run by `agent-team-server.service` (systemd --user) or, on a machine without a systemd user bus, by `~/.local/bin/agent-team-service supervise` (pid file `.agent-team/service-supervisor.pid`, log `.agent-team/service.log`), which loops `pixi run serve` and so rebuilds `dist/` from the working tree on every start.

Production runs in worker mode: the unit sets `Environment=AGENT_TEAM_WORKERS=1` and `KillMode=process`. Each agent's session (its CLI and the commands it left running with `run`) lives in a process of its own, `node dist/worker.js`, started detached on first use, with a socket under `<base>/.agent-team/workers/`. The server (core) only talks to them. A restart replaces the core alone: the workers, the session running this request included, go on, and the new core takes each up and gets the events it missed. Restarts are still deferred and detached (the build and the restart must not hang on your turn), and still only when the user asked for one.

Without `AGENT_TEAM_WORKERS=1` (or under `agent-team-service`, which has no `KillMode`) every session is a child of the server and a restart cuts them all, as described next.

## What a restart does to the turns that run

In worker mode: nothing. A running turn goes on in its worker and its reply continues once the new core is up; a panel tool call made meanwhile waits for it. What follows is what cuts a turn there: a worker that dies (crash, `kill -9`, OOM) cuts its own agent only, and that agent is carried on as below; and it is all of it in single-process mode.

The server's stop (`close()`) ends every agent's process with it: a running turn is saved as cut (`*[interrupted]*`), with the message it was on (`input`); a command or background task of its dies too. The next start tells each agent whose work was cut off to carry on, one start slot (15 s) apart: the agent gets the prompt "A server restart cut your turn off. Carry on where you left off.", the transcript a line ("↻ … was told to carry on where the server restart cut it off."), and the replies go on under the message the turn was on, ahead of what was queued for the agent (`Workspace.takeCut` / `carryOn` from `Server.restoreState`). That holds for the user's own turns, a lead's, and an agent that waited on background work or a wake-up (neither outlives its process). A message from another workspace that comes before the slot has the cut turn carry on first and waits behind it (`deliver`), also when that message's own start spacing holds the agent through the slot (`endPause`); the user's own message takes its place. A worker's turn on what its lead sent is the project manager's to carry on (`ProjectManager.owes`, `recheckWorkers`: the lead is told when it is cut a second time). Not carried on: what the user stopped (background work of a stopped turn included), cleared or has written to since, an archived workspace, a turn a rate-limit pause holds (its retry carries on), and a message's turn cut off again within ten minutes of being carried on (`CARRY_AGAIN_MS`, kept as `carried` in the state: a server an agent's own work brings down must not go round for ever; a line in the transcript says so). A crash is found the same way: a reply still streaming in the saved state, or `cut` saved with an agent that waited (the state is saved whenever an agent's run state changes). A workspace whose history could not be read keeps its `cut` for the next start. A server from before this (no `cut` in its state files) leaves the turns its stop cut for the user to resume.

## Confirm who you are

```bash
pid=$(systemctl --user show -p MainPID --value agent-team-server 2>/dev/null)
[[ $pid =~ ^[1-9] ]] || pid=$(pgrep -f '^\S*node dist/server.js' -o); echo server=$pid
tr '\0' '\n' < /proc/$pid/environ | grep -q '^AGENT_TEAM_WORKERS=1' && echo "worker mode"
pgrep -f "^[^ ]*/node $PWD/dist/worker\.js$" | wc -l     # agents with a live process (worker mode)
pgrep -P "$pid" | wc -l                                   # live sessions (single-process mode)
grep -qa "AGENT_TEAM" /proc/$$/environ && echo "running inside the panel"
```

A "busy agent" seen in the UI while you are working is usually you. Never conclude the server is idle from the panel. A worker answers `status` on its socket (read-only); never send it `hello`, which takes it over from the core.

## Redeploy

Only when the user asked for a restart in this turn. Finish all edits, run `npm run check && npm test` first, then:

```bash
setsid nohup scripts/deploy-deferred.sh 10 >/dev/null 2>&1 < /dev/null &
```

The script sleeps, runs `npm run build`, and restarts through systemd, else `agent-team-service restart`, logging to `~/.cache/agent-team-deploy.log`. It lives in the repo on purpose: `/tmp` gets wiped and a script placed there once silently never ran. End your turn promptly after scheduling — the delay only has to outlast your final message.

If the user said "先别重启" (don't restart yet), commit and stop; schedule nothing.

A rebuilt `dist/worker.js` reaches the workers by itself: a worker's version is the hash of that file, and a core that finds one older than the build retires it once its agent is idle (no turn, no background task, no wake-up, no running command); the next request starts it on the new build and resumes the session. A running turn finishes in the old process first. Idle workers also leave after 30 minutes.

Stopping the unit stops the core only. To stop everything (rarely wanted): stop the unit, then kill the PIDs the `pgrep -f "…/dist/worker\.js$"` above lists, one by one.

## Upgrading from a single-process server

`scripts/drain-upgrade.sh <git dir> <ref> [--go] [--quiet-secs N] [--timeout-min N]` moves a production that still runs sessions in its own process to a new commit and to worker mode. It prebuilds in a worktree of its own (with the tree's uncommitted work applied; check, unit tests, build), waits until no agent runs and nothing is queued for `--quiet-secs` (60), backs up the data, the unit and `dist/` under `~/.local/share/agent-team-upgrades/<stamp>`, stops the unit, moves the tree (uncommitted work kept), installs the prebuilt `dist/`, adds `AGENT_TEAM_WORKERS=1` and `KillMode=process` to the unit, starts it and checks every workspace and message is back. Any failure restores and starts the old server first. Without `--go` it only prebuilds and prints what runs. Same rule as a restart: only when the user asked for it.

## Verify (next turn, or when asked "重启了吗")

```bash
tail -20 ~/.cache/agent-team-deploy.log        # "=== build ok, restarting" / "=== restarted"
systemctl --user show -p ActiveEnterTimestamp -p MainPID agent-team-server \
  || ps -o pid,lstart -p "$(pgrep -f '^\S*node dist/server.js' -o)"
git -C dist log -1 2>/dev/null; ls -l --time-style=+%T dist/server.js
```

Compare the start time with the log's timestamp and `dist/server.js` mtime with your last commit. If the log has no entry after your commit, the deferred script did not run: reschedule, don't assume.

## Testing a build without touching production

Run a second instance on another port with its **own base dir and its own build**. Without `AGENT_TEAM_BASE_DIR` it would read and write production's data (the repo root's `.agent-team/`); built into `dist/`, production would serve the new bundle.

```bash
D=$PWD/.agent-team/dev-9801                      # needs a config.toml (copy config.example.toml)
(cd webview && npx vite build --outDir $D/build/webview --emptyOutDir)
npx esbuild service/src/index.ts --bundle --format=cjs --platform=node --target=node26 \
  --outfile=$D/build/server.js --external:@anthropic-ai/claude-agent-sdk --external:@cursor/sdk
npm run demo -- $D                               # optional, on an empty base dir: demo project and history
AGENT_TEAM_HOST=127.0.0.1 AGENT_TEAM_PORT=9801 AGENT_TEAM_BASE_DIR=$D node $D/build/server.js > /tmp/agent-team-9801.log 2>&1 &
```

Stop it by PID (`kill $!`), never with `pkill -f` on the command line — that pattern matches your own shell. Writing to an agent there starts a real session on the user's account.

## Never

- `systemctl restart` / `kill` the server inline.
- Send `hello` to a live worker socket (it takes the worker over from the core); use `status`.
- Restart without `npm run check && npm test` green.
- Trust "没有活跃的进程" without `pgrep -P` — the count has been wrong before.
