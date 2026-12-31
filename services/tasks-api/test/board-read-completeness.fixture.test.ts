import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BOARD_FIXTURE,
  BOARD_FIXTURE_IDS_IN_CURSOR_ORDER,
  fixtureFindMany
} from './helpers/boardReadFixture.ts';

/**
 * Board-read completeness fixture (task e1fb80f5, M6 — AC2's evidence).
 *
 * A small board whose PRIORITY order disagrees with its CREATED_AT order is
 * read across pages. The read must return the EXACT distinct set: every row
 * exactly once. Before the fix the page was re-sorted in memory while the
 * cursor stayed anchored to `(createdAt, id)`, so a row was emitted twice and
 * another was never emitted at all.
 *
 * The same fixture board is used by the gate-narrowing path test (M7) so the
 * two paths are proved against one dataset.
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

describe('board read completeness fixture (e1fb80f5, M6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$queryRaw.mockImplementation(async (query) =>
      query.values.filter((value) => typeof value === 'string')
        .map((taskId) => ({ taskId, blocksQa: false }))
    );
    prismaMock.taskListRevision.findUnique.mockResolvedValue({ key: 'summary', revision: 3n });
  });

  it('returns the exact distinct set across a paged read — no duplicates, no silent loss', async () => {
    prismaMock.task.findMany.mockImplementation(fixtureFindMany());

    const app = createApp();
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;

    for (; pages < 10; pages += 1) {
      const query: Record<string, string | number> = { sort: 'priority', limit: 2 };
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

  it('every page of one paginated read is in the cursor ordering, including the last short page', async () => {
    prismaMock.task.findMany.mockImplementation(fixtureFindMany());

    const app = createApp();
    const pages: string[][] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 10; page += 1) {
      const query: Record<string, string | number> = { sort: 'priority', limit: 2 };
      if (cursor) query.cursor = cursor;
      const response = await request(app).get('/api/v1/tasks').set(AUTH).query(query);
      expect(response.status).toBe(200);
      pages.push(response.body.data.map((t: { id: string }) => t.id));
      if (!response.body.page.hasNextPage) break;
      cursor = response.body.page.nextCursor as string;
    }

    // Three pages of two: the pages are consecutive slices of the fixture in
    // the cursor's ordering, so the read carries ONE ordering end to end.
    expect(pages).toEqual([
      ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'],
      ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'],
      ['55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666']
    ]);
  });
});
