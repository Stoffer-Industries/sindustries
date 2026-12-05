#!/usr/bin/env node
/**
 * platform-migrate.test.mjs — the database the platform migrations run
 * against (task 3c004590).
 *
 * The migrations moved out of the Fly release command and into the deploy
 * workflow, so they now run in GitHub Actions, where the environment's
 * SOURCE DSNs are available and the app-level PLATFORM_* values are not.
 *
 * The source secrets are raw libpq URLs with no schema parameter: the
 * provisioner appends it when it derives the app-level value. A migration
 * that used a source DSN raw would apply the tasks-api tables to the
 * `public` schema of the database, so the derivation is the thing under
 * test here.
 *
 * Run:
 *   node --test infra/cloud/platform/tests/platform-migrate.test.mjs
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveDatabaseUrls } from '../platform-migrate.mjs';

describe('platform-migrate database URL resolution', () => {
  it('uses the app-level PLATFORM_* values when they are set', () => {
    const env = {
      PLATFORM_TASKS_API_DATABASE_URL: 'postgres://u:p@host/db?schema=tasks_api',
      PLATFORM_BUDGET_API_DATABASE_URL: 'postgres://u:p@host/db?schema=budget_api',
      PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL:
        'postgres://u:p@host/db?schema=content_scheduler',
    };
    const urls = resolveDatabaseUrls(env, { environment: 'production' });
    assert.deepEqual(urls, env);
  });

  it('derives the schema-qualified URLs from the production source secrets', () => {
    const env = {
      PRODUCTION_TASKS_API_DATABASE_URL: 'postgres://u:p@host/db?sslmode=require',
      PRODUCTION_BUDGET_API_DATABASE_URL: 'postgres://u:p@host/db?sslmode=require',
      PRODUCTION_CONTENT_SCHEDULER_API_DATABASE_URL:
        'postgres://u:p@host/db?sslmode=require',
    };
    const urls = resolveDatabaseUrls(env, { environment: 'production' });
    assert.equal(
      urls.PLATFORM_TASKS_API_DATABASE_URL,
      'postgres://u:p@host/db?sslmode=require&schema=tasks_api',
    );
    assert.equal(
      urls.PLATFORM_BUDGET_API_DATABASE_URL,
      'postgres://u:p@host/db?sslmode=require&schema=budget_api',
    );
    assert.equal(
      urls.PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL,
      'postgres://u:p@host/db?sslmode=require&schema=content_scheduler',
    );
  });

  it('derives the content-scheduler schema from the tasks DSN when staging has no dedicated one', () => {
    const env = {
      STAGING_TASKS_API_DATABASE_URL: 'postgres://u:p@host/db',
      STAGING_BUDGET_API_DATABASE_URL: 'postgres://u:p@host/db',
    };
    const urls = resolveDatabaseUrls(env, { environment: 'staging' });
    assert.equal(
      urls.PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL,
      'postgres://u:p@host/db?schema=content_scheduler',
    );
  });

  it('never resolves a migration to the public schema', () => {
    const env = {
      PRODUCTION_TASKS_API_DATABASE_URL: 'postgres://u:p@host/db',
      PRODUCTION_BUDGET_API_DATABASE_URL: 'postgres://u:p@host/db',
      PRODUCTION_CONTENT_SCHEDULER_API_DATABASE_URL: 'postgres://u:p@host/db',
    };
    const urls = resolveDatabaseUrls(env, { environment: 'production' });
    for (const [name, url] of Object.entries(urls)) {
      assert.doesNotMatch(url, /[?&]schema=public/, name);
      assert.match(url, /[?&]schema=(tasks_api|budget_api|content_scheduler)/, name);
    }
  });

  it('replaces a source DSN that already carries a schema', () => {
    const env = {
      PRODUCTION_TASKS_API_DATABASE_URL: 'postgres://u:p@host/db?schema=public',
      PRODUCTION_BUDGET_API_DATABASE_URL: 'postgres://u:p@host/db',
      PRODUCTION_CONTENT_SCHEDULER_API_DATABASE_URL: 'postgres://u:p@host/db',
    };
    const urls = resolveDatabaseUrls(env, { environment: 'production' });
    assert.equal(
      urls.PLATFORM_TASKS_API_DATABASE_URL,
      'postgres://u:p@host/db?schema=tasks_api',
    );
  });
});
