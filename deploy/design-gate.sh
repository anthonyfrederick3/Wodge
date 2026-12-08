#!/usr/bin/env bash
#
# Deployment gate for the design tier. Stands the whole tier up behind Chat's
# nginx — web, design-gateway, patched backend, assets, datastores — and proves
# the release-boundary properties LIVE:
#
#   A. A forged-identity request through the PUBLIC origin is rejected. This is
#      the middleware auth patch (Penpot fork 688bc0a) proven against a running
#      image built from source — not just the unit test.
#   B. Penpot cannot be reached directly: its backend, database and redis publish
#      no ports and the datastores sit on an internal-only network; nginx denies
#      dashboard/login/management/debug through the origin.
#   C. nginx routes EXCLUSIVELY through the gateway (release criterion 1): from
#      the web container the gateway is reachable and penpot-backend is NOT, the
#      backend is off the edge network, and the ticket mint is served by the
#      gateway through the origin.
#   Hard gates (file-scope isolation, live revocation) run end-to-end when a
#   homeserver + board fixtures are configured; otherwise they SKIP loudly. Their
#   MECHANISMS are unit-proven in the design-gateway package. The capture-
#   compatibility test proves the gateway is not a generic forwarder.
#
# It also pins every image by DIGEST via a throwaway local registry, so the run
# proves the pinning mechanism and the prebuilt vulnerable image cannot return.
#
# Prereqs: docker + docker compose. Images built from the fork (the script
# builds them if missing; see build_images). Run from the repo root:
#   deploy/design-gate.sh
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHAT_ROOT="$(cd "$HERE/.." && pwd)"
FORK="${PENPOT_FORK:-$HOME/Documents/projects/Penpot/penpot}"
COMPOSE="$HERE/docker-compose.design.yml"
PROJECT="design-gate"
REGISTRY_NAME="design-gate-registry"
REGISTRY_PORT="5001"
# Overridable so a release can gate its EXACT prebuilt images (set these + pass
# no --rebuild, and build_images skips any image that already exists locally).
BACKEND_TAG="${BACKEND_TAG:-penpotapp/backend:patched-688bc0a}"
ASSETS_TAG="${ASSETS_TAG:-penpot-design-assets:feat-embed-688bc0a}"
WEB_TAG="${WEB_TAG:-chat-web:design-ingress}"
GATEWAY_TAG="${GATEWAY_TAG:-chat-design-gateway:design-identity}"

pass=0 fail=0
ok()   { echo "  PASS: $1"; pass=$((pass+1)); }
bad()  { echo "  FAIL: $1"; fail=$((fail+1)); }
info() { echo ">> $1"; }
# In release/strict mode a property that cannot be exercised is a FAILURE, not a
# quiet skip: a release must not pass without proving the hard gates. In dev mode
# (default) a missing fixture is an informational skip.
STRICT="${DESIGN_GATE_STRICT:-}"
skip_or_fail() { if [[ -n "$STRICT" ]]; then bad "$1 (strict mode: unproven == failed)"; else echo "  SKIP: $1"; fi; }

cleanup() {
  info "teardown"
  docker compose -p "$PROJECT" -f "$COMPOSE" --env-file "$ENV_FILE" down -v >/dev/null 2>&1 || true
  docker rm -f "$REGISTRY_NAME" >/dev/null 2>&1 || true
  rm -f "$ENV_FILE" >/dev/null 2>&1 || true
}

build_images() {
  # The gate CAN build from the fork. Skip images that already exist (the heavy
  # backend bundle build in particular); pass --rebuild to force.
  if [[ "${1:-}" == "--rebuild" ]] || ! docker image inspect "$BACKEND_TAG" >/dev/null 2>&1; then
    info "building patched backend from fork source (devenv)"
    ( cd "$FORK" && ./manage.sh build-backend-bundle && \
      ./manage.sh build-backend-docker-image --tag patched-688bc0a )
  fi
  if [[ "${1:-}" == "--rebuild" ]] || ! docker image inspect "$ASSETS_TAG" >/dev/null 2>&1; then
    info "collecting + building design assets image"
    ( cd "$FORK/frontend" && node scripts/collect-embed-dist.js )
    docker build -f "$FORK/docker/images/Dockerfile.design-assets" \
      -t "$ASSETS_TAG" "$FORK/frontend/target/embed-dist"
  fi
  if [[ "${1:-}" == "--rebuild" ]] || ! docker image inspect "$WEB_TAG" >/dev/null 2>&1; then
    info "building Chat web image"
    ( cd "$CHAT_ROOT" && docker build --build-context board-kit=../board-kit \
      -f deploy/Dockerfile -t "$WEB_TAG" . )
  fi
  if [[ "${1:-}" == "--rebuild" ]] || ! docker image inspect "$GATEWAY_TAG" >/dev/null 2>&1; then
    info "building the design gateway image (from the repo root, for its file: deps)"
    ( cd "$CHAT_ROOT" && docker build -f design-gateway/Dockerfile -t "$GATEWAY_TAG" . )
  fi
}

# Push a local image to the throwaway registry and echo its pinned digest ref.
# An image ID can carry several RepoDigests (any repo it was ever pushed to), so
# select the one for THIS registry rather than RepoDigests[0], which may be an
# unrelated (and unpullable) ref.
pin() {
  local local_tag="$1" repo="$2"
  docker tag "$local_tag" "localhost:$REGISTRY_PORT/$repo:pin" >/dev/null
  docker push "localhost:$REGISTRY_PORT/$repo:pin" >/dev/null
  docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' \
    "localhost:$REGISTRY_PORT/$repo:pin" \
    | grep "^localhost:$REGISTRY_PORT/$repo@sha256:" | head -1
}

ENV_FILE="$(mktemp)"
trap cleanup EXIT

build_images "${1:-}"

info "starting throwaway registry for digest pinning"
docker rm -f "$REGISTRY_NAME" >/dev/null 2>&1 || true
docker run -d --name "$REGISTRY_NAME" -p "$REGISTRY_PORT:5000" registry:2 >/dev/null
# Wait for the registry to answer.
for _ in $(seq 1 30); do curl -fsS "http://localhost:$REGISTRY_PORT/v2/" >/dev/null 2>&1 && break; sleep 1; done

info "pinning images by digest"
BACKEND_REF="$(pin "$BACKEND_TAG" penpot-backend)"
ASSETS_REF="$(pin "$ASSETS_TAG" penpot-design-assets)"
WEB_REF="$(pin "$WEB_TAG" chat-web)"
GATEWAY_REF="$(pin "$GATEWAY_TAG" chat-design-gateway)"
echo "  backend: $BACKEND_REF"
echo "  gateway: $GATEWAY_REF"

# Throwaway signing keys for the gate. The scope key is shared by the gateway
# (SCOPE_CONTEXT_KEY) and the backend (PENPOT_DESIGN_SCOPE_KEY) — the gateway
# signs, the backend verifies, so they MUST be equal.
rand_key() { head -c 32 /dev/urandom | base64 | tr -d '\n'; }
GATE_TICKET_KEY="$(rand_key)"
GATE_SCOPE_KEY="$(rand_key)"
GATE_ADMIN_KEY="gate-only-admin-$(rand_key)"

# The identity gates need a reachable homeserver to grade against; without one,
# a mint cannot be authorised. Point these at a dev Synapse to run the hard
# gates (see below); left unset, those gates are SKIPPED, never passed.
GATE_HS="${DESIGN_HOMESERVER_URL:-}"
GATE_SVC_TOKEN="${DESIGN_MATRIX_SERVICE_TOKEN:-}"

cat > "$ENV_FILE" <<EOF
DESIGN_WEB_IMAGE=$WEB_REF
DESIGN_ASSETS_IMAGE=$ASSETS_REF
DESIGN_BACKEND_IMAGE=$BACKEND_REF
DESIGN_GATEWAY_IMAGE=$GATEWAY_REF
DESIGN_SECRET_KEY=gate-only-not-a-real-secret-$(date +%s 2>/dev/null || echo 0)
DESIGN_DB_PASSWORD=gate-only-db-pw
DESIGN_TICKET_KEY=$GATE_TICKET_KEY
DESIGN_SCOPE_KEY=$GATE_SCOPE_KEY
DESIGN_SCOPE_AUDIENCE=penpot-design-gate
DESIGN_ADMIN_KEY=$GATE_ADMIN_KEY
DESIGN_HOMESERVER_URL=${GATE_HS:-http://homeserver.invalid}
DESIGN_MATRIX_SERVICE_TOKEN=${GATE_SVC_TOKEN:-gate-placeholder-token}
EOF

info "compose up"
docker compose -p "$PROJECT" -f "$COMPOSE" --env-file "$ENV_FILE" up -d

info "waiting for the backend to become ready (migrations, then serving)"
ready=""
for _ in $(seq 1 60); do
  # Reachable only from inside; exec into the backend and probe its own port.
  if docker compose -p "$PROJECT" -f "$COMPOSE" --env-file "$ENV_FILE" \
       exec -T penpot-backend sh -c 'wget -qO- http://localhost:6060/readyz >/dev/null 2>&1 || curl -fsS http://localhost:6060/readyz >/dev/null 2>&1'; then
    ready=1; break
  fi
  sleep 3
done
[[ -n "$ready" ]] && info "backend ready" || info "backend readiness probe did not confirm; continuing (assertions will show the truth)"

ORIGIN="http://localhost:8080"

echo
info "PROPERTY A — a forged-identity request through the public origin is rejected"
# Unauthenticated, with an injected :app.rpc/profile-id. Two layers must reject
# it, and the OUTER one fires first: the gateway now fronts every RPC path, so an
# unticketed request is refused (401, no design ticket) BEFORE it can reach the
# backend at all. The backend middleware patch (fork 688bc0a) remains as defense
# in depth and is proven by its own unit test; it is no longer directly
# reachable through the origin, which is the whole point of the mediation.
# Transit map ground form: ["^ ","~:app.rpc/profile-id","~u<uuid>"].
FORGED='["^ ","~:app.rpc/profile-id","~u00000000-0000-0000-0000-0000000000aa"]'
resp="$(curl -s -o /tmp/design-gate-body -w '%{http_code}' \
  -X POST "$ORIGIN/design-assets/api/rpc/command/get-teams" \
  -H 'content-type: application/transit+json' \
  -H 'accept: application/json' \
  --data "$FORGED" || echo 000)"
body="$(cat /tmp/design-gate-body 2>/dev/null || true)"
# Acceptable outcomes, both a rejection BEFORE the forged identity is trusted:
#   - the gateway refuses the unticketed request (HTTP 401, "unauthorized" / "no
#     design ticket") — the expected path now that it fronts RPC;
#   - or, if a deployment ever exposed the backend, its patch answers
#     authentication-required.
# A 200 with team data, or a profile object-not-found for the injected id, is the
# vulnerability firing. A bare 404 is NOT a pass.
if [[ "$resp" == "401" ]] && echo "$body" | grep -qiE '"?(unauthorized|design ticket|authentication)"?'; then
  ok "forged request refused at the gateway before reaching Penpot (HTTP $resp)"
elif echo "$body" | grep -qiE '"?authentication-required"?'; then
  ok "forged request rejected as authentication-required (HTTP $resp)"
else
  bad "forged identity was PROCESSED, not rejected (HTTP $resp): $(echo "$body" | head -c 160)"
fi

echo
info "PROPERTY B — Penpot cannot be reached directly"
# B1: the backend, db and redis publish NO host ports.
for svc in penpot-backend penpot-postgres penpot-redis; do
  ports="$(docker compose -p "$PROJECT" -f "$COMPOSE" --env-file "$ENV_FILE" ps --format '{{.Publishers}}' "$svc" 2>/dev/null || true)"
  # ANY host mapping is a publish — a bind to 127.0.0.1:6060 or [::1] is just as
  # exposed as 0.0.0.0, so match the '->' that only appears when a host port maps,
  # not just the wildcard address.
  if echo "$ports" | grep -q '->'; then
    bad "$svc publishes a host port: $ports"
  else
    ok "$svc publishes no host port"
  fi
done
# B2: the datastore network is internal-only.
net="$(docker network ls --format '{{.Name}}' | grep "${PROJECT}_penpot-internal" | head -1)"
if [[ -n "$net" ]] && [[ "$(docker network inspect -f '{{.Internal}}' "$net")" == "true" ]]; then
  ok "penpot-internal network is internal:true (no gateway to host/outside)"
else
  bad "penpot-internal network is not internal-only"
fi
# B3: nginx denies the sensitive Penpot surfaces through the origin.
for path in "/design-assets/dbg" "/design-assets/api/management/methods/get-customer" "/design-assets/metrics"; do
  code="$(curl -s -o /dev/null -w '%{http_code}' "$ORIGIN$path" || echo 000)"
  if [[ "$code" == "404" ]]; then ok "denied $path (HTTP 404)"; else bad "$path returned HTTP $code, expected 404"; fi
done

echo
info "PROPERTY C — nginx routes EXCLUSIVELY through the gateway (release criterion 1)"
# C1 (structural): Docker's embedded DNS resolves a service name ONLY from
# containers that share a network with it. So from the web container the gateway
# name resolves (they share `edge`) and penpot-backend does NOT (no shared
# network) — a check on NETWORK MEMBERSHIP, not on an HTTP status that could
# false-pass when the backend is reachable but merely erroring.
resolves_from_web() {
  # $1 host — returns 0 if the name resolves from inside the web container.
  docker compose -p "$PROJECT" -f "$COMPOSE" --env-file "$ENV_FILE" \
    exec -T web sh -c "nslookup $1 >/dev/null 2>&1"
}
if resolves_from_web design-gateway; then
  ok "web can resolve the gateway (shares the edge network)"
else
  bad "web cannot resolve the gateway — the design tier would be down"
fi
# And it is actually serving, not just resolvable.
if docker compose -p "$PROJECT" -f "$COMPOSE" --env-file "$ENV_FILE" \
     exec -T web sh -c "wget -qO- --timeout=3 http://design-gateway:8789/health >/dev/null 2>&1"; then
  ok "the gateway is serving (design-gateway:8789/health)"
else
  bad "the gateway did not answer /health"
fi
if resolves_from_web penpot-backend; then
  bad "web can resolve penpot-backend — they share a network; the gateway is not the only path"
else
  ok "web cannot resolve penpot-backend (no shared network; only the gateway can reach it)"
fi
# C2 (structural): confirm the backend is absent from the edge network the web
# tier lives on.
edge_net="$(docker network ls --format '{{.Name}}' | grep "${PROJECT}_edge" | head -1)"
if [[ -n "$edge_net" ]]; then
  on_edge="$(docker network inspect "$edge_net" -f '{{range .Containers}}{{.Name}} {{end}}' 2>/dev/null || true)"
  if echo "$on_edge" | grep -q "penpot-backend"; then
    bad "penpot-backend is attached to the edge network"
  else
    ok "penpot-backend is not on the edge network"
  fi
fi
# C3 (live): the ticket-mint endpoint is served by the GATEWAY through the origin.
# A status alone is not proof — another upstream could also 401 — so assert the
# gateway's own response body. With no Matrix credential handleMint answers 401
# with reason "no Matrix credential presented", a string only this service emits.
mint_code="$(curl -s -o /tmp/design-gate-mint -w '%{http_code}' \
  -X POST "$ORIGIN/design-assets/design/ticket" \
  -H 'content-type: application/json' --data '{"boardId":"!x:example|b"}' 2>/dev/null || echo 000)"
mint_json="$(cat /tmp/design-gate-mint 2>/dev/null || true)"
if [[ "$mint_code" == "401" ]] && echo "$mint_json" | grep -qi 'Matrix credential'; then
  ok "ticket mint is served by the gateway through the origin (its own 401 body)"
else
  bad "ticket mint did not return the gateway's response (HTTP $mint_code): $(echo "$mint_json" | head -c 120)"
fi

echo
info "HARD GATES — file-scope isolation & live revocation, end to end"
# The MECHANISMS are unit-proven (design-gateway proxy.test.ts and
# server.ws.test.ts: 'refuses a read of another file', 'refuses a mutation once
# the live grant drops edit', 'closes the socket once the live grant drops
# read'). Running them LIVE requires a homeserver to mint real tickets against
# two boards. If one is configured, exercise them; otherwise SKIP loudly — never
# report a gate as passed that was not run.
if [[ -z "$GATE_HS" || -z "$GATE_SVC_TOKEN" ]]; then
  skip_or_fail "hard gates need a homeserver + provisioned boards (set DESIGN_HOMESERVER_URL, DESIGN_MATRIX_SERVICE_TOKEN, DESIGN_GATE_BOARD_A/_BFILE/_USER_TOKEN)"
  echo "        gate 1: a ticket for board A cannot read/mutate board B;"
  echo "        gate 2: revoking edit mid-session fails the next mutation."
  echo "        Mechanisms are unit-proven; DESIGN_GATE_STRICT=1 makes this a hard requirement."
else
  # A homeserver is configured. Gate 1 needs board A's ticket and board B's file
  # id (the gateway derives it as UUIDv5(boardId) — the same value the gateway
  # authorises against). Provide DESIGN_GATE_BOARD_A, DESIGN_GATE_BFILE (that
  # derived id for board B), and DESIGN_GATE_USER_TOKEN (a user who can reach
  # BOTH boards, so this proves scope isolation, not mere lack of access).
  # Fixtures:
  #   DESIGN_GATE_BOARD_A     a board the user can edit
  #   DESIGN_GATE_AFILE       board A's file id (UUIDv5(boardId) — what the
  #                           gateway derives and authorises against)
  #   DESIGN_GATE_BFILE       board B's file id (the user can reach B too, so
  #                           isolation is proven, not mere lack of access)
  #   DESIGN_GATE_USER_TOKEN  the user's Matrix token
  #   DESIGN_GATE_ROOM        board A's room, and DESIGN_GATE_USER the mxid, for
  #                           the demote step (the service token must out-rank it)
  A="${DESIGN_GATE_BOARD_A:-}"; AFILE="${DESIGN_GATE_AFILE:-}"; BFILE="${DESIGN_GATE_BFILE:-}"
  UT="${DESIGN_GATE_USER_TOKEN:-}"; ROOM="${DESIGN_GATE_ROOM:-}"; MXID="${DESIGN_GATE_USER:-}"
  mint_a() { curl -s -X POST "$ORIGIN/design-assets/design/ticket" \
    -H "authorization: Bearer $UT" -H 'content-type: application/json' \
    --data "{\"boardId\":\"$A\"}" | sed -n 's/.*"ticket":"\([^"]*\)".*/\1/p'; }
  rpc_code() { # $1 method, $2 fileId, $3 ticket
    curl -s -o /dev/null -w '%{http_code}' -X POST \
      "$ORIGIN/design-assets/api/rpc/command/$1?id=$2" -H "authorization: Bearer $3" || echo 000; }

  if [[ -z "$A" || -z "$AFILE" || -z "$BFILE" || -z "$UT" || -z "$ROOM" || -z "$MXID" ]]; then
    skip_or_fail "homeserver set but DESIGN_GATE_BOARD_A/_AFILE/_BFILE/_USER_TOKEN/_ROOM/_USER missing"
  else
    TA="$(mint_a)"
    if [[ -z "$TA" ]]; then
      bad "could not mint a ticket for board A (homeserver/provisioning)"
    else
      # --- Gate 1: file-scope isolation (read AND mutate) ---
      c="$(rpc_code get-file "$BFILE" "$TA")"
      if [[ "$c" == "403" ]]; then ok "gate 1a: board A ticket cannot READ board B (403)"
      else bad "gate 1a: board A ticket read of board B was HTTP $c (expected 403)"; fi
      c="$(rpc_code update-file "$BFILE" "$TA")"
      if [[ "$c" == "403" ]]; then ok "gate 1b: board A ticket cannot MUTATE board B (403)"
      else bad "gate 1b: board A ticket mutate of board B was HTTP $c (expected 403)"; fi

      # --- Gate 2: live revocation ---
      # Baseline: with edit, a mutation on board A is NOT refused at the gateway
      # (it forwards; Penpot may 4xx the minimal body, but never 403).
      c="$(rpc_code update-file "$AFILE" "$TA")"
      if [[ "$c" != "403" ]]; then ok "gate 2 baseline: mutation on board A is permitted with edit (HTTP $c)"
      else bad "gate 2 baseline: mutation on board A was 403 BEFORE demotion"; fi

      # Open a live socket, then demote, then assert it CLOSES — the socket half
      # of the revocation gate, proven end to end through the topology.
      WSURL="ws://localhost:${DESIGN_WEB_PORT:-8080}/design-assets/ws/notifications"
      ( cd "$CHAT_ROOT/design-gateway" && node -e '
        const WebSocket = require("ws");
        const ws = new WebSocket(process.argv[1], ["design.ticket."+process.argv[2], "design.v1"]);
        let opened = false;
        ws.on("open", () => { opened = true; });
        ws.on("close", (code) => { if (opened) { console.log("CLOSED", code); process.exit(0); } });
        setTimeout(() => { console.log("NOCLOSE"); process.exit(1); }, 15000);
      ' "$WSURL" "$TA" ) > /tmp/design-gate-ws.txt 2>/dev/null &
      WS_PID=$!
      sleep 2  # let the socket open before demoting

      # Demote the user below the edit threshold in board A's room.
      PL="$(curl -s -H "authorization: Bearer $GATE_SVC_TOKEN" \
        "$GATE_HS/_matrix/client/v3/rooms/$ROOM/state/m.room.power_levels")"
      if command -v jq >/dev/null 2>&1 && [[ -n "$PL" ]]; then
        NEWPL="$(echo "$PL" | jq --arg u "$MXID" '.users[$u] = -1')"
        curl -s -o /dev/null -X PUT -H "authorization: Bearer $GATE_SVC_TOKEN" \
          -H 'content-type: application/json' \
          "$GATE_HS/_matrix/client/v3/rooms/$ROOM/state/m.room.power_levels" --data "$NEWPL"

        # Next mutation must be denied. A fresh ticket, so this proves the GRANT
        # changed, not that a cached ticket expired.
        TA2="$(mint_a)"
        # A demote may 403 the mint itself (no read) — then denial is already proven.
        if [[ -z "$TA2" ]]; then ok "gate 2: after demote the user cannot even mint (denied)"
        else
          c="$(rpc_code update-file "$AFILE" "$TA2")"
          if [[ "$c" == "403" ]]; then ok "gate 2: next mutation denied after demotion (403)"
          else bad "gate 2: mutation after demotion was HTTP $c (expected 403)"; fi
        fi

        # The already-open socket must close on the next revalidation tick.
        wait "$WS_PID" 2>/dev/null && ok "gate 2: live socket closed after demotion ($(cat /tmp/design-gate-ws.txt))" \
          || bad "gate 2: live socket did NOT close after demotion ($(cat /tmp/design-gate-ws.txt 2>/dev/null))"
      else
        kill "$WS_PID" 2>/dev/null || true
        skip_or_fail "gate 2 demotion needs jq and a readable power-levels state"
      fi
    fi
  fi
fi

echo
info "CAPTURE COMPATIBILITY — the gateway is not a generic forwarder"
# The gateway's allowlist must cover exactly the methods a real editor issues;
# an unclassified method is an unreviewed hole. Proven by the package test.
if ( cd "$CHAT_ROOT/design-gateway" && npx vitest run src/capture.test.ts >/dev/null 2>&1 ); then
  ok "every captured editor method is allowlisted or explicitly denied"
else
  bad "capture-compatibility test failed (an editor method is unclassified)"
fi

echo
info "DIGEST PINNING — the compose references images by @sha256"
cfg="$(docker compose -p "$PROJECT" -f "$COMPOSE" --env-file "$ENV_FILE" config 2>/dev/null || true)"
if echo "$cfg" | grep -qE "image: +localhost:$REGISTRY_PORT/penpot-backend@sha256:"; then
  ok "backend image is digest-pinned ($(echo "$BACKEND_REF" | sed 's/.*@/@/' | head -c 20)...)"
else
  bad "backend image is NOT digest-pinned"
fi

echo
echo "==================  design gate: $pass passed, $fail failed  =================="
[[ "$fail" == "0" ]]
