#!/bin/bash
# Auto-revert lifetime100 back to $100 and inactive after flash sale.
set -e

# 1. Revert DB price and deactivate
docker exec pg-pnptv psql -U pnptvbot -d pnptvbot -c \
  "UPDATE plans SET price = 100.00, active = false WHERE id = 'lifetime100';"

# 2. Re-add lifetime100 to HIDDEN_PLAN_IDS in Subscribe.tsx
sed -i 's/"mondays_spundays_promo_20"\]\)/"lifetime100", "mondays_spundays_promo_20"])/' \
  /opt/pnptvapp/apps/web/src/pages/Subscribe.tsx

# 3. Revert Lifetime100.tsx priceUsd back to 100
sed -i 's/priceUsd: 50, apiSlug: "lifetime100"/priceUsd: 100, apiSlug: "lifetime100"/' \
  /opt/pnptvapp/apps/web/src/pages/Lifetime100.tsx

# 4. Revert i18n strings back to $100
sed -i \
  -e 's/newPrice: "\$50"/newPrice: "$100"/g' \
  -e 's/limitedBadge: "⚡ FLASH SALE · LIMITED TIME"/limitedBadge: "⚡ FLASH SALE · 24 HOURS ONLY"/' \
  -e 's/limitedBadge: "⚡ OFERTA FLASH · TIEMPO LIMITADO"/limitedBadge: "⚡ OFERTA FLASH · SOLO 24 HORAS"/' \
  -e 's/noticeFundraising:\n.*"Your \$50 goes/noticeFundraising:\n      "Your $100 goes/g' \
  -e 's/ctaGetAccess: "CLAIM YOUR SPOT — \$50"/ctaGetAccess: "CLAIM YOUR SPOT — $100"/' \
  -e 's/ctaPayWithCrypto: "₿ Apps \& wallets — \$50"/ctaPayWithCrypto: "₿ Apps \& wallets — $100"/' \
  -e 's/ctaPayWithCard: "💳 PAY WITH CARD — \$50"/ctaPayWithCard: "💳 PAY WITH CARD — $100"/' \
  -e 's/ctaPayWithWallet: "💳 Card · Apple Pay · Wallet — \$50"/ctaPayWithWallet: "💳 Card · Apple Pay · Wallet — $100"/' \
  -e 's/ctaGetAccess: "RECLAMA TU LUGAR — \$50"/ctaGetAccess: "RECLAMA TU LUGAR — $100"/' \
  -e 's/ctaPayWithCrypto: "₿ Apps y wallets — \$50"/ctaPayWithCrypto: "₿ Apps y wallets — $100"/' \
  -e 's/ctaPayWithCard: "💳 PAGAR CON TARJETA — \$50"/ctaPayWithCard: "💳 PAGAR CON TARJETA — $100"/' \
  -e 's/ctaPayWithWallet: "💳 Tarjeta · Apple Pay · Wallet — \$50"/ctaPayWithWallet: "💳 Tarjeta · Apple Pay · Wallet — $100"/' \
  -e 's/walletPayLabel: "Pay \$50 · PNPtv Founders Flash"/walletPayLabel: "Pay $100 · PNPtv Founders Flash"/' \
  -e 's/walletPayLabel: "Pagar \$50 · PNPtv Founders Flash"/walletPayLabel: "Pagar $100 · PNPtv Founders Flash"/' \
  -e 's/signupCheckoutNote: "After signup.*— \$50\."/signupCheckoutNote: "After signup you'\''ll go directly to checkout — $100."/' \
  -e 's/signupCheckoutNote: "Después de.*— \$50\."/signupCheckoutNote: "Después de registrarte irás directo al checkout — $100."/' \
  /opt/pnptvapp/apps/web/src/lib/i18n/lifetime100.ts

# 5. Rebuild and redeploy frontend
cd /opt/pnptvapp/apps/web && npx vite build
cd /opt/pnptvapp && docker compose up -d pnptv-web
docker exec npm-proxy nginx -s reload

# 6. Flush plans cache
docker exec pnptv-bot node -e "
  const { cache } = require('/app/apps/backend/config/redis');
  Promise.all([cache.del('plans:all'), cache.del('plan:lifetime100')]).then(() => { console.log('cache cleared'); process.exit(0); });
" 2>/dev/null || true

echo "[$(date -u)] lifetime100 reverted to \$100 and hidden."
