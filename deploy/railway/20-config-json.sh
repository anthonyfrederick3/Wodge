#!/bin/sh
# Render the runtime /config.json from HOMESERVER_URL at container start.
# Runs from /docker-entrypoint.d/ (nginx:alpine runs these before starting nginx),
# alongside the built-in template step that renders nginx.conf from the same var.
set -eu
: "${HOMESERVER_URL:?HOMESERVER_URL must be set to the Matrix homeserver origin, e.g. https://synapse-xxx.up.railway.app}"
envsubst '${HOMESERVER_URL}' < /usr/share/nginx/html/config.json.template > /usr/share/nginx/html/config.json
echo "[config-json] homeserver = ${HOMESERVER_URL}"
