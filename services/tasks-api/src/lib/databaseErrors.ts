import { Prisma } from '../../generated/prisma/index.js';

const DATABASE_UNAVAILABLE_CODES = new Set([
  'P1000', // authentication failed
  'P1001', // database server unreachable
  'P1002', // database server timeout
  'P1008', // operation timeout
  'P1017', // server closed the connection
  'P2024', // connection-pool timeout
  'P2037'  // too many database connections
]);

// Neon reported the production quota event as a PrismaClientUnknownRequestError
// with no stable P-code, so provider text is the only available discriminator.
// If that wording changes, an unknown error deliberately falls back to 500 rather
// than classifying every unknown query/schema defect as dependency downtime. The
// database-backed health endpoint still returns 503 for any failed probe.
const DATABASE_UNAVAILABLE_MESSAGE =
  /exceeded the quota|database (?:is )?unavailable|can't reach database server|connection (?:refused|terminated|closed)|timed? out|timeout/i;

/**
 * Return true only for Prisma failures that mean the database dependency is
 * unavailable. Query/schema/programming faults remain 500s so an API defect is
 * not disguised as an infrastructure outage.
 */
export function isDatabaseUnavailableError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) return true;

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return DATABASE_UNAVAILABLE_CODES.has(error.code);
  }

  if (error instanceof Prisma.PrismaClientUnknownRequestError) {
    return DATABASE_UNAVAILABLE_MESSAGE.test(error.message);
  }

  return false;
}
