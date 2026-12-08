#!/bin/sh
set -eu
umask 077

# The rootless image has just created these directories as the Forgejo user.
mkdir -p "$GITEA_CUSTOM/templates/custom" "$GITEA_CUSTOM/public/assets/js"
cp /opt/wodge-forgejo/footer.tmpl "$GITEA_CUSTOM/templates/custom/footer.tmpl"
cp /opt/wodge-forgejo/wodge-theme.js "$GITEA_CUSTOM/public/assets/js/wodge-theme.js"

secret="$GITEA_CUSTOM/conf/wodge-secret-key"
if [ ! -s "$secret" ]; then
  forgejo generate secret SECRET_KEY > "$secret.tmp"
  mv "$secret.tmp" "$secret"
fi

token=/run/wodge-forge/token
if [ -s "$token" ]; then
  exec forgejo -c "$GITEA_APP_INI" web
fi

# A fresh Forgejo database needs the web process to run migrations before
# admin commands can create the private service account.
forgejo -c "$GITEA_APP_INI" web &
web_pid=$!
trap 'kill "$web_pid" 2>/dev/null || true; wait "$web_pid" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT

attempts=0
until wget -q -O /dev/null http://127.0.0.1:3000/api/healthz; do
  kill -0 "$web_pid"
  attempts=$((attempts + 1))
  [ "$attempts" -lt 60 ]
  sleep 1
done

if ! forgejo admin user list --admin | awk '$2 == "wodge-bridge" { found = 1 } END { exit !found }'; then
  forgejo admin user create --username wodge-bridge --email bridge@wodge.invalid \
    --admin --random-password --must-change-password=false >/dev/null
fi

temp=$(mktemp /run/wodge-forge/.token.XXXXXX)
if ! forgejo admin user generate-access-token --username wodge-bridge --raw \
  --token-name "$(basename "$temp")" --scopes "write:admin,write:repository,write:user" > "$temp" \
  || ! grep -Eq '^[0-9a-f]{40}$' "$temp"; then
  rm -f "$temp"
  exit 1
fi
# The named volume is mounted only in Forgejo and the Wodge server.
chmod 0444 "$temp"
mv "$temp" "$token"
wait "$web_pid"
