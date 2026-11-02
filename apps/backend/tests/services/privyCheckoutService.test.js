'use strict';

jest.mock('../../config/postgres', () => ({ query: jest.fn(), getPool: jest.fn() }));
jest.mock('../../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../../models/planModel', () => ({ getById: jest.fn(), getAll: jest.fn() }), { virtual: true });
jest.mock('../../services/slackOpsService', () => ({
  notifyPaymentPending: jest.fn().mockResolvedValue(), notifyPaymentSuccess: jest.fn().mockResolvedValue(),
  notifyPaymentFailed: jest.fn().mockResolvedValue(),
}), { virtual: true });
jest.mock('../../services/tokenLedgerService', () => ({ credit: jest.fn() }), { virtual: true });
jest.mock('../../services/dashTokenService', () => ({
  TOKEN_PACKAGES: [{ id: 'pkg_10', tokens: 62, usd: 10 }],
}), { virtual: true });
jest.mock('../../services/walletCheckoutService', () => ({ fulfillMeldCallBooking: jest.fn() }), { virtual: true });

const mockGetUserById = jest.fn();
jest.mock('@privy-io/server-auth', () => ({
  PrivyClient: jest.fn().mockImplementation(() => ({ getUserById: mockGetUserById })),
}), { virtual: true });

const { query } = require('../../config/postgres');
const PlanModel = require('../../models/planModel');
const tokenLedgerService = require('../../services/tokenLedgerService');
const { fulfillMeldCallBooking } = require('../../services/walletCheckoutService');
const svc = require('../../services/privyCheckoutService');
const reconcile = require('../../services/privyCheckoutReconcileService');
const orphan = require('../../services/privyCheckoutOrphanService');

const CARLOS = '0x' + 'c'.repeat(40);
const BUYER = '0x' + 'b'.repeat(40);
const ATTACKER = '0x' + 'a'.repeat(40);
const TX = '0x' + '1'.repeat(64);
const TX2 = '0x' + '2'.repeat(64);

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

afterEach(() => new Promise((r) => setImmediate(r)));

beforeEach(() => {
  jest.clearAllMocks();
  query.mockReset();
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

describe('verifyCheckoutPayment — on-chain mode', () => {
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

describe('createPendingCheckoutPayment', () => {
  const base = { kind: 'tokens', refId: 'tokens:pkg_10', privyUserId: 'did:privy:1', pnptvUserId: 'u1', email: null, amountUsd: 10 };

  it('records a pending row and grants nothing', async () => {
    query
      .mockResolvedValueOnce({ rows: [] })            // idempotency
      .mockResolvedValueOnce({ rows: [{ n: 0 }] })    // open count
      .mockResolvedValueOnce({ rowCount: 1 })         // insert
      .mockResolvedValueOnce({ rows: [{ id: 42 }] }); // select id
    const r = await svc.createPendingCheckoutPayment(base);
    expect(r).toMatchObject({ ok: true, pending: true, checkoutPaymentId: 42 });
    const insert = query.mock.calls[2];
    expect(insert[0]).toMatch(/INSERT INTO checkout_payments/);
    expect(insert[1]).toContain('pending');
    expect(insert[1]).toContain('tokens');
    expect(tokenLedgerService.credit).not.toHaveBeenCalled();
  });

  it('caps open pending rows per buyer', async () => {
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ n: 3 }] });
    const r = await svc.createPendingCheckoutPayment(base);
    expect(r).toEqual({ ok: false, reason: 'too_many_pending' });
  });

  it('on-ramp plan verify goes through the pending path', async () => {
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ n: 0 }] })
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 7 }] });
    const r = await svc.verifyCheckoutPayment({ planId: 'monthly-pass', privyUserId: 'did:privy:1', pnptvUserId: 'u1' });
    expect(r).toMatchObject({ ok: true, pending: true, checkoutPaymentId: 7, entitlementIds: [] });
  });
});

describe('fulfillCheckoutPayment', () => {
  it('is a no-op when the row is already fulfilled / not confirmed', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const r = await svc.fulfillCheckoutPayment(1);
    expect(r).toEqual({ fulfilled: false, reason: 'not_fulfillable_or_already_fulfilled' });
    expect(query.mock.calls[0][0]).toMatch(/fulfilled_at IS NULL/);
    expect(query.mock.calls[0][0]).toMatch(/status = 'confirmed'/);
  });

  it('credits tokens once for a confirmed token row', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 5, kind: 'tokens', plan_id: 'tokens:pkg_10', pnptv_user_id: 'u1', amount_usd: 10, metadata: { packageId: 'pkg_10' } }] })
      .mockResolvedValueOnce({ rowCount: 1 }); // token_purchases insert
    tokenLedgerService.credit.mockResolvedValue({ balance_after: 62 });
    const r = await svc.fulfillCheckoutPayment(5);
    expect(r).toMatchObject({ fulfilled: true, kind: 'tokens', tokensCredited: 62 });
    expect(tokenLedgerService.credit).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1', balanceDelta: 62, sourceId: 'checkout_payment:5',
    }));
  });

  it('books a confirmed call row with a payment-scoped idempotency key', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 9, kind: 'call', pnptv_user_id: 'u1', privy_user_id: 'p', amount_usd: 50,
      metadata: { packageId: 'cp1', creatorId: 'c1', startAt: null, endAt: null } }] });
    fulfillMeldCallBooking.mockResolvedValue({ alreadyProcessed: false, paymentId: 'x' });
    const r = await svc.fulfillCheckoutPayment(9);
    expect(r.fulfilled).toBe(true);
    expect(fulfillMeldCallBooking).toHaveBeenCalledWith(expect.objectContaining({
      packageId: 'cp1', creatorId: 'c1', sourceKey: 'checkout_payment:9',
    }));
  });

  it('releases the claim when delivery fails so it can be retried', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 5, kind: 'tokens', pnptv_user_id: 'u1', metadata: { packageId: 'nope' } }] })
      .mockResolvedValueOnce({ rowCount: 1 });
    await expect(svc.fulfillCheckoutPayment(5)).rejects.toThrow(/unknown token package/);
    expect(query.mock.calls[1][0]).toMatch(/SET fulfilled_at = NULL/);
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

describe('reconcile.planMatches', () => {
  const now = Date.parse('2026-11-02T12:00:00Z');
  const at = (minAgo) => new Date(now - minAgo * 60000).toISOString();
  const inflow = (hash, amount, minAgo) => ({ tx_hash: hash, amount, timestamp: now - minAgo * 60000 });

  it('promotes a single buyer with a matching inflow', () => {
    const pending = [{ id: 1, pnptv_user_id: 'u1', amount_usd: 24.99, created_at: at(10) }];
    const { promote, review } = reconcile.planMatches(pending, [inflow('h1', 25.4, 5)], new Set(), now);
    expect(promote.map(m => [m.payment.id, m.inflow.tx_hash])).toEqual([[1, 'h1']]);
    expect(review).toEqual([]);
  });

  it('ignores inflows that landed well BEFORE the row was created (watch-and-claim)', () => {
    const pending = [{ id: 1, pnptv_user_id: 'attacker', amount_usd: 24.99, created_at: at(1) }];
    const { promote } = reconcile.planMatches(pending, [inflow('h1', 24.99, 20)], new Set(), now);
    expect(promote).toEqual([]);
  });

  it('decoy row + real buyer + one inflow → nobody is promoted; escalates after the hold', () => {
    const pending = [
      { id: 1, pnptv_user_id: 'attacker', amount_usd: 24.99, created_at: at(40) },
      { id: 2, pnptv_user_id: 'buyer', amount_usd: 24.99, created_at: at(35) },
    ];
    const { promote, review } = reconcile.planMatches(pending, [inflow('h1', 24.99, 33)], new Set(), now);
    expect(promote).toEqual([]);
    expect(review).toHaveLength(1);
    expect(review[0].map(p => p.id)).toEqual([1, 2]);
    expect(review[0].candidateInflows).toEqual(['h1']);
  });

  it('defers (no review yet) while the ambiguity hold has not elapsed', () => {
    const pending = [
      { id: 1, pnptv_user_id: 'a', amount_usd: 24.99, created_at: at(5) },
      { id: 2, pnptv_user_id: 'b', amount_usd: 24.99, created_at: at(4) },
    ];
    const { promote, review } = reconcile.planMatches(pending, [inflow('h1', 24.99, 3)], new Set(), now);
    expect(promote).toEqual([]);
    expect(review).toEqual([]);
  });

  it('two buyers + two inflows → both promoted', () => {
    const pending = [
      { id: 1, pnptv_user_id: 'a', amount_usd: 24.99, created_at: at(10) },
      { id: 2, pnptv_user_id: 'b', amount_usd: 24.99, created_at: at(9) },
    ];
    const { promote } = reconcile.planMatches(pending, [inflow('h1', 24.99, 8), inflow('h2', 25, 7)], new Set(), now);
    expect(promote.map(m => m.payment.id).sort()).toEqual([1, 2]);
    expect(new Set(promote.map(m => m.inflow.tx_hash)).size).toBe(2);
  });

  it('skips consumed inflows', () => {
    const pending = [{ id: 1, pnptv_user_id: 'u1', amount_usd: 24.99, created_at: at(10) }];
    const { promote } = reconcile.planMatches(pending, [inflow('h1', 24.99, 5)], new Set(['h1']), now);
    expect(promote).toEqual([]);
  });
});

describe('reconcile.reconcilePendingPayments', () => {
  it('does not fulfil when another pass already promoted the payment', async () => {
    const createdAt = new Date(Date.now() - 60000).toISOString();
    query
      .mockResolvedValueOnce({ rows: [] }) // retry-unfulfilled
      .mockResolvedValueOnce({ rows: [{ id: 7, plan_id: 'monthly-pass', pnptv_user_id: 'u1', amount_usd: 24.99, created_at: createdAt }] })
      .mockResolvedValueOnce({ rows: [] }) // consumed set
      .mockResolvedValueOnce({ rowCount: 0 }); // UPDATE lost the race
    global.fetch = jest.fn().mockResolvedValue({
      json: async () => ({ result: { transfers: [{ hash: TX, from: BUYER, value: 25.5, metadata: { blockTimestamp: new Date().toISOString() } }] } }),
    });
    const spy = jest.spyOn(svc, 'fulfillCheckoutPayment');

    const r = await reconcile.reconcilePendingPayments();
    expect(r.confirmed).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('keeps going when one promotion hits a tx_hash conflict', async () => {
    const createdAt = new Date(Date.now() - 60000).toISOString();
    const ts = new Date().toISOString();
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [
        { id: 1, plan_id: 'p', pnptv_user_id: 'a', amount_usd: 24.99, created_at: createdAt },
        { id: 2, plan_id: 'p', pnptv_user_id: 'b', amount_usd: 9.99, created_at: createdAt },
      ] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: '23505' }))
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rows: [] }); // fulfil claim (already fulfilled)
    global.fetch = jest.fn().mockResolvedValue({
      json: async () => ({ result: { transfers: [
        { hash: TX, from: BUYER, value: 24.99, metadata: { blockTimestamp: ts } },
        { hash: TX2, from: BUYER, value: 9.99, metadata: { blockTimestamp: ts } },
      ] } }),
    });

    const r = await reconcile.reconcilePendingPayments();
    expect(r.confirmed).toBe(1);
  });
});

describe('orphan._guessPlanFromAmount', () => {
  it('returns unknown when two plans tie at the same price', () => {
    const list = [{ id: 'a', gross: 99.99 }, { id: 'b', gross: 99.99 }, { id: 'c', gross: 24.99 }];
    expect(orphan._guessPlanFromAmount(99.99, list)).toBe('unknown');
    expect(orphan._guessPlanFromAmount(24.99, list)).toBe('c');
  });
});
