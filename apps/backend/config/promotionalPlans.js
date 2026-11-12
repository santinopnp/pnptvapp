const promotionalPlans = [
  {
    id: 'lifetime80',
    sku: 'PNP-000-P-100',
    name: 'Lifetime Prime $100 Crypto',
    display_name: 'Lifetime Prime $100',
    tier: 'PRIME',
    price: 100.0,
    currency: 'USD',
    isPromo: true,
    hidden: true,
  },
  {
    id: 'pnp_hot_monthly_pass',
    sku: 'EASYBOTS-PNP-PROMO-030',
    name: 'PNP Hot Monthly Pass',
    display_name: 'PNP Hot Monthly Pass',
    nameEs: 'Pase Mensual PNP Hot',
    tier: 'PRIME',
    price: 15.0,
    currency: 'USD',
    duration: 30,
    features: [
      '🔥 Full PRIME access for 30 days',
      '💎 Promo-only plan (hidden from public listings)',
    ],
    featuresEs: [
      '🔥 Acceso PRIME completo por 30 días',
      '💎 Plan promocional (oculto de los listados públicos)',
    ],
    paymentLink: 'https://payco.link/ddd1e09c-4499-4542-828a-327eb7f22687',
    isPromo: true,
    hidden: true,
  },
  {
    id: 'wallet-prime-activation',
    sku: 'EASYBOTS-PNP-WALLET-PRIME',
    name: 'Wallet Activation — PRIME Annual',
    display_name: '1 Year of PRIME',
    tier: 'PRIME',
    price: 29.99,
    currency: 'USD',
    duration: 365,
    isPromo: true,
    hidden: true,
    add_ons: [{ id: 'prime', duration_days: 365, is_lifetime: false }],
  },
  {
    id: 'wallet-rush-2x',
    sku: 'EASYBOTS-PNP-WALLET-RUSH-2X',
    name: 'Wallet Activation — Rush 2× Bonus',
    display_name: 'Rush 2× Bonus',
    tier: 'RUSH',
    surface: 'rush',
    price: null,           // variable — user pays their wallet balance
    currency: 'USD',
    tokensPerUsd: 12,      // 2× the standard 6
    isPromo: true,
    hidden: true,
  },
];

module.exports = promotionalPlans;
