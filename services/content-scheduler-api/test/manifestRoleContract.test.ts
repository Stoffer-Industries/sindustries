// The manifest <-> shared-loader contract (task 7f3ba2e1, PR #1241 slice 8).
//
// Quinn's review 5 (2026-12-16T07:57:45Z) closed three of the four
// conditions on the worker exemption and left one open: "a CI test asserting
// every manifest child's env mapping equals its declared role's required set,
// so the NEXT required var fails a test rather than a deploy".
//
// The failure this prevents is not hypothetical. The staging window run
// 49740323678 found the auto-post worker inheriting the API's browser-auth
// requirement and crash-looping with ConfigValidationError, which failed the
// whole window. The same thing happens again the next time somebody adds a
// requirement to the shared loader (env.ts) without adding the mapping entry
// to the child's envMap in the platform manifest -- the loader is strict, the
// manifest looks complete, and the gap is only visible when a child boots.
//
// So this test is deliberately END TO END: it builds each child's environment
// FROM THE MANIFEST (buildChildEnv) and then loads the SHARED LOADER with it
// at NODE_ENV=production. A unit test of either half alone would miss the
// gap. The loader enforces its own requirements, so any new requirement
// without a mapping entry fails HERE instead of in a six-minute staging
// window.
//
// The parent environment below mirrors the real platform app environment:
// secrets exist only under their PLATFORM_* names, so a child can only see a
// secret its own mapping provides. That is what makes this a real detector
// rather than a test of the fixture.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHILDREN, buildChildEnv } from '../../../infra/cloud/platform/platform-services.mjs';

/**
 * Every variable the content-scheduler loader reads. Each one is cleared
 * before a load so the test observes the manifest-built environment and
 * nothing else (the vitest setup file seeds some of them).
 */
const LOADER_KEYS = [
  'PORT',
  'NODE_ENV',
  'DATABASE_URL',
  'CORS_ALLOWED_ORIGINS',
  'CONTENT_SCHEDULER_API_RATE_LIMIT_WINDOW_MS',
  'CONTENT_SCHEDULER_API_RATE_LIMIT_MAX',
  'CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS',
  'CONTENT_SCHEDULER_PROCESS_ROLE',
  'CLERK_JWT_KEY',
  'CLERK_SECRET_KEY',
  'CONTENT_SCHEDULER_API_CLERK_ISSUER',
  'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS',
  'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
  'X_CLIENT',
  'X_API_KEY',
  'X_API_SECRET',
  'X_ACCESS_TOKEN',
  'X_ACCESS_TOKEN_SECRET',
  'X_ACTOR_SECRET',
  'X_HANDLE',
  'CONTENT_SCHEDULER_INGEST_SECRET',
  'CONTENT_SCHEDULER_JOB_ADAPTER',
  'CONTENT_SCHEDULER_REDIS_URL',
  'REDIS_URL',
  'OTEL_SERVICE_NAME',
  'OTEL_SERVICE_NAMESPACE',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_TRACES_EXPORTER',
  'OTEL_METRICS_EXPORTER',
  'OTEL_LOGS_EXPORTER',
  'OTEL_ENVIRONMENT',
  'OTEL_SDK_DISABLED',
];

const BROWSER_AUTH_KEYS = [
  'CLERK_JWT_KEY',
  'CLERK_SECRET_KEY',
  'CONTENT_SCHEDULER_API_CLERK_ISSUER',
  'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS',
  'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
];

/**
 * The platform app environment, as it exists in production: every secret is
 * stored under its PLATFORM_* name and reaches a child only through that
 * child's mapping.
 */
function platformParentEnv(): Record<string, string> {
  return {
    PATH: '/usr/bin',
    NODE_ENV: 'production',
    PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL:
      'postgres://host/db?schema=content_scheduler',
    PLATFORM_CONTENT_SCHEDULER_API_REDIS_URL: 'redis://scheduler:6379',
    PLATFORM_CONTENT_SCHEDULER_API_CONTENT_SCHEDULER_REDIS_URL: 'redis://scheduler:6379',
    PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS:
      'https://mission-control.staging.sindustries.co.nz',
    PLATFORM_CONTENT_SCHEDULER_API_CLERK_SECRET_KEY: 'sk_test_fixture',
    PLATFORM_CONTENT_SCHEDULER_API_CLERK_ISSUER: 'https://clerk.example.test',
    PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS:
      '[{"clerkUserId":"user_test","actor":"Tom"}]',
    PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES:
      'https://mission-control.staging.sindustries.co.nz',
    PLATFORM_AUTO_POST_WORKER_REDIS_URL: 'redis://worker:6379',
    PLATFORM_AUTO_POST_WORKER_CONTENT_SCHEDULER_REDIS_URL: 'redis://worker:6379',
    PLATFORM_CONTENT_SCHEDULER_API_BASE_URL:
      'https://content-scheduler-api.staging.sindustries.co.nz',
  };
}

function childEnv(name: string): Record<string, string> {
  const child = CHILDREN.find((c) => c.name === name);
  if (!child) throw new Error(`no manifest child named ${name}`);
  return buildChildEnv(child as never, platformParentEnv());
}

/**
 * Load the shared config loader with exactly the given environment.
 *
 * env.ts validates at import time (`export const config = loadEnv()`), so a
 * child whose environment does not satisfy its role fails the IMPORT -- the
 * same way it fails on the machine.
 */
async function loadConfigWith(env: Record<string, string>) {
  for (const key of LOADER_KEYS) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.resetModules();
  return import('../src/config/env.ts');
}

describe('the platform manifest and the shared content-scheduler loader', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('starts the auto-post worker from its manifest-built environment', async () => {
    const env = childEnv('auto-post-worker');

    // The worker never verifies a Clerk session token, so its environment
    // carries no browser-auth material at all...
    for (const key of BROWSER_AUTH_KEYS) {
      expect(env[key], `${key} must not reach the worker`).toBeUndefined();
    }

    // ...and it still boots: the worker keeps every other requirement the
    // shared loader enforces (the exemption is scoped to the Clerk block).
    const module = await loadConfigWith(env);
    expect(module.config.CONTENT_SCHEDULER_PROCESS_ROLE).toBe('worker');
    expect(module.config.NODE_ENV).toBe('production');
    expect(module.config.CONTENT_SCHEDULER_JOB_ADAPTER).toBe('bullmq');
    expect(module.config.DATABASE_URL).toContain('schema=content_scheduler');
  });

  it('starts the scheduler API from its manifest-built environment', async () => {
    const env = childEnv('content-scheduler-api');

    const module = await loadConfigWith(env);
    expect(module.config.CONTENT_SCHEDULER_PROCESS_ROLE).toBe('api');
    expect(module.config.CLERK_SECRET_KEY).toBe('sk_test_fixture');
    expect(module.config.CONTENT_SCHEDULER_API_CLERK_ISSUER).toBe(
      'https://clerk.example.test',
    );
  });

  it('refuses to start the scheduler API when the mapping drops the Clerk material', async () => {
    const env = childEnv('content-scheduler-api');
    for (const key of BROWSER_AUTH_KEYS) delete env[key];

    // The API is strict by DECLARATION: 'api' keeps the full browser-auth
    // requirement, so removing the material from its mapping is a boot
    // failure rather than a silent gap.
    await expect(loadConfigWith(env)).rejects.toThrow(
      /Invalid environment configuration/,
    );
    const logged = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toMatch(
      /CLERK_JWT_KEY or CLERK_SECRET_KEY is required in production/,
    );
  });

  it('keeps the API strict even when the app environment declares a worker role', async () => {
    const scheduler = CHILDREN.find((c) => c.name === 'content-scheduler-api');
    const parentEnv = {
      ...platformParentEnv(),
      CONTENT_SCHEDULER_PROCESS_ROLE: 'worker',
    };
    const env = buildChildEnv(scheduler as never, parentEnv);

    // The role is declared per child and never inherited from the app
    // environment, so an app-level value cannot exempt the API.
    expect(env.CONTENT_SCHEDULER_PROCESS_ROLE).toBe('api');
    await expect(loadConfigWith(env)).resolves.toBeDefined();
  });
});
