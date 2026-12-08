#!/usr/bin/env bash
set -uo pipefail

caddy stop --address 127.0.0.1:2020 >/dev/null 2>&1 || true
pids="$(lsof -tiTCP:8795 -sTCP:LISTEN -P -n 2>/dev/null || true)"
if [ -n "$pids" ]; then
  kill $pids 2>/dev/null || true
fi
for _ in $(seq 1 20); do
  lsof -iTCP:8443 -iTCP:8444 -iTCP:8795 -sTCP:LISTEN -P -n >/dev/null 2>&1 || break
  sleep 0.5
done
printf '\033[36m[lan-down]\033[0m LAN front stopped\n'
