/**
 * A committed board fixture whose PRIORITY order disagrees with its
 * CREATED_AT order — the exact shape that duplicates one row and silently
 * loses another when the list route re-sorts a page in memory while the
 * cursor stays anchored to `(createdAt, id)` (task e1fb80f5, M6).
 *
 * The fixture is shared, not duplicated: the plain-path completeness test
 * reads it today, and the gate-narrowing path test (M7) reads the SAME board,
 * so both paths are proved against one dataset rather than two look-alikes.
 *
 * Never assert a live count against this fixture — assert the exact distinct
 * set.
 */

import { compareTaskIds } from '../../src/routes/tasks/_ordering.ts';

export type BoardFixtureRow = {
  id: string;
  title: string;
  description: null;
  status: 'open';
  statusChangedAt: Date;
  priority: 'urgent' | 'high' | 'medium' | 'low';
  dueAt: null;
  completedAt: null;
  assignee: null;
  archivedAt: null;
  blocked: boolean;
  createdAt: Date;
  updatedAt: Date;
  tags: string[];
};

function row(
  id: string,
  createdAt: string,
  priority: BoardFixtureRow['priority']
): BoardFixtureRow {
  const created = new Date(createdAt);
  return {
    id,
    title: `Fixture task ${id.slice(0, 8)}`,
    description: null,
    status: 'open',
    statusChangedAt: created,
    priority,
    dueAt: null,
    completedAt: null,
    assignee: null,
    archivedAt: null,
    blocked: false,
    createdAt: created,
    updatedAt: created,
    tags: []
  };
}

/**
 * Six rows, newest first by `createdAt`:
 *
 *   03-06 low | 03-05 urgent | 03-04 high | 03-03 medium | 03-02 urgent | 03-01 low
 *
 * The priority order (urgent, urgent, high, medium, low, low) therefore
 * disagrees with the `createdAt` order, and the rows a re-sorted page pushes
 * across the page boundary are exactly the ones that were duplicated and lost
 * in production. Every row has a DISTINCT `createdAt`, so the `(createdAt, id)`
 * keyset reduces to `createdAt < cursor.createdAt` for this fixture.
 */
export const BOARD_FIXTURE: BoardFixtureRow[] = [
  row('11111111-1111-4111-8111-111111111111', '2026-03-06T00:00:00.000Z', 'low'),
  row('22222222-2222-4222-8222-222222222222', '2026-03-05T00:00:00.000Z', 'urgent'),
  row('33333333-3333-4333-8333-333333333333', '2026-03-04T00:00:00.000Z', 'high'),
  row('44444444-4444-4444-8444-444444444444', '2026-03-03T00:00:00.000Z', 'medium'),
  row('55555555-5555-4555-8555-555555555555', '2026-03-02T00:00:00.000Z', 'urgent'),
  row('66666666-6666-4666-8666-666666666666', '2026-03-01T00:00:00.000Z', 'low')
];

/** The exact set of ids the fixture holds, in the cursor's (`createdAt desc`) order. */
export const BOARD_FIXTURE_IDS_IN_CURSOR_ORDER = BOARD_FIXTURE.map((r) => r.id);

/**
 * A board whose rows SHARE a `createdAt` — the case the `(createdAt, id)`
 * keyset's `id` tie-break exists for, and the case the shared board above
 * cannot express (every row there has a DISTINCT `createdAt`, so its keyset
 * collapses to `createdAt < cursor.createdAt`).
 *
 * Rows, in the board's ordering `(createdAt desc, id desc)`:
 *
 *   03-06 44444444…  high
 *   03-05 cccccccc…  high   <- shares its `createdAt` with the next row
 *   03-05 bbbbbbbb…  high   <- the `id` tie-break decides this one
 *   03-04 11111111…  low
 *
 * The tied pair also shares its PRIORITY, so the in-memory sort reaches the
 * same tie-break and must reach the same answer as the cursor.
 */
export const TIE_BREAK_FIXTURE: BoardFixtureRow[] = [
  row('44444444-4444-4444-8444-444444444444', '2026-03-06T00:00:00.000Z', 'high'),
  row('cccccccc-cccc-4ccc-8ccc-cccccccccccc', '2026-03-05T00:00:00.000Z', 'high'),
  row('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '2026-03-05T00:00:00.000Z', 'high'),
  row('11111111-1111-4111-8111-111111111111', '2026-03-04T00:00:00.000Z', 'low')
];

/** The exact set of ids the tie-break fixture holds, in the cursor's order. */
export const TIE_BREAK_FIXTURE_IDS_IN_CURSOR_ORDER = TIE_BREAK_FIXTURE.map((r) => r.id);

/**
 * The SAME board, in the shape the `?workflowGateOwner` narrowing path
 * needs: every row carries an outstanding `qa_agent` gate (owner Ash) for
 * its `doing` status, so the narrowing filter keeps all six rows and the
 * cursor is the only thing under test.
 *
 * The board is the SAME board — same ids, same `createdAt`, same priority
 * order — so both paths are proved against one dataset rather than two
 * look-alikes.
 */
export function gateFixtureRows(rows: BoardFixtureRow[] = BOARD_FIXTURE) {
  return rows.map((row) => ({
    ...row,
    status: 'doing',
    taskType: 'code',
    specChecksum: null,
    approvals: [],
    attentionOwners: [],
    comments: [],
    dependencies: [],
    dependedOnBy: [],
    analyticsEvents: [],
    workflowHandoffRoleId: null,
    workflowHandoffGate: null,
    workflowHandoffReason: null
  }));
}

/**
 * A prisma `findMany` mock that honours the cursor keyset the way the
 * database does, so a paged read exercises the real continuation instead of
 * replaying the same page.
 *
 * The keyset is the board's ONE ordering `(createdAt desc, id desc)`: a row
 * is before the cursor when it is older than the cursor's `createdAt`, or
 * when it shares the cursor's `createdAt` and its `id` sorts before the
 * cursor's `id`. The mock compares ids with the ROUTE'S comparator
 * (`compareTaskIds`), so the fixture cannot drift from the relation the
 * route implements — and the `id` tie-break is exercised for real, which
 * the previous mock could not express: it filtered on `createdAt` alone, so
 * a row that shared the cursor's `createdAt` was silently dropped instead of
 * being read by the next page.
 *
 * IT DOES NOT HONOUR `take`. It returns the WHOLE filtered set, where the
 * database returns `limit + 1` rows. The route's short-page guard therefore
 * fires on a batch shape the database never returns, and the DUPLICATE
 * symptom (a page re-sorted across its own boundary) cannot appear in this
 * configuration — the mock proves the ORDERING and the keyset, not the
 * duplicate. The duplicate and the silent loss are proved against a real
 * database in `board-read-ordering.integration.test.ts`.
 */
export function fixtureFindMany(rows: BoardFixtureRow[] = BOARD_FIXTURE) {
  return async (args: {
    where?: {
      AND?: Array<{
        OR?: Array<{
          createdAt?: { lt?: Date };
          id?: { lt?: string };
        }>;
      }>;
    };
  }) => {
    const cursorClause = args.where?.AND?.[1];
    const before = cursorClause?.OR?.[0]?.createdAt?.lt;
    const beforeId = cursorClause?.OR?.[1]?.id?.lt;
    if (!before) return rows;
    const beforeMs = before.getTime();
    return rows.filter((r) => {
      const rowMs = r.createdAt.getTime();
      if (rowMs < beforeMs) return true;
      if (rowMs > beforeMs) return false;
      // Same `createdAt` — the `id` tie-break decides. `compareTaskIds` is
      // the route's own descending comparator, so "sorts after the cursor"
      // is exactly the DB's `id < cursor.id`.
      if (!beforeId) return true;
      return compareTaskIds(r.id, beforeId) > 0;
    });
  };
}
