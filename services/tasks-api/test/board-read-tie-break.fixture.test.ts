import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { compareTaskIds } from '../src/routes/tasks/_ordering.ts';
import {
  TIE_BREAK_FIXTURE,
  TIE_BREAK_FIXTURE_IDS_IN_CURSOR_ORDER,
  fixtureFindMany
} from './helpers/boardReadFixture.ts';

/**
 * The board's `id` tie-break (task e1fb80f5, M3 — design rule R5).
 *
 * The board ordering is `(createdAt desc, id desc)`, so the keyset's second
 * clause — "same `createdAt`, `id` before the cursor's" — IS the tie-break.
 * The shared board fixture gives every row a DISTINCT `createdAt`, so its
 * keyset collapses to `createdAt < cursor.createdAt` and the tie-break is
 * never exercised: the fixture could not express the case where the
 * in-memory order and the cursor order can disagree.
 *
 * This fixture does express it: two rows share a `createdAt` (and their
 * priority), so the `id` decides both the cursor's next page and the
 * in-memory sort. The two must reach the SAME answer.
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

type FindManyArgs = {
  where?: {
    AND?: Array<{
      OR?: Array<{
        createdAt?: { lt?: Date };
        id?: { lt?: string };
      }>;
    }>;
  };
};

/**
 * The mock the shared fixture used before M3: it honoured the `createdAt`
 * half of the keyset and ignored the `id` half. Kept here as the BITE — it
 * cannot express the tie-break, so a row that shares the cursor's
 * `createdAt` is dropped instead of being read by the next page.
 */
function naiveFindMany(rows = TIE_BREAK_FIXTURE) {
  return async (args: FindManyArgs) => {
    const cursorClause = args.where?.AND?.[1];
    const before = cursorClause?.OR?.[0]?.createdAt?.lt;
    if (!before) return rows;
    const beforeMs = before.getTime();
    return rows.filter((r) => r.createdAt.getTime() < beforeMs);
  };
}

async function readAllPages(findMany: (args: FindManyArgs) => Promise<unknown[]>) {
  prismaMock.task.findMany.mockImplementation(findMany as never);

  const app = createApp();
  const seen: string[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < 10; page += 1) {
    const query: Record<string, string | number> = { sort: 'priority', limit: 2 };
    if (cursor) query.cursor = cursor;
    const response = await request(app).get('/api/v1/tasks').set(AUTH).query(query);
    expect(response.status).toBe(200);
    seen.push(...response.body.data.map((t: { id: string }) => t.id));
    if (!response.body.page.hasNextPage) break;
    cursor = response.body.page.nextCursor as string;
  }

  return seen;
}

describe('board read id tie-break (e1fb80f5, M3 — R5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$queryRaw.mockImplementation(async (query) =>
      query.values.filter((value) => typeof value === 'string')
        .map((taskId) => ({ taskId, blocksQa: false }))
    );
    prismaMock.taskListRevision.findUnique.mockResolvedValue({ key: 'summary', revision: 3n });
  });

  it('a paged read returns the exact distinct set when two rows share a createdAt', async () => {
    const seen = await readAllPages(fixtureFindMany(TIE_BREAK_FIXTURE));

    // The EXACT set, in the cursor's ordering — never a live count.
    expect(seen).toEqual(TIE_BREAK_FIXTURE_IDS_IN_CURSOR_ORDER);
    expect(new Set(seen).size).toBe(TIE_BREAK_FIXTURE.length);
  });

  it('the tie-break row is lost under the pre-M3 keyset — the case the old fixture could not express', async () => {
    const seenUnderNaiveKeyset = await readAllPages(naiveFindMany());

    // The pre-M3 mock dropped the row that shares the cursor's `createdAt`:
    // its keyset honoured `createdAt` alone, so the next page never saw it.
    expect(seenUnderNaiveKeyset).not.toContain('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    expect(seenUnderNaiveKeyset).toHaveLength(TIE_BREAK_FIXTURE.length - 1);

    // The route's keyset (with the `id` tie-break) loses nothing.
    const seen = await readAllPages(fixtureFindMany(TIE_BREAK_FIXTURE));
    expect(seen).toContain('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  });

  it('the in-memory sort and the cursor order agree on the tie', async () => {
    prismaMock.task.findMany.mockImplementation(fixtureFindMany(TIE_BREAK_FIXTURE) as never);

    const app = createApp();
    // A complete read (one page, no continuation) — the only case where the
    // in-memory sort runs (R2). The tied rows share a priority AND a
    // `createdAt`, so the `id` tie-break decides their order here too.
    const response = await request(app)
      .get('/api/v1/tasks')
      .set(AUTH)
      .query({ sort: 'priority', limit: 10 });

    expect(response.status).toBe(200);
    expect(response.body.page.hasNextPage).toBe(false);
    expect(response.body.data.map((t: { id: string }) => t.id)).toEqual(
      TIE_BREAK_FIXTURE_IDS_IN_CURSOR_ORDER
    );
  });

  it('the comparator is total and is the DB ordering, not locale collation', () => {
    const upper = 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC';
    const lower = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    // Total: two DIFFERENT ids never compare equal — and the comparator is
    // antisymmetric.
    expect(compareTaskIds(upper, lower)).not.toBe(0);
    expect(compareTaskIds(upper, lower)).toBe(-compareTaskIds(lower, upper));
    expect(compareTaskIds(lower, lower)).toBe(0);

    // The DB orders a `uuid` by its BYTES, and the board read is DESCENDING,
    // so the smaller byte value sorts LATER: 'CCCC…' (0x43) after 'cccc…'
    // (0x63). This comparator is that relation.
    expect(compareTaskIds(upper, lower)).toBeGreaterThan(0);
    expect(compareTaskIds('ffffffff-ffff-4fff-8fff-ffffffffffff', '00000000-0000-4000-8000-000000000000')).toBeLessThan(0);
    expect(compareTaskIds('00000000-0000-4000-8000-000000000000', 'ffffffff-ffff-4fff-8fff-ffffffffffff')).toBeGreaterThan(0);

    // The comparator that was replaced is a DIFFERENT relation: ICU
    // collation is ASCENDING by contract, so a descending read built on it
    // would negate its verdict — and the negation disagrees with the DB
    // about which row comes first. (For the canonical lowercase hex the DB
    // actually returns, the two agree — which is why the defect was latent
    // rather than live.)
    const icuDescending = -upper.localeCompare(lower);
    expect(icuDescending).not.toBe(0);
    expect(Math.sign(icuDescending)).not.toBe(Math.sign(compareTaskIds(upper, lower)));
  });
});
