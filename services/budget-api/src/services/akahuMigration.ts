import { prisma } from '../lib/prisma';

/**
 * Akahu account-migration handling.
 *
 * When a user reconnects an Akahu account that had gone INACTIVE, Akahu
 * issues a BRAND NEW provider account id for the same physical bank account
 * and returns the previous id in `_migrated`. The provider also re-serves
 * the whole historical transaction window under the new id, with NEW
 * provider transaction ids.
 *
 * Two things follow, and both are handled here:
 *
 *  1. `LinkedCard` is unique on `(provider, providerCardId)`. If the new id
 *     is treated as a fresh account, a SECOND card row appears for the same
 *     physical account — two cards, two balances, and the user sees a
 *     duplicate. The fix is to re-point the existing row at the new id.
 *
 *  2. The re-served history duplicates transactions that are already
 *     stored, but under NEW provider transaction ids, so the idempotency
 *     key (`providerTransactionId`) cannot see them. The dedup has to be
 *     content-based: `(occurredAt, merchant, amountCents, direction)` on the
 *     same card.
 *
 * Task: 226ebe9e-4a0c-4c79-8abb-328542b25ae6 (AC1-AC3).
 */

/**
 * A card row that was re-pointed from one provider account id to another.
 *
 * `migrationBoundary` is the instant the migration was DETECTED, and it is
 * persisted on the card row (`LinkedCard.providerCardMigratedAt`) so it does
 * not drift forward with every sync. Transactions at or before it that arrive
 * again under the new provider id are re-serves of what is already stored;
 * transactions after it are new activity and are always written.
 */
export type AkahuCardMigration = {
  /** The `LinkedCard` row id that survived the migration. */
  cardId: string;
  /** The provider account id the card pointed at before the migration. */
  previousProviderCardId: string;
  /** The provider account id the card points at now. */
  providerCardId: string;
  /** Transactions at or before this instant are eligible for content dedup. */
  migrationBoundary: Date;
};

type ContentKeyInput = {
  occurredAt: Date;
  merchant: string | null;
  amountCents: number;
  direction: string;
};

/**
 * Content identity of a financial row, used to recognise a re-served
 * transaction across a provider-id migration.
 *
 * `occurredAt` is bucketed to the minute because providers disagree about
 * the seconds of a bank date, and `merchant` falls back to the empty string
 * so a missing merchant does not split an otherwise identical row from its
 * duplicate.
 */
export function akahuContentKey(t: ContentKeyInput): string {
  const occurredAt = new Date(t.occurredAt);
  const occurredAtMinute = new Date(
    Math.floor(occurredAt.getTime() / 60_000) * 60_000
  ).toISOString();
  return `${occurredAtMinute}|${t.merchant ?? ''}|${t.amountCents}|${t.direction}`;
}

/**
 * Folds a duplicate card row into the surviving one.
 *
 * The survivor keeps the full transaction history; the duplicate's rows are
 * moved across, EXCEPT the ones that are content-duplicates of a survivor
 * row — those are dropped, which is the whole point of the merge. The
 * duplicate's BALANCE SNAPSHOTS are moved across as well: they belong to the
 * same physical account, so they are re-pointed at the survivor rather than
 * cascading away with the duplicate row. The duplicate card row is then
 * deleted, and the existing `onDelete: Cascade` relations take its remaining
 * rows (dropped duplicate transactions, monthly budgets, balance alert
 * config) with it.
 *
 * The content match is COUNTED, not a set: two genuinely distinct
 * transactions can share a content key (same minute, same merchant, same
 * amount, same direction), and a set would fold the second one into the
 * first and lose it. N stored rows match N incoming rows; the N+1st is
 * recognised as new and moved across.
 *
 * Both cards must belong to the same user; the caller owns that check.
 */
export async function mergeAkahuDuplicateCards(params: {
  survivorCardId: string;
  duplicateCardId: string;
}): Promise<{
  transactionsMoved: number;
  duplicateTransactionsDropped: number;
  balanceSnapshotsMoved: number;
}> {
  const select = {
    id: true,
    occurredAt: true,
    merchant: true,
    amountCents: true,
    direction: true
  } as const;

  const [survivorTxns, duplicateTxns] = await Promise.all([
    prisma.transaction.findMany({ where: { cardId: params.survivorCardId }, select }),
    prisma.transaction.findMany({ where: { cardId: params.duplicateCardId }, select })
  ]);

  const survivorKeyCounts = new Map<string, number>();
  for (const t of survivorTxns) {
    const key = akahuContentKey(t);
    survivorKeyCounts.set(key, (survivorKeyCounts.get(key) ?? 0) + 1);
  }

  const moveIds: string[] = [];
  let duplicateTransactionsDropped = 0;

  for (const t of duplicateTxns) {
    const key = akahuContentKey(t);
    const remaining = survivorKeyCounts.get(key) ?? 0;
    if (remaining > 0) {
      survivorKeyCounts.set(key, remaining - 1);
      duplicateTransactionsDropped += 1;
      continue;
    }
    moveIds.push(t.id);
  }

  if (moveIds.length > 0) {
    await prisma.transaction.updateMany({
      where: { id: { in: moveIds } },
      data: { cardId: params.survivorCardId }
    });
  }

  // The duplicate card row is about to be deleted, and its balance snapshots
  // cascade with it. They are the same physical account's balance history,
  // so they are re-pointed at the survivor FIRST — the survivor is the row
  // that keeps the account, and a balance capture is not a duplicate of
  // anything, it is data the account has.
  const duplicateSnapshots = await prisma.accountBalanceSnapshot.findMany({
    where: { cardId: params.duplicateCardId },
    select: { id: true }
  });
  let balanceSnapshotsMoved = 0;
  if (duplicateSnapshots.length > 0) {
    const moved = await prisma.accountBalanceSnapshot.updateMany({
      where: { id: { in: duplicateSnapshots.map((s) => s.id) } },
      data: { cardId: params.survivorCardId }
    });
    balanceSnapshotsMoved = moved.count;
  }

  // Deleting the duplicate card row cascades to everything still attached to
  // it — the dropped duplicate transactions included.
  await prisma.linkedCard.delete({ where: { id: params.duplicateCardId } });

  return { transactionsMoved: moveIds.length, duplicateTransactionsDropped, balanceSnapshotsMoved };
}

/**
 * A stored transaction, as the content index sees it.
 *
 * The row id is carried because a content match does not just DROP the
 * incoming copy — it RE-KEYS the stored row onto the provider's new
 * transaction id. Dropping the incoming copy leaves the stored row holding
 * the old id, so the provider's new id is never written anywhere and the next
 * sync re-creates the duplicate.
 */
export type AkahuStoredContentRow = {
  /** The `Transaction` row id. */
  id: string;
  /** The provider transaction id the row currently holds. */
  providerTransactionId: string;
};

/**
 * The stored transactions of one card, bucketed by content key.
 *
 * A bucket holds every stored row that shares the key, so multiplicity
 * survives the index: N stored rows match N incoming rows and the N+1st is
 * recognised as new.
 */
export type AkahuContentIndex = Map<string, AkahuStoredContentRow[]>;

/**
 * Loads the stored transactions of a card, bucketed by content key.
 *
 * Used by the ingest path to recognise a re-served transaction under a new
 * provider transaction id.
 */
export async function loadAkahuContentIndex(cardId: string): Promise<AkahuContentIndex> {
  const rows = await prisma.transaction.findMany({
    where: { cardId },
    select: {
      id: true,
      providerTransactionId: true,
      occurredAt: true,
      merchant: true,
      amountCents: true,
      direction: true
    }
  });

  const index: AkahuContentIndex = new Map();
  for (const row of rows) {
    const key = akahuContentKey(row);
    const bucket = index.get(key);
    if (bucket) {
      bucket.push({ id: row.id, providerTransactionId: row.providerTransactionId });
    } else {
      index.set(key, [{ id: row.id, providerTransactionId: row.providerTransactionId }]);
    }
  }
  return index;
}

/**
 * Claims one stored row for an incoming transaction with the same content.
 *
 * The claimed row is removed from its bucket, so the next incoming
 * transaction with the same content key matches the next stored row — two
 * stored rows match two incoming rows, and the third is new.
 */
export function claimAkahuContentMatch(
  index: AkahuContentIndex,
  key: string
): AkahuStoredContentRow | null {
  const bucket = index.get(key);
  if (!bucket || bucket.length === 0) return null;
  return bucket.shift() ?? null;
}
