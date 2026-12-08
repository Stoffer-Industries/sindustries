import { describe, expect, it } from 'vitest';
import { Prisma } from '../generated/prisma/index.js';
import { isDatabaseUnavailableError } from '../src/lib/databaseErrors.ts';

describe('database-unavailable error classification', () => {
  it('classifies the production quota error as a dependency outage', () => {
    const error = new Prisma.PrismaClientUnknownRequestError(
      'Error in connector: Error querying the database: ERROR: Your account or project has exceeded the quota. Upgrade your plan to increase limits.',
      { clientVersion: '5.20.0' }
    );

    expect(isDatabaseUnavailableError(error)).toBe(true);
  });

  it.each(['P1001', 'P1002', 'P1017', 'P2024', 'P2037'])(
    'classifies Prisma availability code %s as a dependency outage',
    code => {
      const error = new Prisma.PrismaClientKnownRequestError('database unavailable', {
        code,
        clientVersion: '5.20.0'
      });

      expect(isDatabaseUnavailableError(error)).toBe(true);
    }
  );

  it('does not disguise a query or schema defect as dependency unavailability', () => {
    const error = new Prisma.PrismaClientKnownRequestError('column does not exist', {
      code: 'P2022',
      clientVersion: '5.20.0'
    });

    expect(isDatabaseUnavailableError(error)).toBe(false);
    expect(isDatabaseUnavailableError(new Error('programming bug'))).toBe(false);
  });
});
