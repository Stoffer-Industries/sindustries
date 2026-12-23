import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const AUTH = { Authorization: 'Bearer integration-test-token-long-enough' };

/**
 * Pagination cursor / sort semantics — the CORRECTED behaviour.
 *
 * Issue (audit 2026-W26, finding "GET /tasks pages by cursor then sorts in memory"):
 * - findMany always uses orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
 * - The page was then re-sorted in JavaScript by the requested `?sort=` field
 *   while nextCursor stayed anchored to (createdAt, id) taken from that
 *   re-sorted slice, so rows moved across the page boundary: rows the sort
 *   moved ahead of the cursor were re-read (duplicates) and rows it moved
 *   behind the cursor were never emitted (silent loss).
 *
 * The fix (task e1fb80f5, D1 = (b)):
 * - A read that PAGINATES emits the page in exactly the cursor's own
 *   ordering `(createdAt desc, id desc)`, and nextCursor is encoded from the
 *   last EMITTED row of that page.
 * - A read that returns the complete set in ONE page is still re-sorted in
 *   JavaScript by the requested `?sort=` field (the board's single unpaginated
 *   read keeps its priority order).
 */

const prismaMock = {
  task: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn()
  },
  // The durable list revision row the list route reads before every
  // collection query (task f597a4a3, AC3).
  taskListRevision: { findUnique: vi.fn() },
  $queryRaw: vi.fn()
};

vi.mock('../src/lib/prisma.ts', () => ({
  prisma: prismaMock
}));

const { createApp } = await import('../src/app.ts');

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    title: 'Task',
    description: null,
    status: 'open',
    statusChangedAt: new Date('2026-03-01T00:00:00.000Z'),
    priority: 'medium',
    dueAt: null,
    completedAt: null,
    assignee: null,
    archivedAt: null,
    blocked: false,
    createdAt: new Date('2026-03-01T00:00:00.000Z'),
    updatedAt: new Date('2026-03-01T00:00:00.000Z'),
    tags: [],
    ...overrides
  };
}

describe('pagination cursor / sort semantics (audit 2026-W26 0-B)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$queryRaw.mockImplementation(async (query) =>
      query.values.filter((value) => typeof value === 'string')
        .map((taskId) => ({ taskId, blocksQa: false }))
    );
    prismaMock.taskListRevision.findUnique.mockResolvedValue({ key: 'summary', revision: 3n });
  });

  it('findMany always orders by createdAt desc, regardless of ?sort=priority', async () => {
    prismaMock.task.findMany.mockResolvedValue([
      task({ id: 'aaaaaaaa-1111-1111-1111-111111111111', priority: 'urgent' }),
      task({ id: 'bbbbbbbb-1111-1111-1111-111111111111', priority: 'low' })
    ]);

    const app = createApp();
    await request(app).get('/api/v1/tasks').set(AUTH).query({ sort: 'priority' });

    expect(prismaMock.task.findMany).toHaveBeenCalledTimes(1);
    // BUG (to be fixed in Milestone 1-C): orderBy ignores `sort` param.
    expect(prismaMock.task.findMany.mock.calls[0][0].orderBy).toEqual([
      { createdAt: 'desc' },
      { id: 'desc' }
    ]);
  });

  it('findMany always orders by createdAt desc, regardless of ?sort=dueAt', async () => {
    prismaMock.task.findMany.mockResolvedValue([]);

    const app = createApp();
    await request(app).get('/api/v1/tasks').set(AUTH).query({ sort: 'dueAt' });

    expect(prismaMock.task.findMany.mock.calls[0][0].orderBy).toEqual([
      { createdAt: 'desc' },
      { id: 'desc' }
    ]);
  });

  it('a single-page read is re-sorted in JS by priority, even though DB returned createdAt order', async () => {
    // DB returned them in createdAt order (a is newer than b)
    // But sort=priority re-sorts in JS so urgent (a) comes before low (b)
    prismaMock.task.findMany.mockResolvedValue([
      task({
        id: 'aaaaaaaa-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-02T00:00:00.000Z'),
        priority: 'urgent'
      }),
      task({
        id: 'bbbbbbbb-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
        priority: 'low'
      })
    ]);

    const app = createApp();
    const response = await request(app).get('/api/v1/tasks').set(AUTH).query({ sort: 'priority' });

    expect(response.status).toBe(200);
    // The data array is the result of JS sort (urgent first), not the DB order.
    // (DB returned [urgent, low] in createdAt order anyway in this case, so
    // this assertion is brittle; the next test asserts the JS sort more
    // explicitly by reversing the DB order.)
    expect(response.body.data.map((t: { id: string }) => t.id)).toEqual([
      'aaaaaaaa-1111-1111-1111-111111111111',
      'bbbbbbbb-1111-1111-1111-111111111111'
    ]);
  });

  it('a single-page read puts the urgent task first even when the DB returned it last', async () => {
    // DB returned LOW first (newer createdAt) then URGENT (older createdAt)
    prismaMock.task.findMany.mockResolvedValue([
      task({
        id: 'aaaaaaaa-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-02T00:00:00.000Z'),
        priority: 'low'
      }),
      task({
        id: 'bbbbbbbb-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
        priority: 'urgent'
      })
    ]);

    const app = createApp();
    const response = await request(app).get('/api/v1/tasks').set(AUTH).query({ sort: 'priority' });

    expect(response.status).toBe(200);
    // JS sort flips them so urgent (b) is first.
    expect(response.body.data.map((t: { id: string }) => t.id)).toEqual([
      'bbbbbbbb-1111-1111-1111-111111111111',
      'aaaaaaaa-1111-1111-1111-111111111111'
    ]);
  });

  it('nextCursor encodes the createdAt of the last task in the CURSOR-ordered slice', async () => {
    prismaMock.task.findMany.mockResolvedValue([
      task({
        id: 'aaaaaaaa-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
        priority: 'low'
      }),
      task({
        id: 'bbbbbbbb-1111-1111-1111-111111111111',
        createdAt: new Date('2026-02-01T00:00:00.000Z'),
        priority: 'urgent'
      })
    ]);

    const app = createApp();
    const response = await request(app)
      .get('/api/v1/tasks')
      .set(AUTH)
      .query({ sort: 'priority', limit: 1 });

    expect(response.status).toBe(200);
    expect(response.body.page.hasNextPage).toBe(true);
    const cursor = response.body.page.nextCursor as string;
    expect(cursor).toBeTruthy();

    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    // The page is emitted in the cursor's own ordering, so it holds the first
    // row the database returned (`a`, createdAt 2026-03-01) — NOT the row the
    // priority sort would have put first (`b`). The cursor encodes that
    // emitted row, so the next page resumes at (2026-03-01, a) and every row
    // is reached exactly once.
    expect(response.body.data.map((t: { id: string }) => t.id)).toEqual([
      'aaaaaaaa-1111-1111-1111-111111111111'
    ]);
    expect(decoded).toContain('2026-03-01');
    expect(decoded).toContain('aaaaaaaa-1111-1111-1111-111111111111');
  });

  it('a paginated read is NOT re-sorted by ?sort=priority — the page stays in the cursor ordering', async () => {
    // The DB returned LOW first (newer createdAt) then URGENT (older).
    // A priority sort would put URGENT first; a paginated read must not.
    prismaMock.task.findMany.mockResolvedValue([
      task({
        id: 'aaaaaaaa-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-02T00:00:00.000Z'),
        priority: 'low'
      }),
      task({
        id: 'bbbbbbbb-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
        priority: 'urgent'
      })
    ]);

    const app = createApp();
    const response = await request(app)
      .get('/api/v1/tasks')
      .set(AUTH)
      .query({ sort: 'priority', limit: 1 });

    expect(response.status).toBe(200);
    expect(response.body.page.hasNextPage).toBe(true);
    expect(response.body.data.map((t: { id: string }) => t.id)).toEqual([
      'aaaaaaaa-1111-1111-1111-111111111111'
    ]);
  });

  it('a paged read returns every row exactly once — no duplicates, no silent loss', async () => {
    // Three rows whose priority order disagrees with their createdAt order —
    // the exact shape that loses a task when the page is re-sorted while the
    // cursor stays anchored to (createdAt, id).
    const rows: Array<{ id: string; createdAt: Date; priority: string }> = [
      task({
        id: 'aaaaaaaa-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-03T00:00:00.000Z'),
        priority: 'low'
      }),
      task({
        id: 'bbbbbbbb-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-02T00:00:00.000Z'),
        priority: 'urgent'
      }),
      task({
        id: 'cccccccc-1111-1111-1111-111111111111',
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
        priority: 'medium'
      })
    ];

    // The mock honours the cursor keyset the route sends, the way the
    // database does.
    prismaMock.task.findMany.mockImplementation(async (args: {
      where?: { AND?: Array<{ OR?: Array<{ createdAt?: { lt?: Date } }> }> };
    }) => {
      const cursorClause = args.where?.AND?.[1];
      const before = cursorClause?.OR?.[0]?.createdAt?.lt;
      if (!before) return rows;
      return rows.filter((row) => row.createdAt.getTime() < before.getTime());
    });

    const app = createApp();
    const seen: string[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 5; page += 1) {
      const query: Record<string, string | number> = { sort: 'priority', limit: 2 };
      if (cursor) query.cursor = cursor;
      const response = await request(app).get('/api/v1/tasks').set(AUTH).query(query);
      expect(response.status).toBe(200);
      seen.push(...response.body.data.map((t: { id: string }) => t.id));
      if (!response.body.page.hasNextPage) break;
      cursor = response.body.page.nextCursor as string;
    }

    // The exact distinct set, in the cursor's ordering — never a live count.
    expect(seen).toEqual([
      'aaaaaaaa-1111-1111-1111-111111111111',
      'bbbbbbbb-1111-1111-1111-111111111111',
      'cccccccc-1111-1111-1111-111111111111'
    ]);
    expect(new Set(seen).size).toBe(rows.length);
  });
});