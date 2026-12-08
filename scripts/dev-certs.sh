#!/usr/bin/env bash
# One-time local HTTPS for the origin-isolated forge.
#
# The forge is served from a same-site SIBLING origin (forge.localtest.me) so a
# Forgejo XSS is contained by the same-origin policy. For that the APP must live
# at app.localtest.me — which is only a SECURE CONTEXT (crypto / E2EE /
# crypto.randomUUID) and only gets a same-site cookie to the forge OVER HTTPS.
# So dev needs a locally-trusted cert for both hostnames. (Prod is https anyway,
# so none of this applies there.)
#
# Idempotent: safe to re-run. Trusts a local CA (mkcert) and issues one cert with
# both SANs into dev-certs/ (gitignored). Run it in a REAL terminal — trusting the
# CA needs your password.
#
#   npm run dev:certs
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v mkcert >/dev/null 2>&1; then
  echo "[dev-certs] installing mkcert via brew…"
  brew install mkcert
fi

echo "[dev-certs] trusting a local CA (mkcert -install; may prompt for your password)…"
mkcert -install

mkdir -p dev-certs
# CryptPad needs TWO origins of its own (main + sandbox) and both must be HTTPS:
# the app is a secure context, so an http iframe would be blocked as mixed content.
# They are same-site siblings of the app for the same reason the forge is.
echo "[dev-certs] issuing a cert for app / forge / cryptpad / cryptpad-sandbox…"
mkcert -cert-file dev-certs/cert.pem -key-file dev-certs/key.pem \
  app.localtest.me forge.localtest.me cryptpad.localtest.me cryptpad-sandbox.localtest.me

echo "[dev-certs] ✓ dev-certs/ ready."
echo "[dev-certs] next:  npm run dev:all   →   open https://app.localtest.me:5173"
