import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock the prisma module BEFORE importing the migration service so the
// service picks up the mock when it loads prisma via `../lib/prisma`.
const txFindMany = vi.fn();
const txUpdateMany = vi.fn();
const snapshotFindMany = vi.fn();
const snapshotUpdateMany = vi.fn();
const linkedCardDelete = vi.fn();

vi.mock('../src/lib/prisma', () => ({
  prisma: {
    transaction: {
      findMany: txFindMany,
      updateMany: txUpdateMany
    },
    accountBalanceSnapshot: {
      findMany: snapshotFindMany,
      updateMany: snapshotUpdateMany
    },
    linkedCard: {
      delete: linkedCardDelete
    }
  }
}));

// Import after the mocks so the service uses the mocked prisma.
const { mergeAkahuDuplicateCards } = await import('../src/services/akahuMigration');

const SURVIVOR = 'ce2f6ac1-35c7-4792-b5d1-90b22120f600';
const DUPLICATE = 'cda01c4a-8588-415d-b787-03fca15aa120';

const survivorRow = {
  id: 'txn-survivor-1',
  occurredAt: new Date('2026-10-01T00:00:00.000Z'),
  merchant: 'Kobo',
  amountCents: -450,
  direction: 'debit'
};

const duplicateOfSurvivor = {
  id: 'txn-duplicate-1',
  occurredAt: new Date('2026-10-01T00:00:00.000Z'),
  merchant: 'Kobo',
  amountCents: -450,
  direction: 'debit'
};

const duplicateOnlyRow = {
  id: 'txn-duplicate-2',
  occurredAt: new Date('2026-12-20T00:00:00.000Z'),
  merchant: 'Countdown',
  amountCents: -2500,
  direction: 'debit'
};

describe('mergeAkahuDuplicateCards', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    txFindMany.mockImplementation(async ({ where }: { where: { cardId: string } }) =>
      where.cardId === SURVIVOR ? [survivorRow] : [duplicateOfSurvivor, duplicateOnlyRow]
    );
    txUpdateMany.mockResolvedValue({ count: 1 });
    snapshotFindMany.mockResolvedValue([
      { id: 'snap-1' },
      { id: 'snap-2' },
      { id: 'snap-3' }
    ]);
    snapshotUpdateMany.mockResolvedValue({ count: 3 });
    linkedCardDelete.mockResolvedValue({});
  });

  it('moves the duplicate-only transactions across and drops the content-duplicates', async () => {
    const result = await mergeAkahuDuplicateCards({
      survivorCardId: SURVIVOR,
      duplicateCardId: DUPLICATE
    });

    expect(result.transactionsMoved).toBe(1);
    expect(result.duplicateTransactionsDropped).toBe(1);
    // Only the row that is NOT a content-duplicate is moved.
    expect(txUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['txn-duplicate-2'] } },
      data: { cardId: SURVIVOR }
    });
  });

  it("moves the duplicate card's balance snapshots onto the survivor instead of cascading them away", async () => {
    const result = await mergeAkahuDuplicateCards({
      survivorCardId: SURVIVOR,
      duplicateCardId: DUPLICATE
    });

    expect(snapshotUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['snap-1', 'snap-2', 'snap-3'] } },
      data: { cardId: SURVIVOR }
    });
    expect(result.balanceSnapshotsMoved).toBe(3);
  });

  it('moves the balance snapshots BEFORE the duplicate card row is deleted', async () => {
    await mergeAkahuDuplicateCards({
      survivorCardId: SURVIVOR,
      duplicateCardId: DUPLICATE
    });

    const snapshotMoveOrder = snapshotUpdateMany.mock.invocationCallOrder[0];
    const deleteOrder = linkedCardDelete.mock.invocationCallOrder[0];
    expect(snapshotMoveOrder).toBeLessThan(deleteOrder);
    expect(linkedCardDelete).toHaveBeenCalledWith({ where: { id: DUPLICATE } });
  });

  it('does not write a snapshot move when the duplicate card has no snapshots', async () => {
    snapshotFindMany.mockResolvedValue([]);

    const result = await mergeAkahuDuplicateCards({
      survivorCardId: SURVIVOR,
      duplicateCardId: DUPLICATE
    });

    expect(snapshotUpdateMany).not.toHaveBeenCalled();
    expect(result.balanceSnapshotsMoved).toBe(0);
  });
});
