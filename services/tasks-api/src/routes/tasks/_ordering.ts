import type { Prisma } from '../../../generated/prisma/index.js';

// The board's ONE ordering relation.
//
// Every surface that orders task rows — the list route's DB order, the
// cursor predicate, the in-memory sort and the test fixture's mock — takes
// its definition from this file, so "the ordering" is one relation
// everywhere and it is provably total (`id` is unique).
// Task e1fb80f5, design rule R5.
//
// Before this module each surface carried its own copy of the relation: the
// DB order was written out twice in `tasks.ts`, the cursor predicate was a
// third copy, and the in-memory sort broke ties with `b.id.localeCompare(a.id)`
// — ICU collation, which is locale-dependent and is NOT this column's
// DOCUMENTED order. The comparator is therefore written to the documented
// order (the 16-byte `uuid` order) instead: a total, antisymmetric relation
// that does not depend on the process's locale.
//
// The comparator's own totality is a property worth stating, because it is
// what R5 asks for: two DIFFERENT ids never compare equal. That is a
// property of THIS comparator, not a claim about ICU. A `uuid` column stores
// canonical lowercase hex, so case folding cannot arise in it at all — over
// 50 000 random canonical uuid pairs, `localeCompare` and the 16-byte order
// never disagreed (0 / 50 000), and ICU never reported two different
// canonical uuids as equal (0 / 50 000).
//
// What the fix actually removes is the observable defect: the pre-fix cursor
// had no `id` clause over a non-unique sort key, which served 205 duplicate
// rows and one task silently missing per exhausted read.

/**
 * The board's DB order: `(createdAt desc, id desc)`.
 *
 * `id` is a Postgres `uuid` (`@db.Uuid`), which Postgres orders by its
 * 16-byte value. The canonical lowercase hex text of a uuid orders the same
 * way byte-for-byte — a hex digit's value is monotonic in its ASCII code,
 * and the hyphens sit at the same offsets in every uuid — so comparing the
 * text by code unit IS comparing the bytes.
 */
export const BOARD_ORDER_BY: Prisma.TaskOrderByWithRelationInput[] = [
  { createdAt: 'desc' },
  { id: 'desc' }
];

/**
 * Compare two task ids in the board's ordering (descending).
 *
 * This is the DB's `uuid` ordering expressed in JS — see `BOARD_ORDER_BY`.
 * It is deliberately NOT `localeCompare`: ICU collation is locale-dependent
 * and is not this column's DOCUMENTED order (the 16-byte `uuid` order), so
 * the comparator is written to the documented order instead — total,
 * antisymmetric, and independent of the process's locale.
 */
export function compareTaskIds(a: string, b: string): number {
  if (a < b) return 1;
  if (a > b) return -1;
  return 0;
}

/**
 * Compare two task rows' `createdAt` in the board's ordering (descending).
 *
 * A non-Date `createdAt` THROWS here on purpose. The previous form
 * (`b.createdAt - a.createdAt`) degraded to `NaN` on a non-Date value,
 * which is a silently unstable sort; a throw turns that into a loud 500.
 * Do not "fix" it back into a coercion. Prisma always returns a `Date`.
 */
export function compareTaskCreatedAtDesc(a: Date, b: Date): number {
  const left = a.getTime();
  const right = b.getTime();
  if (left > right) return -1;
  if (left < right) return 1;
  return 0;
}

/**
 * The cursor clause for the board's ordering — the keyset form of
 * `(createdAt desc, id desc)`.
 *
 * A row is "before" the cursor when it is older than the cursor's
 * `createdAt`, or when it shares the cursor's `createdAt` and its `id` sorts
 * before the cursor's `id`. The second clause IS the `id` tie-break: without
 * it, rows that share a `createdAt` are either re-read by the next page
 * (duplicates) or never read again (silent loss).
 */
export function cursorWhere(cursor: { createdAt: Date; id: string }) {
  return {
    OR: [
      { createdAt: { lt: cursor.createdAt } },
      {
        createdAt: cursor.createdAt,
        id: { lt: cursor.id }
      }
    ]
  };
}
