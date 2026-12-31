import request from 'supertest';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetKeyCacheForTests,
  __setKeyForTests,
  encryptToken
} from '../src/lib/secretBox';

const mocks = vi.hoisted(() => {
  class MockAkahuTimeoutError extends Error {
    readonly code = 'AKAHU_TIMEOUT';
  }
  class MockAkahuCancelledError extends Error {
    readonly code = 'AKAHU_CANCELLED';
  }
  class MockAkahuNetworkError extends Error {
    readonly code = 'AKAHU_NETWORK';
  }
  class MockAkahuTraversalError extends Error {
    readonly code = 'AKAHU_TRAVERSAL_FAILED';
  }

  return {
    prisma: {
      user: { findUnique: vi.fn() },
      session: { findUnique: vi.fn() },
      akahuConnection: { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() },
      linkedCard: { findUnique: vi.fn(), upsert: vi.fn(), findMany: vi.fn() },
      transaction: {
        findMany: vi.fn(),
        findUnique: vi.fn(),
        update: vi.fn(),
        create: vi.fn(),
        deleteMany: vi.fn()
      },
      accountBalanceSnapshot: { create: vi.fn(), findMany: vi.fn() },
      cardMonthlyBudget: { findUnique: vi.fn() },
      notificationEvent: { create: vi.fn() },
      categorizationFeedback: { findFirst: vi.fn() }
    },
    akahuGetAccounts: vi.fn(),
    paginateAkahuTransactions: vi.fn(),
    akahuGetPendingTransactions: vi.fn(),
    akahuRefreshAllAccounts: vi.fn(),
    exchangeAuthorizationCode: vi.fn(),
    evaluateAlertsForUser: vi.fn(),
    categorizeTransaction: vi.fn(),
    MockAkahuTimeoutError,
    MockAkahuCancelledError,
    MockAkahuNetworkError,
    MockAkahuTraversalError
  };
});

vi.mock('../src/lib/prisma.ts', () => ({ prisma: mocks.prisma }));
vi.mock('../src/services/akahuClient.ts', () => ({
  akahuGetAccounts: mocks.akahuGetAccounts,
  paginateAkahuTransactions: mocks.paginateAkahuTransactions,
  akahuGetPendingTransactions: mocks.akahuGetPendingTransactions,
  akahuRefreshAllAccounts: mocks.akahuRefreshAllAccounts,
  exchangeAuthorizationCode: mocks.exchangeAuthorizationCode,
  createAkahuBudget: (ms: number) => ({ deadlineAt: Date.now() + ms }),
  AkahuTimeoutError: mocks.MockAkahuTimeoutError,
  AkahuCancelledError: mocks.MockAkahuCancelledError,
  AkahuNetworkError: mocks.MockAkahuNetworkError,
  AkahuTraversalError: mocks.MockAkahuTraversalError
}));
vi.mock('../src/services/alerts.ts', () => ({
  evaluateAlertsForUser: mocks.evaluateAlertsForUser
}));
vi.mock('../src/services/categorizer.ts', () => ({
  categorizeTransaction: mocks.categorizeTransaction,
  categoryTaxonomy: []
}));

import { createApp } from '../src/app';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('POST /api/v1/akahu/sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.setSystemTime(new Date('2026-05-12T00:00:00.000Z'));
    process.env.NODE_ENV = 'test';
    delete process.env.AKAHU_PERSONAL_USER_ACCESS_TOKEN;
    delete process.env.AKAHU_PERSONAL_USER_EMAIL;
    delete process.env.AKAHU_CLIENT_ID;
    process.env.AKAHU_DEV_USER_ACCESS_TOKEN = '';

    mocks.prisma.user.findUnique.mockResolvedValue({ id: 'user_1' });
    // requireSession middleware: any Bearer token resolves to user_1's session.
    mocks.prisma.session.findUnique.mockResolvedValue({
      id: 'session_1',
      userId: 'user_1'
    });
    // Inject a deterministic key so encryptToken/decryptToken round-trip
    // without touching BUDGET_API_TOKEN_KEY in the env.
    __resetKeyCacheForTests();
    __setKeyForTests(createHash('sha256').update('akahuSync-test-key').digest());
    // The mock row matches what prisma would return: accessToken is the
    // encrypted Blob, not the plaintext. The route decrypts via the repo.
    mocks.prisma.akahuConnection.findUnique.mockResolvedValue({
      userId: 'user_1',
      accessToken: encryptToken('user_token'),
      lastSyncedAt: new Date('2026-05-10T00:00:00.000Z')
    });
    mocks.prisma.akahuConnection.update.mockResolvedValue({});
    mocks.prisma.linkedCard.findUnique.mockResolvedValue(null);
    mocks.prisma.linkedCard.upsert.mockResolvedValue({ id: 'card_1' });
    mocks.prisma.transaction.findUnique.mockResolvedValue(null);
    mocks.prisma.transaction.update.mockResolvedValue({});
    mocks.prisma.transaction.create.mockResolvedValue({});
    mocks.prisma.transaction.deleteMany.mockResolvedValue({ count: 0 });
    mocks.prisma.accountBalanceSnapshot.create.mockResolvedValue({});
    mocks.prisma.accountBalanceSnapshot.findMany.mockResolvedValue([]);

    mocks.akahuGetAccounts.mockResolvedValue([{ _id: 'acc_1', name: 'Credit card' }]);
    mocks.paginateAkahuTransactions.mockResolvedValue({
      items: [
        {
          _id: 'trans_1',
          _account: 'acc_1',
          date: '2026-05-11T00:00:00.000Z',
          description: 'SETTLED PURCHASE',
          amount: -20,
          merchant: { name: 'Settled Merchant' }
        }
      ],
      complete: true,
      pagesFetched: 1
    });
    mocks.akahuGetPendingTransactions.mockResolvedValue([
      {
        _account: 'acc_1',
        date: '2026-05-12T00:00:00.000Z',
        description: 'PENDING PURCHASE',
        amount: -12.34,
        type: 'EFTPOS'
      }
    ]);
    mocks.akahuRefreshAllAccounts.mockResolvedValue({
      requested: true,
      rateLimited: false,
      message: null
    });
    mocks.evaluateAlertsForUser.mockResolvedValue({ createdEventIds: [] });
    mocks.categorizeTransaction.mockResolvedValue({
      category: 'shopping',
      confidence: 0.8,
      source: 'model'
    });
  });

  it('returns personal mode before OAuth when both modes are configured', async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({ id: 'user_1', email: 'tom@example.com' });
    process.env.NODE_ENV = 'production';
    process.env.AKAHU_CLIENT_ID = 'oauth-or-personal-app-id';
    process.env.AKAHU_REDIRECT_URI = 'nz.co.sindustries.budgetmobile://callback';
    process.env.AKAHU_PERSONAL_USER_ACCESS_TOKEN = 'personal-user-token';
    process.env.AKAHU_PERSONAL_USER_EMAIL = 'tom@example.com';

    await request(createApp())
      .get('/api/v1/akahu/authorize-url?userId=ignored')
      .set('Authorization', 'Bearer test-token-1')
      .expect(200)
      .expect({ mode: 'personal' });
  });

  it('auto-links the scoped personal-app token in production', async () => {
    mocks.prisma.akahuConnection.findUnique.mockResolvedValue(null);
    mocks.prisma.user.findUnique.mockResolvedValue({ id: 'user_1', email: 'tom@example.com' });
    process.env.NODE_ENV = 'production';
    process.env.AKAHU_CLIENT_ID = 'personal-app-id';
    process.env.AKAHU_PERSONAL_USER_ACCESS_TOKEN = 'personal-user-token';
    process.env.AKAHU_PERSONAL_USER_EMAIL = 'tom@example.com';

    await request(createApp())
      .post('/api/v1/akahu/sync')
      .set('Authorization', 'Bearer test-token-1')
      .send({})
      .expect(200);

    expect(mocks.prisma.akahuConnection.upsert).toHaveBeenCalled();
    expect(mocks.akahuGetAccounts).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: 'personal-user-token' })
    );
  });

  it('rejects a session user whose email is not the configured personal-app user', async () => {
    mocks.prisma.akahuConnection.findUnique.mockResolvedValue(null);
    mocks.prisma.user.findUnique.mockResolvedValue({ id: 'user_1', email: 'someone-else@example.com' });
    process.env.NODE_ENV = 'production';
    process.env.AKAHU_PERSONAL_USER_ACCESS_TOKEN = 'personal-user-token';
    process.env.AKAHU_PERSONAL_USER_EMAIL = 'tom@example.com';

    const res = await request(createApp())
      .post('/api/v1/akahu/sync')
      .set('Authorization', 'Bearer test-token-1')
      .send({})
      .expect(401);

    expect(res.body).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'Akahu not linked for this user' }
    });
    // The personal token is scoped to one configured user: a different
    // session user must not get an auto-linked Akahu connection.
    expect(mocks.prisma.akahuConnection.upsert).not.toHaveBeenCalled();
    expect(mocks.akahuGetAccounts).not.toHaveBeenCalled();
  });

  it('never falls back to the dev user token outside development', async () => {
    mocks.prisma.akahuConnection.findUnique.mockResolvedValue(null);
    process.env.NODE_ENV = 'production';
    process.env.AKAHU_DEV_USER_ACCESS_TOKEN = 'dev-only-token';

    const res = await request(createApp())
      .post('/api/v1/akahu/sync')
      .set('Authorization', 'Bearer test-token-1')
      .send({})
      .expect(401);

    expect(res.body).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'Akahu not linked for this user' }
    });
    expect(mocks.prisma.akahuConnection.upsert).not.toHaveBeenCalled();
    expect(mocks.akahuGetAccounts).not.toHaveBeenCalled();
  });

  it('force-refreshes Akahu and rebuilds pending transactions', async () => {
    const res = await request(createApp())
      .post('/api/v1/akahu/sync')
      .set('Authorization', 'Bearer test-token-1')
      .send({ force: true })
      .expect(200);

    expect(mocks.akahuRefreshAllAccounts).toHaveBeenCalledWith({
      accessToken: 'user_token',
      budget: expect.anything(),
      signal: expect.anything()
    });
    expect(mocks.paginateAkahuTransactions).toHaveBeenCalledWith({
      accessToken: 'user_token',
      startMs: new Date('2026-02-11T00:00:00.000Z').getTime(),
      endMs: new Date('2026-05-12T00:00:00.000Z').getTime(),
      budget: expect.anything(),
      pageCap: 5,
      signal: expect.anything()
    });
    expect(mocks.akahuGetPendingTransactions).toHaveBeenCalledWith({
      accessToken: 'user_token',
      budget: expect.anything(),
      signal: expect.anything()
    });
    expect(mocks.prisma.transaction.deleteMany).toHaveBeenCalledWith({
      where: {
        userId: 'user_1',
        provider: 'akahu',
        providerTransactionId: { startsWith: 'akahu-pending:' }
      }
    });

    const createdRows = mocks.prisma.transaction.create.mock.calls.map(([arg]) => arg.data);
    expect(createdRows).toHaveLength(2);
    expect(createdRows[0]).toMatchObject({
      providerTransactionId: 'akahu:trans_1',
      merchant: 'Settled Merchant',
      amountCents: 2000,
      direction: 'debit'
    });
    expect(createdRows[1]).toMatchObject({
      merchant: null,
      description: 'PENDING PURCHASE',
      amountCents: 1234,
      direction: 'debit'
    });
    expect(createdRows[1].providerTransactionId).toMatch(/^akahu-pending:/);
    expect(mocks.prisma.akahuConnection.update).toHaveBeenCalledWith({
      where: { userId: 'user_1' },
      data: { lastSyncedAt: expect.any(Date) }
    });
    expect(res.body).toMatchObject({
      ok: true,
      accounts: 1,
      created: 1,
      updated: 0,
      pendingCreated: 1,
      refresh: { requested: true, rateLimited: false, message: null }
    });
  });

  it('uses last sync overlap without refreshing during incremental sync', async () => {
    await request(createApp())
      .post('/api/v1/akahu/sync')
      .set('Authorization', 'Bearer test-token-1')
      .send({})
      .expect(200);

    expect(mocks.akahuRefreshAllAccounts).not.toHaveBeenCalled();
    expect(mocks.paginateAkahuTransactions).toHaveBeenCalledWith({
      accessToken: 'user_token',
      startMs: new Date('2026-05-03T00:00:00.000Z').getTime(),
      endMs: new Date('2026-05-12T00:00:00.000Z').getTime(),
      budget: expect.anything(),
      pageCap: 5,
      signal: expect.anything()
    });
  });

  it('maps exhausted Akahu transport failures to the typed 502 contract', async () => {
    mocks.akahuGetAccounts.mockRejectedValueOnce(
      new mocks.MockAkahuNetworkError('Akahu request failed')
    );

    const res = await request(createApp())
      .post('/api/v1/akahu/sync')
      .set('Authorization', 'Bearer test-token-1')
      .send({})
      .expect(502);

    expect(res.body).toEqual({
      error: { code: 'AKAHU_NETWORK', message: 'Akahu request failed' }
    });
  });

  it('persists latest account balances and creates chart snapshots', async () => {
    mocks.akahuGetAccounts.mockResolvedValue([
      {
        _id: 'acc_1',
        name: 'Everyday account',
        balance: {
          current: 123.45,
          available: 120,
          currency: 'NZD',
          overdrawn: false
        }
      }
    ]);

    const res = await request(createApp())
      .post('/api/v1/akahu/sync')
      .set('Authorization', 'Bearer test-token-1')
      .send({})
      .expect(200);

    expect(mocks.prisma.linkedCard.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          displayName: 'Everyday account',
          currentBalanceCents: 12345,
          availableBalanceCents: 12000,
          balanceCurrency: 'NZD',
          balanceOverdrawn: false,
          balanceUpdatedAt: new Date('2026-05-12T00:00:00.000Z')
        }),
        create: expect.objectContaining({
          currentBalanceCents: 12345,
          availableBalanceCents: 12000,
          balanceCurrency: 'NZD',
          balanceOverdrawn: false,
          balanceUpdatedAt: new Date('2026-05-12T00:00:00.000Z')
        })
      })
    );
    expect(mocks.prisma.accountBalanceSnapshot.create).toHaveBeenCalledWith({
      data: {
        userId: 'user_1',
        cardId: 'card_1',
        currentBalanceCents: 12345,
        availableBalanceCents: 12000,
        currency: 'NZD',
        overdrawn: false,
        capturedAt: new Date('2026-05-12T00:00:00.000Z')
      }
    });
    expect(res.body).toMatchObject({
      ok: true,
      balanceSnapshotsCreated: 1
    });
  });

  it('returns balance history and total balance series', async () => {
    mocks.prisma.linkedCard.findMany.mockResolvedValue([
      {
        id: 'card_1',
        displayName: 'Everyday account',
        provider: 'akahu',
        providerCardId: 'acc_1',
        currentBalanceCents: 12345,
        availableBalanceCents: 12000,
        balanceCurrency: 'NZD',
        balanceOverdrawn: false,
        balanceUpdatedAt: new Date('2026-05-12T00:00:00.000Z')
      }
    ]);
    mocks.prisma.accountBalanceSnapshot.findMany.mockResolvedValue([
      {
        cardId: 'card_1',
        capturedAt: new Date('2026-05-11T00:00:00.000Z'),
        currentBalanceCents: 10000,
        availableBalanceCents: 9500,
        currency: 'NZD',
        overdrawn: false
      },
      {
        cardId: 'card_1',
        capturedAt: new Date('2026-05-12T00:00:00.000Z'),
        currentBalanceCents: 12345,
        availableBalanceCents: 12000,
        currency: 'NZD',
        overdrawn: false
      }
    ]);

    const res = await request(createApp())
      .get('/api/v1/cards/balance-history')
      .set('Authorization', 'Bearer test-token-1')
      .query({
        from: '2026-05-01T00:00:00.000Z',
        to: '2026-05-12T00:00:00.000Z'
      })
      .expect(200);

    expect(mocks.prisma.accountBalanceSnapshot.findMany).toHaveBeenCalledWith({
      where: {
        userId: 'user_1',
        capturedAt: {
          gte: new Date('2026-05-01T00:00:00.000Z'),
          lte: new Date('2026-05-12T00:00:00.000Z')
        }
      },
      orderBy: { capturedAt: 'asc' },
      select: {
        cardId: true,
        capturedAt: true,
        currentBalanceCents: true,
        availableBalanceCents: true,
        currency: true,
        overdrawn: true
      }
    });
    expect(res.body.accounts).toHaveLength(1);
    expect(res.body.series.card_1).toHaveLength(2);
    expect(res.body.totalSeries).toEqual([
      { capturedAt: '2026-05-11T00:00:00.000Z', currentBalanceCents: 10000 },
      { capturedAt: '2026-05-12T00:00:00.000Z', currentBalanceCents: 12345 }
    ]);
  });

  it('marks Akahu pending rows when listing transactions', async () => {
    mocks.prisma.transaction.findMany.mockResolvedValue([
      {
        id: 'txn_1',
        occurredAt: new Date('2026-05-12T00:00:00.000Z'),
        merchant: null,
        description: 'PENDING PURCHASE',
        amountCents: 1234,
        direction: 'debit',
        category: 'shopping',
        categorySource: 'model',
        categoryConfidence: 0.8,
        providerTransactionId: 'akahu-pending:abc123'
      }
    ]);

    const res = await request(createApp())
      .get('/api/v1/transactions')
      .set('Authorization', 'Bearer test-token-1')
      .expect(200);

    expect(res.body.transactions[0]).toMatchObject({
      id: 'txn_1',
      pending: true
    });
  });

  it('reports the accounts that need a reconnect and does not report a clean complete sync', async () => {
    // Akahu keeps a connection whose status is not ACTIVE alive with its
    // last known snapshot: the sync fetches no new rows and still succeeds.
    // The response has to say so instead of looking like a clean "Sync
    // complete" (task c92b31a0, AC1 + AC3).
    mocks.akahuGetAccounts.mockResolvedValue([
      { _id: 'acc_1', name: 'Credit card', status: 'ACTIVE' },
      { _id: 'acc_2', name: 'Airpoints Visa Platinum', status: 'INACTIVE' }
    ]);

    const res = await request(createApp())
      .post('/api/v1/akahu/sync')
      .set('Authorization', 'Bearer test-token-1')
      .send({})
      .expect(200);

    expect(res.body.accountsNeedingReauth).toEqual([
      { id: 'acc_2', name: 'Airpoints Visa Platinum', status: 'INACTIVE' }
    ]);
    expect(res.body.reauthRequired).toBe(true);
    // Not a clean sync: the caller must not be told "Sync complete".
    expect(res.body.complete).toBe(false);
    // The checkpoint must not advance, so the same window is re-requested
    // after the user reconnects instead of skipping the outage.
    expect(res.body.checkpointAdvanced).toBe(false);
    expect(mocks.prisma.akahuConnection.update).not.toHaveBeenCalled();
  });

  it('reports a clean complete sync when every account is ACTIVE', async () => {
    mocks.akahuGetAccounts.mockResolvedValue([{ _id: 'acc_1', name: 'Credit card', status: 'ACTIVE' }]);

    const res = await request(createApp())
      .post('/api/v1/akahu/sync')
      .set('Authorization', 'Bearer test-token-1')
      .send({})
      .expect(200);

    expect(res.body.accountsNeedingReauth).toEqual([]);
    expect(res.body.reauthRequired).toBe(false);
    expect(res.body.complete).toBe(true);
    expect(res.body.checkpointAdvanced).toBe(true);
  });
});
