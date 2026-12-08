#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
log() { printf '\033[36m[lan-up]\033[0m %s\n' "$*"; }

for tool in caddy mkcert; do
  command -v "$tool" >/dev/null 2>&1 || { echo "[lan-up] $tool is missing: brew install $tool" >&2; exit 1; }
done

if [ -z "${LAN_IP:-}" ]; then
  iface="$(route -n get default 2>/dev/null | awk '/interface:/{print $2}')"
  LAN_IP="$(ipconfig getifaddr "${iface:-en0}" || true)"
fi
[ -n "$LAN_IP" ] || { echo "[lan-up] no LAN address found; set LAN_IP and re-run" >&2; exit 1; }
export LAN_IP LAN_ROOT="$root"

mkdir -p dev-certs
if ! openssl x509 -in dev-certs/lan-cert.pem -noout -text 2>/dev/null | grep -qE "IP Address:${LAN_IP//./\\.}(,|$)"; then
  log "issuing a certificate for $LAN_IP"
  mkcert -cert-file dev-certs/lan-cert.pem -key-file dev-certs/lan-key.pem "$LAN_IP" localhost 127.0.0.1
fi
cp "$(mkcert -CAROOT)/rootCA.pem" dev-certs/lan-rootCA.pem

if [ ! -f build/lan/index.html ] || [ "${1:-}" = "--build" ]; then
  log "building the web bundle"
  npm run build
  mkdir -p build/lan
  rsync -a --delete dist/ build/lan/
fi

"$root/scripts/lan-down.sh"

log "starting the LAN forge gateway, logging to /tmp/forge-gateway-lan.log"
(
  cd forge-gateway
  PORT=8795 \
    FORGE_APP_ORIGIN="https://$LAN_IP:8443" \
    FORGE_ORIGIN="https://$LAN_IP:8444" \
    FORGE_TLS_CERT_FILE="" \
    FORGE_TLS_KEY_FILE="" \
    FORGE_COOKIE_SECURE=true \
    nohup npm run dev >/tmp/forge-gateway-lan.log 2>&1 </dev/null &
)
curl --retry 40 --retry-delay 1 --retry-connrefused -s -o /dev/null http://127.0.0.1:8795/health \
  || log "the forge gateway is not answering; see /tmp/forge-gateway-lan.log"

log "starting caddy, logging to /tmp/caddy-lan.log"
caddy start --config deploy/lan/Caddyfile --adapter caddyfile >/tmp/caddy-lan.log 2>&1 </dev/null \
  || { cat /tmp/caddy-lan.log >&2; exit 1; }

log "status:"
while read -r name path; do
  code="$(curl -s --cacert dev-certs/lan-rootCA.pem -o /dev/null -w '%{http_code}' --max-time 10 "https://$LAN_IP:$path" || true)"
  printf '  %-12s %s\n' "$name" "$code"
done <<'EOF'
app 8443/
homeserver 8443/_matrix/client/versions
boards 8443/jam-sync/health
design 8443/design-assets/embed.js
git 8444/health
EOF
log "open https://$LAN_IP:8443 from any machine on this network"
log "certificate for other machines: https://$LAN_IP:8443/lan-rootCA.pem"
