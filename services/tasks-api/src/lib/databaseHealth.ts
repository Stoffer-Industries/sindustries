import { prisma } from './prisma.ts';

/** A minimal read that proves the API can reach its primary data dependency. */
export async function checkDatabaseHealth(): Promise<void> {
  await prisma.$queryRaw`SELECT 1`;
}
