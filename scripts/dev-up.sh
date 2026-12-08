#!/usr/bin/env bash
# Bring up the full local dev stack for Chat and keep it up independent of any
# terminal/agent session:
#   - docker containers via docker-compose: Synapse, Keycloak (the dev IdP),
#     Forgejo, CryptPad + its TLS front, and two Postgres instances
#   - the Node relays, detached (nohup): jam-sync :8787, forge-gateway :8790,
#     identity-link :8791, workspace-gateway :8792
#
# Idempotent — safe to re-run; already-running pieces are left alone. Start the
# frontend separately (see the final message). NB: the git forge is now served
# from its OWN origin (forge.localtest.me:8790) for isolation, so load the app at
# http://app.localtest.me:5173 — which needs vite bound to 127.0.0.1 (localtest.me
# is IPv4 loopback), not the default ::1.
#
#   scripts/dev-up.sh
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
log() { printf '\033[36m[dev-up]\033[0m %s\n' "$*"; }

# --- 1. Docker containers -----------------------------------------------------
log "docker compose up -d (synapse, keycloak, forgejo, cryptpad, postgres x2)…"
if ! docker compose up -d; then
  echo "[dev-up] docker isn't reachable — start Docker Desktop, then re-run." >&2
  exit 1
fi

log "waiting for Synapse (:8008) — the relays authenticate against it…"
curl --retry 90 --retry-delay 1 --retry-connrefused --retry-all-errors -s -o /dev/null \
  http://127.0.0.1:8008/_matrix/client/versions || log "Synapse still not answering — check: docker logs chat-synapse-dev"

log "waiting for Keycloak (:8081) — identity-link and the gateway resolve groups there…"
curl --retry 90 --retry-delay 1 --retry-connrefused --retry-all-errors -s -o /dev/null \
  http://127.0.0.1:8081/realms/chat-dev/.well-known/openid-configuration \
  || log "Keycloak still not answering — check: docker logs chat-keycloak-dev"

log "waiting for the workspace database (:5435)…"
for _ in $(seq 1 60); do
  docker compose exec -T workspace-postgres pg_isready -U workspace >/dev/null 2>&1 && break
  sleep 1
done

log "waiting for Forgejo (:3000)…"
curl --retry 60 --retry-delay 1 --retry-connrefused --retry-all-errors -s -o /dev/null \
  http://127.0.0.1:3000/api/v1/version || log "Forgejo still booting — check: docker logs chat-forgejo-dev"

# --- 1.5 Fresh-clone self-heal ------------------------------------------------
# A clone installs only the root workspaces (packages/*). The standalone relays
# and the libraries they consume are set up here so `dev-up` works on a bare
# checkout — no hand-running npm in four folders. Every step is guarded, so a
# warm tree is a no-op.
ensure_lib_built() {          # <dir>: build a consumed lib if its dist is absent
  local dir="$1"
  [ -f "$root/$dir/dist/index.js" ] && return
  log "building $dir (dist missing on this checkout)…"
  npm --prefix "$root/$dir" run build || { echo "[dev-up] $dir failed to build" >&2; exit 1; }
}
ensure_relay_deps() {         # <dir>: install a relay's node_modules if absent
  local dir="$1"
  [ -d "$root/$dir/node_modules" ] && return
  log "installing $dir dependencies (node_modules missing)…"
  ( cd "$root/$dir" && npm ci ) || { echo "[dev-up] $dir: npm ci failed" >&2; exit 1; }
}
# jam-sync imports board-identity + acl-bridge as built dist; both relays run
# their own TS through tsx but still need their node_modules.
ensure_lib_built board-identity
ensure_lib_built acl-bridge
ensure_lib_built chat-gateway-kit
ensure_relay_deps jam-sync
ensure_relay_deps forge-gateway
ensure_relay_deps identity-link
ensure_relay_deps workspace-gateway

# Warn (don't block dev) if the sibling board-kit checkout has drifted from the
# pinned revision — a drifted board-kit builds a different, non-reproducible image.
bash "$root/scripts/check-board-kit-pin.sh" --warn || true

# jam-sync authenticates to Synapse with a service account; provision it once.
# Needs Synapse (ensured above) and writes jam-sync/.env.dev with a fresh token.
if [ ! -f "$root/jam-sync/.env.dev" ]; then
  log "first run: provisioning the jam-sync service account (writes jam-sync/.env.dev)…"
  "$root/scripts/matrix-dev.sh" jam-sync-setup \
    || log "jam-sync-setup failed — boards will 500 until it succeeds (see output above)"
fi

# Synapse's OIDC block lives in synapse-data/, which is gitignored (it also holds
# the signing key and dev DB), so a fresh checkout has no SSO. Apply the TRACKED
# example once. public_baseurl rides along in it and is not optional: without it
# Synapse builds its redirect_uri as https://<server_name>/ and SSO fails with a
# connection error that looks nothing like a config problem.
if [ -f "$root/synapse-data/homeserver.yaml" ] \
   && ! grep -q "oidc_providers" "$root/synapse-data/homeserver.yaml"; then
  log "first run: wiring Synapse to the dev IdP (appending deploy/synapse/oidc-providers.example.yaml)…"
  {
    printf '\n# --- Dev IdP (Keycloak) --- applied by dev-up.sh from the tracked example.\n'
    cat "$root/deploy/synapse/oidc-providers.example.yaml"
  } >> "$root/synapse-data/homeserver.yaml"
  docker compose restart synapse >/dev/null 2>&1
  curl --retry 90 --retry-delay 1 --retry-connrefused --retry-all-errors -s -o /dev/null \
    http://127.0.0.1:8008/_matrix/client/versions || log "Synapse did not come back after the OIDC restart"
fi

# CryptPad refuses to be framed until ENABLE_EMBEDDING is set, and it is a
# persisted DECREE, not a config key — so it cannot live in the mounted config.
decree="$root/cryptpad-data/data/decrees/decree.ndjson"
if [ -d "$root/cryptpad-data" ] && ! grep -qs ENABLE_EMBEDDING "$decree"; then
  log "first run: enabling CryptPad embedding (writes a decree, then restarts it)…"
  mkdir -p "$(dirname "$decree")"
  python3 -c "import json,time,sys;print(json.dumps(['ENABLE_EMBEDDING',[True],'dev-up',int(time.time()*1000)]))" >> "$decree"
  docker compose restart cryptpad >/dev/null 2>&1
fi

# The workspace tier's two services need credentials before they can start at all
# (every config value is required with no default, deliberately).
if [ ! -f "$root/identity-link/.env.dev" ] || [ ! -f "$root/workspace-gateway/.env.dev" ]; then
  log "first run: provisioning the workspace tier (writes identity-link + workspace-gateway .env.dev)…"
  "$root/scripts/matrix-dev.sh" workspace-setup \
    || log "workspace-setup failed — the Documents tier will not start (see output above)"
fi

# --- 2. Node relays, detached -------------------------------------------------
start_relay() {
  local name="$1" dir="$2" port="$3"   # $4: probe base, default http://127.0.0.1
  if lsof -iTCP:"$port" -sTCP:LISTEN -P -n >/dev/null 2>&1; then
    log "$name already up on :$port"
    return
  fi
  log "starting $name (:$port), detached → /tmp/$name.log"
  # `</dev/null` and the explicit redirects matter beyond tidiness: a relay that
  # inherits this script's stdout keeps the WRITE END of any pipe open after the
  # script exits, so `dev-up.sh | tee` (or | tail, or a CI log collector) hangs
  # forever on a script that actually finished. Detach every descriptor.
  ( cd "$dir" && nohup npm run dev >"/tmp/$name.log" 2>&1 </dev/null & )
  # `-k` and the caller-supplied base: forge-gateway serves HTTPS on its OWN
  # same-site origin (the forge is framed cross-origin and the ticket cookie has
  # to flow), so probing it at http://127.0.0.1 reports a dead service that is
  # actually fine. It read 000 in the status table for exactly that reason.
  curl --retry 40 --retry-delay 1 --retry-connrefused -sk -o /dev/null "${4:-http://127.0.0.1}:$port/health" \
    || log "$name didn't answer /health yet — see /tmp/$name.log"
}
start_relay jam-sync "$root/jam-sync" 8787
start_relay forge-gateway "$root/forge-gateway" 8790 https://forge.localtest.me
start_relay identity-link "$root/identity-link" 8791
start_relay workspace-gateway "$root/workspace-gateway" 8792

# --- 3. Status ----------------------------------------------------------------
# `host` is a column because CryptPad is HTTPS on its own name — the app is a
# secure context and would refuse to frame an http editor, so it cannot be probed
# at 127.0.0.1 like the rest. `-k` because the dev cert is mkcert-signed.
log "status:"
while read -r name host port path; do
  code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 4 "$host:$port$path" 2>/dev/null)
  printf '  %-18s :%-5s -> %s\n' "$name" "$port" "$code"
done <<'EOF'
synapse http://127.0.0.1 8008 /_matrix/client/versions
keycloak http://127.0.0.1 8081 /realms/chat-dev/.well-known/openid-configuration
forgejo http://127.0.0.1 3000 /api/v1/version
cryptpad https://cryptpad.localtest.me 3220 /
cryptpad-sandbox https://cryptpad-sandbox.localtest.me 3221 /
jam-sync http://127.0.0.1 8787 /health
forge-gateway https://forge.localtest.me 8790 /health
identity-link http://127.0.0.1 8791 /health
workspace-gateway http://127.0.0.1 8792 /health
EOF
log "relays log to /tmp/{jam-sync,forge-gateway,identity-link,workspace-gateway}.log"
log "and survive this shell."
if [ ! -f "$root/dev-certs/cert.pem" ]; then
  log "ONE-TIME TLS SETUP MISSING (the app needs a secure context for crypto/E2EE,"
  log "and the forge is a same-site https sibling). In a real terminal run:"
  log "  npm run dev:certs"
  log "then re-run dev-up.sh so the gateway serves HTTPS."
fi
log "next:  npm run dev        (vite on 127.0.0.1:5173, HTTPS when dev-certs/ exists)"
log "       then open  https://app.localtest.me:5173"
log "       (forge embeds cross-origin from https://forge.localtest.me:8790 — https so"
log "        it's a secure context AND the same-site ticket cookie flows)"
