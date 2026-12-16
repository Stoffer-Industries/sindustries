// The worker role in the shared Content Scheduler config loader (task 7f3ba2e1).
//
// The workspace runs TWO processes from the same source tree and the same
// config loader: the HTTP API, which verifies browser Clerk sessions, and
// the auto-post worker, a queue consumer that never verifies a Clerk token
// (it calls the API with the machine credential). The browser-auth
// requirement belongs to the API process.
//
// The exemption is opt-in and fails closed: only the exact value 'worker'
// relaxes it, so an unset or unknown role keeps the full production
// requirement and a misconfigured deployment still refuses to start.
//
// This test exists because the staging window (run 49740323678) found the
// failure the other way round: the worker inherited the API's requirement,
// crash-looped with ConfigValidationError, and took the whole window down
// while 15/15 local tests and a green CI said the branch was fine.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DATABASE_URL =
  'postgresql://scheduler:scheduler@localhost:5432/scheduler?schema=content_scheduler';

const CLERK_VARIABLES = [
  'CLERK_JWT_KEY',
  'CLERK_SECRET_KEY',
  'CONTENT_SCHEDULER_API_CLERK_ISSUER',
  'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
  'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS',
];

/**
 * Load the config module with a known environment.
 *
 * env.ts validates at import time (`export const config = loadEnv()`), so a
 * production process without verification material fails the IMPORT — which
 * is exactly the failure the staging window observed.
 */
async function loadEnvWith(role?: string) {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('PORT', '4003');
  vi.stubEnv('DATABASE_URL', DATABASE_URL);
  vi.stubEnv('CORS_ALLOWED_ORIGINS', 'https://mission-control.example.test');
  vi.stubEnv('CONTENT_SCHEDULER_JOB_ADAPTER', 'in-process');
  for (const name of CLERK_VARIABLES) vi.stubEnv(name, undefined);
  vi.stubEnv(
    'CONTENT_SCHEDULER_PROCESS_ROLE',
    role === undefined ? undefined : role,
  );
  vi.resetModules();
  return import('../src/config/env.ts');
}

describe('the content-scheduler process role', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('keeps the browser-auth requirement when no role is declared', async () => {
    await expect(loadEnvWith(undefined)).rejects.toThrow(
      /Invalid environment configuration/,
    );
    const logged = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toMatch(/CLERK_JWT_KEY or CLERK_SECRET_KEY is required in production/);
  });

  it('keeps the browser-auth requirement for the api role', async () => {
    await expect(loadEnvWith('api')).rejects.toThrow(
      /Invalid environment configuration/,
    );
    const logged = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toMatch(/CLERK_JWT_KEY or CLERK_SECRET_KEY is required in production/);
  });

  it('starts the worker without browser verification material', async () => {
    const module = await loadEnvWith('worker');
    expect(module.config.CONTENT_SCHEDULER_PROCESS_ROLE).toBe('worker');
    expect(module.config.CLERK_JWT_KEY).toBeUndefined();
    expect(module.config.CONTENT_SCHEDULER_API_CLERK_ISSUER).toBeUndefined();
  });

  it('defaults to the api role when the variable is absent', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PORT', '4003');
    vi.stubEnv('DATABASE_URL', DATABASE_URL);
    vi.stubEnv('CONTENT_SCHEDULER_PROCESS_ROLE', undefined);
    vi.resetModules();
    const module = await import('../src/config/env.ts');
    expect(module.config.CONTENT_SCHEDULER_PROCESS_ROLE).toBe('api');
  });
});
