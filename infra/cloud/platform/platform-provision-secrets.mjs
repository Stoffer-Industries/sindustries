#!/usr/bin/env node
/**
 * platform-provision-secrets.mjs — provision the consolidated Fly staging
 * platform (task 219fb673) from the staging GitHub environment secrets.
 *
 * WHY THIS EXISTS
 * ---------------
 * The consolidated platform app (`sindustries-platform-staging`) needs
 * twenty-two app-level values before it can boot: three database URLs, six
 * Redis URLs, two approval-service credentials, the content-scheduler base
 * URL, and three CORS allow-lists. Until now those values
 * were registered out of band by hand, and the CI guard only checked that
 * the app EXISTS:
 *
 *     .github/workflows/deploy-staging-platform.yml
 *     -> "Check that the platform app is provisioned"
 *
 * So an app created without its secrets was deployable, the supervisor
 * refused to start ("refusing to start: missing app-level secrets"), and
 * the deploy failed with a crash loop that looked like a platform bug.
 *
 * The values themselves are not readable from a developer's machine: Fly
 * exposes per-secret digests, not values, and the local
 * `infra/cloud/.env.local` does NOT reproduce the live staging apps (its
 * Redis entries disagree with the live inventory — the live apps carry ONE
 * Redis instance, the local file carries two). The one place the live
 * staging values ARE readable is the `staging` GitHub environment, because
 * that is where they were written.
 *
 * So the mapping below is the source of record: staging GitHub environment
 * secret -> platform app-level Fly secret. The values are read in the
 * workflow, mapped here, and handed to `flyctl secrets set` WITHOUT ever
 * being printed, logged, committed or passed through a shell.
 *
 * THE NINETEEN NAMES
 * ------------------
 * The names are settled by the live Fly secret inventory (task 219fb673,
 * 2026-11-06): every live per-service app's secret names, plus the
 * `PLATFORM_*` indirection the supervisor maps onto each child
 * (`infra/cloud/platform/platform-services.mjs`). The registry is the
 * contract; this file only fills it in.
 *
 *   PLATFORM_TASKS_API_DATABASE_URL                     <- tasks-api DATABASE_URL
 *   PLATFORM_BUDGET_API_DATABASE_URL                    <- budget-api DATABASE_URL
 *   PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL         <- content-scheduler/worker DATABASE_URL
 *   PLATFORM_TASKS_API_REDIS_URL                        <- tasks-api REDIS_URL
 *   PLATFORM_CONTENT_SCHEDULER_API_REDIS_URL            <- content-scheduler-api REDIS_URL
 *   PLATFORM_AUTO_POST_WORKER_REDIS_URL                 <- worker REDIS_URL
 *   PLATFORM_TASKS_API_CONTENT_SCHEDULER_REDIS_URL          (same live value)
 *   PLATFORM_CONTENT_SCHEDULER_API_CONTENT_SCHEDULER_REDIS_URL (same live value)
 *   PLATFORM_AUTO_POST_WORKER_CONTENT_SCHEDULER_REDIS_URL     (same live value)
 *   PLATFORM_CONTENT_SCHEDULER_API_BASE_URL             (public URL, no secret value)
 *   PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS             (environment manifest)
 *   PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS            (environment manifest)
 *   PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS (environment manifest)
 *   TASKS_API_APPROVAL_SERVICE_CREDENTIALS              <- approval credential (inherited)
 *   CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS   <- approval credential (inherited)
 *   PLATFORM_TASKS_API_CLERK_SECRET_KEY                <- Tasks Clerk server key
 *   PLATFORM_TASKS_API_CLERK_ISSUER                    <- Tasks Clerk issuer
 *   PLATFORM_TASKS_API_CLERK_AUTHORIZED_USERS          <- Tasks Clerk user allow-list
 *   PLATFORM_TASKS_API_CLERK_AUTHORIZED_PARTIES        (environment manifest)
 *   PLATFORM_CONTENT_SCHEDULER_API_CLERK_SECRET_KEY    <- Scheduler Clerk server key
 *   PLATFORM_CONTENT_SCHEDULER_API_CLERK_ISSUER        <- Scheduler Clerk issuer
 *   PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS  <- Scheduler Clerk user allow-list
 *   PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES (environment manifest)
 *
 * The two approval credentials keep their own names: they are inherited by
 * every child through the app environment, not mapped through a
 * `PLATFORM_*` source. Their VALUES are the raw tokens held in the staging
 * environment; the services expect a JSON array of
 * `{token, actor, approvalTypes}` (see the per-service env examples), so
 * the token is wrapped into that shape here.
 *
 * THE DATABASE MAPPING — WRITE-CAPABLE SOURCES ONLY
 * --------------------------------------------------
 * The three staging databases are ONE Neon database with THREE schemas
 * (`tasks_api`, `budget_api`, `content_scheduler`), confirmed by Quinn on
 * task 219fb673.
 *
 * Every database source below MUST be a write-capable DSN. The platform
 * runs `prisma migrate deploy` from the deploy workflow, before
 * `flyctl deploy`, and the services write normally, so a read-only role
 * cannot satisfy the contract: the first deploy would fail in the
 * migration phase, and even with migrations skipped the service could not
 * perform a normal write.
 *
 * That rules out the database drill's `TASKS_API_SOURCE_DSN` and
 * `CONTENT_SCHEDULER_API_SOURCE_DSN`: those are the drill's READ-ONLY source DSNs
 * (.github/workflows/cloud-staging-db-drill.yml and
 * docs/runbooks/staging-database-migration-restore.md §1), and using them
 * here would discover the read-only role only on the first live deploy.
 * The sources are therefore the dedicated, write-capable staging DSNs —
 * `STAGING_TASKS_API_DATABASE_URL` and `STAGING_BUDGET_API_DATABASE_URL` —
 * and the script FAILS CLOSED when either is absent rather than falling
 * back to a read-only DSN.
 *
 * The staging environment exposes no dedicated content-scheduler DSN, so
 * that schema's URL is derived from the tasks-api DSN by setting the
 * `schema` query parameter to `content_scheduler` — same database,
 * different schema. The schema parameter is set explicitly for every
 * service, because Prisma picks the schema from the URL and a DSN without
 * one silently resolves to `public`.
 *
 * The credential-bearing part of a DSN is never re-encoded: the schema
 * parameter is rewritten textually, so a password containing reserved
 * characters survives the round trip untouched.
 *
 * THE CLI SEAM
 * ------------
 * Every process spawn and every log line goes through the IO object built
 * by `createIo()`. The CLI-level test drives the REAL code path with a
 * stubbed `flyctl` and asserts on exactly what the script would print —
 * which is what makes "no secret value reaches stdout/stderr" a checked
 * property rather than a hope.
 */

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { looksLikeRedisUrl } from './platform-services.mjs';
import { redactOutput } from './redact-output.mjs';
import {
  DEFAULT_ENVIRONMENT_ID,
  PLATFORM_ENVIRONMENTS,
  approvalCredentialContracts,
  assertEnvironmentManifest,
  assertEnvironmentValues,
  getPlatformEnvironment,
  requiredDatabaseSourceNames,
  requiredSourceNames,
} from './platform-environments.mjs';
import {
  TASKS_APPROVAL_TYPES,
  buildMergedApprovalCredentials,
} from './platform-approval-credentials.mjs';

export const PLATFORM_APP = PLATFORM_ENVIRONMENTS.staging.platformApp;
export const DEFAULT_ORG = 'personal';

/**
 * The staging GitHub environment secrets that carry the live values.
 *
 * The two database sources are write-capable on purpose — see the header
 * block. `contentSchedulerDatabaseUrl` is optional: when it is absent the
 * content-scheduler schema is derived from the tasks-api DSN (one Neon
 * database, three schemas).
 *
 * The approval-credential sources are NOT here: they belong to the
 * `approvalCredentials` contract, which owns the actor set as well as
 * the source names (task 3c004590). Two copies of an actor list are two
 * copies that can disagree.
 */
export const SOURCE_NAMES = { ...PLATFORM_ENVIRONMENTS.staging.sourceNames };

/**
 * The staging approval-credential source names, by service.
 *
 * The credential sources belong to the manifest's
 * `approvalCredentials` contract (task 3c004590), so they are read from
 * there rather than restated here.
 */
export const CREDENTIAL_SOURCE_NAMES = Object.fromEntries(
  Object.entries(approvalCredentialContracts(PLATFORM_ENVIRONMENTS.staging)).map(
    ([service, contract]) => [
      service,
      {
        platformToken: contract.platformTokenSource,
        operatorCredentials: contract.operatorCredentialsSource,
      },
    ],
  ),
);

/**
 * The database sources that must be present and write-capable.
 *
 * The script fails closed when one of them is missing: there is no
 * read-only fallback, because a read-only role cannot run the platform's
 * migrations and would be discovered only on the first live deploy.
 */
export const REQUIRED_DATABASE_SOURCES = requiredDatabaseSourceNames(
  PLATFORM_ENVIRONMENTS.staging,
);

/**
 * The public base URL tasks-api and the auto-post worker use to reach
 * content-scheduler-api. No service reads it today (it is in the env
 * contract for parity), so it is registered as a plain value, not sourced
 * from a secret.
 */
export const DEFAULT_CONTENT_SCHEDULER_API_BASE_URL =
  PLATFORM_ENVIRONMENTS.staging.apiBaseUrls.contentSchedulerApi;

/**
 * The actors the staging service credentials act as.
 *
 * The platform's own validation actor comes from the manifest's
 * approval-credential contract, which is the single owner of the actor
 * set (task 3c004590).
 */
export const TASKS_APPROVAL_ACTOR =
  approvalCredentialContracts(PLATFORM_ENVIRONMENTS.staging).tasks.platformActor;
export const SCHEDULER_APPROVAL_ACTOR =
  approvalCredentialContracts(PLATFORM_ENVIRONMENTS.staging).contentScheduler.platformActor;

/**
 * The app-level secret names the consolidated platform app must carry.
 *
 * The NAMES are environment-independent — the same twenty-two names on
 * staging and on production — because the supervisor and the children
 * read the same variables in both. Only the VALUES differ, and the values
 * come from the environment manifest.
 *
 * This list exists so that the Slice D evidence gate can ask "does the
 * production app actually carry these secrets?" without restating them.
 * A checker that carries its own copy of the expected names can agree
 * with a drifted provisioner, which is the defect class the DNS gates
 * were fixed for. The list is therefore exported from the provisioner
 * that registers them, and {@link buildPlatformSecretPayload} is bound to
 * it: a payload may never carry a name outside this list, and a payload
 * built from a complete set of sources must carry every name in it.
 */
export const PLATFORM_SECRET_NAMES = Object.freeze([
  // Database URLs — one per schema, all write-capable.
  'PLATFORM_TASKS_API_DATABASE_URL',
  'PLATFORM_BUDGET_API_DATABASE_URL',
  'PLATFORM_BUDGET_API_CLERK_SECRET_KEY',
  'PLATFORM_BUDGET_API_AKAHU_CLIENT_ID',
  'PLATFORM_BUDGET_API_AKAHU_CLIENT_SECRET',
  'PLATFORM_BUDGET_API_AKAHU_REDIRECT_URI',
  'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL',
  // Redis — every live app shares the one value, so all six names take it.
  'PLATFORM_TASKS_API_REDIS_URL',
  'PLATFORM_TASKS_API_CONTENT_SCHEDULER_REDIS_URL',
  'PLATFORM_CONTENT_SCHEDULER_API_REDIS_URL',
  'PLATFORM_CONTENT_SCHEDULER_API_CONTENT_SCHEDULER_REDIS_URL',
  'PLATFORM_AUTO_POST_WORKER_REDIS_URL',
  'PLATFORM_AUTO_POST_WORKER_CONTENT_SCHEDULER_REDIS_URL',
  // Approval credentials — inherited names, unchanged.
  'TASKS_API_APPROVAL_SERVICE_CREDENTIALS',
  'CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS',
  // The content-scheduler public base URL the tasks API and the
  // auto-post worker call.
  'PLATFORM_CONTENT_SCHEDULER_API_BASE_URL',
  // The CORS allow-lists the supervisor requires.
  'PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS',
  'PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS',
  'PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS',
  // Tasks browser authentication. Parties come from the same manifest-owned
  // frontend origins as CORS; the credential, issuer and user allow-list are
  // Quinn-owned GitHub Environment sources.
  'PLATFORM_TASKS_API_CLERK_SECRET_KEY',
  'PLATFORM_TASKS_API_CLERK_ISSUER',
  'PLATFORM_TASKS_API_CLERK_AUTHORIZED_USERS',
  'PLATFORM_TASKS_API_CLERK_AUTHORIZED_PARTIES',
  // Content Scheduler browser authentication (task 7f3ba2e1 slice 3).
  // Same shape as the Tasks contract above: the verification material, the
  // issuer and the subject mapping are Quinn-owned GitHub Environment
  // sources, and the authorized parties are the environment's own Mission
  // Control origin — the same list the scheduler's CORS allow-list names,
  // so the browser origin contract cannot drift between the two.
  'PLATFORM_CONTENT_SCHEDULER_API_CLERK_SECRET_KEY',
  'PLATFORM_CONTENT_SCHEDULER_API_CLERK_ISSUER',
  'PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS',
  'PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
]);

/**
 * Resolve the environment a payload is built for.
 *
 * Accepts an environment id (the CLI's `--environment` value) or an
 * already-resolved manifest object (a caller that has one in hand).
 *
 * @param {string|object} [environment]
 * @returns {object} the manifest entry
 */
export function resolveEnvironment(environment) {
  if (environment === undefined || environment === null) {
    return getPlatformEnvironment(DEFAULT_ENVIRONMENT_ID);
  }
  if (typeof environment === 'string') {
    return getPlatformEnvironment(environment);
  }
  assertEnvironmentManifest(environment);
  return environment;
}

/**
 * Build the IO seam: the process spawner and the log sinks.
 *
 * Defaults are the real process; the CLI-level test overrides them with a
 * stubbed `flyctl` and in-memory log sinks.
 *
 * @param {object} [overrides]
 * @param {Record<string, string|undefined>} [overrides.env]
 * @param {Function} [overrides.spawn]
 * @param {(message: string) => void} [overrides.log]
 * @param {(message: string) => void} [overrides.errorLog]
 * @returns {{env: Record<string, string|undefined>, spawn: Function, log: Function, errorLog: Function}}
 */
export function createIo(overrides = {}) {
  return {
    env: overrides.env ?? process.env,
    spawn: overrides.spawn ?? spawnSync,
    log: overrides.log ?? ((message) => console.log(message)),
    errorLog: overrides.errorLog ?? ((message) => console.error(message)),
  };
}

/**
 * Read one required value-taking CLI option without consuming another flag.
 *
 * @param {string[]} argv
 * @param {number} index
 * @param {string} option
 * @returns {string}
 */
export function requireOptionValue(argv, index, option) {
  const value = argv[index + 1];
  if (!value || value.startsWith('-')) {
    throw new Error(`${option} requires a value`);
  }
  return value;
}

/**
 * Parse a `label=value,label=value` list into its entries.
 *
 * The health probe's `HEALTH_PROBE_DATABASES` / `HEALTH_PROBE_REDIS`
 * secrets use this shape (`content-scheduler=rediss://…`). A bare value
 * with no label is accepted as a single entry with an empty label.
 *
 * @param {string} raw
 * @returns {{label: string, value: string}[]}
 */
export function parseLabeledEntries(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf('=');
      if (separator === -1) return { label: '', value: entry };
      return { label: entry.slice(0, separator).trim(), value: entry.slice(separator + 1).trim() };
    })
    .filter((entry) => entry.value !== '');
}

/**
 * Pick the single Redis URL out of the health probe's Redis secret.
 *
 * The live staging apps all carry ONE Redis instance — confirmed by Fly's
 * own per-secret digests being equal across every Redis secret on every
 * app — so a probe secret with several DISTINCT values cannot be mapped
 * without guessing, and guessing would point a child at the wrong
 * instance. Fail loudly instead.
 *
 * @param {string} raw
 * @returns {string} the Redis URL
 */
export function pickRedisUrl(raw) {
  const entries = parseLabeledEntries(raw);
  if (entries.length === 0) {
    throw new Error('no Redis URL found in the Redis source secret');
  }
  const distinct = [...new Set(entries.map((entry) => entry.value))];
  if (distinct.some((value) => !looksLikeRedisUrl(value))) {
    throw new Error(
      'the Redis source secret does not contain a usable redis:// or rediss:// URL',
    );
  }
  if (distinct.length > 1) {
    throw new Error(
      `the Redis source secret holds ${distinct.length} distinct URLs (labels: ${entries
        .map((entry) => entry.label || '(unlabelled)')
        .join(', ')}) — one live instance is expected, so this cannot be mapped safely`
    );
  }
  return distinct[0];
}

/**
 * Rewrite a Postgres DSN so it names `schema`, keeping every other query
 * parameter and the credential part of the URL byte-for-byte.
 *
 * The rewrite is textual on purpose: `new URL(...).toString()` re-encodes
 * the password, which can change it for DSNs whose password contains
 * reserved characters.
 *
 * @param {string} dsn
 * @param {string} schema
 * @returns {string} the DSN with the schema parameter set
 */
export function deriveDatabaseUrl(dsn, schema) {
  if (typeof dsn !== 'string' || dsn.trim() === '') {
    throw new Error('empty database URL');
  }
  const value = dsn.trim();
  if (!/^postgres(ql)?:\/\//i.test(value)) {
    throw new Error('database URL is not a postgres:// URL');
  }
  const separator = value.indexOf('?');
  const base = separator === -1 ? value : value.slice(0, separator);
  const query = separator === -1 ? '' : value.slice(separator + 1);
  const kept = query
    .split('&')
    .filter(Boolean)
    .filter((param) => !/^schema=/i.test(param));
  kept.push(`schema=${schema}`);
  return `${base}?${kept.join('&')}`;
}

/**
 * Build a service's approval credential array.
 *
 * The array is the MERGE of the platform's own validation actor and the
 * operator actor set the manifest declares. It used to be a one-entry
 * array holding only the platform actor, and `flyctl secrets set`
 * REPLACED the live secret with it — so every merge to `main` silently
 * wiped the agent registrations and every agent write on production then
 * failed with `401 AUTH_REQUIRED` (task 3c004590).
 *
 * The merge is exact: the operator array must carry precisely the
 * declared actors, each with precisely the declared approval types. A
 * missing actor, an unknown actor, a widened scope or a shared token
 * throws, and the payload never reaches Fly.
 *
 * @param {object} options
 * @param {object} options.contract  the manifest's contract for the service
 * @param {string} options.platformToken  the platform actor's token
 * @param {string} options.operatorRaw  the raw operator credential array
 * @param {string} [options.serviceLabel]
 * @returns {{value: string, actors: string[]}}
 */
export function buildServiceCredentials(options) {
  const { contract, platformToken, operatorRaw } = options;
  const serviceLabel = options.serviceLabel ?? 'service';
  return buildMergedApprovalCredentials({
    contract,
    platformToken,
    operatorRaw,
    serviceLabel,
    allowedApprovalTypes:
      serviceLabel === 'tasks' ? [...TASKS_APPROVAL_TYPES] : null,
  });
}

/**
 * Mask anything that could be a credential before it is written to a log.
 *
 * The staging GitHub environment masks its OWN secret values in the CI log,
 * but not the values this script DERIVES: a schema-rewritten DSN, a
 * JSON-wrapped approval token. So anything the script echoes back from the
 * `flyctl` child process goes through here first.
 *
 * The rules themselves live in `redact-output.mjs`, which the operator
 * script `infra/cloud/bin/status` also uses: two operator surfaces show
 * flyctl's output, and they used to carry DIFFERENT masking rules, so a
 * credential shape one of them did not know about printed in the clear
 * (a `postgres://` DSN and an `Authorization: Bearer ***` header both
 * did). One module, one set of rules - see that module for the covered
 * shapes.
 *
 * Re-exported from here so existing importers of this module keep
 * working.
 *
 * @param {string} text
 * @returns {string}
 */
export { redactOutput };

/**
 * Build the platform app's secret payload from the staging environment.
 *
 * @param {Record<string, string|undefined>} env  the staging environment
 * @param {object} [options]
 * @returns {{secrets: {name: string, value: string, source: string}[], missing: string[], notes: string[]}}
 */
export function buildPlatformSecretPayload(env = {}, options = {}) {
  const environment = resolveEnvironment(options.environment);
  const sourceNames = environment.sourceNames;
  const schemas = environment.schemas;
  const {
    contentSchedulerApiBaseUrl = environment.apiBaseUrls.contentSchedulerApi,
  } = options;

  const secrets = [];
  const missing = [];
  const notes = [];

  const tasksDsn = env[sourceNames.tasksDatabaseUrl];
  const budgetDsn = env[sourceNames.budgetDatabaseUrl];
  const schedulerDsn = env[sourceNames.contentSchedulerDatabaseUrl];
  const redisRaw = env[sourceNames.redisUrl];
  const clerkSecretKey = env[sourceNames.clerkSecretKey];
  const akahuSources = [
    sourceNames.akahuClientId,
    sourceNames.akahuClientSecret,
    sourceNames.akahuRedirectUri,
  ];
  const akahuValues = akahuSources.map((name) => env[name]);
  const akahuConfiguredCount = akahuValues.filter(Boolean).length;
  if (akahuConfiguredCount > 0 && akahuConfiguredCount < akahuSources.length) {
    missing.push(...akahuSources.filter((name, index) => !akahuValues[index]));
  }

  // Requiredness belongs to the manifest. Enforce the list generically so
  // adding a required source cannot become documentation-only metadata.
  for (const name of requiredSourceNames(environment)) {
    if (!env[name]) missing.push(name);
  }

  // --- database URLs -------------------------------------------------
  // Write-capable sources only. A missing source is a hard stop: there is
  // deliberately no read-only fallback, because a read-only role cannot
  // run the platform's migrations or a normal service write.
  // The optional content-scheduler source is derived from tasks-api when it
  // is absent. Requiredness comes only from `requiredSourceNames` above.

  if (tasksDsn) {
    secrets.push({
      name: 'PLATFORM_TASKS_API_DATABASE_URL',
      value: deriveDatabaseUrl(tasksDsn, schemas.tasks),
      source: sourceNames.tasksDatabaseUrl,
    });
  }
  if (budgetDsn) {
    secrets.push({
      name: 'PLATFORM_BUDGET_API_DATABASE_URL',
      value: deriveDatabaseUrl(budgetDsn, schemas.budget),
      source: sourceNames.budgetDatabaseUrl,
    });
  }
  if (schedulerDsn) {
    secrets.push({
      name: 'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL',
      value: deriveDatabaseUrl(schedulerDsn, schemas.contentScheduler),
      source: sourceNames.contentSchedulerDatabaseUrl,
    });
  } else if (tasksDsn) {
    // One Neon database, three schemas (Quinn, task 219fb673): the
    // content-scheduler schema lives in the same database as tasks_api.
    secrets.push({
      name: 'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL',
      value: deriveDatabaseUrl(tasksDsn, schemas.contentScheduler),
      source: `${sourceNames.tasksDatabaseUrl} (schema=${schemas.contentScheduler})`,
    });
    notes.push(
      'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL is derived from the tasks-api DSN with schema=content_scheduler; ' +
        `register the ${environment.label} environment secret ${sourceNames.contentSchedulerDatabaseUrl} to set it explicitly.`
    );
  }

  // --- redis --------------------------------------------------------
  let redisUrl = null;
  if (redisRaw) {
    try {
      redisUrl = pickRedisUrl(redisRaw);
    } catch (error) {
      throw new Error(`${sourceNames.redisUrl}: ${error.message}`);
    }
  }
  if (redisUrl) {
    // Every live Redis secret on every live app carries the SAME value
    // (equal Fly digests), so all six names take it. Registering all six
    // reproduces the live per-service apps exactly.
    for (const name of [
      'PLATFORM_TASKS_API_REDIS_URL',
      'PLATFORM_TASKS_API_CONTENT_SCHEDULER_REDIS_URL',
      'PLATFORM_CONTENT_SCHEDULER_API_REDIS_URL',
      'PLATFORM_CONTENT_SCHEDULER_API_CONTENT_SCHEDULER_REDIS_URL',
      'PLATFORM_AUTO_POST_WORKER_REDIS_URL',
      'PLATFORM_AUTO_POST_WORKER_CONTENT_SCHEDULER_REDIS_URL',
    ]) {
      secrets.push({ name, value: redisUrl, source: sourceNames.redisUrl });
    }
  }

  // --- approval credentials (merged, never replaced) ---------------
  // Each service's credential array is the MERGE of the platform's own
  // validation actor and the operator actor set the manifest declares.
  //
  // It used to be a ONE-entry array holding only the platform actor, and
  // `flyctl secrets set` replaced the live secret with it. Because the
  // platform deploy workflow runs on every merge to `main`, every routine
  // merge silently wiped the agent registrations and every agent write
  // on production then failed with `401 AUTH_REQUIRED` (task 3c004590).
  //
  // The merge is driven entirely by the manifest's contract: the
  // provisioner holds no actor list of its own, so a new actor is
  // registered by changing the contract and the operator array together,
  // and nothing else. A missing, malformed, unknown or over-scoped
  // operator array throws here, BEFORE any Fly mutation.
  for (const [service, contract] of Object.entries(
    approvalCredentialContracts(environment),
  )) {
    if (!PLATFORM_SECRET_NAMES.includes(contract.targetSecret)) {
      throw new Error(
        `the ${service} approval credential contract targets "${contract.targetSecret}", ` +
          'which is not a canonical platform secret name',
      );
    }
    const platformToken = env[contract.platformTokenSource];
    const operatorRaw = env[contract.operatorCredentialsSource];
    // A MISSING source is reported through the `missing` list (the
    // manifest owns requiredness); a MALFORMED or mismatched one throws
    // here. Both stop the deploy before any Fly mutation.
    if (!platformToken) continue;
    if (!operatorRaw && contract.operatorCredentialsRequired !== false) continue;
    const merged = buildServiceCredentials({
      contract,
      platformToken,
      operatorRaw,
      serviceLabel: service,
    });
    secrets.push({
      name: contract.targetSecret,
      value: merged.value,
      source: `${contract.operatorCredentialsSource} + ${contract.platformTokenSource}`,
    });
  }

  // --- Clerk API verification secret -------------------------------
  if (clerkSecretKey) {
    secrets.push({
      name: 'PLATFORM_BUDGET_API_CLERK_SECRET_KEY',
      value: clerkSecretKey,
      source: sourceNames.clerkSecretKey,
    });
  }

  // --- Akahu --------------------------------------------------------
  // Akahu is optional for the platform, but partial configuration is an
  // error: the mobile OAuth flow needs all three values.
  if (akahuConfiguredCount === akahuSources.length) {
    for (const [name, value, source] of [
      ['PLATFORM_BUDGET_API_AKAHU_CLIENT_ID', akahuValues[0], sourceNames.akahuClientId],
      ['PLATFORM_BUDGET_API_AKAHU_CLIENT_SECRET', akahuValues[1], sourceNames.akahuClientSecret],
      ['PLATFORM_BUDGET_API_AKAHU_REDIRECT_URI', akahuValues[2], sourceNames.akahuRedirectUri],
    ]) {
      secrets.push({ name, value, source });
    }
  }

  // --- public base URL ----------------------------------------------
  if (contentSchedulerApiBaseUrl) {
    secrets.push({
      name: 'PLATFORM_CONTENT_SCHEDULER_API_BASE_URL',
      value: contentSchedulerApiBaseUrl,
      source: 'workflow default (public URL, not a secret value)',
    });
  }

  // The supervisor requires these three values. Register them from the
  // selected manifest so production cannot inherit the staging TOML values.
  for (const [name, origins] of [
    ['PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS', environment.corsAllowedOrigins.tasksApi],
    ['PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS', environment.corsAllowedOrigins.budgetApi],
    [
      'PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS',
      environment.corsAllowedOrigins.contentSchedulerApi,
    ],
  ]) {
    secrets.push({
      name,
      value: origins.join(','),
      source: `${environment.label} environment manifest (CORS origins)`,
    });
  }

  // Tasks browser authentication. The authorized parties intentionally use
  // the Tasks CORS origins: both contracts name the browser origins allowed
  // to call this API, so keeping a second hand-maintained list would drift.
  for (const [name, value, source] of [
    [
      'PLATFORM_TASKS_API_CLERK_SECRET_KEY',
      env[sourceNames.tasksClerkSecretKey],
      sourceNames.tasksClerkSecretKey,
    ],
    [
      'PLATFORM_TASKS_API_CLERK_ISSUER',
      env[sourceNames.tasksClerkIssuer],
      sourceNames.tasksClerkIssuer,
    ],
    [
      'PLATFORM_TASKS_API_CLERK_AUTHORIZED_USERS',
      env[sourceNames.tasksClerkAuthorizedUsers],
      sourceNames.tasksClerkAuthorizedUsers,
    ],
    [
      'PLATFORM_TASKS_API_CLERK_AUTHORIZED_PARTIES',
      environment.corsAllowedOrigins.tasksApi.join(','),
      `${environment.label} environment manifest (Tasks browser origins)`,
    ],
  ]) {
    if (value) secrets.push({ name, value, source });
  }

  // Content Scheduler browser authentication (task 7f3ba2e1 slice 3).
  //
  // The authorized parties are the environment's own Mission Control
  // origin, NOT a second hand-maintained list: the scheduler's Clerk
  // `azp` contract and its CORS allow-list both name the browser origins
  // allowed to call this API, so deriving one from the other keeps them
  // from drifting apart.
  for (const [name, value, source] of [
    [
      'PLATFORM_CONTENT_SCHEDULER_API_CLERK_SECRET_KEY',
      env[sourceNames.contentSchedulerClerkSecretKey],
      sourceNames.contentSchedulerClerkSecretKey,
    ],
    [
      'PLATFORM_CONTENT_SCHEDULER_API_CLERK_ISSUER',
      env[sourceNames.contentSchedulerClerkIssuer],
      sourceNames.contentSchedulerClerkIssuer,
    ],
    [
      'PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS',
      env[sourceNames.contentSchedulerClerkAuthorizedUsers],
      sourceNames.contentSchedulerClerkAuthorizedUsers,
    ],
    [
      'PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
      environment.corsAllowedOrigins.contentSchedulerApi.join(','),
      `${environment.label} environment manifest (Content Scheduler browser origins)`,
    ],
  ]) {
    if (value) secrets.push({ name, value, source });
  }

  // Fail closed BEFORE anything is registered: a production payload that
  // carries a staging/dev hostname, a placeholder or a localhost address
  // must never reach Fly (task fb1240c0).
  assertEnvironmentValues(environment, secrets);

  // Bind this payload to the canonical name list the Slice D evidence
  // gate reads. Two directions, because either one alone leaves a hole:
  // a payload may never carry a name the list does not name (the list
  // would be stale), and a payload built from a COMPLETE set of sources
  // must carry every name in the list (a name that silently stopped
  // being registered would leave the gate asserting a secret the app
  // never receives). An incomplete payload is allowed to be short — that
  // is what `missing` reports — but it may never be wrong.
  const emitted = new Set(secrets.map((secret) => secret.name));
  const unexpected = [...emitted].filter((name) => !PLATFORM_SECRET_NAMES.includes(name));
  if (unexpected.length > 0) {
    throw new Error(
      `the payload carries secret name(s) the canonical list does not name: ${unexpected.join(', ')}`,
    );
  }
  if (missing.length === 0) {
    const expectedNames = PLATFORM_SECRET_NAMES.filter((name) => {
      if (environment.id !== 'production' && name === 'PLATFORM_BUDGET_API_CLERK_SECRET_KEY') {
        return false;
      }
      // Akahu is an optional integration. Once either credential is supplied,
      // partial configuration is rejected above and a complete configuration
      // must emit all three names. With no credentials, the platform should
      // remain bootable without inventing empty Fly secrets.
      if (
        akahuConfiguredCount === 0 &&
        [
          'PLATFORM_BUDGET_API_AKAHU_CLIENT_ID',
          'PLATFORM_BUDGET_API_AKAHU_CLIENT_SECRET',
          'PLATFORM_BUDGET_API_AKAHU_REDIRECT_URI',
        ].includes(name)
      ) {
        return false;
      }
      return true;
    });
    const absent = expectedNames.filter((name) => !emitted.has(name));
    if (absent.length > 0) {
      throw new Error(
        `a payload built from complete sources is missing secret name(s): ${absent.join(', ')}`,
      );
    }
  }

  return { secrets, missing: [...new Set(missing)], notes };
}

/**
 * Run `flyctl` and capture its output.
 *
 * The child's output is captured rather than inherited so that nothing the
 * child prints can be echoed by this script: a derived secret value
 * (a schema-rewritten DSN, a JSON-wrapped approval token) is not masked
 * by GitHub, so the script never re-emits anything it did not construct
 * itself.
 *
 * @param {string[]} args
 * @param {object} io
 * @returns {{status: number, stdout: string, stderr: string}}
 */
function flyctl(args, io) {
  const result = io.spawn('flyctl', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    io.errorLog(`::error::flyctl could not be run: ${result.error.message}`);
    return { status: 1, stdout: '', stderr: '' };
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/**
 * Does the Fly app exist?
 *
 * The org is passed to the list call: `flyctl apps list` without `--org`
 * acts on the CLI's ACTIVE org, so with a different active org the app
 * looks absent and the create collides with an app that already exists.
 *
 * @param {string} app
 * @param {object} [io]
 * @param {string} [org]
 * @returns {boolean}
 */
export function appExists(app, io = createIo(), org = DEFAULT_ORG) {
  const args = ['apps', 'list', '--json'];
  if (org) args.push('--org', org);
  const { status, stdout } = flyctl(args, io);
  if (status !== 0 || !stdout) {
    io.log(`Could not read the Fly app list (exit ${status}) — assuming ${app} is absent`);
    return false;
  }
  try {
    const apps = JSON.parse(stdout);
    // Fly's `apps list --json` schema uses `Name`; some sandboxed CLIs
    // return `name`. Tolerate both, and match EXACTLY: a same-prefix app
    // (`<app>-extra`) is not this app.
    return apps.some((entry) => (entry?.Name ?? entry?.name) === app);
  } catch {
    io.log(`Could not parse the Fly app list — assuming ${app} is absent`);
    return false;
  }
}

/**
 * Create the Fly app when it does not exist yet.
 *
 * The app name is passed POSITIONALLY: `flyctl apps create <name>`. The
 * pinned flyctl 0.4.102 accepts `--name`, `--generate-name`, `--network`,
 * `--machines`, `--yes`, `--save`, `--org` and `--json` — and no
 * `--region`, so a `--region` flag fails on the unknown flag before the
 * app is created. The region belongs to `platform.fly.toml`'s
 * `primary_region`, not to the create command.
 *
 * @param {string} app
 * @param {string} org
 * @param {object} [io]
 * @returns {number} exit code
 */
export function ensureApp(app, org, io = createIo()) {
  if (appExists(app, io, org)) {
    io.log(`Fly app ${app} already exists`);
    return 0;
  }
  io.log(`Fly app ${app} does not exist — creating it in org ${org}`);
  const { status, stderr } = flyctl(['apps', 'create', app, '--org', org, '--yes'], io);
  if (status !== 0) {
    io.errorLog(
      `::error::flyctl apps create ${app} failed with exit code ${status}` +
        (stderr ? `\n${redactOutput(stderr)}` : '')
    );
    return status;
  }
  io.log(`Fly app ${app} created`);
  return 0;
}

/**
 * Register the payload on the Fly app.
 *
 * The values are set DIRECTLY, not with `--stage`.
 *
 * `--stage` holds the values for the next release, and on the live
 * platform Machine that never happened: the deploy created the canary
 * Machine, and that Machine still carried the placeholder
 * (`REPLACE_ME_SEE_QUINN_NOTES`) that had been registered out of band.
 * The platform booted with a placeholder Redis URL, tasks-api rejected it
 * as an invalid URL and crash-looped, while `fly secrets list` showed the
 * staged values sitting on the app. Setting the values directly makes
 * them the app's live values, so every Machine -- including the one the
 * deploy creates -- starts with them.
 *
 * The write is DETACHED, so it is not health-gated on the image that is
 * currently running.
 *
 * `flyctl secrets set` does not just write the values: it also restarts
 * the app's Machines, and in the flyctl the deploy workflow pins (0.4.102)
 * that restart is a full Machine deployment whose progress flyctl follows.
 * When the running image is unhealthy -- exactly the state a deploy is
 * meant to repair -- the follow fails, `flyctl secrets set` exits
 * non-zero, and the workflow aborts BEFORE the canary deploy that carries
 * the fix. That is not a hypothetical: main CI run 42366203146 on merge
 * commit 27269dbb failed in the "Provision the platform app and its
 * secrets" step for exactly this reason. The Machine was listening on the
 * supervisor's 8081 and the children's 4001/4002/4003 but not on
 * 0.0.0.0:8080 (the router did not bind), so the health-gated restart
 * could not pass and the run never reached "Deploy (canary)" -- the step
 * that would have installed the fixed image.
 *
 * `--detach` removes that coupling. Upstream flyctl 0.4.102
 * (`internal/command/secrets/secrets.go`, `DeploySecrets`) passes
 * `SkipHealthChecks: args.Detach` and `SkipDNSChecks: args.Detach ||
 * !args.CheckDNS` to the restart-only Machine deployment, so the command
 * returns once the restart is issued instead of waiting for the running
 * image to become healthy. The health gate belongs to the deploy step
 * that follows: it installs the new image and the workflow's smoke checks
 * are what decide whether the platform serves.
 *
 * The write still fails closed on a real failure: a non-zero exit from
 * flyctl (a rejected value, an auth error, an API error) is still an
 * error, and the read-back below still fails when a secret NAME did not
 * land on the app.
 *
 * @param {string} app
 * @param {{name: string, value: string}[]} secrets
 * @param {object} [io]
 * @returns {number} exit code
 */
/**
 * Find the secrets whose value would be registered as an EMPTY string.
 *
 * `flyctl secrets set NAME=` does not mean "register an empty secret" -- it
 * means "take this secret's value from stdin". In CI, stdin is not a pipe, so
 * flyctl aborts with "secret <name> expects standard input but none provided"
 * and rejects the WHOLE payload: one blank value takes down every other
 * secret in the same call.
 *
 * The name is redacted out of flyctl's own error text, which is exactly why
 * the 2026-11-26 production deploy failure (CI run 45803067694, job
 * 139853820127) was undiagnosable from the log: the step said
 * "secret [redacted] expects standard input but none provided" and nothing
 * said which of the twenty production secrets was blank.
 *
 * Only names are returned here. A secret value must never reach a log line.
 *
 * The actual mechanism behind the 2026-11-26 production failure is NOT an
 * embedded newline splitting the flyctl argv. `applySecrets` spawns flyctl
 * via Node's `spawnSync` with an argv ARRAY and no shell, and Node hands each
 * array element to the child as exactly one argv entry -- it never re-splits
 * on whitespace or newlines. A newline-bearing value therefore arrives as a
 * single `NAME=line1\nline2` entry whose value part is non-empty, which
 * flyctl accepts. What flyctl's `ParseKVStringsToMap` (0.4.102,
 * `internal/cmdutil/flags.go`) actually does is split each argv entry on the
 * FIRST `=` and read the remainder verbatim as the value -- so `NAME=` gives
 * an exactly-empty value, never flyctl's own `"-"` stdin sentinel. flyctl
 * then falls back to stdin ONLY when a secret's value is exactly the single
 * character `-` (`internal/command/secrets/set.go`), not when it is merely
 * empty. The failing run's value was `-`, not empty and not newline-bearing.
 *
 * So a value is unregisterable here for two independent reasons:
 *   1. it is empty, whitespace-only, or missing -- flyctl would receive
 *      `NAME=`, a different but also-broken shape (no value at all to set);
 *   2. it is exactly the single character `-` -- the real 2026-11-26
 *      mechanism: flyctl reads that as its own stdin sentinel and aborts the
 *      whole payload with "secret <name> expects standard input but none
 *      provided", because CI's stdin is not a pipe.
 * A newline/CR inside a value is legal for flyctl in this argv-array code
 * path and is kept here only as orthogonal hardening (a value that round-trips
 * through a shell or editor should not carry one), not because it reproduces
 * the production incident.
 *
 * @param {{name: string, value: string}[]} secrets
 * @returns {string[]} names of the secrets that cannot be registered
 */
export function findUnregisterableSecretValues(secrets) {
  return (secrets ?? [])
    .filter((secret) => {
      const value = secret?.value;
      if (typeof value !== 'string') return true;
      if (value.trim() === '') return true;
      if (value === '-') return true;
      return /[\r\n]/.test(value);
    })
    .map((secret) => secret?.name)
    .filter(Boolean);
}

export function applySecrets(app, secrets, io = createIo()) {
  const unregisterable = findUnregisterableSecretValues(secrets);
  if (unregisterable.length > 0) {
    io.errorLog(
      `::error::refusing to register ${unregisterable.length} unregisterable secret(s) on ${app}: ` +
        `${unregisterable.join(', ')}. A value that is empty, whitespace-only, or missing ` +
        'gives flyctl `NAME=` with nothing to set. A value of exactly `-` is read by flyctl as ' +
        '"take this value from stdin", which aborts the whole payload in CI where stdin is not a ' +
        'pipe. A value containing a newline or carriage return is refused as hardening, even ' +
        'though it does not split the argv in this spawn path. The value must be corrected before ' +
        'the deploy runs.'
    );
    return 1;
  }
  const args = ['secrets', 'set', '--app', app, '--detach'];
  for (const secret of secrets) args.push(`${secret.name}=${secret.value}`);
  io.log(`Registering ${secrets.length} secrets on ${app}`);
  const { status, stderr } = flyctl(args, io);
  if (status !== 0) {
    io.errorLog(
      `::error::flyctl secrets set on ${app} failed with exit code ${status}` +
        (stderr ? `\n${redactOutput(stderr)}` : '')
    );
    return status;
  }
  return verifySecretsRegistered(app, secrets, io);
}

/**
 * Read the app's registered secret names back and confirm every one of
 * them landed.
 *
 * `flyctl secrets set` exiting 0 says the command was accepted, not that
 * every name landed -- and a name that silently did not land is exactly
 * the failure this script exists to prevent.
 *
 * @param {string} app
 * @param {{name: string, value: string}[]} secrets
 * @param {object} [io]
 * @returns {number} exit code
 */
export function verifySecretsRegistered(app, secrets, io = createIo()) {
  const { status, stdout, stderr } = flyctl(['secrets', 'list', '--app', app, '--json'], io);
  if (status !== 0) {
    io.errorLog(
      `::error::could not read the secret list back from ${app} (exit ${status})` +
        (stderr ? `\n${redactOutput(stderr)}` : '')
    );
    return 1;
  }
  let registered = [];
  try {
    const parsed = JSON.parse(stdout);
    registered = (Array.isArray(parsed) ? parsed : [])
      .map((entry) => entry?.Name ?? entry?.name)
      .filter(Boolean);
  } catch {
    io.errorLog(`::error::could not parse the secret list read back from ${app}`);
    return 1;
  }
  const absent = secrets.map((secret) => secret.name).filter((name) => !registered.includes(name));
  if (absent.length > 0) {
    io.errorLog(
      `::error::${absent.length} secret(s) did not register on ${app}: ${absent.join(', ')}`,
    );
    return 1;
  }
  io.log(`Verified ${secrets.length} secret name(s) registered on ${app}`);
  return 0;
}

/**
 * CLI entry point.
 *
 * @param {string[]} [argv]
 * @param {object} [overrides] the IO overrides (env, spawn, log, errorLog)
 * @returns {number} exit code
 */
export function main(argv = process.argv.slice(2), overrides = {}) {
  const io = createIo(overrides);

  let environmentId = DEFAULT_ENVIRONMENT_ID;
  let app = null;
  let org = DEFAULT_ORG;
  let dryRun = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--app' || arg === '--environment' || arg === '--org') {
      let value;
      try {
        value = requireOptionValue(argv, index, arg);
      } catch (error) {
        io.errorLog(`::error::${error.message}`);
        return 2;
      }
      index += 1;
      if (arg === '--app') app = value;
      else if (arg === '--environment') environmentId = value;
      else org = value;
    }
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      io.log(
        'Usage: node infra/cloud/platform/platform-provision-secrets.mjs ' +
          '[--environment staging|production] [--app NAME] [--org ORG] [--dry-run]'
      );
      return 0;
    } else {
      io.errorLog(`::error::Unknown argument ${arg}`);
      return 2;
    }
  }

  let environment;
  try {
    environment = getPlatformEnvironment(environmentId);
    assertEnvironmentManifest(environment);
  } catch (error) {
    io.errorLog(`::error::${error.message}`);
    return 2;
  }

  // The app name is environment-owned. An explicit `--app` that names a
  // different app would register a production payload on a staging app (or
  // the reverse), so it is refused rather than honoured.
  if (app && app !== environment.platformApp) {
    io.errorLog(
      `::error::--app ${app} does not match the ${environment.label} environment's platform app ` +
        `(${environment.platformApp}). Refusing to provision a different app under this environment.`
    );
    return 2;
  }
  app = app ?? environment.platformApp;

  let payload;
  try {
    payload = buildPlatformSecretPayload(io.env, { environment });
  } catch (error) {
    io.errorLog(`::error::${error.message}`);
    return 1;
  }

  if (payload.missing.length > 0) {
    io.errorLog(
      `::error::Missing ${environment.label} environment secret(s): ${payload.missing.join(', ')}. ` +
        `Register them on the ${environment.githubEnvironment} GitHub environment ` +
        `(Settings > Environments > ${environment.githubEnvironment} > Environment secrets). ` +
        `The database sources (${requiredDatabaseSourceNames(environment).join(', ')}) must be WRITE-CAPABLE: the platform runs ` +
        'prisma migrate deploy from the deploy workflow and the services write normally. The database drill\'s ' +
        'read-only source DSNs (TASKS_API_SOURCE_DSN, CONTENT_SCHEDULER_API_SOURCE_DSN) are not valid sources for this app.'
    );
    return 1;
  }

  for (const note of payload.notes) io.log(`note: ${note}`);

  if (dryRun) {
    for (const secret of payload.secrets) {
      io.log(`${secret.name} <- ${secret.source}`);
    }
    io.log(`${payload.secrets.length} secrets would be registered on ${app}`);
    return 0;
  }

  const created = ensureApp(app, org, io);
  if (created !== 0) {
    io.errorLog(`::error::Could not create Fly app ${app}; secrets were not registered`);
    return created;
  }

  return applySecrets(app, payload.secrets, io);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main());
}
