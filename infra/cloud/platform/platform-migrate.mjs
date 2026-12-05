#!/usr/bin/env node
/**
 * platform-migrate.mjs — the consolidated platform's schema migrations
 * (task 219fb673; moved out of the Fly release command by task 3c004590).
 *
 * The consolidated Fly app has three services with three Prisma schemas.
 * `prisma:migrate:platform` chains the three per-service migrations, each
 * with its own DATABASE_URL, so the chain lives in a script that npm
 * invokes.
 *
 * WHERE IT RUNS
 * -------------
 * The migrations run as an explicit step in the deploy workflows, BEFORE
 * `flyctl deploy`, and the shared Fly config carries NO release command.
 * Fly judges a release command by one machine-level exit field on a
 * machine it destroys as soon as the command completes, so a deploy could
 * be aborted after its migrations had already succeeded (2026-12-05:
 * machine-level exit code -1, guest exit code 0, all three schemas
 * migrated). The runner sees the migration's own exit status, so the
 * verdict and the migration are the same fact.
 *
 * WHICH DATABASE
 * --------------
 * Two sources, in order:
 *
 *   1. The app-level PLATFORM_*_DATABASE_URL value, already schema-
 *      qualified by the provisioner (the in-image path).
 *   2. The environment's SOURCE DSN, derived with the SAME schema the
 *      provisioner registers. The source secrets are raw libpq URLs with
 *      no schema parameter, so the derivation is not optional: passing a
 *      source DSN straight through would migrate the `public` schema.
 *
 * The derivation reuses the provisioner's own payload builder, so the
 * schema the migration targets is exactly the schema the app was
 * provisioned with, and the content-scheduler fallback (one Neon
 * database, three schemas) is applied by the same code that applies it to
 * the live secrets.
 *
 * Each service's `prisma migrate deploy` reads `DATABASE_URL`, and the three
 * staging databases differ by schema — one Neon database, three schemas:
 *
 *   PLATFORM_TASKS_API_DATABASE_URL           -> ?schema=tasks_api
 *   PLATFORM_BUDGET_API_DATABASE_URL          -> ?schema=budget_api
 *   PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL -> ?schema=content_scheduler
 *
 * So each migration runs with its own DATABASE_URL, sourced from the
 * app-level `PLATFORM_*` secret. The schema names and the mapping live in
 * platform-services.mjs, which the supervisor also reads — the two cannot
 * drift.
 *
 * The auto-post worker has no migration (it shares the content_scheduler
 * schema with content-scheduler-api), so it is not in the chain.
 *
 * Usage:
 *   node infra/cloud/platform/platform-migrate.mjs [--dry-run]
 */

import { spawnSync } from 'node:child_process';
import process from 'node:process';

import { MIGRATION_STEPS } from './platform-services.mjs';
import { buildPlatformSecretPayload, resolveEnvironment } from './platform-provision-secrets.mjs';

const DRY_RUN = process.argv.includes('--dry-run');

/**
 * The environment the source DSNs belong to.
 *
 * The deploy workflows pass `--environment production` (or `staging`), so
 * the source DSNs are resolved against the manifest of THAT environment.
 * Without the flag the script falls back to the app's PLATFORM_ENVIRONMENT_ID
 * and then to the manifest default.
 *
 * @param {string[]} [argv]
 * @returns {string|undefined}
 */
export function readEnvironmentId(argv = process.argv) {
  const flag = argv.indexOf('--environment');
  if (flag !== -1 && argv[flag + 1]) return argv[flag + 1];
  return process.env.PLATFORM_ENVIRONMENT_ID || undefined;
}

/**
 * Resolve every migration step's database URL.
 *
 * The app-level PLATFORM_* value wins when it is set: that value is the
 * one the provisioner registered with Fly, already schema-qualified.
 * Otherwise the environment's SOURCE DSN is derived with the same schema
 * the provisioner derives, through the provisioner's own payload builder
 * — so the two cannot drift, and the content-scheduler fallback is the
 * same one the live secrets get.
 *
 * @param {Record<string, string|undefined>} [env]
 * @param {{environment?: string|object}} [options]
 * @returns {Record<string, string>} the database URL per PLATFORM_* name
 */
export function resolveDatabaseUrls(env = {}, options = {}) {
  const urls = {};

  for (const step of MIGRATION_STEPS) {
    const direct = env[step.databaseUrlSource];
    if (direct) urls[step.databaseUrlSource] = direct;
  }
  if (Object.keys(urls).length === MIGRATION_STEPS.length) return urls;

  const environment = resolveEnvironment(options.environment);
  const payload = buildPlatformSecretPayload(env, { environment });
  for (const secret of payload.secrets) {
    if (urls[secret.name]) continue;
    const step = MIGRATION_STEPS.find(
      (candidate) => candidate.databaseUrlSource === secret.name,
    );
    if (step) urls[secret.name] = secret.value;
  }
  return urls;
}

/**
 * Run one service's `prisma migrate deploy` with its own DATABASE_URL.
 *
 * @param {object} step  a MIGRATION_STEPS entry
 * @param {object} env   the app-level environment
 * @returns {{ok: boolean, code: number|null}}
 */
export function runMigration(step, env, databaseUrls = null) {
  const source = databaseUrls ?? env;
  const databaseUrl = source?.[step.databaseUrlSource];
  if (!databaseUrl) {
    process.stderr.write(
      `[platform-migrate] ${step.workspace} needs ${step.databaseUrlSource}; it is not set\n`,
    );
    return { ok: false, code: null };
  }

  const childEnv = { ...env, DATABASE_URL: databaseUrl };
  // The service's own `prisma:migrate` script is `prisma migrate deploy`.
  const args = ['run', 'prisma:migrate', '--workspace', step.workspace];
  process.stdout.write(`[platform-migrate] ${step.workspace}\n`);

  if (DRY_RUN) {
    process.stdout.write(`[platform-migrate] would run: npm ${args.join(' ')}\n`);
    return { ok: true, code: 0 };
  }

  const result = spawnSync('npm', args, {
    env: childEnv,
    stdio: 'inherit',
    cwd: process.cwd(),
  });
  return { ok: result.status === 0, code: result.status };
}

function main() {
  const env = process.env;
  const environment = resolveEnvironment(readEnvironmentId());
  const databaseUrls = resolveDatabaseUrls(env, { environment });
  for (const step of MIGRATION_STEPS) {
    if (!databaseUrls[step.databaseUrlSource]) {
      const sourceNames = environment.sourceNames;
      process.stderr.write(
        `[platform-migrate] ${step.workspace} needs ${step.databaseUrlSource}; it is not set. ` +
          `Set the ${environment.label} source secret(s) ` +
          `${[sourceNames.tasksDatabaseUrl, sourceNames.budgetDatabaseUrl, sourceNames.contentSchedulerDatabaseUrl].join(', ')} ` +
          '(the migration derives the schema-qualified URL from them), or set ' +
          `${step.databaseUrlSource} directly.\n`,
      );
      process.exit(1);
    }
    const { ok } = runMigration(step, env, databaseUrls);
    if (!ok) {
      process.stderr.write(
        `[platform-migrate] migration failed for ${step.workspace}; release aborted\n`,
      );
      process.exit(1);
    }
  }
  process.stdout.write('[platform-migrate] all platform migrations applied\n');
}

const invokedDirectly = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (invokedDirectly) {
  main();
}
