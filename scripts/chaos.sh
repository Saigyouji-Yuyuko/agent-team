#!/bin/bash
# Kill or restart the experiment instance (agent-team2) again and again, to
# watch what survives. Never touches production (agent-team-server).
#
# Usage: scripts/chaos.sh [rounds=3] [interval-seconds=300] [mode=mixed] [target=core]
#   mode: kill9 (crash: SIGKILL, systemd restarts it), restart (clean stop),
#         mixed (alternates)
#   target: core (the panel's server: every session goes on in its own
#           process) or worker (one agent's session process, picked at
#           random among those running: that agent alone is cut off and
#           carries on in a new one)
#
# Every restart has the cut agents carry on with a real turn on your own
# account: keep the interval long and the rounds few.
set -euo pipefail
ROUNDS=${1:-3}
INTERVAL=${2:-300}
MODE=${3:-mixed}
TARGET=${4:-core}
UNIT=agent-team2-server
ROOT=$(cd "$(dirname "$0")/.." && pwd)
case $TARGET in core|worker) ;; *) echo "target: core|worker"; exit 1 ;; esac
MAX_ROUNDS=20
MIN_INTERVAL=60

(( ROUNDS <= MAX_ROUNDS )) || { echo "at most $MAX_ROUNDS rounds"; exit 1; }
(( INTERVAL >= MIN_INTERVAL )) || { echo "interval at least ${MIN_INTERVAL}s"; exit 1; }
case $MODE in kill9|restart|mixed) ;; *) echo "mode: kill9|restart|mixed"; exit 1 ;; esac

LOG="$HOME/.cache/agent-team2-chaos.log"
log() { echo "$(date '+%F %T') $*" | tee -a "$LOG"; }

for ((i = 1; i <= ROUNDS; i++)); do
  sleep "$INTERVAL"
  if [[ $TARGET == worker ]]; then
    # Only the session processes of this instance, by the script they run.
    pid=$(pgrep -f "^[^ ]*/node $ROOT/dist/worker\.js\$" | shuf -n1 || true)
    [[ $pid =~ ^[1-9] ]] || { log "round $i: no session process running, skipped"; continue; }
    log "round $i/$ROUNDS: SIGKILL session process $pid"
    kill -9 "$pid"
    continue
  fi
  pid=$(systemctl --user show -p MainPID --value "$UNIT")
  [[ $pid =~ ^[1-9] ]] || { log "round $i: $UNIT not running, skipped"; continue; }
  kids=$(pgrep -P "$pid" | wc -l)
  how=$MODE
  [[ $MODE == mixed ]] && how=$([[ $((i % 2)) == 1 ]] && echo kill9 || echo restart)
  if [[ $how == kill9 ]]; then
    log "round $i/$ROUNDS: SIGKILL pid $pid ($kids agent processes)"
    kill -9 "$pid"
  else
    log "round $i/$ROUNDS: restart pid $pid ($kids agent processes)"
    systemctl --user restart "$UNIT"
  fi
  sleep 8
  log "round $i/$ROUNDS: back as pid $(systemctl --user show -p MainPID --value "$UNIT")"
done
