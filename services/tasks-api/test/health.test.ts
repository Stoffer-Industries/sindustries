import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';

describe('health endpoints', () => {
  const originalEnv = process.env.GIT_COMMIT_SHA;

  beforeEach(() => {
    delete process.env.GIT_COMMIT_SHA;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalEnv === undefined) {
      delete process.env.GIT_COMMIT_SHA;
    } else {
      process.env.GIT_COMMIT_SHA = originalEnv;
    }
  });

  it('returns 200 only after the database probe succeeds', async () => {
    const checkDatabase = vi.fn().mockResolvedValue(undefined);
    const response = await request(createApp({ checkDatabase })).get('/health');

    expect(checkDatabase).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: 'ok',
      service: 'tasks-api',
      version: null,
      dependencies: { database: 'ok' }
    });
  });

  it('exposes the deployed commit SHA as version when GIT_COMMIT_SHA is set', async () => {
    process.env.GIT_COMMIT_SHA = '26e0492218aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const response = await request(createApp({ checkDatabase: async () => {} })).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: 'ok',
      service: 'tasks-api',
      version: '26e0492218aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      dependencies: { database: 'ok' }
    });
  });

  it.each(['/health', '/api/v1/health'])(
    'returns sanitized 503 when the database is unavailable: %s',
    async path => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const checkDatabase = vi.fn().mockRejectedValue(
        new Error('ERROR: Your account or project has exceeded the quota')
      );

      const response = await request(createApp({ checkDatabase })).get(path);

      expect(response.status).toBe(503);
      expect(response.body.status).toBe('error');
      expect(response.body.dependencies).toEqual({ database: 'unavailable' });
      expect(JSON.stringify(response.body)).not.toContain('quota');
      expect(JSON.stringify(response.body)).not.toContain('ERROR');
    }
  );

  it('keeps the versioned public health endpoint dependency-aware', async () => {
    const response = await request(createApp({ checkDatabase: async () => {} }))
      .get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: 'ok',
      version: 'v1',
      dependencies: { database: 'ok' }
    });
  });
});
