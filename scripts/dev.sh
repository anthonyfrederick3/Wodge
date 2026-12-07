#!/usr/bin/env bash
# Build what is missing and run AstroNote in development mode.
#
# Development mode creates the server's key on first start and unseals with it
# automatically. Do not use it for real secrets.
set -euo pipefail

cd "$(dirname "$0")/.."

# Starting a second copy would only fail on the port, so say what is true.
addr="${ASTRONOTE_ADDR:-127.0.0.1:8787}"
if curl -fsS -m 2 "http://$addr/v1/sys/health" >/dev/null 2>&1; then
  echo "AstroNote is already running at http://localhost:${addr##*:}"
  echo "To restart it, press Ctrl-C in the terminal where it was started, then run this again."
  exit 0
fi

if [ ! -f web/dist/index.html ]; then
  (
    cd web
    [ -d node_modules ] || npm install
    npm run build
  )
fi

cargo build --release

echo "AstroNote is starting on http://localhost:${addr##*:} (development mode)"
exec env ASTRONOTE_DEV=1 ./target/release/astronote-server "$@"
