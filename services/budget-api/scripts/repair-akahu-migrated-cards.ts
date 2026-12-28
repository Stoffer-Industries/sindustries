#!/usr/bin/env -S node --no-warnings
/**
 * repair-akahu-migrated-cards.ts
 *
 * One-off repair for the Akahu account-migration duplicates (task
 * 226ebe9e-4a0c-4c79-8abb-328542b25ae6, AC3).
 *
 * When a user reconnects an Akahu account that had gone INACTIVE, Akahu
 * issues a NEW provider account id for the same physical account and
 * re-serves the whole transaction history under it. Before the ingest fix
 * landed (`ensureAkahuCards` re-pointing the pre-migration card row), that
 * produced TWO `LinkedCard` rows for one physical account — two balances —
 * and every transaction of the overlapping window twice.
 *
 * The script finds those pairs straight from the provider: the live account
 * carries `_migrated`, which names the id it replaced. It does NOT guess
 * from display names. It then folds the duplicate card row into the
 * pre-migration row and re-points that row at the new provider id, so the
 * next sync is a no-op instead of a re-duplicate.
 *
 * Usage:
 *   tsx scripts/repair-akahu-migrated-cards.ts --user <email|uuid> [--apply]
 *   tsx scripts/repair-akahu-migrated-cards.ts --all-users [--apply]
 *   tsx scripts/repair-akahu-migrated-cards.ts            # dry run, single linked user
 *
 * Flags:
 *   --user <email|uuid>  The budget-api user to repair (email or uuid).
 *   --all-users          Repair every user linked to Akahu.
 *   --apply              Write the repair. Without it the script only prints
 *                         the plan — nothing is written.
 *
 * Safety:
 *   - Dry run by default. `--apply` is the only thing that writes.
 *   - The write is a merge, not a discard: the surviving card keeps every
 *     transaction it had, the duplicate card's transactions are moved
 *     across, and only rows that are content-duplicates of the survivor are
 *     dropped — the same rule the ingest path applies (AC2). The duplicate
 *     card row is then deleted and the existing `onDelete: Cascade`
 *     relations take its remaining rows with it.
 *   - The script prints the before/after counts it read from the database,
 *     so the run can be verified by querying the same rows afterwards.
 */

import { prisma } from '../src/lib/prisma';
import { getAkahuConnectionForUser } from '../src/repos/akahuRepo';
import { akahuGetAccounts } from '../src/services/akahuClient';
import { akahuContentKey, mergeAkahuDuplicateCards } from '../src/services/akahuMigration';

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i === -1) return undefined;
  const value = process.argv[i + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

async function resolveUsers(): Promise<{ id: string; email: string }[]> {
  const requested = flag('--user');
  const links = await prisma.akahuConnection.findMany({ select: { userId: true } });
  const linkedIds = links.map((l) => l.userId);

  if (requested) {
    const user = await prisma.user.findFirst({
      where: { OR: [{ email: requested }, { id: requested }] },
      select: { id: true, email: true }
    });
    if (!user) throw new Error(`No budget-api user matches "${requested}"`);
    if (!linkedIds.includes(user.id)) {
      console.log(`[skip] ${user.email}: no Akahu connection`);
      return [];
    }
    return [user];
  }

  if (process.argv.includes('--all-users')) {
    return prisma.user.findMany({
      where: { id: { in: linkedIds } },
      select: { id: true, email: true }
    });
  }

  const users = await prisma.user.findMany({
    where: { id: { in: linkedIds } },
    select: { id: true, email: true }
  });
  if (users.length !== 1) {
    throw new Error(
      `Pass --user <email|uuid> (or --all-users): ${users.length} users are linked to Akahu.`
    );
  }
  return users;
}

async function transactionCount(cardId: string): Promise<number> {
  return prisma.transaction.count({ where: { cardId } });
}

async function main() {
  const apply = process.argv.includes('--apply');
  const users = await resolveUsers();

  console.log(`mode: ${apply ? 'APPLY' : 'dry run (nothing is written)'}`);

  for (const user of users) {
    const connection = await getAkahuConnectionForUser(user.id);
    if (!connection) {
      console.log(`[skip] ${user.email}: no Akahu connection`);
      continue;
    }

    const accounts = await akahuGetAccounts({ accessToken: connection.accessToken });
    const migrations = accounts.filter(
      (a) => typeof a._migrated === 'string' && a._migrated.trim() !== '' && a._migrated !== a._id
    );

    if (migrations.length === 0) {
      console.log(`[skip] ${user.email}: no migrated accounts`);
      continue;
    }

    for (const acc of migrations) {
      const previousProviderCardId = acc._migrated!.trim();
      const cards = await prisma.linkedCard.findMany({
        where: {
          userId: user.id,
          provider: 'akahu',
          providerCardId: { in: [previousProviderCardId, acc._id] }
        },
        select: { id: true, providerCardId: true, displayName: true }
      });
      const survivor = cards.find((c) => c.providerCardId === previousProviderCardId) ?? null;
      const duplicate = cards.find((c) => c.providerCardId === acc._id) ?? null;

      if (!survivor) {
        console.log(
          `[skip] ${user.email}: account ${acc._id} migrated from ${previousProviderCardId}, but no card row holds that id`
        );
        continue;
      }

      const survivorTxns = await transactionCount(survivor.id);
      const duplicateTxns = duplicate ? await transactionCount(duplicate.id) : 0;

      // The content-duplicate count is read from the rows themselves, so the
      // plan states exactly how many transactions the merge would drop.
      let contentDuplicates = 0;
      if (duplicate) {
        const [survivorRows, duplicateRows] = await Promise.all([
          prisma.transaction.findMany({
            where: { cardId: survivor.id },
            select: { occurredAt: true, merchant: true, amountCents: true, direction: true }
          }),
          prisma.transaction.findMany({
            where: { cardId: duplicate.id },
            select: { occurredAt: true, merchant: true, amountCents: true, direction: true }
          })
        ]);
        // Counted, not a set: N stored rows match N incoming rows and the
        // N+1st is recognised as new, which is the rule the merge applies.
        const keyCounts = new Map<string, number>();
        for (const row of survivorRows) {
          const key = akahuContentKey(row);
          keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
        }
        for (const row of duplicateRows) {
          const key = akahuContentKey(row);
          const remaining = keyCounts.get(key) ?? 0;
          if (remaining > 0) {
            keyCounts.set(key, remaining - 1);
            contentDuplicates += 1;
          }
        }
      }

      console.log(
        `[plan] ${user.email}: account ${acc._id} replaced ${previousProviderCardId}` +
          ` (${acc.name ?? 'unnamed'})`
      );
      console.log(
        `        survivor card ${survivor.id} (${previousProviderCardId}) — ${survivorTxns} transactions`
      );
      if (duplicate) {
        console.log(
          `        duplicate card ${duplicate.id} (${acc._id}) — ${duplicateTxns} transactions, ` +
            `${contentDuplicates} of them content-duplicates of the survivor`
        );
      } else {
        console.log('        no duplicate card row yet — only the re-point is needed');
      }

      if (!apply) continue;

      if (duplicate) {
        const merged = await mergeAkahuDuplicateCards({
          survivorCardId: survivor.id,
          duplicateCardId: duplicate.id
        });
        console.log(
          `        moved ${merged.transactionsMoved} transactions across, ` +
            `dropped ${merged.duplicateTransactionsDropped} content-duplicates`
        );
      }
      await prisma.linkedCard.update({
        where: { id: survivor.id },
        data: {
          providerCardId: acc._id,
          // The repaired card has to stay migration-scoped: the provider
          // keeps re-serving the pre-migration history under new transaction
          // ids, so without the marker the next sync writes it all again.
          providerCardMigratedFrom: previousProviderCardId,
          providerCardMigratedAt: new Date()
        }
      });

      const after = await transactionCount(survivor.id);
      const afterCards = await prisma.linkedCard.count({
        where: { userId: user.id, provider: 'akahu' }
      });
      console.log(
        `        after: survivor card ${survivor.id} holds ${after} transactions ` +
          `(was ${survivorTxns}); the user now has ${afterCards} Akahu card rows`
      );
    }
  }

  if (!apply) {
    console.log('\nNothing was written. Re-run with --apply to make the repair.');
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
