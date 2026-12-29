import { prisma } from '../lib/prisma';
import { categorizeTransaction } from './categorizer';
import type { AkahuAccount, AkahuTransaction } from './akahuClient';
import {
  akahuContentKey,
  claimAkahuContentMatch,
  loadAkahuContentIndex,
  mergeAkahuDuplicateCards,
  type AkahuCardMigration,
  type AkahuContentIndex
} from './akahuMigration';

/**
 * Shared Akahu ingest path.
 *
 * The `/akahu/sync` route and the bounded backfill both write the same
 * financial records from the same provider payload, so the write semantics
 * live here once rather than being duplicated per caller. A backfill that
 * wrote records by a different path would produce rows the sync could not
 * recognise as its own.
 *
 * Both callers are additive and idempotent: rows are keyed by
 * `providerTransactionId` and upserted, never deleted.
 *
 * The one exception is an Akahu account migration (a reconnect that makes
 * Akahu issue a new provider account id for the same physical account).
 * There the provider re-serves the pre-migration history under NEW
 * transaction ids, so the idempotency key cannot see the duplicates and the
 * card key cannot see the account is the same one. Task 226ebe9e (AC1, AC2).
 */

export function akahuAmountToCents(amount: number | undefined): number | null {
  return typeof amount === 'number' && Number.isFinite(amount) ? Math.round(amount * 100) : null;
}

/**
 * Upserts the provider accounts into `LinkedCard` so transactions can be
 * attached to a card.
 *
 * `captureBalanceSnapshots` is false for the backfill: a backfill repairs
 * *transaction history* for a past window, and the balance it would record
 * is the balance as of now — not as of the backfilled window. Recording it
 * would put a misleading "historical" snapshot into the balance history.
 */
export async function ensureAkahuCards(params: {
  userId: string;
  accounts: AkahuAccount[];
  captureBalanceSnapshots: boolean;
}): Promise<{
  cardsByProviderId: Map<string, { id: string }>;
  balanceSnapshotsCreated: number;
  cardsSkippedCrossTenant: number;
  migrations: Map<string, AkahuCardMigration>;
}> {
  const cardsByProviderId = new Map<string, { id: string }>();
  const migrations = new Map<string, AkahuCardMigration>();
  const balanceCapturedAt = new Date();
  let balanceSnapshotsCreated = 0;
  let cardsSkippedCrossTenant = 0;

  for (const acc of params.accounts) {
    const currentBalanceCents = akahuAmountToCents(acc.balance?.current);
    const availableBalanceCents = akahuAmountToCents(acc.balance?.available);
    const balanceCurrency = acc.balance?.currency ?? null;
    const balanceOverdrawn =
      typeof acc.balance?.overdrawn === 'boolean' ? acc.balance.overdrawn : null;
    const hasBalance =
      currentBalanceCents !== null ||
      availableBalanceCents !== null ||
      balanceCurrency !== null ||
      balanceOverdrawn !== null;

    // `LinkedCard` is unique on (provider, providerCardId) globally, not per
    // user, so a lookup by the provider's account id can find a card that
    // belongs to somebody else — an Akahu account linked to two users, or a
    // reconnect that re-points the connection. That card is not this user's:
    // writing to it would rewrite another user's card and would attach this
    // user's transactions to it. It is left untouched and the account is
    // skipped, so the transactions under it are skipped too (no card).
    const existing = await prisma.linkedCard.findUnique({
      where: { provider_providerCardId: { provider: 'akahu', providerCardId: acc._id } },
      select: {
        id: true,
        userId: true,
        providerCardMigratedFrom: true,
        providerCardMigratedAt: true
      }
    });

    if (existing && existing.userId !== params.userId) {
      cardsSkippedCrossTenant += 1;
      console.warn('[akahu-ingest] skipped a provider account linked to another user', {
        providerCardId: acc._id,
        ownerUserId: existing.userId,
        requestedUserId: params.userId
      });
      continue;
    }

    // An account that replaced another one: Akahu issues a new provider
    // account id for the same physical account when the user reconnects one
    // that had gone INACTIVE, and points at the previous id in `_migrated`.
    // The previous id's card row IS this card, so the row is re-pointed at
    // the new id instead of a second card being created for the same
    // account. Task 226ebe9e AC1.
    const migratedFrom =
      typeof acc._migrated === 'string' && acc._migrated.trim() !== '' ? acc._migrated.trim() : null;

    if (migratedFrom && migratedFrom !== acc._id) {
      const predecessor = await prisma.linkedCard.findUnique({
        where: { provider_providerCardId: { provider: 'akahu', providerCardId: migratedFrom } },
        select: { id: true, userId: true }
      });
      if (predecessor && predecessor.userId !== params.userId) {
        cardsSkippedCrossTenant += 1;
        console.warn('[akahu-ingest] skipped a migrated provider account linked to another user', {
          providerCardId: acc._id,
          previousProviderCardId: migratedFrom,
          ownerUserId: predecessor.userId,
          requestedUserId: params.userId
        });
        continue;
      }

      if (predecessor) {
        // A row for the NEW id can already exist: a sync that ran before this
        // fix created it, and it holds the re-served (duplicated) history.
        // Fold it into the predecessor before the predecessor takes the new
        // id, otherwise the unique (provider, providerCardId) key collides.
        if (existing && existing.id !== predecessor.id) {
          await mergeAkahuDuplicateCards({
            survivorCardId: predecessor.id,
            duplicateCardId: existing.id
          });
        }

        const card = await prisma.linkedCard.update({
          where: { id: predecessor.id },
          data: {
            providerCardId: acc._id,
            displayName: acc.name ?? 'Akahu account',
            currentBalanceCents,
            availableBalanceCents,
            balanceCurrency,
            balanceOverdrawn,
            balanceUpdatedAt: hasBalance ? balanceCapturedAt : null,
            // The migration marker lives on the row. The re-point overwrites
            // the id the predecessor was found by, so without a marker on the
            // row the next sync cannot tell that this card was migrated and
            // the content rule stops applying — the re-served history comes
            // back a sync later.
            providerCardMigratedFrom: migratedFrom,
            providerCardMigratedAt: balanceCapturedAt
          },
          select: { id: true }
        });
        cardsByProviderId.set(acc._id, card);
        migrations.set(acc._id, {
          cardId: card.id,
          previousProviderCardId: migratedFrom,
          providerCardId: acc._id,
          migrationBoundary: balanceCapturedAt
        });

        if (hasBalance && params.captureBalanceSnapshots) {
          await prisma.accountBalanceSnapshot.create({
            data: {
              userId: params.userId,
              cardId: card.id,
              currentBalanceCents,
              availableBalanceCents,
              currency: balanceCurrency,
              overdrawn: balanceOverdrawn,
              capturedAt: balanceCapturedAt
            }
          });
          balanceSnapshotsCreated += 1;
        }
        continue;
      }

      // The predecessor row is gone because an EARLIER sync already re-pointed
      // it — that re-point rewrote the row's provider id, so the lookup by
      // the predecessor id returns nothing. The card row for the new id then
      // carries the migration marker, and the card stays migration-scoped on
      // every later sync: the provider keeps re-serving the pre-migration
      // history under new transaction ids, and the content rule has to keep
      // recognising it.
      //
      // The boundary is the PERSISTED detection instant, not this sync's
      // clock, so it does not drift forward with every sync: transactions
      // after it are new activity and are always written.
      if (existing && existing.providerCardMigratedFrom) {
        migrations.set(acc._id, {
          cardId: existing.id,
          previousProviderCardId: existing.providerCardMigratedFrom,
          providerCardId: acc._id,
          migrationBoundary: existing.providerCardMigratedAt ?? balanceCapturedAt
        });
      }
    }

    const card = await prisma.linkedCard.upsert({
      where: {
        provider_providerCardId: { provider: 'akahu', providerCardId: acc._id }
      },
      update: {
        displayName: acc.name ?? 'Akahu account',
        currentBalanceCents,
        availableBalanceCents,
        balanceCurrency,
        balanceOverdrawn,
        balanceUpdatedAt: hasBalance ? balanceCapturedAt : null
      },
      create: {
        userId: params.userId,
        provider: 'akahu',
        providerCardId: acc._id,
        displayName: acc.name ?? 'Akahu account',
        last4: null,
        currentBalanceCents,
        availableBalanceCents,
        balanceCurrency,
        balanceOverdrawn,
        balanceUpdatedAt: hasBalance ? balanceCapturedAt : null
      },
      select: { id: true }
    });
    cardsByProviderId.set(acc._id, card);

    if (hasBalance && params.captureBalanceSnapshots) {
      await prisma.accountBalanceSnapshot.create({
        data: {
          userId: params.userId,
          cardId: card.id,
          currentBalanceCents,
          availableBalanceCents,
          currency: balanceCurrency,
          overdrawn: balanceOverdrawn,
          capturedAt: balanceCapturedAt
        }
      });
      balanceSnapshotsCreated += 1;
    }
  }

  return { cardsByProviderId, balanceSnapshotsCreated, cardsSkippedCrossTenant, migrations };
}

/**
 * Upserts settled transactions by `providerTransactionId`.
 *
 * Idempotent by construction: a row that already exists is updated, never
 * duplicated, so re-running a backfill over the same window creates no
 * duplicates. Transactions whose account is not in `cardsByProviderId` are
 * skipped and counted — a transaction with no card cannot be written, and
 * dropping it silently would make a backfill look complete when it is not.
 *
 * `providerTransactionId` is a *global* unique column, not scoped per
 * user, so a lookup by it can find a row that belongs to somebody else (an
 * Akahu account linked to two users, or a reconnect that re-points
 * `AkahuConnection`). Such a row is never written: it is skipped and
 * counted separately, because updating it would rewrite another user's
 * financial record while leaving the row on their account.
 *
 * The write is a read-then-write, so two concurrent backfills over the
 * same window can both miss the row and race to create it. The loser of
 * that race gets a unique-constraint violation; it re-reads the row the
 * winner inserted and converges on it, so the run still ends with one row
 * per provider transaction instead of failing.
 *
 * `migrations` carries the cards that are migration-scoped: the ones
 * re-pointed during this run, and the ones a PREVIOUS run re-pointed — the
 * marker on the card row keeps them scoped, so the content rule survives the
 * re-point (see `ensureAkahuCards`). For those cards the provider
 * re-serves the pre-migration history under NEW provider transaction ids, so
 * the idempotency key cannot see the duplicates. Those transactions are
 * recognised by content instead, and the stored row is re-keyed onto the
 * provider's new id rather than written a second time. Task 226ebe9e (AC2).
 */
export async function upsertAkahuSettledTransactions(params: {
  userId: string;
  transactions: AkahuTransaction[];
  cardsByProviderId: Map<string, { id: string }>;
  migrations?: Map<string, AkahuCardMigration>;
}): Promise<{
  created: number;
  updated: number;
  categorized: number;
  skipped: number;
  skippedCrossTenant: number;
  deduplicated: number;
}> {
  let created = 0;
  let updated = 0;
  let categorized = 0;
  let skipped = 0;
  let skippedCrossTenant = 0;
  let deduplicated = 0;
  const contentIndexByCard = new Map<string, AkahuContentIndex>();

  for (const t of params.transactions) {
    const card = params.cardsByProviderId.get(t._account);
    if (!card) {
      skipped += 1;
      continue;
    }

    const amountCentsAbs = Math.round(Math.abs(t.amount) * 100);
    const direction: 'debit' | 'credit' = t.amount < 0 ? 'debit' : 'credit';
    const merchant = t.merchant?.name ?? null;
    const providerTransactionId = `akahu:${t._id}`;

    const settlement = {
      occurredAt: new Date(t.date),
      merchant,
      description: t.description,
      amountCents: amountCentsAbs,
      direction
    };

    const existing = await prisma.transaction.findUnique({
      where: { providerTransactionId },
      select: { id: true, userId: true }
    });

    if (existing) {
      if (existing.userId !== params.userId) {
        skippedCrossTenant += 1;
        console.warn('[akahu-ingest] skipped a provider transaction owned by another user', {
          providerTransactionId,
          ownerUserId: existing.userId,
          requestedUserId: params.userId
        });
        continue;
      }
      await prisma.transaction.update({ where: { id: existing.id }, data: settlement });
      updated += 1;
      continue;
    }

    // The provider re-serves the pre-migration history under NEW provider
    // transaction ids, so the idempotency key above cannot see that these
    // rows are already stored. Recognise them by content, scoped to the
    // migration boundary: a transaction that occurred after the boundary is
    // new activity and is always written.
    //
    // A content match RE-KEYS the stored row onto the provider's new id
    // instead of dropping the incoming copy. Dropping it left the stored row
    // holding the OLD id — so the provider's new id was never written
    // anywhere — and the next sync missed on the id lookup with no content
    // rule left to fall back on, and wrote the whole re-served window again.
    // Re-keying makes every later sync idempotent on the id alone.
    const migration = params.migrations?.get(t._account);
    if (migration && settlement.occurredAt.getTime() <= migration.migrationBoundary.getTime()) {
      let index = contentIndexByCard.get(migration.cardId);
      if (!index) {
        index = await loadAkahuContentIndex(migration.cardId);
        contentIndexByCard.set(migration.cardId, index);
      }
      const key = akahuContentKey({
        occurredAt: settlement.occurredAt,
        merchant: settlement.merchant,
        amountCents: settlement.amountCents,
        direction: settlement.direction
      });
      const match = claimAkahuContentMatch(index, key);
      if (match) {
        try {
          await prisma.transaction.update({
            where: { id: match.id },
            data: { providerTransactionId }
          });
        } catch (err: any) {
          // A concurrent writer claimed the provider's new id between the
          // idempotency lookup above and this re-key. Converge on the row
          // they wrote instead of failing the run, exactly as the create
          // path below does.
          if (String(err?.code) !== 'P2002') throw err;

          const winner = await prisma.transaction.findUnique({
            where: { providerTransactionId },
            select: { id: true, userId: true }
          });
          if (!winner) throw err;

          if (winner.userId !== params.userId) {
            skippedCrossTenant += 1;
            console.warn('[akahu-ingest] skipped a provider transaction owned by another user', {
              providerTransactionId,
              ownerUserId: winner.userId,
              requestedUserId: params.userId
            });
            continue;
          }

          await prisma.transaction.update({ where: { id: winner.id }, data: settlement });
          updated += 1;
          continue;
        }
        deduplicated += 1;
        continue;
      }
    }

    const categoryInputMerchant = merchant ?? t.description ?? 'unknown';
    const cat = await categorizeTransaction({
      userId: params.userId,
      merchant: categoryInputMerchant,
      description: t.description,
      amountCents: amountCentsAbs
    });

    try {
      await prisma.transaction.create({
        data: {
          userId: params.userId,
          cardId: card.id,
          provider: 'akahu',
          providerTransactionId,
          ...settlement,
          category: cat.category,
          categoryConfidence: cat.confidence,
          categorySource: cat.source
        }
      });
      created += 1;
      categorized += 1;
    } catch (err: any) {
      // A concurrent writer inserted the same provider transaction between
      // our lookup and our insert. Converge on the row they wrote instead
      // of failing the run.
      if (String(err?.code) !== 'P2002') throw err;

      const winner = await prisma.transaction.findUnique({
        where: { providerTransactionId },
        select: { id: true, userId: true }
      });
      if (!winner) throw err;

      if (winner.userId !== params.userId) {
        skippedCrossTenant += 1;
        console.warn('[akahu-ingest] skipped a provider transaction owned by another user', {
          providerTransactionId,
          ownerUserId: winner.userId,
          requestedUserId: params.userId
        });
        continue;
      }

      await prisma.transaction.update({ where: { id: winner.id }, data: settlement });
      updated += 1;
    }
  }

  return { created, updated, categorized, skipped, skippedCrossTenant, deduplicated };
}
