#!/bin/bash
# Wrapper for cron — extracts bot env into temp file, runs push broadcast, cleans up.
set -e
ENV_FILE=$(mktemp /tmp/pnptv-push-env.XXXXXX)
docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=' > "$ENV_FILE"
docker run --rm --network pnptvapp_pnptvapp_net \
  --env-file "$ENV_FILE" \
  -v /opt/pnptvapp:/app -w /app node:24-alpine \
  node apps/backend/scripts/broadcast-yearly50-push-3day.js
rm -f "$ENV_FILE"
