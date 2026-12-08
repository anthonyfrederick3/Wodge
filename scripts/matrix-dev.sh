#!/usr/bin/env bash
# Spin up a local Matrix (Synapse) homeserver for development.
#
# First run: generates Synapse config, enables registration without
# verification (dev only), starts the container, and auto-creates an
# admin/admin user so you can immediately sign in.
#
# Subsequent runs: just starts the container.
#
# Register additional (non-admin) users with:
#   ./scripts/matrix-dev.sh register <username> <password>
#
# Register additional admin users with:
#   ./scripts/matrix-dev.sh register-admin <username> <password>
#
# Default admin credentials (set automatically on first run):
#   Server URL: http://localhost:8008
#   Username:   admin
#   Password:   admin
#
# Username is the localpart only — Matrix's m.id.user identifier
# resolves against whatever homeserver you point at. No @user:domain
# typing required.

set -euo pipefail

cd "$(dirname "$0")/.."

# macOS shell startup files can differ between Terminal, IDEs, and agent shells.
# Include the common Docker/Homebrew paths so this script can find Docker
# consistently after OS / shell environment changes.
export PATH="/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"

DATA_DIR="synapse-data"
SYNAPSE_IMAGE="matrixdotorg/synapse:latest"
CONTAINER_NAME="chat-synapse-dev"
ADMIN_USER="admin"
ADMIN_PASS="admin"
ADMIN_MARKER="$DATA_DIR/.admin-created"
ROOMS_MARKER="$DATA_DIR/.starter-rooms-created"
HEALTH_URL="http://localhost:8008/health"
HOMESERVER_URL="http://localhost:8008"
HEALTH_TIMEOUT=60
# Starter rooms created on first start so admin/admin lands in a
# populated list. Pipe-separated triples: name|topic|preset.
STARTER_ROOMS=(
  "general|Org-wide chat. Drop in anything.|public_chat"
  "random|Off-topic. Cat pictures welcome.|public_chat"
  "ops|Ops + on-call coordination.|private_chat"
)

print_creds() {
  local user="$1"
  local pass="$2"
  cat <<EOF

Sign in at http://localhost:5173 with:
  Server URL: http://localhost:8008
  Username:   ${user}
  Password:   ${pass}
EOF
}

require_running() {
  if ! docker ps --format '{{.Names}}' | grep -q "^${CONTAINER_NAME}$"; then
    echo "Synapse is not running. Start it first: $0" >&2
    exit 1
  fi
}

# Poll Synapse's /health endpoint from the host (not from inside the
# container — the image has no wget/curl). Returns once /health responds
# 200, or exits non-zero after HEALTH_TIMEOUT seconds.
wait_for_synapse() {
  echo "Waiting for Synapse to be ready..."
  for ((i = 1; i <= HEALTH_TIMEOUT; i++)); do
    if curl -fs "$HEALTH_URL" >/dev/null 2>&1; then
      echo "Synapse is ready."
      return 0
    fi
    sleep 1
  done
  echo "Synapse did not become ready within ${HEALTH_TIMEOUT}s." >&2
  echo "Last 30 log lines:" >&2
  docker compose logs --tail=30 synapse >&2 || true
  exit 1
}

# Internal helper: register a Matrix user. Pass "admin" or "regular".
register_user() {
  local kind="$1"   # "admin" or "regular"
  local user="$2"
  local pass="$3"
  local admin_flag="--no-admin"
  if [[ "$kind" == "admin" ]]; then
    admin_flag="-a"
  fi
  docker exec "$CONTAINER_NAME" register_new_matrix_user \
    -u "$user" -p "$pass" $admin_flag \
    -c /data/homeserver.yaml \
    http://localhost:8008
}

cmd_register() {
  local user="${1:-}"
  local pass="${2:-}"
  if [[ -z "$user" || -z "$pass" ]]; then
    echo "Usage: $0 register <username> <password>" >&2
    exit 1
  fi
  require_running
  register_user regular "$user" "$pass"
  echo "Regular (non-admin) user created."
  print_creds "$user" "$pass"
}

cmd_register_admin() {
  local user="${1:-}"
  local pass="${2:-}"
  if [[ -z "$user" || -z "$pass" ]]; then
    echo "Usage: $0 register-admin <username> <password>" >&2
    exit 1
  fi
  require_running
  register_user admin "$user" "$pass"
  echo "Admin user created."
  print_creds "$user" "$pass"
}

# Login the given user and echo their access token. Returns non-zero if the
# login response can't be parsed. Uses python3's json.dumps to escape the
# body so quotes/backslashes/control characters in the password don't
# corrupt the JSON — same approach matrix_create_room uses for its body.
matrix_login() {
  local user="$1"
  local pass="$2"
  local body
  body=$(python3 -c '
import json, sys
user, pwd = sys.argv[1], sys.argv[2]
print(json.dumps({
  "type": "m.login.password",
  "identifier": {"type": "m.id.user", "user": user},
  "password": pwd,
}))
' "$user" "$pass")
  curl -fsS -X POST -H "Content-Type: application/json" \
    -d "$body" "${HOMESERVER_URL}/_matrix/client/v3/login" \
    | python3 -c 'import json,sys;print(json.load(sys.stdin)["access_token"])'
}

# Create a Matrix room as the given user. `preset` is one of
# public_chat / private_chat / trusted_private_chat (Matrix spec values).
matrix_create_room() {
  local token="$1"
  local name="$2"
  local topic="$3"
  local preset="$4"
  local body
  body=$(python3 -c '
import json, sys
name, topic, preset = sys.argv[1], sys.argv[2], sys.argv[3]
print(json.dumps({"name": name, "topic": topic, "preset": preset}))
' "$name" "$topic" "$preset")
  curl -fsS -X POST -H "Content-Type: application/json" \
    -H "Authorization: Bearer $token" \
    -d "$body" "${HOMESERVER_URL}/_matrix/client/v3/createRoom" \
    | python3 -c 'import json,sys;print(json.load(sys.stdin)["room_id"])'
}

cmd_create_room() {
  local user="${1:-}"
  local pass="${2:-}"
  local name="${3:-}"
  local topic="${4:-}"
  local preset="${5:-public_chat}"
  if [[ -z "$user" || -z "$pass" || -z "$name" ]]; then
    echo "Usage: $0 create-room <user> <pass> <name> [topic] [preset]" >&2
    echo "  preset: public_chat (default) | private_chat | trusted_private_chat" >&2
    exit 1
  fi
  require_running
  local token room_id
  token=$(matrix_login "$user" "$pass")
  room_id=$(matrix_create_room "$token" "$name" "$topic" "$preset")
  echo "Created room: $name"
  echo "  room_id: $room_id"
  echo "  preset:  $preset"
}

ensure_starter_rooms() {
  # Idempotent: marker file prevents re-creating rooms on every start. If the
  # admin user doesn't exist yet (admin creation failed earlier), bail out
  # quietly — the marker won't be written so the next start retries.
  if [[ -f "$ROOMS_MARKER" ]]; then
    return 0
  fi
  if [[ ! -f "$ADMIN_MARKER" ]]; then
    return 0
  fi
  echo "Creating starter rooms..."
  local token
  if ! token=$(matrix_login "$ADMIN_USER" "$ADMIN_PASS" 2>/dev/null); then
    echo "Warning: could not log in admin to seed starter rooms; skip." >&2
    return 0
  fi
  for spec in "${STARTER_ROOMS[@]}"; do
    local name topic preset
    IFS='|' read -r name topic preset <<< "$spec"
    if room_id=$(matrix_create_room "$token" "$name" "$topic" "$preset" 2>/dev/null); then
      echo "  - $name ($room_id)"
    else
      echo "  - $name (skipped; createRoom failed)" >&2
    fi
  done
  touch "$ROOMS_MARKER"
}

ensure_admin_user() {
  # Idempotent: marker file prevents re-running register on every start.
  if [[ -f "$ADMIN_MARKER" ]]; then
    return 0
  fi
  echo "Creating default admin/admin user..."
  # Capture both stdout and stderr so we can detect "already exists" cleanly.
  local output exit_code=0
  output=$(register_user admin "$ADMIN_USER" "$ADMIN_PASS" 2>&1) || exit_code=$?
  if [[ $exit_code -eq 0 ]]; then
    touch "$ADMIN_MARKER"
    echo "Default admin user ready."
  elif echo "$output" | grep -q "User ID already taken"; then
    # User already exists (e.g. someone created admin manually before the
    # marker existed). Mark it done so we don't keep retrying.
    touch "$ADMIN_MARKER"
    echo "Default admin user already exists; marker recorded."
  else
    echo "Warning: could not auto-create admin user." >&2
    echo "$output" >&2
    echo "Register manually with: $0 register-admin admin admin" >&2
  fi
}

cmd_start() {
  if [[ ! -f "$DATA_DIR/homeserver.yaml" ]]; then
    echo "First-time setup: generating Synapse config..."
    mkdir -p "$DATA_DIR"
    docker run --rm \
      -v "$PWD/$DATA_DIR:/data" \
      -e SYNAPSE_SERVER_NAME=localhost \
      -e SYNAPSE_REPORT_STATS=no \
      "$SYNAPSE_IMAGE" generate

    echo "Enabling registration without verification (dev only)..."
    {
      echo ""
      echo "# === appended by scripts/matrix-dev.sh (dev only) ==="
      echo "enable_registration: true"
      echo "enable_registration_without_verification: true"
      echo ""
      echo "# Effectively disable login throttling for local dev/test sign-ins."
      echo "rc_login:"
      echo "  address:"
      echo "    per_second: 1000"
      echo "    burst_count: 1000"
      echo "  account:"
      echo "    per_second: 1000"
      echo "    burst_count: 1000"
      echo "  failed_attempts:"
      echo "    per_second: 1000"
      echo "    burst_count: 1000"
    } >> "$DATA_DIR/homeserver.yaml"
  fi

  echo "Starting Synapse..."
  docker compose up -d
  wait_for_synapse
  ensure_admin_user
  ensure_starter_rooms

  echo ""
  echo "Synapse is up at http://localhost:8008"
  print_creds "$ADMIN_USER" "$ADMIN_PASS"
  echo ""
  echo "Create a regular user with: $0 register <username> <password>"
  echo "Create another admin with:  $0 register-admin <username> <password>"
  echo "Create a room with:         $0 create-room <user> <pass> <name> [topic]"
}

cmd_stop() {
  docker compose down
}

cmd_logs() {
  docker compose logs -f synapse
}

cmd_reset() {
  echo "This will delete $DATA_DIR and stop the container."
  read -r -p "Are you sure? [y/N] " confirm
  if [[ "$confirm" =~ ^[Yy]$ ]]; then
    docker compose down
    rm -rf "$DATA_DIR"
    echo "Reset complete. Run $0 to set up again."
  else
    echo "Cancelled."
  fi
}

# Provision the board sync service account and write jam-sync's dev env file.
# Idempotent: re-running logs in again (a fresh token) and rewrites the file.
# The account is an ORDINARY user — the relay reads room state as a member,
# never as an admin — and the token lands in jam-sync/.env.dev, which is
# gitignored because it is a credential, dev-grade or not.
cmd_jam_sync_setup() {
  require_running
  local user="jam-sync"
  local pass="jam-sync-dev"
  if ! register_user regular "$user" "$pass" 2>/dev/null; then
    echo "(jam-sync user already exists — logging in for a fresh token)"
  fi
  local token
  token=$(matrix_login "$user" "$pass")
  cat > jam-sync/.env.dev <<ENV
DATABASE_URL=postgres://jam:jam@localhost:5433/jam
JAM_SYNC_HOMESERVER_URL=${HOMESERVER_URL}
JAM_SYNC_SERVICE_TOKEN=${token}
PORT=8787
ENV
  echo "Wrote jam-sync/.env.dev (@${user}:localhost)."
  echo "Run the relay with:  cd jam-sync && npm run dev"
  echo "Set boardServiceUserId to @${user}:localhost where Chat builds its board bindings"
  echo "so enabling boards invites the service into the room."
}

cmd_help() {
  cat <<EOF
Local Matrix dev server. Wraps docker compose + Synapse admin commands.

Usage:
  $0                            Start Synapse (first run generates config,
                                auto-creates admin/admin, and seeds three
                                starter rooms: general, random, ops).
  $0 register USER PASS         Create a regular (non-admin) user.
  $0 register-admin USER PASS   Create an admin user.
  $0 create-room USER PASS NAME [TOPIC] [PRESET]
                                Create a room as USER. PRESET is one of
                                public_chat (default), private_chat, or
                                trusted_private_chat.
  $0 stop                       Stop Synapse.
  $0 logs                       Tail Synapse logs.
  $0 reset                      Delete data and stop (confirms first).
  $0 jam-sync-setup             Register the board relay's service account and
                                write jam-sync/.env.dev (token, Postgres URL).
  $0 help                       This message.

Default admin credentials (first run only):
  Username: admin
  Password: admin
EOF
}

cmd="${1:-start}"
if [[ $# -gt 0 ]]; then
  shift
fi

if [[ "$cmd" == "start" ]]; then
  cmd_start "$@"
elif [[ "$cmd" == "stop" ]]; then
  cmd_stop "$@"
elif [[ "$cmd" == "logs" ]]; then
  cmd_logs "$@"
elif [[ "$cmd" == "reset" ]]; then
  cmd_reset "$@"
elif [[ "$cmd" == "register" ]]; then
  cmd_register "$@"
elif [[ "$cmd" == "register-admin" ]]; then
  cmd_register_admin "$@"
elif [[ "$cmd" == "create-room" ]]; then
  cmd_create_room "$@"
elif [[ "$cmd" == "jam-sync-setup" ]]; then
  cmd_jam_sync_setup
elif [[ "$cmd" == "help" || "$cmd" == "-h" || "$cmd" == "--help" ]]; then
  cmd_help
else
  echo "Unknown command: $cmd" >&2
  cmd_help
  exit 1
fi
