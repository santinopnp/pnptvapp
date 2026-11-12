#!/bin/bash
set -e
echo "[revert] Starting lifetime100 flash sale revert at $(date)"

# 1. DB price back to $100
docker exec pg-pnptv psql -U pnptvbot -d pnptvbot -c "UPDATE plans SET price=100, display_name='Lifetime PRIME — \$100' WHERE id='lifetime100';"
echo "[revert] DB updated to \$100"

# 2. Redis cache flush
RPASS=$(grep REDIS_PNPTV_PASSWORD /opt/pnptvapp/.env | cut -d= -f2 | tr -d '"')
docker exec redis-pnptv redis-cli -a "$RPASS" DEL "pnpapp:plans:all" "pnpapp:plan:lifetime100" 2>/dev/null
echo "[revert] Redis flushed"

# 3. Revert i18n and Lifetime100.tsx to $100
cd /opt/pnptvapp
git checkout origin/main -- apps/web/src/lib/i18n/lifetime100.ts apps/web/src/pages/Lifetime100.tsx
echo "[revert] i18n + Lifetime100.tsx restored from origin/main"

# 4. Rebuild frontend
npm install --silent 2>&1 | tail -1
cd apps/web && npx vite build 2>&1 | tail -3
cd /opt/pnptvapp
echo "[revert] Frontend rebuilt"

# 5. Redeploy pnptv-web
docker compose up -d pnptv-web
sleep 5
docker exec npm-proxy nginx -s reload
echo "[revert] pnptv-web deployed and npm-proxy reloaded"

# 6. Re-enable recurring lifetime100 promo cron
sed -i 's|^# FLASH-PAUSED.*||; s|^# 0 \*/6 \* \* \* root /opt/pnptvapp/scripts/run-lifetime100-promo.sh|0 */6 * * * root /opt/pnptvapp/scripts/run-lifetime100-promo.sh|' /etc/cron.d/pnptv-lifetime100-promo
echo "[revert] lifetime100 promo cron re-enabled"

echo "[revert] ✅ Flash sale reverted at $(date)"
