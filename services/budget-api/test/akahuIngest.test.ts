import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AkahuAccount, AkahuTransaction } from '../src/services/akahuClient';

// Mock the prisma module BEFORE importing the ingest service so the service
// picks up the mock when it loads prisma via `../lib/prisma`.
const linkedCardFindUnique = vi.fn();
const linkedCardUpsert = vi.fn();
const snapshotCreate = vi.fn();
const txFindUnique = vi.fn();
const txCreate = vi.fn();
const txUpdate = vi.fn();

vi.mock('../src/lib/prisma', () => ({
  prisma: {
    linkedCard: { findUnique: linkedCardFindUnique, upsert: linkedCardUpsert },
    accountBalanceSnapshot: { create: snapshotCreate },
    transaction: { findUnique: txFindUnique, create: txCreate, update: txUpdate }
  }
}));

const categorizeTransaction = vi.fn(async () => ({
  category: 'Groceries',
  confidence: 0.9,
  source: 'rule'
}));

vi.mock('../src/services/categorizer', () => ({ categorizeTransaction }));

// Import after the mocks so the service uses the mocked prisma.
const ingest = await import('../src/services/akahuIngest');

const account = (over: Partial<AkahuAccount> = {}): AkahuAccount => ({
  _id: 'acc-1',
  name: 'Everyday',
  balance: { current: 12.34, available: 12.34, currency: 'NZD' },
  ...over
});

const transaction = (over: Partial<AkahuTransaction> = {}): AkahuTransaction => ({
  _id: 'txn-1',
  _account: 'acc-1',
  date: '2026-12-01T00:00:00.000Z',
  description: 'Coffee',
  amount: -4.5,
  merchant: { name: 'Kobo' },
  ...over
});

const cardMap = () => new Map([['acc-1', { id: 'card-1' }]]);

beforeEach(() => {
  linkedCardFindUnique.mockReset();
  linkedCardUpsert.mockReset();
  snapshotCreate.mockReset();
  txFindUnique.mockReset();
  txCreate.mockReset();
  txUpdate.mockReset();
  categorizeTransaction.mockReset();
  categorizeTransaction.mockResolvedValue({ category: 'Groceries', confidence: 0.9, source: 'rule' });
  // The cross-tenant paths log a warning on purpose; keep the suite output clean.
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('akahuAmountToCents', () => {
  it('returns null for a missing or non-finite amount', () => {
    expect(ingest.akahuAmountToCents(undefined)).toBeNull();
    expect(ingest.akahuAmountToCents(Number.NaN)).toBeNull();
    expect(ingest.akahuAmountToCents(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('rounds a decimal amount to whole cents', () => {
    expect(ingest.akahuAmountToCents(12.345)).toBe(1235);
    expect(ingest.akahuAmountToCents(-12.344)).toBe(-1234);
    expect(ingest.akahuAmountToCents(0)).toBe(0);
  });
});

describe('ensureAkahuCards', () => {
  it('skips a provider account that is already linked to another user', async () => {
    linkedCardFindUnique.mockResolvedValueOnce({ id: 'card-other', userId: 'user-other' });

    const result = await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [account()],
      captureBalanceSnapshots: true
    });

    expect(result.cardsSkippedCrossTenant).toBe(1);
    expect(result.cardsByProviderId.size).toBe(0);
    // The other tenant's card must not be rewritten, and no balance snapshot
    // may be recorded against it.
    expect(linkedCardUpsert).not.toHaveBeenCalled();
    expect(snapshotCreate).not.toHaveBeenCalled();
  });

  it('does not record a balance snapshot for a backfill window', async () => {
    linkedCardFindUnique.mockResolvedValueOnce(null);
    linkedCardUpsert.mockResolvedValueOnce({ id: 'card-1' });

    const result = await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [account()],
      captureBalanceSnapshots: false
    });

    expect(result.balanceSnapshotsCreated).toBe(0);
    expect(snapshotCreate).not.toHaveBeenCalled();
    expect(linkedCardUpsert).toHaveBeenCalledTimes(1);
  });

  it('records one balance snapshot for a live sync', async () => {
    linkedCardFindUnique.mockResolvedValueOnce(null);
    linkedCardUpsert.mockResolvedValueOnce({ id: 'card-1' });

    const result = await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [account()],
      captureBalanceSnapshots: true
    });

    expect(result.balanceSnapshotsCreated).toBe(1);
    expect(snapshotCreate).toHaveBeenCalledTimes(1);
    expect(snapshotCreate.mock.calls[0][0].data.currentBalanceCents).toBe(1234);
  });
});

describe('upsertAkahuSettledTransactions', () => {
  it('counts a transaction whose account has no card instead of dropping it silently', async () => {
    const result = await ingest.upsertAkahuSettledTransactions({
      userId: 'user-1',
      transactions: [transaction()],
      cardsByProviderId: new Map()
    });

    expect(result.skipped).toBe(1);
    expect(txCreate).not.toHaveBeenCalled();
  });

  it('never rewrites a provider transaction owned by another user', async () => {
    txFindUnique.mockResolvedValueOnce({ id: 'txn-other', userId: 'user-other' });

    const result = await ingest.upsertAkahuSettledTransactions({
      userId: 'user-1',
      transactions: [transaction()],
      cardsByProviderId: cardMap()
    });

    expect(result.skippedCrossTenant).toBe(1);
    expect(result.updated).toBe(0);
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it('records a debit as a positive amount with debit direction', async () => {
    txFindUnique.mockResolvedValueOnce(null);
    txCreate.mockResolvedValueOnce({ id: 'txn-new' });

    await ingest.upsertAkahuSettledTransactions({
      userId: 'user-1',
      transactions: [transaction()],
      cardsByProviderId: cardMap()
    });

    const data = txCreate.mock.calls[0][0].data;
    expect(data.amountCents).toBe(450);
    expect(data.direction).toBe('debit');
    expect(data.providerTransactionId).toBe('akahu:txn-1');
  });

  it('converges on the winning row when a concurrent writer wins the insert', async () => {
    txFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'txn-winner', userId: 'user-1' });
    txCreate.mockRejectedValueOnce({ code: 'P2002' });

    const result = await ingest.upsertAkahuSettledTransactions({
      userId: 'user-1',
      transactions: [transaction()],
      cardsByProviderId: cardMap()
    });

    expect(result.created).toBe(0);
    expect(result.updated).toBe(1);
    expect(txUpdate).toHaveBeenCalledTimes(1);
    expect(txUpdate.mock.calls[0][0].where.id).toBe('txn-winner');
  });

  it('does not swallow a write failure that is not a unique-constraint race', async () => {
    txFindUnique.mockResolvedValueOnce(null);
    txCreate.mockRejectedValueOnce({ code: 'P1000' });

    await expect(
      ingest.upsertAkahuSettledTransactions({
        userId: 'user-1',
        transactions: [transaction()],
        cardsByProviderId: cardMap()
      })
    ).rejects.toMatchObject({ code: 'P1000' });
  });
});
