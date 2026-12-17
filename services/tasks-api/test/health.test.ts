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

  it('returns sanitized 503 when the database is unavailable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const checkDatabase = vi.fn().mockRejectedValue(
      new Error('ERROR: Your account or project has exceeded the quota')
    );

    const response = await request(createApp({ checkDatabase })).get('/health');

    expect(response.status).toBe(503);
    expect(response.body.status).toBe('error');
    expect(response.body.dependencies).toEqual({ database: 'unavailable' });
    expect(JSON.stringify(response.body)).not.toContain('quota');
    expect(JSON.stringify(response.body)).not.toContain('ERROR');
  });

  it('exposes exactly ONE health route and it reports the build identity (564fbe70 Slice B)', async () => {
    // A real git SHA-1: 40 hex characters, the shape the deploy injects.
    process.env.GIT_COMMIT_SHA = '26e0492218aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const app = createApp({ checkDatabase: async () => {} });

    // The duplicate constant-version route is GONE: a request to it must 404
    // rather than answer 200 with a hardcoded 'v1'. A missing route is loud;
    // a constant route is not.
    const removed = await request(app).get('/api/v1/health');
    expect(removed.status).toBe(404);

    // The one route that is left must report the DEPLOYED build identity.
    const response = await request(app).get('/health');
    expect(response.status).toBe(200);
    expect(response.body.service).toBe('tasks-api');
    expect(response.body.version).toMatch(/^[0-9a-f]{40}$/);
    expect(response.body.version).not.toBe('v1');
    expect(response.body.dependencies).toEqual({ database: 'ok' });
  });
});
