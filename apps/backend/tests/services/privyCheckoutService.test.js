'use strict';

jest.mock('../../config/postgres', () => ({ query: jest.fn(), getPool: jest.fn() }));
jest.mock('../../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../../models/planModel', () => ({ getById: jest.fn() }), { virtual: true });

const mockGetUserById = jest.fn();
jest.mock('@privy-io/server-auth', () => ({
  PrivyClient: jest.fn().mockImplementation(() => ({ getUserById: mockGetUserById })),
}), { virtual: true });

const { query } = require('../../config/postgres');
const PlanModel = require('../../models/planModel');
const svc = require('../../services/privyCheckoutService');
const reconcile = require('../../services/privyCheckoutReconcileService');

const CARLOS = '0x' + 'c'.repeat(40);
const BUYER = '0x' + 'b'.repeat(40);
const ATTACKER = '0x' + 'a'.repeat(40);
const TX = '0x' + '1'.repeat(64);

function pad(addr) { return '0x' + '0'.repeat(24) + addr.slice(2); }

function mockReceipt({ from, to, amountUsd }) {
  global.fetch = jest.fn().mockResolvedValue({
    json: async () => ({
      result: {
        status: '0x1',
        logs: [{
          address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
          topics: [
            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
            pad(from), pad(to),
          ],
          data: '0x' + BigInt(Math.round(amountUsd * 1e6)).toString(16),
        }],
      },
    }),
  });
}

describe('privyCheckoutService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(process.env, {
      PRIVY_CHECKOUT_APP_ID: 'app', PRIVY_CHECKOUT_APP_SECRET: 'secret',
      ALCHEMY_API_KEY: 'k',
      PRIVY_SPLIT_CARLOS_ADDRESS: CARLOS,
      PRIVY_SPLIT_MOISES_ADDRESS: '0x' + 'd'.repeat(40),
      PRIVY_SPLIT_TREASURY_ADDRESS: '0x' + 'e'.repeat(40),
      PRIVY_SPLIT_REINVERSION_ADDRESS: '0x' + 'f'.repeat(40),
    });
    PlanModel.getById.mockResolvedValue({ id: 'monthly-pass', active: true, price: 24.99, addOns: [{ id: 'prime' }] });
  });

  describe('verifyCheckoutPayment (on-chain mode)', () => {
    it('rejects a tx whose sender is not a wallet linked to the privy user (front-running)', async () => {
      query.mockResolvedValueOnce({ rows: [] }); // idempotency check
      mockReceipt({ from: BUYER, to: CARLOS, amountUsd: 24.99 });
      mockGetUserById.mockResolvedValue({ linkedAccounts: [{ type: 'wallet', address: ATTACKER }] });

      const r = await svc.verifyCheckoutPayment({ txHash: TX, planId: 'monthly-pass', privyUserId: 'did:privy:attacker' });
      expect(r).toEqual({ ok: false, reason: 'sender_not_linked_to_user' });
      expect(query).toHaveBeenCalledTimes(1); // nothing recorded
    });

    it('rejects internal split-wallet transfers (split legs are not purchases)', async () => {
      query.mockResolvedValueOnce({ rows: [] });
      mockReceipt({ from: CARLOS, to: process.env.PRIVY_SPLIT_MOISES_ADDRESS, amountUsd: 24.99 });
      mockGetUserById.mockResolvedValue({ linkedAccounts: [{ type: 'wallet', address: CARLOS }] });

      const r = await svc.verifyCheckoutPayment({ txHash: TX, planId: 'monthly-pass', privyUserId: 'did:privy:x' });
      expect(r.reason).toBe('sender_not_linked_to_user');
    });

    it('fails closed when privy lookup errors', async () => {
      query.mockResolvedValueOnce({ rows: [] });
      mockReceipt({ from: BUYER, to: CARLOS, amountUsd: 24.99 });
      mockGetUserById.mockRejectedValue(new Error('privy down'));

      const r = await svc.verifyCheckoutPayment({ txHash: TX, planId: 'monthly-pass', privyUserId: 'did:privy:buyer' });
      expect(r.reason).toBe('sender_not_linked_to_user');
    });
  });

  describe('getCheckoutUserEmail', () => {
    it('reads the camelCase linkedAccounts returned by the SDK', async () => {
      mockGetUserById.mockResolvedValue({ linkedAccounts: [{ type: 'email', address: ' Buyer@Example.com ' }] });
      await expect(svc.getCheckoutUserEmail('did:privy:1')).resolves.toBe('buyer@example.com');
    });
  });

  describe('claimPendingCheckoutPayments', () => {
    it('only claims confirmed payments (pending on-ramp rows are unpaid)', async () => {
      query.mockResolvedValueOnce({ rows: [] });
      await svc.claimPendingCheckoutPayments('u1', 'buyer@example.com');
      expect(query.mock.calls[0][0]).toMatch(/status = 'confirmed'/);
    });
  });
});

describe('privyCheckoutReconcileService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PRIVY_SPLIT_CARLOS_ADDRESS = CARLOS;
    process.env.ALCHEMY_API_KEY = 'k';
  });

  it('does not grant when another pass already promoted the payment', async () => {
    const createdAt = new Date().toISOString();
    query
      .mockResolvedValueOnce({ rows: [{ id: 7, plan_id: 'monthly-pass', pnptv_user_id: 'u1', amount_usd: 24.99, created_at: createdAt }] })
      .mockResolvedValueOnce({ rows: [] }) // consumed set
      .mockResolvedValueOnce({ rowCount: 0 }); // UPDATE lost the race
    global.fetch = jest.fn().mockResolvedValue({
      json: async () => ({ result: { transfers: [{ hash: TX, from: BUYER, value: 25.5, metadata: { blockTimestamp: createdAt } }] } }),
    });
    const grantSpy = jest.spyOn(svc, '_grantEntitlements');

    const r = await reconcile.reconcilePendingPayments();
    expect(r.confirmed).toBe(0);
    expect(grantSpy).not.toHaveBeenCalled();
  });

  it('keeps going when one payment throws', async () => {
    const createdAt = new Date().toISOString();
    query
      .mockResolvedValueOnce({ rows: [
        { id: 1, plan_id: 'p', amount_usd: 24.99, created_at: createdAt },
        { id: 2, plan_id: 'p', amount_usd: 9.99, created_at: createdAt },
      ] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: '23505' })) // row 1 tx already recorded
      .mockResolvedValueOnce({ rowCount: 1 }); // row 2 promoted (no user → no grant)
    global.fetch = jest.fn().mockResolvedValue({
      json: async () => ({ result: { transfers: [
        { hash: TX, from: BUYER, value: 24.99, metadata: { blockTimestamp: createdAt } },
        { hash: '0x' + '2'.repeat(64), from: BUYER, value: 9.99, metadata: { blockTimestamp: createdAt } },
      ] } }),
    });

    const r = await reconcile.reconcilePendingPayments();
    expect(r.confirmed).toBe(1);
  });
});
