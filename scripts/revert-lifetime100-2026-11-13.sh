#!/bin/bash
# Auto-revert lifetime100 price back to $100 at 21:55Z after the 2h flash.
docker exec pg-pnptv psql -U pnptvbot -d pnptvbot -c "UPDATE plans SET price = 100.00, updated_at = NOW() WHERE id = 'lifetime100';"
docker exec redis-pnptv redis-cli --no-auth-warning -a "$(docker exec pnptv-bot printenv REDIS_PASSWORD)" DEL "pnpapp:plans:all" >/dev/null 2>&1
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) lifetime100 reverted to \$100"
