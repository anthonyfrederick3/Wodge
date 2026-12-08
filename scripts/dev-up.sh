#!/usr/bin/env bash
# Bring up the full local dev stack for Chat and keep it up independent of any
# terminal/agent session:
#   - docker containers (Synapse, jam-postgres, Forgejo) via docker-compose
#   - the Node relays (jam-sync :8787, forge-gateway :8790), detached (nohup)
#
# Idempotent — safe to re-run; already-running pieces are left alone. Start the
# frontend separately with `npm run dev` (vite on :5173).
#
#   scripts/dev-up.sh
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
log() { printf '\033[36m[dev-up]\033[0m %s\n' "$*"; }

# --- 1. Docker containers -----------------------------------------------------
log "docker compose up -d (synapse, jam-postgres, forgejo)…"
if ! docker compose up -d; then
  echo "[dev-up] docker isn't reachable — start Docker Desktop, then re-run." >&2
  exit 1
fi

log "waiting for Synapse (:8008) — the relays authenticate against it…"
curl --retry 90 --retry-delay 1 --retry-connrefused --retry-all-errors -s -o /dev/null \
  http://127.0.0.1:8008/_matrix/client/versions || log "Synapse still not answering — check: docker logs chat-synapse-dev"

log "waiting for Forgejo (:3000)…"
curl --retry 60 --retry-delay 1 --retry-connrefused --retry-all-errors -s -o /dev/null \
  http://127.0.0.1:3000/api/v1/version || log "Forgejo still booting — check: docker logs chat-forgejo-dev"

# --- 2. Node relays, detached -------------------------------------------------
start_relay() {
  local name="$1" dir="$2" port="$3"
  if lsof -iTCP:"$port" -sTCP:LISTEN -P -n >/dev/null 2>&1; then
    log "$name already up on :$port"
    return
  fi
  log "starting $name (:$port), detached → /tmp/$name.log"
  ( cd "$dir" && nohup npm run dev >"/tmp/$name.log" 2>&1 & )
  curl --retry 40 --retry-delay 1 --retry-connrefused -s -o /dev/null "http://127.0.0.1:$port/health" \
    || log "$name didn't answer /health yet — see /tmp/$name.log"
}
start_relay jam-sync "$root/jam-sync" 8787
start_relay forge-gateway "$root/forge-gateway" 8790

# --- 3. Status ----------------------------------------------------------------
log "status:"
while read -r name port path; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:$port$path" 2>/dev/null)
  printf '  %-14s :%-5s -> %s\n' "$name" "$port" "$code"
done <<'EOF'
synapse 8008 /_matrix/client/versions
forgejo 3000 /api/v1/version
jam-sync 8787 /health
forge-gateway 8790 /health
EOF
log "relays log to /tmp/{jam-sync,forge-gateway}.log and survive this shell."
log "next:  npm run dev   (the vite frontend on :5173)"
