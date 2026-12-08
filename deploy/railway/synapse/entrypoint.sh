#!/bin/sh
# Boot a throwaway Synapse on Railway. On first boot: generate the signing key
# and secrets and persist them on the /data volume; render homeserver.yaml from
# the template. On every boot: start Synapse against the volume.
set -eu

: "${SYNAPSE_SERVER_NAME:?set SYNAPSE_SERVER_NAME to the Synapse public host, e.g. synapse-xxx.up.railway.app}"

mkdir -p /data/media_store

if [ ! -f /data/signing.key ]; then
  echo "[synapse] generating signing key"
  python -m synapse._scripts.generate_signing_key -o /data/signing.key
fi

if [ ! -f /data/log.config ]; then
  cp /conf/log.config /data/log.config
fi

# Secrets: generate once, persist so login tokens survive redeploys.
if [ ! -f /data/secrets.env ]; then
  echo "[synapse] generating secrets"
  {
    printf 'REG=%s\n'  "$(tr -dc 'a-zA-Z0-9' < /dev/urandom | head -c 48)"
    printf 'MAC=%s\n'  "$(tr -dc 'a-zA-Z0-9' < /dev/urandom | head -c 48)"
    printf 'FORM=%s\n' "$(tr -dc 'a-zA-Z0-9' < /dev/urandom | head -c 48)"
  } > /data/secrets.env
fi
# shellcheck disable=SC1091
. /data/secrets.env

# Render homeserver.yaml. sed, not envsubst — gettext isn't in the Synapse image.
sed \
  -e "s|__SYNAPSE_SERVER_NAME__|${SYNAPSE_SERVER_NAME}|g" \
  -e "s|__REGISTRATION_SHARED_SECRET__|${REG}|g" \
  -e "s|__MACAROON_SECRET_KEY__|${MAC}|g" \
  -e "s|__FORM_SECRET__|${FORM}|g" \
  /conf/homeserver.yaml.template > /data/homeserver.yaml

echo "[synapse] starting for ${SYNAPSE_SERVER_NAME}"
exec python -m synapse.app.homeserver -c /data/homeserver.yaml
