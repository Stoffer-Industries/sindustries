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
 * `migrationBoundary` is the instant the migration was detected. Transactions
 * at or before it that arrive again under the new provider id are re-serves
 * of what was already stored; transactions after it are new activity.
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
 * duplicate card row is then deleted, and the existing `onDelete: Cascade`
 * relations take its remaining rows (dropped duplicate transactions, balance
 * snapshots, monthly budgets, balance alert config) with it.
 *
 * Both cards must belong to the same user; the caller owns that check.
 */
export async function mergeAkahuDuplicateCards(params: {
  survivorCardId: string;
  duplicateCardId: string;
}): Promise<{ transactionsMoved: number; duplicateTransactionsDropped: number }> {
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

  const survivorKeys = new Set(survivorTxns.map(akahuContentKey));
  const moveIds: string[] = [];
  let duplicateTransactionsDropped = 0;

  for (const t of duplicateTxns) {
    const key = akahuContentKey(t);
    if (survivorKeys.has(key)) {
      duplicateTransactionsDropped += 1;
      continue;
    }
    survivorKeys.add(key);
    moveIds.push(t.id);
  }

  if (moveIds.length > 0) {
    await prisma.transaction.updateMany({
      where: { id: { in: moveIds } },
      data: { cardId: params.survivorCardId }
    });
  }

  // Deleting the duplicate card row cascades to everything still attached to
  // it — the dropped duplicate transactions included.
  await prisma.linkedCard.delete({ where: { id: params.duplicateCardId } });

  return { transactionsMoved: moveIds.length, duplicateTransactionsDropped };
}

/**
 * Loads the content keys of the transactions already stored on a card.
 *
 * Used by the ingest path to recognise a re-served transaction under a new
 * provider transaction id.
 */
export async function loadAkahuContentKeys(cardId: string): Promise<Set<string>> {
  const rows = await prisma.transaction.findMany({
    where: { cardId },
    select: { occurredAt: true, merchant: true, amountCents: true, direction: true }
  });
  return new Set(rows.map(akahuContentKey));
}
