#!/bin/bash
set -e
echo "[revert] lifetime100 flash sale revert at $(date -u)"

# 1. DB price back to $100
docker exec pg-pnptv psql -U pnptvbot -d pnptvbot -c "UPDATE plans SET price=100, display_name='LIFETIME100' WHERE id='lifetime100';"
echo "[revert] DB updated to \$100"

# 2. Redis cache flush
RPASS=$(docker exec pnptv-bot printenv REDIS_PASSWORD)
docker exec redis-pnptv redis-cli -a "$RPASS" --no-auth-warning DEL "pnpapp:plans:all" "pnpapp:plan:lifetime100" 2>/dev/null
echo "[revert] Redis flushed"

# 3. Revert i18n and Lifetime100.tsx + routes.js availability endpoint from origin/main
cd /opt/pnptvapp
git checkout origin/main -- apps/web/src/lib/i18n/lifetime100.ts apps/web/src/pages/Lifetime100.tsx apps/backend/bot/api/routes.js
echo "[revert] source files restored"

# 4. Hot-patch backend
docker cp apps/backend/bot/api/routes.js pnptv-bot:/app/apps/backend/bot/api/routes.js
docker restart pnptv-bot >/dev/null
until curl -s -o /dev/null -w "%{http_code}" https://pnptv.app/api/public/wallet-checkout/status/1 2>/dev/null | grep -q "200"; do sleep 3; done
echo "[revert] backend patched + bot restarted"

# 5. Rebuild frontend
cd apps/web && npx vite build >/dev/null 2>&1
cd /opt/pnptvapp
docker compose up -d pnptv-web
sleep 3
docker exec npm-proxy nginx -s reload
echo "[revert] frontend rebuilt + deployed"

# 6. Audit — count flash sales
docker exec pg-pnptv psql -U pnptvbot -d pnptvbot -c "SELECT COUNT(*) AS flash_sold, COALESCE(SUM(amount_usd),0) AS total_usd FROM checkout_payments WHERE status='confirmed' AND metadata->>'flash'='lt100-50-2026-11-13';"
echo "[revert] ✅ complete at $(date -u)"
