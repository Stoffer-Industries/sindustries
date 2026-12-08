import { describe, expect, it, vi } from 'vitest';
import { checkDatabaseHealth } from '../src/lib/databaseHealth.ts';

describe('database health probe', () => {
  it('resolves after the query succeeds', async () => {
    const query = vi.fn().mockResolvedValue([{ '?column?': 1 }]);

    await expect(checkDatabaseHealth({ query, timeoutMs: 50 })).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledOnce();
  });

  it('rejects promptly when the query does not settle', async () => {
    const query = vi.fn(() => new Promise(() => {}));
    const startedAt = Date.now();

    await expect(checkDatabaseHealth({ query, timeoutMs: 10 }))
      .rejects.toThrow('Database health check timed out after 10ms');
    expect(Date.now() - startedAt).toBeLessThan(100);
  });
});
