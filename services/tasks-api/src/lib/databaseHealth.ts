import { prisma } from './prisma.ts';

const DEFAULT_DATABASE_HEALTH_TIMEOUT_MS = 2_000;

type DatabaseHealthOptions = {
  timeoutMs?: number;
  query?: () => Promise<unknown>;
};

/**
 * A minimal, bounded read that proves the API can reach its primary data
 * dependency. Prisma 5 does not expose per-query cancellation here, so the
 * timeout bounds the HTTP health response; the underlying query keeps its own
 * driver/pool timeout and settles independently.
 */
export async function checkDatabaseHealth(
  options: DatabaseHealthOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DATABASE_HEALTH_TIMEOUT_MS;
  const query = options.query ?? (() => prisma.$queryRaw`SELECT 1`);
  let timeout: NodeJS.Timeout | undefined;

  try {
    await Promise.race([
      query(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Database health check timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
        timeout.unref();
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
