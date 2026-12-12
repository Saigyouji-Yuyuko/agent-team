#!/bin/bash
# Upgrade the production panel to <ref> once nothing runs, and switch it to
# one process per session (AGENT_TEAM_WORKERS=1, KillMode=process).
#
# Usage: scripts/drain-upgrade.sh <git-dir-or-url> <ref> [--go] [--quiet-secs N] [--timeout-min N]
#   Without --go: checks and a rehearsal build only; production is not touched.
#   With --go:    prebuild, wait for quiet, back up, stop, switch, start,
#                 verify; any failure puts the old build back and starts it.
#
# The production tree ($AT_TREE) may hold another session's
# uncommitted work: files it shares with <ref> are set aside as a patch,
# the tree fast-forwards, and the patch goes back on. Nothing of it is lost.
set -euo pipefail

SRC=${1:?git dir or url holding the ref}
REF=${2:?ref to upgrade to}
shift 2
GO=0; QUIET_SECS=60; TIMEOUT_MIN=60
while (($#)); do
  case $1 in
    --go) GO=1 ;;
    --quiet-secs) QUIET_SECS=$2; shift ;;
    --timeout-min) TIMEOUT_MIN=$2; shift ;;
    *) echo "unknown argument $1"; exit 2 ;;
  esac
  shift
done

# Production's, unless set (a rehearsal on a copy sets them).
TREE=${AT_TREE:-$HOME/workspace/agent-team}
UNIT=${AT_UNIT:-agent-team-server}
UNIT_FILE=$HOME/.config/systemd/user/$UNIT.service
BASE=${AT_BASE:-$HOME/.local/share/agent-team}
PORT=${AT_PORT:-9800}
# The host and path a reverse proxy serves the panel at; no host: not checked.
WEB_HOST=${AT_WEB_HOST-}
WEB_PATH=${AT_WEB_PATH-/agent-team/}
STAMP=$(date +%Y%m%d-%H%M%S)
WORK=$HOME/.local/share/agent-team-upgrades/$STAMP
mkdir -p "$WORK"
LOG=$WORK/upgrade.log
log() { echo "$(date '+%F %T') $*" | tee -a "$LOG"; }

# What the panel holds now: every workspace's agents (busy, state), its
# message ids, and how many are queued or still streaming.
snapshot() {
  node --input-type=commonjs -e '
    const WebSocket = require(process.argv[1] + "/node_modules/ws");
    const ws = new WebSocket("ws://127.0.0.1:" + process.argv[2] + "/ws");
    const out = { workspaces: {} }; let want = -1;
    const done = () => { console.log(JSON.stringify(out)); process.exit(0); };
    ws.on("message", (d) => {
      const f = JSON.parse(d);
      if (f.type === "init") {
        want = f.workspaces.length;
        out.agents = f.workspaces.flatMap((w) => w.agents.map((a) => ({ ws: w.id, name: a.name, busy: !!a.busy, state: a.state ?? "idle" })));
        if (!want) done();
        for (const w of f.workspaces) ws.send(JSON.stringify({ type: "load_messages", workspaceId: w.id, before: Number.MAX_SAFE_INTEGER, limit: 1000000 }));
      }
      if (f.type === "workspace_messages") {
        out.workspaces[f.workspaceId] = {
          ids: f.messages.map((m) => m.id),
          queued: f.messages.filter((m) => m.status === "queued").length,
          streaming: f.messages.filter((m) => m.status === "streaming").length,
        };
        if (Object.keys(out.workspaces).length === want) done();
      }
    });
    ws.on("error", (e) => { console.error(e.message); process.exit(1); });
    setTimeout(() => process.exit(3), 20000);
  ' "$TREE" "$PORT"
}

quiet() {
  python3 /dev/fd/3 3<<'PY'
import json, sys
s = json.load(sys.stdin)
busy = ["%s(%s)" % (a["name"], a["state"]) for a in s["agents"] if a["busy"] or a["state"] != "idle"]
q = sum(w["queued"] for w in s["workspaces"].values())
st = sum(w["streaming"] for w in s["workspaces"].values())
ok = not busy and not q and not st
print("quiet" if ok else "busy:", " ".join(busy), "queued=%d streaming=%d" % (q, st))
sys.exit(0 if ok else 1)
PY
}

# Moves the production tree to $1 (a commit), keeping its uncommitted work.
move_tree() {
  local to=$1 over patch=$WORK/theirs-$(git -C "$TREE" rev-parse --short HEAD).patch
  over=$(comm -12 <(git -C "$TREE" diff --name-only | sort) <(git -C "$TREE" diff --name-only HEAD "$to" | sort))
  : >"$patch"
  if [[ -n $over ]]; then
    git -C "$TREE" diff -- $over >"$patch"
    git -C "$TREE" apply -R "$patch"
  fi
  # Set aside, the shared files are as committed: say so to the index.
  git -C "$TREE" update-index -q --refresh || true
  if git -C "$TREE" merge-base --is-ancestor HEAD "$to"; then
    git -C "$TREE" merge -q --ff-only "$to"
  else
    git -C "$TREE" reset -q --keep "$to"
  fi
  [[ -s $patch ]] && git -C "$TREE" apply "$patch"
  log "tree at $(git -C "$TREE" log --oneline -1), its own work kept (${over:-no shared files})"
}

# --- checks -----------------------------------------------------------------
log "upgrade to $REF from $SRC (go=$GO); work dir $WORK"
git -C "$TREE" fetch -q "$SRC" "$REF:refs/upgrade/$STAMP"
OLD=$(git -C "$TREE" rev-parse HEAD)
NEW=$(git -C "$TREE" rev-parse "refs/upgrade/$STAMP")
git -C "$TREE" merge-base --is-ancestor "$OLD" "$NEW" || { log "$REF does not contain the production commit $OLD"; exit 1; }
log "production $OLD -> $NEW ($(git -C "$TREE" rev-list --count "$OLD..$NEW") commits)"
git -C "$TREE" status -s | sed 's/^/  local: /' | tee -a "$LOG"

# --- prebuild in a copy -------------------------------------------------------
# A worktree of its own (a copy of the tree's .git would move the tree's
# HEAD when that is a linked worktree), at <ref> with the tree's
# uncommitted work on top: what production will run, built.
STAGE=$WORK/stage
git -C "$TREE" worktree add -q --detach "$STAGE" "$NEW"
trap 'git -C "$TREE" worktree remove --force "$STAGE" 2>/dev/null || true' EXIT
git -C "$TREE" diff "$OLD" >"$WORK/local.patch"
(cd "$TREE" && git ls-files --others --exclude-standard -z | grep -zv '\(^\|/\)node_modules$' || true) >"$WORK/untracked.list"
ln -s "$TREE/node_modules" "$STAGE/node_modules"
for d in service webview; do [[ -d $TREE/$d/node_modules ]] && ln -s "$TREE/$d/node_modules" "$STAGE/$d/node_modules"; done
(
  cd "$STAGE"
  [[ -s $WORK/local.patch ]] && git apply "$WORK/local.patch"
  (cd "$TREE" && xargs -0 -r cp --parents -t "$STAGE") <"$WORK/untracked.list"
  npm run check >"$WORK/check.log" 2>&1 || { echo "check failed: $WORK/check.log"; exit 1; }
  (cd service && npx vitest run tests/unit) >"$WORK/test.log" 2>&1 || { echo "unit tests failed: $WORK/test.log"; exit 1; }
  npm run build >"$WORK/build.log" 2>&1 || { echo "build failed: $WORK/build.log"; exit 1; }
) || { log "prebuild failed; production untouched"; exit 1; }
log "prebuilt in $STAGE (check, unit tests and build passed)"

snapshot >"$WORK/now.json" && log "production now: $(quiet <"$WORK/now.json" || true)"
if ((!GO)); then
  log "dry run done; with --go it waits for quiet and switches"
  exit 0
fi

# --- wait for quiet -----------------------------------------------------------
deadline=$((SECONDS + TIMEOUT_MIN * 60)); since=-1
while :; do
  snapshot >"$WORK/before.json" || { sleep 5; continue; }
  if state=$(quiet <"$WORK/before.json"); then
    ((since < 0)) && since=$SECONDS
    ((SECONDS - since >= QUIET_SECS)) && break
  else
    since=-1
  fi
  ((SECONDS > deadline)) && { log "not quiet within $TIMEOUT_MIN min ($state); production untouched"; exit 1; }
  sleep 5
done
log "quiet for ${QUIET_SECS}s; switching"

# --- back up, stop, switch ----------------------------------------------------
mkdir -p "$WORK/backup/.agent-team/cache"
sqlite3 "$BASE/.agent-team/cache/history.db" ".backup '$WORK/backup/.agent-team/cache/history.db'"
cp -a "$BASE/.agent-team/cache/workspaces" "$BASE/.agent-team/cache/index.json" "$BASE/.agent-team/cache/settings.json" "$WORK/backup/.agent-team/cache/"
for d in projects mr-router; do [[ -d $BASE/.agent-team/$d ]] && cp -a "$BASE/.agent-team/$d" "$WORK/backup/.agent-team/"; done
cp -a "$UNIT_FILE" "$WORK/unit.service"
cp -a "$TREE/dist" "$WORK/dist.prev"
log "backed up data, unit and dist to $WORK"

# Stopped with the unit as it is: every CLI of the old server goes with it.
systemctl --user stop "$UNIT"
log "stopped $UNIT"

rollback() {
  log "ROLLBACK: $1"
  systemctl --user stop "$UNIT" || true
  for p in $(pgrep -f "dist/worker\.js$" || true); do
    grep -qa "AGENT_TEAM_BASE_DIR=$BASE" "/proc/$p/environ" 2>/dev/null && kill "$p" || true
  done
  # The old build runs again first; the tree follows, and a failure there
  # is said, not a reason to leave the panel down.
  set +e
  cp -a "$WORK/unit.service" "$UNIT_FILE"
  systemctl --user daemon-reload
  rsync -a --delete "$WORK/dist.prev/" "$TREE/dist/"
  systemctl --user start "$UNIT"
  log "old build started again ($(systemctl --user show -p MainPID --value "$UNIT")); data untouched (backup in $WORK/backup)"
  (set -e; move_tree "$OLD") || log "the tree is still at $(git -C "$TREE" log --oneline -1 | cut -c1-8): move it back by hand (its own work: $WORK/theirs-*.patch)"
  exit 1
}

move_tree "$NEW"
rsync -a --delete "$STAGE/dist/" "$TREE/dist/"
python3 - "$UNIT_FILE" <<'EOF'
import sys, re
p = sys.argv[1]; s = open(p).read()
if "AGENT_TEAM_WORKERS" not in s:
    s = re.sub(r"(?m)^(Environment=AGENT_TEAM_BASE_DIR=.*)$", r"\1\nEnvironment=AGENT_TEAM_WORKERS=1", s, count=1)
if "KillMode=" not in s:
    s = re.sub(r"(?m)^(UMask=.*)$", r"\1\n# Each agent's session is a process of its own (dist/worker.js): a restart\n# of this service replaces the server alone and leaves them running.\nKillMode=process", s, count=1)
open(p, "w").write(s)
EOF
systemctl --user daemon-reload
systemctl --user start "$UNIT"
log "started $UNIT on $(git -C "$TREE" log --oneline -1 | cut -c1-60)"

# --- verify -------------------------------------------------------------------
for _ in $(seq 30); do curl -sf -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 1; done
curl -sf -o /dev/null "http://127.0.0.1:$PORT/" || rollback "the server does not answer"
if [[ -n $WEB_HOST && -n $WEB_PATH ]]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $WEB_HOST" "http://127.0.0.1$WEB_PATH")
  [[ $code == 200 ]] || rollback "$WEB_HOST$WEB_PATH answers $code"
fi
snapshot >"$WORK/after.json" || rollback "no snapshot from the new server"
python3 - "$WORK/before.json" "$WORK/after.json" <<'EOF' || rollback "conversations differ"
import json, sys
b = json.load(open(sys.argv[1])); a = json.load(open(sys.argv[2]))
bad = []
for ws, w in b["workspaces"].items():
    n = a["workspaces"].get(ws)
    if n is None: bad.append(f"{ws} missing")
    elif n["ids"][: len(w["ids"])] != w["ids"]: bad.append(f"{ws}: messages differ ({len(w['ids'])} -> {len(n['ids'])})")
print(f"{len(b['workspaces'])} workspaces, {sum(len(w['ids']) for w in b['workspaces'].values())} messages checked;", "all there" if not bad else "; ".join(bad))
sys.exit(1 if bad else 0)
EOF
log "verified: every workspace and message is there; done"
