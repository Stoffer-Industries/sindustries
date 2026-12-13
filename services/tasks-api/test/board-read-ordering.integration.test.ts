import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BOARD_ORDER_BY,
  compareTaskCreatedAtDesc,
  compareTaskIds,
  cursorWhere
} from '../src/routes/tasks/_ordering.ts';

/**
 * Real-DB integration test for the board's ONE ordering (task `e1fb80f5`,
 * design rules R1/R3/R5).
 *
 * The unit fixtures prove the route's ALGORITHM against a mock. They cannot
 * prove the thing the ordering rests on: that the comparators in
 * `_ordering.ts` agree with the DATABASE's ordering. A mock that imports
 * the route's own comparator proves self-consistency, not correctness — if
 * the comparator were wrong, the mock would be wrong in exactly the same
 * way and the test would still be green. That is the gap this test closes:
 * it writes real rows into a real Postgres and asks the real database for
 * the order.
 *
 * The fixture is built so the mock COULD NOT express it:
 *   - two rows share one `createdAt`, so the ordering is decided by the
 *     `id` tie-break alone (the case the shared board fixture could not
 *     express, because every row there had a distinct `createdAt`);
 *   - one pair of ids differs ONLY in the last byte, so an ordering that
 *     compared a PREFIX would tie them and could pick either — the
 *     comparator has to be total;
 *   - the other ids differ at the FIRST byte, so a comparator that only
 *     looked at the leading block would also fail.
 *
 * The keyset is walked exactly the way the route walks it (`take: limit + 1`,
 * the cursor is the last EMITTED row, exhaustion is "fewer than limit + 1
 * came back"), for several page sizes, and the result must be the complete
 * set, exactly once, in the DB's order.
 *
 * WHAT THIS FILE DOES NOT PROVE: that the comparator differs from ICU
 * collation. It cannot, and no fixture of this column could — a `uuid`
 * column stores canonical lowercase hex, so the two relations agree on
 * every id it can hold, and a comparator that still used `localeCompare`
 * would pass this file unchanged. The comparator is written to the column's
 * DOCUMENTED order (the 16-byte order) rather than to a locale-dependent
 * collation: that is a hardening. The defect this file DOES prove is the one
 * the bite exercises — the cursor's missing `id` clause over a non-unique
 * sort key, which loses rows silently.
 */

const { prisma } = await import('../src/lib/prisma.ts');

type ProbeRow = { id: string; createdAt: Date };

const PROBE_TITLE_PREFIX = 'ordering-probe-';

const T0 = new Date('2026-02-01T00:00:00.000Z');
const T1 = new Date('2026-02-02T00:00:00.000Z');
const T2 = new Date('2026-02-03T00:00:00.000Z');
const T3 = new Date('2026-02-04T00:00:00.000Z');

/**
 * The ids are scoped to a per-run token, because the seeded database
 * already owns some uuids and a fixed id would collide with it (and the
 * collision is a hard failure, not a skip). The token sits in the second
 * block, so it is EQUAL for every row of a run and cannot change the
 * order between them — the expected order below is still fixed, not
 * computed.
 *
 * The first block carries the order:
 * - `fffffffe…` — the HIGH group.
 * - `7fffffff…` — the MID group.
 * - `00000000…` — the LOW group.
 */
const RUN = randomBytes(2).toString('hex');

const HIGH = 'fffffffe';
const MID = '7fffffff';
const LOW = '00000000';

/** `<group>-<run>-0000-0000-<slot>` — the slot is the last 12 hex digits. */
function probeId(group: string, slot: number): string {
  return `${group}-${RUN}-0000-0000-${slot.toString(16).padStart(12, '0')}`;
}

type Slot = { label: string; group: string; slot: number; createdAt: Date };

/**
 * Eight rows. `createdAt` descends T3 > T2 > T1 > T0; within one
 * `createdAt` the ids descend in the DB's uuid order.
 *
 * - `mid-1` (T3) — alone on its timestamp.
 * - `high-1`, `low-1` (T2) — a tie, decided in the FIRST block. `low-1`
 *   is the sibling the keyset's `id` clause exists to carry over.
 * - `high-2`, `low-3`, `low-2` (T1) — a three-way tie. `low-2` and
 *   `low-3` differ ONLY in the last byte of the uuid, so this pair is
 *   where a comparator that stopped early would tie and pick arbitrarily.
 * - `high-3`, `mid-2` (T0) — a tie decided in the first block again.
 */
const SLOTS: Slot[] = [
  { label: 'mid-1', group: MID, slot: 1, createdAt: T3 },
  { label: 'high-1', group: HIGH, slot: 1, createdAt: T2 },
  { label: 'low-1', group: LOW, slot: 1, createdAt: T2 },
  { label: 'high-2', group: HIGH, slot: 2, createdAt: T1 },
  { label: 'low-3', group: LOW, slot: 3, createdAt: T1 },
  { label: 'low-2', group: LOW, slot: 2, createdAt: T1 },
  { label: 'high-3', group: HIGH, slot: 3, createdAt: T0 },
  { label: 'mid-2', group: MID, slot: 2, createdAt: T0 }
];

const PROBE_ROWS: ProbeRow[] = SLOTS.map((row) => ({
  id: probeId(row.group, row.slot),
  createdAt: row.createdAt
}));

const idOf = (label: string): string => {
  const row = SLOTS.find((slot) => slot.label === label);
  if (!row) throw new Error(`unknown probe slot ${label}`);
  return probeId(row.group, row.slot);
};

/**
 * The order the DATABASE must produce for `(createdAt desc, id desc)`.
 * Written out by hand so the test does not simply restate the code it
 * checks.
 */
const EXPECTED_ORDER = [
  'mid-1', // T3
  'high-1', // T2 — the HIGH group sorts before the LOW group
  'low-1', // T2
  'high-2', // T1
  'low-3', // T1 — last byte 03 before 02
  'low-2', // T1
  'high-3', // T0
  'mid-2' // T0
].map(idOf);

/** The row that shares its `createdAt` with `high-1` and sorts after it. */
const TIED_SIBLING = idOf('low-1');

const probeWhere = {
  title: { startsWith: PROBE_TITLE_PREFIX },
  archivedAt: null
};

/** A uuid's 16 bytes — the value Postgres actually orders. */
function uuidBytes(id: string): Buffer {
  return Buffer.from(id.replace(/-/g, ''), 'hex');
}

async function readProbeRows(): Promise<ProbeRow[]> {
  const rows = await prisma.task.findMany({
    where: probeWhere,
    orderBy: BOARD_ORDER_BY,
    select: { id: true, createdAt: true }
  });
  return rows.map((row) => ({ id: row.id, createdAt: row.createdAt }));
}

/**
 * The route's plain-path walk, verbatim: `take` is the CONSTANT `limit + 1`,
 * the cursor is the last EMITTED row, and exhaustion is "fewer than
 * `limit + 1` rows came back".
 */
async function walkPages(
  limit: number,
  keyset: (cursor: ProbeRow) => Record<string, unknown>
): Promise<string[]> {
  const seen: string[] = [];
  let cursor: ProbeRow | null = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const rows = await prisma.task.findMany({
      where: cursor ? { AND: [probeWhere, keyset(cursor)] } : probeWhere,
      orderBy: BOARD_ORDER_BY,
      select: { id: true, createdAt: true },
      take: limit + 1
    });
    if (rows.length === 0) break;
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    seen.push(...page.map((row) => row.id));
    if (!hasMore) break;
    const last = page[page.length - 1];
    cursor = { id: last.id, createdAt: last.createdAt };
  }
  return seen;
}

beforeAll(async () => {
  // A previous run that died mid-test can leave rows behind, so clear
  // them first. The ids are NOT fixed — they carry a per-run token — so
  // this cannot collide with an earlier run, it only clears its rows.
  await prisma.task.deleteMany({ where: { title: { startsWith: PROBE_TITLE_PREFIX } } });
  await prisma.task.createMany({
    data: PROBE_ROWS.map((row) => ({
      id: row.id,
      title: `${PROBE_TITLE_PREFIX}${row.id}`,
      status: 'open' as const,
      priority: 'medium' as const,
      createdAt: row.createdAt
    }))
  });
});

afterAll(async () => {
  await prisma.task.deleteMany({ where: { title: { startsWith: PROBE_TITLE_PREFIX } } });
  await prisma.$disconnect();
});

describe('the board ordering, against the real database', () => {
  it('orders the rows the way the fixture says the database does', async () => {
    const rows = await readProbeRows();
    expect(rows.map((row) => row.id)).toEqual(EXPECTED_ORDER);
  });

  it('gives the tied rows one IDENTICAL createdAt in the database', async () => {
    const rows = await readProbeRows();
    const tied = rows.filter((row) => row.createdAt.getTime() === T2.getTime());
    expect(tied.map((row) => row.id)).toEqual([idOf('high-1'), idOf('low-1')]);
    expect(tied).toHaveLength(2);
  });

  it("compares ids the way Postgres compares uuids — by their 16 bytes", async () => {
    const byIdOnly = await prisma.task.findMany({
      where: probeWhere,
      orderBy: { id: 'desc' },
      select: { id: true }
    });
    const dbOrder = byIdOnly.map((row) => row.id);

    // The DB's uuid order is the 16-byte order. Recompute it from the
    // bytes and demand the same answer.
    const byteOrder = [...PROBE_ROWS]
      .sort((a, b) => Buffer.compare(uuidBytes(b.id), uuidBytes(a.id)))
      .map((row) => row.id);
    expect(dbOrder).toEqual(byteOrder);

    // And the comparator the route uses must agree with the byte order on
    // every pair — including the pair that differs only in the last byte.
    for (const a of PROBE_ROWS) {
      for (const b of PROBE_ROWS) {
        const byBytes = Buffer.compare(uuidBytes(b.id), uuidBytes(a.id));
        const byComparator = compareTaskIds(a.id, b.id);
        expect(Math.sign(byComparator)).toBe(Math.sign(byBytes));
        expect(compareTaskIds(a.id, a.id)).toBe(0);
      }
    }
  });

  it('sorts by createdAt the way the comparator does', async () => {
    const rows = await readProbeRows();
    const jsOrder = [...rows].sort((a, b) => {
      const byCreatedAt = compareTaskCreatedAtDesc(a.createdAt, b.createdAt);
      return byCreatedAt !== 0 ? byCreatedAt : compareTaskIds(a.id, b.id);
    });
    expect(jsOrder.map((row) => row.id)).toEqual(EXPECTED_ORDER);
  });

  it('pages the whole set, exactly once, in the database order', async () => {
    for (const limit of [1, 2, 3, 5, 7, 8, 20]) {
      const seen = await walkPages(limit, (cursor) => cursorWhere(cursor));
      expect(seen, `limit=${limit}`).toEqual(EXPECTED_ORDER);
      expect(new Set(seen).size, `limit=${limit}`).toBe(seen.length);
    }
  });

  it("loses the tied sibling when the keyset's id clause is dropped", async () => {
    // The pre-fix keyset: "older than the cursor" only. A row that SHARES
    // the cursor's `createdAt` is not older than it, so it is never read
    // again — silent loss, not a duplicate and not an error.
    const broken = await walkPages(1, (cursor) => ({
      OR: [{ createdAt: { lt: cursor.createdAt } }]
    }));
    expect(broken).not.toContain(TIED_SIBLING);
    expect(new Set(broken).size).toBe(broken.length);

    // The rows the broken walk drops are exactly the ones that share their
    // `createdAt` with an EARLIER row: the cursor always lands on the first
    // row of a tied group, and the broken predicate then skips that group's
    // remaining members.
    const createdAtOf = new Map(PROBE_ROWS.map((row) => [row.id, row.createdAt.getTime()]));
    const droppedByTheTie = EXPECTED_ORDER.filter((id, index) =>
      EXPECTED_ORDER.slice(0, index).some((earlier) => createdAtOf.get(earlier) === createdAtOf.get(id))
    );
    expect(droppedByTheTie).toContain(TIED_SIBLING);
    const missing = EXPECTED_ORDER.filter((id) => !broken.includes(id));
    expect(missing).toEqual(droppedByTheTie);
  });

  it('reads limit + 1 rows while rows remain, and fewer once it is exhausted', async () => {
    const overfull = await prisma.task.findMany({
      where: probeWhere,
      orderBy: BOARD_ORDER_BY,
      select: { id: true },
      take: 3 + 1
    });
    expect(overfull).toHaveLength(4);

    const exact = await prisma.task.findMany({
      where: probeWhere,
      orderBy: BOARD_ORDER_BY,
      select: { id: true },
      take: 8 + 1
    });
    expect(exact).toHaveLength(8);
  });
});
