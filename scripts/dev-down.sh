#!/usr/bin/env bash
# Stop the local dev stack started by dev-up.sh.
#   scripts/dev-down.sh          # stop the Node relays only (leave docker up)
#   scripts/dev-down.sh --all    # also stop the docker containers
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
log() { printf '\033[36m[dev-down]\033[0m %s\n' "$*"; }

log "stopping Node relays (jam-sync :8787, forge-gateway :8790)…"
for port in 8787 8790; do
  pids=$(lsof -tiTCP:"$port" -sTCP:LISTEN -P -n 2>/dev/null || true)
  if [ -n "$pids" ]; then
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null && log "stopped :$port (pid $pids)"
  else
    log ":$port not running"
  fi
done

if [ "${1:-}" = "--all" ]; then
  log "stopping docker containers (synapse, jam-postgres, forgejo)…"
  docker compose stop
else
  log "docker containers left running (pass --all to stop them too)."
fi
