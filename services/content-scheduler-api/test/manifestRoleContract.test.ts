// The manifest <-> shared-loader contract (task 7f3ba2e1, PR #1241 slice 9).
//
// Slice 10 (Quinn review 7 residual): the covered set was derived from a
// DECLARATION (`configLoader` is an opt-in marker), so a child added to
// the content-scheduler workspace without the marker would be silently
// uncovered. The manifest now names that workspace as a constant (and
// composes the config-module path from it, so the two cannot drift), and
// one assertion holds every child running in that workspace to declaring
// the loader.
//
// Slice 11 (Quinn review 8): that derivation read the child's argv as
// ELEMENTS, so it only found one of npm's two workspace spellings. The
// workspace is now read the way npm reads it, and the mutation table
// proves BOTH spellings turn the assertion red -- a mutation suite that
// has only ever been mutated in one spelling has only been proven in one
// spelling.
//
// Quinn's review 6 (2026-12-16T10:51:40Z) closed the fourth condition on
// the worker exemption and left one finding: the detector DERIVES the
// loader's requirements, but it still ENUMERATES two other things —
// `LOADER_KEYS` (a hand-maintained list of every variable the loader
// reads) and the two child names it covers.
//
// Both lists are the exact failure mode the detector exists to kill, so
// both are gone in this slice:
//
//   1. The ambient environment is cleared by the child's COMPLEMENT: every
//      key the manifest-built environment does not provide is removed
//      before the loader is imported. There is no list left to keep fresh.
//      A developer who exports the new variable locally no longer makes
//      the test pass while the deploy still breaks.
//   2. The covered children are DERIVED from the manifest: a child declares
//      which config module it loads, so a third child that loads this
//      loader is covered without a human remembering to add it.
//
// Everything else is unchanged: the test builds each child's environment
// FROM THE MANIFEST (buildChildEnv) and loads the SHARED loader with it at
// NODE_ENV=production, so a new requirement without a mapping entry fails
// here instead of in a six-minute staging window.
//
// The failure this prevents is not hypothetical. The staging window run
// 49740323678 found the auto-post worker inheriting the API's browser-auth
// requirement and crash-looping with ConfigValidationError, which failed
// the whole window.

import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CHILDREN,
  CONTENT_SCHEDULER_CONFIG_MODULE,
  CONTENT_SCHEDULER_WORKSPACE,
  buildChildEnv,
  childrenRunningInWorkspace,
} from '../../../infra/cloud/platform/platform-services.mjs';

/**
 * The children that load the content-scheduler loader, DERIVED from the
 * manifest's own marker. Nothing here names a child.
 */
const LOADER_CHILDREN = CHILDREN.filter(
  (child) => child.configLoader === CONTENT_SCHEDULER_CONFIG_MODULE,
);

/** The child that declares the strict role ('api'). */
const API_CHILD = LOADER_CHILDREN.find(
  (child) => child.defaults?.CONTENT_SCHEDULER_PROCESS_ROLE === 'api',
);

/** The child that declares the exempted role ('worker'). */
const WORKER_CHILD = LOADER_CHILDREN.find(
  (child) => child.defaults?.CONTENT_SCHEDULER_PROCESS_ROLE === 'worker',
);

/**
 * The children whose command runs IN the content-scheduler workspace.
 *
 * Derived from the manifest: the workspace is the one the config module
 * lives in, so a child that runs there is found without this test naming
 * it (PR #1241 slice 10, Quinn review 7 residual).
 *
 * Slice 11 (Quinn review 8): the derivation used to compare argv ELEMENTS
 * for equality, which finds `--workspace services/content-scheduler-api`
 * and misses `--workspace=services/content-scheduler-api` -- both are valid
 * npm spellings, and a child written in the second one was silently
 * uncovered. The workspace is now read the way npm reads it
 * (`commandWorkspaces`), and the comparison is deliberately a CONTAINS: a
 * false positive costs one assertion, a false negative costs an uncovered
 * child.
 *
 * Slice 13 (Quinn review 9): npm's `--workspace` is an ARRAY option, so a
 * command may name more than one workspace and npm then runs the script in
 * BOTH. A reader that stopped at the first flag read `other` and concluded
 * the child did not run in the workspace it names -- the same hole one
 * level up. The derivation now asks whether ANY of the workspaces the
 * command names is the one this test cares about.
 *
 * Slice 17 (Ash pass 166 findings (a) and (c), finding 4): the derivation
 * now LIVES IN THE SHIPPED MODULE (`childrenRunningInWorkspace`), because
 * a rule kept inside this test is a rule nothing pins -- reverting it to
 * the slice-10 element-match left the whole shipped suite green. It is
 * also no longer argv-only and path-only: npm takes a SELECTOR (the
 * package name as well as the directory path), and npm also reads the
 * selector from the ENVIRONMENT when argv names no workspace. Both were
 * measured against npm.
 */
const WORKSPACE_CHILDREN = childrenRunningInWorkspace(
  CHILDREN,
  CONTENT_SCHEDULER_WORKSPACE,
  platformParentEnv(),
);

/**
 * The variables the strict child maps and the exempted one does not —
 * derived from the manifest, so this list cannot go stale either.
 */
const API_ONLY_KEYS = Object.keys(API_CHILD?.envMap ?? {}).filter(
  (key) => !(key in (WORKER_CHILD?.envMap ?? {})),
);

/** The browser-auth subset of those: the Clerk material. */
const BROWSER_AUTH_KEYS = API_ONLY_KEYS.filter((key) => key.includes('CLERK'));

/**
 * The loader module, resolved from the manifest's path against this
 * file's own location. It comes from the manifest, so the test cannot
 * load a different module than the one the children are declared to load.
 */
const LOADER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../',
  CONTENT_SCHEDULER_CONFIG_MODULE,
);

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

function childEnv(child: unknown): Record<string, string> {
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
  // Clear the ambient environment by the child's COMPLEMENT: every key the
  // manifest-built environment does not provide is removed, so the loader
  // can only see what the manifest gives this child. A hand-maintained list
  // of the loader's keys would have to be updated by hand -- and would go
  // stale exactly when a new requirement arrives (Quinn review 6).
  for (const key of Object.keys(process.env)) {
    if (!(key in env)) vi.stubEnv(key, undefined);
  }
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  // dotenv must not feed the loader from a developer's local .env either.
  vi.stubEnv(
    'DOTENV_CONFIG_PATH',
    '/nonexistent/content-scheduler-contract.env',
  );
  vi.resetModules();
  return import(LOADER_PATH);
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

  it('covers the children the manifest declares for this loader', () => {
    // The set is derived, so this can only fail if the manifest stops
    // declaring the marker -- a change somebody has to make on purpose.
    expect(LOADER_CHILDREN.length).toBeGreaterThan(0);
    expect(API_CHILD).toBeDefined();
    expect(WORKER_CHILD).toBeDefined();
  });

  it('covers every child that runs in the content-scheduler workspace', () => {
    // The `configLoader` marker is an OPT-IN, so a child added to this
    // workspace WITHOUT it is silently uncovered -- the hole Quinn's
    // review 7 named, one level down. A declaration is one line a human
    // forgets; an assertion about declarations is a test, and it fails
    // loud instead of silent.
    expect(WORKSPACE_CHILDREN.length).toBeGreaterThan(0);

    const undeclared = WORKSPACE_CHILDREN.filter(
      (child) => child.configLoader !== CONTENT_SCHEDULER_CONFIG_MODULE,
    ).map((child) => child.name);

    expect(undeclared).toEqual([]);
  });

  it('starts every loader child from its manifest-built environment', async () => {
    const roles: Record<string, string> = {};

    for (const child of LOADER_CHILDREN) {
      const module = await loadConfigWith(childEnv(child));
      roles[child.name] = module.config.CONTENT_SCHEDULER_PROCESS_ROLE;
    }

    // Every child that loads this loader started, each with the role IT
    // declares -- the worker keeps its exemption, the strict one does not.
    expect(roles).toEqual(
      Object.fromEntries(
        LOADER_CHILDREN.map((child) => [
          child.name,
          child.defaults.CONTENT_SCHEDULER_PROCESS_ROLE,
        ]),
      ),
    );
  });

  it('starts the exempted child without any of the browser-auth material', async () => {
    const env = childEnv(WORKER_CHILD);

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

  it('refuses to start the strict child when the mapping drops the Clerk material', async () => {
    const env = childEnv(API_CHILD);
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

  it('keeps the strict child strict even when the app environment declares a worker role', async () => {
    const parentEnv = {
      ...platformParentEnv(),
      CONTENT_SCHEDULER_PROCESS_ROLE: 'worker',
    };
    const env = buildChildEnv(API_CHILD as never, parentEnv);

    // The role is declared per child and never inherited from the app
    // environment, so an app-level value cannot exempt the API.
    expect(env.CONTENT_SCHEDULER_PROCESS_ROLE).toBe('api');
    await expect(loadConfigWith(env)).resolves.toBeDefined();
  });

  it('does not let an ambient variable stand in for a missing mapping', async () => {
    // The exact hole Quinn named: locally a developer has the new
    // variable exported, the hand-maintained list does not know about it,
    // the child inherits it, and the test goes GREEN while the deploy
    // still breaks. The complement clears it, so the loader never sees a
    // value the manifest did not give this child.
    vi.stubEnv(
      'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
      'https://ambient.example.test',
    );

    const env = childEnv(WORKER_CHILD);
    expect(env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES).toBeUndefined();

    const module = await loadConfigWith(env);
    expect(module.config.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES).toEqual(
      [],
    );
  });
});
