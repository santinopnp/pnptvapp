#!/usr/bin/env bash
# run-lifetime100-promo.sh
#
# Recurring lifetime100 promo runner — called by cron every 6h.
#   DM:   every run (deduped — only new registrants receive it)
#   Push: once per day at noon UTC only
#
# Logs to /var/log/pnptv-lifetime100-promo.log

set -euo pipefail

LOG_TAG="lifetime100-promo"
log() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [$LOG_TAG] $*"; }

# Pull DB + VAPID env from live bot
eval "$(docker exec pnptv-bot printenv | grep -E '^(POSTGRES_HOST|POSTGRES_USER|POSTGRES_PASSWORD|POSTGRES_DATABASE|POSTGRES_PORT|POSTGRES_SSL|VAPID_PUBLIC_KEY|VAPID_PRIVATE_KEY|VAPID_SUBJECT)=' | sed 's/^/export /')"

# ── DM broadcast (every run) ──────────────────────────────────────────────────
log "Starting DM broadcast..."
docker run --rm \
  --network pnptvapp_pnptvapp_net \
  -e NODE_ENV=production \
  -e "POSTGRES_HOST=${POSTGRES_HOST}" \
  -e "POSTGRES_PORT=${POSTGRES_PORT:-5432}" \
  -e "POSTGRES_DATABASE=${POSTGRES_DATABASE}" \
  -e "POSTGRES_USER=${POSTGRES_USER}" \
  -e "POSTGRES_PASSWORD=${POSTGRES_PASSWORD}" \
  -e "POSTGRES_SSL=${POSTGRES_SSL:-false}" \
  -v /opt/pnptvapp/apps/backend:/app/backend \
  pnptv-bot:latest \
  node /app/backend/scripts/broadcast-dm-lifetime100-promo-recurring.js
log "DM broadcast done."

# ── Push notification (noon UTC only) ────────────────────────────────────────
HOUR=$(date -u +%H)
if [ "$HOUR" = "12" ]; then
  log "Starting push broadcast (noon UTC run)..."
  docker run --rm \
    --network pnptvapp_pnptvapp_net \
    -e NODE_ENV=production \
    -e "POSTGRES_HOST=${POSTGRES_HOST}" \
    -e "POSTGRES_PORT=${POSTGRES_PORT:-5432}" \
    -e "POSTGRES_DATABASE=${POSTGRES_DATABASE}" \
    -e "POSTGRES_USER=${POSTGRES_USER}" \
    -e "POSTGRES_PASSWORD=${POSTGRES_PASSWORD}" \
    -e "POSTGRES_SSL=${POSTGRES_SSL:-false}" \
    -e "VAPID_PUBLIC_KEY=${VAPID_PUBLIC_KEY}" \
    -e "VAPID_PRIVATE_KEY=${VAPID_PRIVATE_KEY}" \
    -e "VAPID_SUBJECT=${VAPID_SUBJECT}" \
    -v /opt/pnptvapp:/app \
    pnptv-bot:latest \
    node /app/apps/backend/scripts/broadcast-push-lifetime100-promo-recurring.js
  log "Push broadcast done."
else
  log "Skipping push (not noon UTC, hour=${HOUR})."
fi

log "All done."
