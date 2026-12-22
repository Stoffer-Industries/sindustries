import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BOARD_FIXTURE,
  BOARD_FIXTURE_IDS_IN_CURSOR_ORDER,
  fixtureFindMany,
  gateFixtureRows
} from './helpers/boardReadFixture.ts';

/**
 * Gate-narrowing completeness guard (task e1fb80f5, M2's evidence + M7).
 *
 * The SAME committed board the plain-path test reads, read through
 * `?workflowGateOwner=Ash`. The narrowing path used to re-sort each batch by
 * priority and take its cursor from the last EMITTED row, so the survivors
 * that did not fit the page moved across the page boundary: some were
 * re-read, some were never read again. The cursor basis is now ONE rule —
 * the last DECIDED row (R3) — and the survivors are taken in the cursor's
 * own ordering (R1), so a paginated narrowing read returns every row
 * exactly once.
 *
 * Never assert a live count against this fixture — assert the exact
 * distinct set.
 */

const AUTH = { Authorization: 'Bearer integration-test-token-long-enough' };

const prismaMock = {
  task: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn()
  },
  taskListRevision: { findUnique: vi.fn() },
  $queryRaw: vi.fn()
};

vi.mock('../src/lib/prisma.ts', () => ({
  prisma: prismaMock
}));

const { createApp } = await import('../src/app.ts');

/**
 * A `findMany` mock that honours the cursor keyset and `take`, the way the
 * database does — the narrowing path scans in batches of `limit + 1`, so a
 * mock that ignores `take` would hand the route one oversized batch and
 * never exercise the batch bound.
 *
 * IT MODELS THE FIRST DISJUNCT OF THE KEYSET ONLY (`createdAt < cursor`),
 * not the second (`createdAt = cursor.createdAt AND id < cursor.id`). The
 * gate-narrowing fixture's rows all carry a DISTINCT `createdAt`, so the
 * second disjunct is never reached on this path; the `id` tie-break is
 * proved by the tie-break fixture and, against a real database, by
 * `board-read-ordering.integration.test.ts`.
 */
function gateFindMany(rows: Array<Record<string, unknown>>) {
  return async (args: {
    where?: { AND?: Array<{ OR?: Array<{ createdAt?: { lt?: Date } }> }> };
    take?: number;
  }) => {
    const before = args.where?.AND?.[1]?.OR?.[0]?.createdAt?.lt;
    let out = rows;
    if (before) {
      const beforeMs = before.getTime();
      out = out.filter((row) => (row.createdAt as Date).getTime() < beforeMs);
    }
    return out.slice(0, args.take ?? out.length);
  };
}

describe('gate-narrowing read completeness (e1fb80f5, M2 / M7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$queryRaw.mockImplementation(async (query) =>
      query.values.filter((value) => typeof value === 'string')
        .map((taskId) => ({ taskId, blocksQa: false }))
    );
    prismaMock.taskListRevision.findUnique.mockResolvedValue({ key: 'summary', revision: 3n });
  });

  it('returns the exact distinct set across a paged narrowing read — no duplicates, no silent loss', async () => {
    prismaMock.task.findMany.mockImplementation(fixtureFindMany(gateFixtureRows() as never));

    const app = createApp();
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;

    for (; pages < 10; pages += 1) {
      const query: Record<string, string | number> = {
        workflowGateOwner: 'Ash',
        limit: 2
      };
      if (cursor) query.cursor = cursor;
      const response = await request(app).get('/api/v1/tasks').set(AUTH).query(query);
      expect(response.status).toBe(200);
      seen.push(...response.body.data.map((t: { id: string }) => t.id));
      if (!response.body.page.hasNextPage) break;
      cursor = response.body.page.nextCursor as string;
    }

    // The read terminated rather than looping.
    expect(pages).toBeLessThan(10);

    // The EXACT set, in the cursor's ordering — never a live count.
    expect(seen).toEqual(BOARD_FIXTURE_IDS_IN_CURSOR_ORDER);

    // rows == distinct: no row was emitted twice, and none was dropped.
    expect(seen.length).toBe(BOARD_FIXTURE.length);
    expect(new Set(seen).size).toBe(BOARD_FIXTURE.length);
  });

  it('the batch bound keeps hasNextPage true and an advancing cursor — a short page is not exhaustion', async () => {
    // 24 rows; only the OLDEST survives the narrowing filter, so each
    // batch of `limit + 1` rows yields no survivor and the scan reaches
    // MAX_FILTER_BATCHES with a SHORT page (0 rows of a limit of 1). The
    // response must still carry `hasNextPage: true` and a cursor that
    // advances — `hasNextPage: false` on a short page rebuilds the
    // clean-but-incomplete trap in a new place.
    const rows = Array.from({ length: 24 }, (_, index) => ({
      id: `99999999-9999-4999-8999-${String(index).padStart(12, '0')}`,
      title: `Narrowing row ${index}`,
      description: null,
      status: index === 23 ? 'doing' : 'open',
      statusChangedAt: new Date('2026-03-01T00:00:00.000Z'),
      priority: 'medium',
      dueAt: null,
      completedAt: null,
      assignee: null,
      archivedAt: null,
      blocked: false,
      taskType: 'code',
      specChecksum: null,
      tags: [],
      comments: [],
      approvals: [],
      attentionOwners: [],
      dependencies: [],
      dependedOnBy: [],
      analyticsEvents: [],
      workflowHandoffRoleId: null,
      workflowHandoffGate: null,
      workflowHandoffReason: null,
      // Newest first, so the surviving row is the oldest.
      createdAt: new Date(Date.UTC(2026, 2, 24 - index)),
      updatedAt: new Date(Date.UTC(2026, 2, 24 - index))
    }));

    prismaMock.task.findMany.mockImplementation(gateFindMany(rows as never));

    const app = createApp();
    const response = await request(app)
      .get('/api/v1/tasks')
      .set(AUTH)
      .query({ workflowGateOwner: 'Ash', limit: 1 });

    expect(response.status).toBe(200);
    // A short page at the scan bound is NOT exhaustion.
    expect(response.body.page.hasNextPage).toBe(true);
    expect(response.body.page.nextCursor).toBeTruthy();
  });
});
