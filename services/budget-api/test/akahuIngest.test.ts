import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AkahuAccount, AkahuTransaction } from '../src/services/akahuClient';

// Mock the prisma module BEFORE importing the ingest service so the service
// picks up the mock when it loads prisma via `../lib/prisma`.
const linkedCardFindUnique = vi.fn();
const linkedCardUpsert = vi.fn();
const linkedCardUpdate = vi.fn();
const linkedCardDelete = vi.fn();
const snapshotCreate = vi.fn();
const snapshotFindMany = vi.fn();
const snapshotUpdateMany = vi.fn();
const txFindUnique = vi.fn();
const txFindMany = vi.fn();
const txCreate = vi.fn();
const txUpdate = vi.fn();
const txUpdateMany = vi.fn();

vi.mock('../src/lib/prisma', () => ({
  prisma: {
    linkedCard: {
      findUnique: linkedCardFindUnique,
      upsert: linkedCardUpsert,
      update: linkedCardUpdate,
      delete: linkedCardDelete
    },
    accountBalanceSnapshot: {
      create: snapshotCreate,
      findMany: snapshotFindMany,
      updateMany: snapshotUpdateMany
    },
    transaction: {
      findUnique: txFindUnique,
      findMany: txFindMany,
      create: txCreate,
      update: txUpdate,
      updateMany: txUpdateMany
    }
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
  linkedCardUpdate.mockReset();
  linkedCardDelete.mockReset();
  snapshotCreate.mockReset();
  snapshotFindMany.mockReset();
  snapshotUpdateMany.mockReset();
  txFindUnique.mockReset();
  txFindMany.mockReset();
  txCreate.mockReset();
  txUpdate.mockReset();
  txUpdateMany.mockReset();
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

describe('Akahu account migration (task 226ebe9e — AC1, AC2, AC4)', () => {
  // Akahu issues a NEW provider account id for the same physical account when
  // a user reconnects one that had gone INACTIVE, and points at the previous
  // id in `_migrated`.
  const migratedAccount = (over: Partial<AkahuAccount> = {}): AkahuAccount => ({
    _id: 'acc-new',
    _migrated: 'acc-old',
    name: 'Airpoints Visa Platinum',
    balance: { current: 100, available: 100, currency: 'NZD' },
    ...over
  });

  it('re-points the pre-migration card row instead of creating a second one', async () => {
    linkedCardFindUnique
      .mockResolvedValueOnce(null) // no row for the new id yet
      .mockResolvedValueOnce({ id: 'card-old', userId: 'user-1' }); // the pre-migration row
    linkedCardUpdate.mockResolvedValueOnce({ id: 'card-old' });

    const result = await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [migratedAccount()],
      captureBalanceSnapshots: false
    });

    // No second card row for the same physical account.
    expect(linkedCardUpsert).not.toHaveBeenCalled();
    expect(linkedCardUpdate).toHaveBeenCalledTimes(1);
    expect(linkedCardUpdate.mock.calls[0][0].where).toEqual({ id: 'card-old' });
    expect(linkedCardUpdate.mock.calls[0][0].data.providerCardId).toBe('acc-new');

    // The transaction map points at the surviving card row.
    expect(result.cardsByProviderId.get('acc-new')).toEqual({ id: 'card-old' });
    expect(result.migrations.get('acc-new')).toMatchObject({
      cardId: 'card-old',
      previousProviderCardId: 'acc-old',
      providerCardId: 'acc-new'
    });
  });

  it('folds a duplicate card row that an earlier sync already created into the pre-migration row', async () => {
    linkedCardFindUnique
      .mockResolvedValueOnce({ id: 'card-dup', userId: 'user-1' }) // the row for the new id
      .mockResolvedValueOnce({ id: 'card-old', userId: 'user-1' }); // the pre-migration row
    txFindMany
      .mockResolvedValueOnce([
        {
          occurredAt: new Date('2026-10-01T00:00:00.000Z'),
          merchant: 'Kobo',
          amountCents: 450,
          direction: 'debit'
        }
      ])
      .mockResolvedValueOnce([
        {
          occurredAt: new Date('2026-10-01T00:00:00.000Z'),
          merchant: 'Kobo',
          amountCents: 450,
          direction: 'debit'
        }
      ]);
    txUpdateMany.mockResolvedValueOnce({ count: 0 });
    snapshotFindMany.mockResolvedValueOnce([{ id: 'snap-dup' }]);
    snapshotUpdateMany.mockResolvedValueOnce({ count: 1 });
    linkedCardDelete.mockResolvedValueOnce({ id: 'card-dup' });
    linkedCardUpdate.mockResolvedValueOnce({ id: 'card-old' });

    const result = await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [migratedAccount()],
      captureBalanceSnapshots: false
    });

    // The duplicate card row is deleted (its cascade takes the duplicate
    // transactions), and the survivor takes the new provider id.
    expect(linkedCardDelete.mock.calls[0][0].where).toEqual({ id: 'card-dup' });
    expect(linkedCardUpdate.mock.calls[0][0].data.providerCardId).toBe('acc-new');
    expect(result.cardsByProviderId.get('acc-new')).toEqual({ id: 'card-old' });
    // The duplicate card's balance snapshots are moved onto the survivor
    // BEFORE the row is deleted, so they do not cascade away with it.
    expect(snapshotUpdateMany.mock.calls[0][0]).toEqual({
      where: { id: { in: ['snap-dup'] } },
      data: { cardId: 'card-old' }
    });
    expect(snapshotUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
      linkedCardDelete.mock.invocationCallOrder[0]
    );
  });

  it('does not write a transaction that was already stored under the pre-migration id', async () => {
    linkedCardFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'card-old', userId: 'user-1' });
    linkedCardUpdate.mockResolvedValueOnce({ id: 'card-old' });

    const cards = await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [migratedAccount()],
      captureBalanceSnapshots: false
    });

    // The provider re-serves the same transaction under a NEW transaction id.
    txFindUnique.mockResolvedValueOnce(null);
    txFindMany.mockResolvedValueOnce([
      {
        id: 'txn-stored',
        providerTransactionId: 'akahu:txn-old',
        occurredAt: new Date('2026-12-01T00:00:00.000Z'),
        merchant: 'Kobo',
        amountCents: 450,
        direction: 'debit'
      }
    ]);
    txUpdate.mockResolvedValueOnce({ id: 'txn-stored' });

    const result = await ingest.upsertAkahuSettledTransactions({
      userId: 'user-1',
      transactions: [transaction({ _id: 'txn-new-id', _account: 'acc-new' })],
      cardsByProviderId: cards.cardsByProviderId,
      migrations: cards.migrations
    });

    expect(result.deduplicated).toBe(1);
    expect(result.created).toBe(0);
    expect(txCreate).not.toHaveBeenCalled();
    // The stored row is RE-KEYED onto the provider's new id, not left holding
    // the old one. Dropping the incoming copy left the provider's new id
    // nowhere in the database, so the next sync missed on the id lookup and
    // wrote the whole re-served window again.
    expect(txUpdate).toHaveBeenCalledTimes(1);
    expect(txUpdate.mock.calls[0][0]).toEqual({
      where: { id: 'txn-stored' },
      data: { providerTransactionId: 'akahu:txn-new-id' }
    });
  });

  it('still writes a transaction that was not stored before the migration', async () => {
    linkedCardFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'card-old', userId: 'user-1' });
    linkedCardUpdate.mockResolvedValueOnce({ id: 'card-old' });

    const cards = await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [migratedAccount()],
      captureBalanceSnapshots: false
    });

    txFindUnique.mockResolvedValueOnce(null);
    txFindMany.mockResolvedValueOnce([]);
    txCreate.mockResolvedValueOnce({ id: 'txn-new' });

    const result = await ingest.upsertAkahuSettledTransactions({
      userId: 'user-1',
      transactions: [transaction({ _id: 'txn-new-id', _account: 'acc-new', date: '2026-12-27T00:00:00.000Z' })],
      cardsByProviderId: cards.cardsByProviderId,
      migrations: cards.migrations
    });

    expect(result.deduplicated).toBe(0);
    expect(result.created).toBe(1);
    expect(txCreate).toHaveBeenCalledTimes(1);
  });

  it('marks the card row so the card stays migration-scoped on the next sync', async () => {
    linkedCardFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'card-old', userId: 'user-1' });
    linkedCardUpdate.mockResolvedValueOnce({ id: 'card-old' });

    await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [migratedAccount()],
      captureBalanceSnapshots: false
    });

    // The marker has to live on the row: the re-point overwrites the id the
    // predecessor was found by, so without it the next sync cannot tell that
    // this card was migrated and the content rule stops applying.
    const data = linkedCardUpdate.mock.calls[0][0].data;
    expect(data.providerCardMigratedFrom).toBe('acc-old');
    expect(data.providerCardMigratedAt).toBeInstanceOf(Date);
  });

  it('keeps the card migration-scoped on a later sync, after the re-point moved the predecessor row', async () => {
    // The re-point rewrote the predecessor row's provider id, so the lookup
    // by the predecessor id finds nothing on the next sync. The marker on the
    // card row is what keeps the content rule alive.
    const migratedAt = new Date('2026-12-20T00:00:00.000Z');
    linkedCardFindUnique
      .mockResolvedValueOnce({
        id: 'card-old',
        userId: 'user-1',
        providerCardMigratedFrom: 'acc-old',
        providerCardMigratedAt: migratedAt
      })
      .mockResolvedValueOnce(null); // the predecessor row is gone
    linkedCardUpsert.mockResolvedValueOnce({ id: 'card-old' });

    const cards = await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [migratedAccount()],
      captureBalanceSnapshots: false
    });

    // No second re-point, and the card is still migration-scoped — with the
    // PERSISTED boundary, so it does not drift forward with every sync.
    expect(linkedCardUpdate).not.toHaveBeenCalled();
    expect(cards.migrations.get('acc-new')).toMatchObject({
      cardId: 'card-old',
      previousProviderCardId: 'acc-old',
      providerCardId: 'acc-new',
      migrationBoundary: migratedAt
    });

    // And the content rule still applies on that later sync.
    txFindUnique.mockResolvedValueOnce(null);
    txFindMany.mockResolvedValueOnce([
      {
        id: 'txn-stored',
        providerTransactionId: 'akahu:txn-old',
        occurredAt: new Date('2026-12-01T00:00:00.000Z'),
        merchant: 'Kobo',
        amountCents: 450,
        direction: 'debit'
      }
    ]);
    txUpdate.mockResolvedValueOnce({ id: 'txn-stored' });

    const result = await ingest.upsertAkahuSettledTransactions({
      userId: 'user-1',
      transactions: [transaction({ _id: 'txn-new-id', _account: 'acc-new' })],
      cardsByProviderId: cards.cardsByProviderId,
      migrations: cards.migrations
    });

    expect(result.deduplicated).toBe(1);
    expect(result.created).toBe(0);
    expect(txUpdate.mock.calls[0][0].data.providerTransactionId).toBe('akahu:txn-new-id');
  });

  it('matches stored transactions one-for-one, so a second identical transaction is not swallowed', async () => {
    linkedCardFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'card-old', userId: 'user-1' });
    linkedCardUpdate.mockResolvedValueOnce({ id: 'card-old' });

    const cards = await ingest.ensureAkahuCards({
      userId: 'user-1',
      accounts: [migratedAccount()],
      captureBalanceSnapshots: false
    });

    // Two stored rows share a content key (same minute, merchant, amount and
    // direction) — two genuinely distinct transactions.
    txFindUnique.mockResolvedValue(null);
    txFindMany.mockResolvedValueOnce([
      {
        id: 'txn-a',
        providerTransactionId: 'akahu:old-a',
        occurredAt: new Date('2026-12-01T00:00:00.000Z'),
        merchant: 'Kobo',
        amountCents: 450,
        direction: 'debit'
      },
      {
        id: 'txn-b',
        providerTransactionId: 'akahu:old-b',
        occurredAt: new Date('2026-12-01T00:00:00.000Z'),
        merchant: 'Kobo',
        amountCents: 450,
        direction: 'debit'
      }
    ]);
    txUpdate.mockResolvedValue({ id: 'txn' });
    txCreate.mockResolvedValueOnce({ id: 'txn-new' });

    const result = await ingest.upsertAkahuSettledTransactions({
      userId: 'user-1',
      transactions: [
        transaction({ _id: 'txn-new-1', _account: 'acc-new' }),
        transaction({ _id: 'txn-new-2', _account: 'acc-new' }),
        transaction({ _id: 'txn-new-3', _account: 'acc-new' })
      ],
      cardsByProviderId: cards.cardsByProviderId,
      migrations: cards.migrations
    });

    // Two stored rows match two incoming rows; the third is new and written.
    expect(result.deduplicated).toBe(2);
    expect(result.created).toBe(1);
    expect(txUpdate).toHaveBeenCalledTimes(2);
    expect(txCreate).toHaveBeenCalledTimes(1);
  });
});
