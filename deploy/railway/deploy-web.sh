#!/usr/bin/env bash
# Build the Chat SPA locally (where the sibling board-kit repo is present) and
# deploy it to the Railway "web" service. Run AFTER `railway login` and after the
# web service is linked (see README.md).
#
#   Usage: deploy/railway/deploy-web.sh
#
# Requires: the Railway CLI installed + logged in + this repo's web service linked
# (railway link → pick the project → the web service), and the web service's
# HOMESERVER_URL variable set to the Synapse public URL.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"

echo "==> Building the SPA (npm run build) — board-kit is resolved from ../board-kit"
( cd "$root" && npm run build )

echo "==> Staging the bundle into deploy/railway/site/"
rm -rf "$here/site"
cp -R "$root/dist" "$here/site"

echo "==> railway up (Dockerfile.web, context = deploy/railway/)"
( cd "$here" && railway up --dockerfile Dockerfile.web )

echo "==> Done. The web service redeploys from the freshly-built bundle."
