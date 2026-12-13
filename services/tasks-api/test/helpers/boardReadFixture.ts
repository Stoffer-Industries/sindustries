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
 */
export function fixtureFindMany(rows: BoardFixtureRow[] = BOARD_FIXTURE) {
  return async (args: { where?: { AND?: Array<{ OR?: Array<{ createdAt?: { lt?: Date } }> }> } }) => {
    const cursorClause = args.where?.AND?.[1];
    const before = cursorClause?.OR?.[0]?.createdAt?.lt;
    if (!before) return rows;
    const beforeMs = before.getTime();
    return rows.filter((r) => r.createdAt.getTime() < beforeMs);
  };
}
