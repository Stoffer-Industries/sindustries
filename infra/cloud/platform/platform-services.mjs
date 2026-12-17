/**
 * platform-services.mjs — the single source of truth for the consolidated
 * Fly staging platform (task 219fb673, "Consolidate tasks-api/budget-api/
 * auto-post-worker/content-scheduler-api onto one Fly staging machine").
 *
 * Two files consume this registry:
 *
 *   - `platform-supervisor.mjs` — builds each child's environment and
 *     spawns it inside the one Machine.
 *   - `platform-migrate.mjs`   — runs the per-service Prisma migrations
 *     from the deploy workflow, before `flyctl deploy`.
 *
 * They MUST agree on the secret names, so the mapping lives here once
 * rather than being duplicated in both.
 *
 * ---------------------------------------------------------------------------
 * Why the environment is mapped at all
 * ---------------------------------------------------------------------------
 * Fly secrets are app-scoped: every process group in one app sees the same
 * environment. Three of the four services read `DATABASE_URL`, and the
 * staging databases differ by schema (`?schema=tasks_api`, `?schema=budget_api`,
 * `?schema=content_scheduler` — one Neon database, three schemas, confirmed
 * by Quinn on task 219fb673). The platform therefore cannot hand three
 * different `DATABASE_URL` values to three children through the platform
 * itself; the differentiation has to happen inside the container.
 *
 * The app-level secret is therefore named `PLATFORM_<TARGET>_DATABASE_URL`,
 * and the supervisor maps it to the child's own `DATABASE_URL`. The services
 * keep reading exactly the variable names they read today — no service code
 * changes, no service env contract changes.
 *
 * ---------------------------------------------------------------------------
 * Deliberate deviation from the tech design
 * ---------------------------------------------------------------------------
 * The approved design (§3.3) proposes a single `PLATFORM_REDIS_URL`,
 * on the premise that "REDIS_URL is already shared by the content-scheduler
 * API and the worker today". Quinn's answer to Q2 explicitly made that
 * premise conditional: *"confirm the content-scheduler API and the worker
 * point at the same Upstash instance before collapsing to a single name"*.
 *
 * That confirmation has not happened yet, and tasks-api also reads
 * `REDIS_URL`. So Redis is mapped PER CHILD here
 * (`PLATFORM_TASKS_API_REDIS_URL`, `PLATFORM_CONTENT_SCHEDULER_API_REDIS_URL`,
 * `PLATFORM_AUTO_POST_WORKER_REDIS_URL`), which preserves each service's
 * current instance exactly and needs no confirmation. If the instances turn
 * out to be identical, collapsing to one name is a one-line change in this
 * file plus a secret rename — no child, image or deploy change.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLATFORM_ENVIRONMENTS } from './platform-environments.mjs';

/**
 * The app name for the default (staging) environment.
 *
 * The app name is environment-owned, so it comes from the environment
 * manifest (task fb1240c0) rather than being written here. This export
 * stays the staging name because every existing consumer — the supervisor,
 * the migration chain, the deploy workflow — means staging.
 */
export const PLATFORM_APP = PLATFORM_ENVIRONMENTS.staging.platformApp;

/**
 * The platform app name for an environment.
 *
 * @param {string} environmentId
 * @returns {string}
 */
export function platformAppFor(environmentId) {
  const environment = PLATFORM_ENVIRONMENTS[String(environmentId ?? '').trim().toLowerCase()];
  if (!environment) {
    throw new Error(
      `unknown platform environment "${environmentId}" (expected one of: ${Object.keys(
        PLATFORM_ENVIRONMENTS,
      ).join(', ')})`,
    );
  }
  return environment.platformApp;
}

/** Port the in-container nginx router listens on. */
export const ROUTER_PORT = 8080;

/**
 * Absolute path of the rendered nginx configuration.
 *
 * The supervisor writes this file from nginx.conf.template before it
 * starts the router. The path must be absolute because nginx resolves a
 * relative -c path against its compiled-in prefix rather than the
 * process working directory.
 */
export const ROUTER_CONFIG_PATH = '/tmp/sindustries-platform/nginx.conf';

/** Port the supervisor's status endpoint listens on (loopback only). */
export const STATUS_PORT = 8081;

/** Path the supervisor exposes its status payload on. */
export const STATUS_PATH = '/status';

/** Path the router exposes the supervisor status on (public, read-only). */
export const ROUTER_STATUS_PATH = '/__status';

/**
 * The four children of the consolidated platform.
 *
 * `defaults` are applied unconditionally to the child's environment.
 * `envMap` maps a child variable name to the app-level variable it is
 * sourced from; the mapping is applied only when the source is present, so
 * an unset optional secret does not become an empty string.
 * `requiredSources` are app-level variables that MUST be present — the
 * supervisor refuses to boot without them rather than starting a service
 * that will crash on a missing database or Redis URL. Every source a child
 * genuinely needs is listed here, including the Redis ones: a missing
 * Redis URL otherwise fails at the first queue operation, long after the
 * boot that should have caught it.
 * `configLoader` names the configuration module the child's process loads.
 * It is a MARKER, not an index: a child that loads a given loader declares
 * it, so anything that derives the set of children covering that loader
 * picks the child up without a human having to remember to add it.
 */
/**
 * The configuration module the content-scheduler children load.
 *
 * Two children of the platform share this loader — the HTTP API and the
 * auto-post worker — and the loader is strict in production, so the
 * contract between the manifest and the loader is a real thing that can
 * be tested rather than a comment. The path is exported here so the
 * contract test derives both the SET of covered children and the module it
 * loads from the manifest, instead of naming either of them by hand
 * (PR #1241 slice 9, Quinn review 6).
 *
 * The workspace is exported alongside it, and the module path is composed
 * from the workspace, so the two cannot drift apart: a child that runs in
 * this workspace and the loader it loads are named by the same constant
 * (PR #1241 slice 10, Quinn review 7).
 */
export const CONTENT_SCHEDULER_WORKSPACE = 'services/content-scheduler-api';

/**
 * The configuration module the content-scheduler children load.
 *
 * Composed from the workspace so the marker and the workspace it names can
 * never disagree.
 */
export const CONTENT_SCHEDULER_CONFIG_MODULE =
  `${CONTENT_SCHEDULER_WORKSPACE}/src/config/env.ts`;

export const CHILDREN = [
  {
    name: 'tasks-api',
    role: 'service',
    // `npm run start --workspace …` runs the service's own `prestart`
    // (`prisma generate`) before `start`, exactly as it does today.
    command: ['npm', 'run', 'start', '--workspace', 'services/tasks-api'],
    port: 4001,
    defaults: {
      NODE_ENV: 'production',
      PORT: '4001',
      OTEL_SERVICE_NAME: 'tasks-api',
      // Documented escape hatch for the cloud case where DATABASE_URL points
      // at Neon staging (port 5432) rather than the prodlike 7432 pairing.
      // See services/tasks-api/src/server.ts (assertApiPortDbPortPairing).
      ALLOW_PORT_DB_MISMATCH: '1',
    },
    envMap: {
      DATABASE_URL: 'PLATFORM_TASKS_API_DATABASE_URL',
      REDIS_URL: 'PLATFORM_TASKS_API_REDIS_URL',
      CONTENT_SCHEDULER_REDIS_URL: 'PLATFORM_TASKS_API_CONTENT_SCHEDULER_REDIS_URL',
      CONTENT_SCHEDULER_API_BASE_URL: 'PLATFORM_CONTENT_SCHEDULER_API_BASE_URL',
      CORS_ALLOWED_ORIGINS: 'PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS',
      TASKS_API_APPROVAL_SESSION_COOKIE_DOMAIN: 'PLATFORM_TASKS_API_APPROVAL_SESSION_COOKIE_DOMAIN',
      CLERK_SECRET_KEY: 'PLATFORM_TASKS_API_CLERK_SECRET_KEY',
      TASKS_API_CLERK_ISSUER: 'PLATFORM_TASKS_API_CLERK_ISSUER',
      TASKS_API_CLERK_AUTHORIZED_USERS: 'PLATFORM_TASKS_API_CLERK_AUTHORIZED_USERS',
      TASKS_API_CLERK_AUTHORIZED_PARTIES: 'PLATFORM_TASKS_API_CLERK_AUTHORIZED_PARTIES',
    },
    requiredSources: [
      'PLATFORM_TASKS_API_DATABASE_URL',
      'PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS',
      // The staging tasks-api app carries REDIS_URL today; without it the
      // service fails on its first Redis operation instead of at boot.
      'PLATFORM_TASKS_API_REDIS_URL',
      'PLATFORM_TASKS_API_CLERK_SECRET_KEY',
      'PLATFORM_TASKS_API_CLERK_ISSUER',
      'PLATFORM_TASKS_API_CLERK_AUTHORIZED_USERS',
      'PLATFORM_TASKS_API_CLERK_AUTHORIZED_PARTIES',
    ],
  },
  {
    name: 'budget-api',
    role: 'service',
    command: ['npm', 'run', 'start', '--workspace', 'services/budget-api'],
    port: 4002,
    defaults: {
      NODE_ENV: 'production',
      PORT: '4002',
      OTEL_SERVICE_NAME: 'budget-api',
    },
    envMap: {
      DATABASE_URL: 'PLATFORM_BUDGET_API_DATABASE_URL',
      CORS_ALLOWED_ORIGINS: 'PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS',
      CLERK_SECRET_KEY: 'PLATFORM_BUDGET_API_CLERK_SECRET_KEY',
      AKAHU_CLIENT_ID: 'PLATFORM_BUDGET_API_AKAHU_CLIENT_ID',
      AKAHU_CLIENT_SECRET: 'PLATFORM_BUDGET_API_AKAHU_CLIENT_SECRET',
      AKAHU_REDIRECT_URI: 'PLATFORM_BUDGET_API_AKAHU_REDIRECT_URI',
    },
    requiredSources: [
      'PLATFORM_BUDGET_API_DATABASE_URL',
      'PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS',
      // Without this, CLERK_SECRET_KEY is silently absent and requireSession
      // disables the Clerk path: every authenticated request 401s instead of
      // failing provisioning (PR #1117 review, finding 2).
      'PLATFORM_BUDGET_API_CLERK_SECRET_KEY',
    ],
  },
  {
    name: 'content-scheduler-api',
    role: 'service',
    // This child loads the shared content-scheduler config loader, so it
    // declares which one (PR #1241 slice 9).
    configLoader: CONTENT_SCHEDULER_CONFIG_MODULE,
    command: ['npm', 'run', 'start', '--workspace', 'services/content-scheduler-api'],
    port: 4003,
    defaults: {
      NODE_ENV: 'production',
      PORT: '4003',
      OTEL_SERVICE_NAME: 'content-scheduler-api',
      // BullMQ is the production adapter; `in-process` would not survive a
      // restart. Matches the existing content-scheduler-api fly.toml [env].
      CONTENT_SCHEDULER_JOB_ADAPTER: 'bullmq',
      // Both children of this workspace DECLARE their role. The API is
      // strict by declaration, not by absence: buildChildEnv copies the
      // app-level environment into every child before the child's own
      // defaults, so an app-level CONTENT_SCHEDULER_PROCESS_ROLE=worker
      // would otherwise reach this child and exempt the API from the
      // browser-auth requirement it exists to enforce (PR #1241 slice 8,
      // Quinn review 5).
      CONTENT_SCHEDULER_PROCESS_ROLE: 'api',
    },
    envMap: {
      DATABASE_URL: 'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL',
      REDIS_URL: 'PLATFORM_CONTENT_SCHEDULER_API_REDIS_URL',
      CONTENT_SCHEDULER_REDIS_URL: 'PLATFORM_CONTENT_SCHEDULER_API_CONTENT_SCHEDULER_REDIS_URL',
      CORS_ALLOWED_ORIGINS: 'PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS',
      // Browser authentication (task 7f3ba2e1 slice 3). The service reads
      // exactly these names; the supervisor maps the app-level
      // `PLATFORM_*` secrets onto them, so the service's own env contract
      // is unchanged by the consolidation.
      CLERK_SECRET_KEY: 'PLATFORM_CONTENT_SCHEDULER_API_CLERK_SECRET_KEY',
      CONTENT_SCHEDULER_API_CLERK_ISSUER: 'PLATFORM_CONTENT_SCHEDULER_API_CLERK_ISSUER',
      CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS:
        'PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS',
      CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES:
        'PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
    },
    requiredSources: [
      'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL',
      'PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS',
      'PLATFORM_CONTENT_SCHEDULER_API_REDIS_URL',
      // The scheduler refuses to boot in production without verification
      // material, an issuer, an exact authorized-party list and a subject
      // mapping (services/content-scheduler-api/src/config/env.ts). The
      // supervisor refuses to start the child without them for the same
      // reason, so the failure is a provisioning refusal at boot rather
      // than a scheduler that answers 401 to every browser request.
      'PLATFORM_CONTENT_SCHEDULER_API_CLERK_SECRET_KEY',
      'PLATFORM_CONTENT_SCHEDULER_API_CLERK_ISSUER',
      'PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS',
      'PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
    ],
  },
  {
    name: 'auto-post-worker',
    role: 'service',
    // The worker runs from the same workspace as the API and therefore
    // loads the same config loader, and declares it (PR #1241 slice 9).
    configLoader: CONTENT_SCHEDULER_CONFIG_MODULE,
    // The worker is queue-bound: no HTTP listener, no route. Its health is
    // observed through content-scheduler-api, exactly as today.
    command: ['npm', 'run', 'content-scheduler:worker', '--workspace', 'services/content-scheduler-api'],
    port: null,
    defaults: {
      NODE_ENV: 'production',
      OTEL_SERVICE_NAME: 'auto-post-worker',
      CONTENT_SCHEDULER_JOB_ADAPTER: 'bullmq',
      // The worker shares the workspace (and therefore the config loader)
      // with content-scheduler-api, but it never verifies a Clerk session
      // token: it consumes the queue and calls the API with the machine
      // credential. Without this role the worker inherits the API's
      // browser-auth requirement and crash-loops on startup with
      // ConfigValidationError. The exemption is opt-in and fails closed —
      // every other role (including an unset one) keeps the requirement.
      CONTENT_SCHEDULER_PROCESS_ROLE: 'worker',
    },
    envMap: {
      // The worker shares the content_scheduler schema with
      // content-scheduler-api — one Neon database, three schemas.
      DATABASE_URL: 'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL',
      REDIS_URL: 'PLATFORM_AUTO_POST_WORKER_REDIS_URL',
      CONTENT_SCHEDULER_REDIS_URL: 'PLATFORM_AUTO_POST_WORKER_CONTENT_SCHEDULER_REDIS_URL',
      CONTENT_SCHEDULER_API_BASE_URL: 'PLATFORM_CONTENT_SCHEDULER_API_BASE_URL',
    },
    requiredSources: [
      'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL',
      // The worker is a BullMQ consumer: no Redis, no queue.
      'PLATFORM_AUTO_POST_WORKER_REDIS_URL',
    ],
  },
];

/**
 * The router (nginx) runs alongside the children in the same Machine. It is
 * listed separately from `CHILDREN` because it is not a service: it owns no
 * listener of its own beyond the router port and serves the status proxy.
 */
export const ROUTER = {
  name: 'nginx',
  role: 'router',
  command: ['nginx', '-c', ROUTER_CONFIG_PATH, '-g', 'daemon off;'],
  port: ROUTER_PORT,
};

/**
 * Per-service Prisma migrations, run from the deploy workflow BEFORE
 * `flyctl deploy` (the platform Fly config carries no release command).
 * The three schemas are independent, so the order is a convention
 * (tasks-api first, matching today's deploy order), not a correctness
 * requirement.
 */
export const MIGRATION_STEPS = [
  { workspace: 'services/tasks-api', databaseUrlSource: 'PLATFORM_TASKS_API_DATABASE_URL' },
  { workspace: 'services/budget-api', databaseUrlSource: 'PLATFORM_BUDGET_API_DATABASE_URL' },
  {
    workspace: 'services/content-scheduler-api',
    databaseUrlSource: 'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL',
  },
];

/**
 * Variable names that belong to a child service and are therefore never
 * inherited from the app environment.
 *
 * The mapping targets are the names the services read today
 * (`DATABASE_URL`, `REDIS_URL`, `CONTENT_SCHEDULER_REDIS_URL`,
 * `CONTENT_SCHEDULER_API_BASE_URL`, `CORS_ALLOWED_ORIGINS`), plus `PORT`.
 * The per-service apps each carry a plain `REDIS_URL` secret, so it is
 * easy to register a bare `REDIS_URL` on the platform app; if it were
 * inherited, a missing `PLATFORM_*_REDIS_URL` would silently point three
 * of the four children at the wrong instance, with no error anywhere.
 * Stripping these names means "unset" always means absent, and a child
 * only ever sees the value its own `PLATFORM_*` source maps onto it.
 */
export const RESERVED_CHILD_VARIABLES = new Set([
  'PORT',
  // The process role is DECLARED per child (in `defaults`), never inherited
  // from the app environment. A child that forgets to declare its role must
  // fail at boot, and an app-level role must never exempt a child that did
  // not ask for the exemption.
  'CONTENT_SCHEDULER_PROCESS_ROLE',
  ...new Set(CHILDREN.flatMap((child) => Object.keys(child.envMap ?? {}))),
]);

/**
 * Every npm workspace a child's command names, in the order npm reads them.
 *
 * `command` is an argv ARRAY, and npm accepts the workspace flag in more
 * than one spelling: the value can be its own element
 * (`--workspace services/content-scheduler-api`) or part of one
 * (`--workspace=services/content-scheduler-api`). A detector that compares
 * argv elements for equality finds the first spelling and misses the
 * second, so a child written in the second spelling is silently uncovered
 * (PR #1241 slice 11, Quinn review 8).
 *
 * npm's `--workspace` is an ARRAY option: a command may name more than one
 * (`--workspace=other --workspace=services/content-scheduler-api`), and npm
 * then runs the script in BOTH. A reader that stops at the first flag reads
 * `other` and concludes the child does not run in the workspace it names --
 * the same hole slice 11 closed, one level up (PR #1241 slice 13, Quinn
 * review 9). So the whole list is read, and a consumer asks whether any of
 * them is the workspace it cares about.
 *
 * The short forms (`-w`, `-w=`) are read too, and the scan stops at `--`,
 * which ends npm's own flags -- everything after it belongs to the script,
 * not to npm.
 *
 * The rule lives here, next to the commands it reads, so there is one
 * implementation of npm's flag grammar instead of one per consumer.
 *
 * @param {unknown} command  a child's argv array
 * @returns {string[]} every workspace the command names, in order
 */
export function commandWorkspaces(command) {
  if (!Array.isArray(command)) return [];
  const workspaces = [];
  for (let index = 0; index < command.length; index += 1) {
    const arg = command[index];
    if (typeof arg !== 'string') continue;
    // `--` ends npm's flags; everything after it is the script's argv.
    if (arg === '--') break;
    if (arg === '--workspace' || arg === '-w') {
      const value = command[index + 1];
      if (typeof value === 'string') {
        workspaces.push(value);
        // The value belongs to the flag; it is not a flag itself.
        index += 1;
      }
      continue;
    }
    if (arg.startsWith('--workspace=')) {
      workspaces.push(arg.slice('--workspace='.length));
      continue;
    }
    if (arg.startsWith('-w=')) {
      workspaces.push(arg.slice('-w='.length));
    }
  }
  return workspaces;
}

/**
 * The prefix npm's COMMAND LINE names, if any.
 *
 * npm's `--prefix` is the top tier of npm's config precedence -- above
 * the environment, the project's `.npmrc` and the user's. Measured on npm
 * 11.20.0: `npm --prefix <dir> config get prefix` answered `<dir>`, and
 * `npm config get globalconfig` answered `<dir>/etc/npmrc`; with the
 * environment, the project's `.npmrc` and the user's `.npmrc` each naming
 * a prefix of their own, the FLAG's prefix still won, every time.
 *
 * The flag has two spellings -- the value as the next element
 * (`--prefix <dir>`) or inside the flag (`--prefix=<dir>`) -- and both are
 * read, the same way `commandWorkspaces` reads both spellings of npm's
 * workspace flag.
 *
 * The scan stops at `--`, which ends npm's own flags: everything after it
 * belongs to the script, not to npm.
 *
 * A `--prefix` with no value (the next element is another flag) names no
 * prefix: npm's own argument parser refuses it, so the derivation falls
 * through to the next tier rather than reading a flag as a path.
 *
 * @param {unknown} command  a child's argv array
 * @returns {string|null} the prefix the command line names, or null
 */
export function commandPrefix(command) {
  if (!Array.isArray(command)) return null;
  for (let index = 0; index < command.length; index += 1) {
    const arg = command[index];
    if (typeof arg !== 'string') continue;
    // `--` ends npm's flags; everything after it is the script's argv.
    if (arg === '--') break;
    if (arg === '--prefix') {
      const value = command[index + 1];
      if (typeof value === 'string' && value !== '' && !value.startsWith('-')) {
        return value;
      }
      continue;
    }
    if (arg.startsWith('--prefix=')) {
      const value = arg.slice('--prefix='.length);
      if (value !== '') return value;
    }
  }
  return null;
}

/**
 * The directory npm would RUN IN for a child of the platform.
 *
 * npm resolves a RELATIVE `--prefix` against the directory it runs in
 * (measured on npm 11.20.0: `npm --prefix sub config get prefix` answered
 * `<child cwd>/sub`, not the supervisor's own directory), and the children
 * are spawned with `cwd: env.PLATFORM_APP_DIR ?? process.cwd()` -- the
 * supervisor's working directory only when the app directory is unset. The
 * derivation therefore has to resolve the command line's prefix against the
 * CHILD's directory: the two differ whenever `PLATFORM_APP_DIR` is set,
 * and a prefix resolved against the wrong directory names files that do
 * not exist.
 *
 * The app directory lives in the APP-level environment, and the child's own
 * environment does not carry it -- `buildChildEnv` drops every `PLATFORM_*`
 * variable. So the directory is taken from the environment the child
 * inherits, not from the child's.
 *
 * @param {object} [parentEnv]  the app-level environment the child inherits
 * @param {object} [options]    `{ cwd }` -- an explicit directory, so the
 *   rule can be pinned by a test instead of by the machine it runs on
 * @returns {string} the directory npm would run in
 */
export function npmChildCwd(parentEnv = {}, options = {}) {
  return options.cwd ?? parentEnv?.PLATFORM_APP_DIR ?? process.cwd();
}

/**
 * The repository root, derived from this file's own location.
 *
 * The platform image copies the workspace trees it needs -- including
 * `services/content-scheduler-api` -- so a workspace manifest is readable
 * both in CI and inside the Machine. The path is DERIVED rather than
 * written down, so it cannot drift from where this file lives.
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * The package name npm publishes for a workspace, read from that
 * workspace's own manifest.
 *
 * npm takes a workspace SELECTOR, not a directory. `--workspace
 * @sindustries/content-scheduler-api` runs the script in
 * `services/content-scheduler-api` exactly as `--workspace
 * services/content-scheduler-api` does -- measured against npm, not
 * assumed. A reader that only knows the directory cannot see the name
 * spelling, and a child written that way is silently uncovered
 * (PR #1241 slice 17, Ash pass 166 finding (a)).
 *
 * The name is read from the manifest npm itself reads, so it cannot drift
 * from the workspace it names. A manifest that cannot be read is an ERROR
 * rather than an empty answer: a silent "no name" would reopen the hole
 * this closes without saying so.
 *
 * @param {string} workspace  a workspace directory, relative to the repo root
 * @returns {string} the package name npm publishes for that workspace
 */
const workspaceNameCache = new Map();

export function workspacePackageName(workspace) {
  if (typeof workspace !== 'string' || workspace === '') {
    throw new Error('workspacePackageName needs a workspace directory');
  }
  const cached = workspaceNameCache.get(workspace);
  if (cached !== undefined) return cached;

  const manifestPath = resolve(REPO_ROOT, workspace, 'package.json');
  let name;
  try {
    name = JSON.parse(readFileSync(manifestPath, 'utf8')).name;
  } catch (error) {
    throw new Error(
      `cannot read the package manifest for workspace "${workspace}" (${manifestPath}): ${String(error)}`,
    );
  }
  if (typeof name !== 'string' || name === '') {
    throw new Error(
      `the package manifest for workspace "${workspace}" names no package`,
    );
  }
  workspaceNameCache.set(workspace, name);
  return name;
}

/**
 * The workspace npm would select from the ENVIRONMENT.
 *
 * npm reads its `workspace` config from `npm_config_workspace` (the
 * uppercase spelling normalises to the same key). A child can carry that
 * variable in its own `defaults`, and `buildChildEnv` applies a child's
 * defaults unconditionally -- so the environment can select a workspace
 * with no flag in argv at all (PR #1241 slice 17, Ash pass 166
 * finding (c)).
 *
 * The variable carries ONE selector: npm does not split it, and a value
 * holding two selectors is refused with "No workspaces found".
 *
 * @param {object} env  an environment
 * @returns {string[]} the workspace selectors the environment names
 */
export function environmentWorkspaces(env) {
  const value = env?.npm_config_workspace ?? env?.NPM_CONFIG_WORKSPACE;
  if (typeof value !== 'string') return [];
  const trimmed = value.trim();
  return trimmed === '' ? [] : [trimmed];
}

/**
 * The config layers' Boolean reading of a value.
 *
 * npm coerces a Boolean config value to FALSE for exactly two spellings --
 * `false` and `0` -- and to TRUE for every other value, including an EMPTY
 * one. Measured on npm 11.20.0, per value, in a scratch two-workspace
 * project (the environment and an `.npmrc` were measured separately, and
 * they agree):
 *
 *   value      | environment | `.npmrc`
 *   -----------+------------+---------
 *   `true`     | every      | every
 *   `1`        | every      | every
 *   `yes`/`on` | every      | every
 *   `false`    | none       | none
 *   `0`        | none       | none
 *   `no`/`off` | every      | every
 *   (empty)    | NOT SET    | every
 *   `False`    | every      | every
 *
 * The ENVIRONMENT layer has one rule the file layer does not: an EMPTY
 * variable is not set at all. Measured: `npm_config_workspace=` left the
 * project `.npmrc` in charge of the selection, while an `.npmrc` holding
 * `workspace=` (empty) decided it -- and decided it as "no workspace".
 *
 * @param {string} value  the raw value
 * @returns {boolean} npm's Boolean reading of it
 */
function npmConfigBoolean(value) {
  return value !== 'false' && value !== '0';
}

/**
 * The value an environment names for a config key, if it names one.
 *
 * npm reads its config from the environment through `npm_config_` (the
 * uppercase spelling normalises to the same key). An EMPTY variable is not
 * set at all -- npm falls through to the next config layer -- so an empty
 * value reads as "this layer names nothing".
 *
 * @param {object} env     an environment
 * @param {string} lower   the lowercase spelling of the variable
 * @param {string} upper   the uppercase spelling of the variable
 * @returns {string|undefined} the trimmed value, or undefined when the
 *   environment names none
 */
function environmentConfigValue(env, lower, upper) {
  for (const candidate of [env?.[lower], env?.[upper]]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed === '') continue;
    return trimmed;
  }
  return undefined;
}

/**
 * Does the ENVIRONMENT select every workspace?
 *
 * npm's `workspaces` config is a Boolean, and the environment can set it
 * the same way the flag does: `npm_config_workspaces=true` (the uppercase
 * spelling normalises to the same key) runs the script in EVERY workspace.
 * Measured on npm 11.20.0: `npm_config_workspaces=true npm run show` ran
 * the script in BOTH workspaces of a two-workspace project.
 *
 * A child inherits the app environment through `buildChildEnv`, so a
 * platform-level `npm_config_workspaces=true` puts EVERY child into every
 * workspace -- which is why this reading has to be here and not only in
 * the argv.
 *
 * @param {object} env  an environment
 * @returns {boolean}
 */
export function environmentSelectsEveryWorkspace(env) {
  const value = environmentConfigValue(
    env,
    'npm_config_workspaces',
    'NPM_CONFIG_WORKSPACES',
  );
  if (value === undefined) return false;
  return npmConfigBoolean(value);
}

/**
 * The value the environment names for the plural key, if it names one.
 *
 * `undefined` means the environment names no value at all -- an EMPTY
 * variable is not set -- so the next config layer decides. `false` and
 * `true` are npm's Boolean reading of the value that is there.
 *
 * @param {object} env  an environment
 * @returns {boolean|undefined}
 */
function environmentEveryWorkspaceValue(env) {
  const value = environmentConfigValue(
    env,
    'npm_config_workspaces',
    'NPM_CONFIG_WORKSPACES',
  );
  if (value === undefined) return undefined;
  return npmConfigBoolean(value);
}

/**
 * Does this selector name the workspace?
 *
 * Two spellings, both measured against npm: the directory path
 * (`services/content-scheduler-api`) and the package name
 * (`@sindustries/content-scheduler-api`). The path comparison stays a
 * CONTAINS on purpose -- a false positive costs one assertion, a false
 * negative costs an uncovered child -- while the name comparison is exact,
 * because npm matches a package name exactly.
 *
 * @param {string} selector   an npm workspace selector
 * @param {string} workspace  the workspace directory to look for
 * @returns {boolean}
 */
export function selectorNamesWorkspace(selector, workspace) {
  if (typeof selector !== 'string' || selector === '') return false;
  if (typeof workspace !== 'string' || workspace === '') return false;
  if (selector.includes(workspace)) return true;
  return selector === workspacePackageName(workspace);
}

/**
 * The workspace selectors that apply to one child.
 *
 * npm's selection, in npm's order of precedence: a `--workspace` flag in
 * argv OVERRIDES the environment's selector -- measured, with both set npm
 * runs the script in the FLAG's workspace only -- so the environment is
 * consulted only when argv names no workspace at all. The same precedence
 * holds for the npmrc chain: a flag beats the environment, and the
 * environment beats an `.npmrc` (PR #1241 slice 23, Quinn review 14
 * finding 3).
 *
 * The child's effective environment is the one npm would see: the app
 * environment inherited through `buildChildEnv`, plus the child's own
 * `defaults`.
 *
 * @param {object} child          a CHILDREN entry
 * @param {object} [parentEnv]    the app-level environment the child inherits
 * @param {object} [options]       `{ npmrcPaths }` -- the npmrc chain to read
 * @returns {string[]} the workspace selectors that apply to the child
 */
/**
 * The workspace selection that applies to one child.
 *
 * npm's selection, in npm's order of precedence: a `--workspace` flag in
 * argv OVERRIDES the environment's selector -- measured, with both set npm
 * runs the script in the FLAG's workspace only -- so the environment is
 * consulted only when argv names no workspace at all. The same precedence
 * holds for the npmrc chain: a flag beats the environment, and the
 * environment beats an `.npmrc` (PR #1241 slice 23, Quinn review 14
 * finding 3).
 *
 * The child's effective environment is the one npm would see: the app
 * environment inherited through `buildChildEnv`, plus the child's own
 * `defaults`.
 *
 * `defined` says whether the selection names a workspace AT ALL -- an
 * EMPTY selector is a value npm fails on ("No workspaces found", measured),
 * not the absence of a selection, and the two must not be confused.
 *
 * @param {object} child          a CHILDREN entry
 * @param {object} [parentEnv]    the app-level environment the child inherits
 * @param {object} [options]       `{ npmrcPaths }` -- the npmrc chain to read
 * @returns {{defined: boolean, selectors: string[]}} the selection
 */
export function childWorkspaceSelection(child, parentEnv = {}, options = {}) {
  const fromArgv = commandWorkspaces(child?.command);
  if (fromArgv.length > 0) return { defined: true, selectors: fromArgv };
  // The chain npm would read for THIS child: the child's own effective
  // environment decides where npm's global config file is, because that
  // file lives under the prefix -- and the supervisor's environment is not
  // the child's (Quinn review 21).
  const childEnv = buildChildEnv(child, parentEnv);
  const fromEnv = environmentWorkspaces(childEnv);
  if (fromEnv.length > 0) return { defined: true, selectors: fromEnv };
  const state = npmrcWorkspaceState(
    options.npmrcPaths ?? defaultNpmrcPaths(childEnv, {
      command: child?.command,
      cwd: npmChildCwd(parentEnv, options),
    }),
  );
  return {
    defined: state.defined,
    selectors: state.selector ? [state.selector] : [],
  };
}

/**
 * The workspace selectors that apply to one child.
 *
 * The selection is the same one `childWorkspaceSelection` describes; this
 * is the list of selectors, without the "is one named at all" flag.
 *
 * @param {object} child          a CHILDREN entry
 * @param {object} [parentEnv]    the app-level environment the child inherits
 * @param {object} [options]       `{ npmrcPaths }` -- the npmrc chain to read
 * @returns {string[]} the workspace selectors that apply to the child
 */
export function childWorkspaceSelectors(child, parentEnv = {}, options = {}) {
  return childWorkspaceSelection(child, parentEnv, options).selectors;
}

/**
 * Does this command run in EVERY workspace?
 *
 * npm's `--workspaces` (plural) runs the script in every workspace of the
 * project -- measured against npm 11.20.0: `npm run show --workspaces` ran
 * the script in BOTH workspaces of a two-workspace project, while the
 * singular `--workspace svc-a` ran it in one. A reader that only knows the
 * singular flag therefore reads a child that runs in every workspace as a
 * child that runs in NO workspace, and that child is silently uncovered --
 * the same hole slice 11 closed, reached through the other spelling
 * (PR #1241 slice 23, Quinn review 14 finding 4).
 *
 * The flag has no short form: npm's own definition of `workspaces` names
 * no `short`, so `-ws` is not a spelling npm accepts.
 *
 * A singular selector NARROWS the plural one -- measured: with
 * `--workspaces` AND `--workspace svc-a` npm ran the script in svc-a
 * only, and the same held for an environment or an npmrc selector. So the
 * plural flag only means "every workspace" when no singular selector
 * names one.
 *
 * @param {unknown} command  a child's argv array
 * @returns {boolean}
 */
export function commandSelectsEveryWorkspace(command) {
  return commandEveryWorkspaceValue(command) === true;
}

/**
 * The value the COMMAND LINE gives the plural key, if it gives one.
 *
 * npm's own flag parsing (`nopt`) reads a Boolean flag's value as FALSE
 * for exactly one spelling -- `false` -- and as TRUE for every other
 * value, including `0`, an empty value and `FALSE`. Measured on npm
 * 11.20.0, per spelling: `--workspaces=false` ran the script in NO
 * workspace, while `--workspaces=0`, `--workspaces=`, `--workspaces=FALSE`
 * and `--workspaces=no` all ran it in EVERY workspace.
 *
 * `--no-workspaces` is the same key set to false, so the LAST spelling on
 * the command line wins -- measured: `--workspaces=true --no-workspaces`
 * ran the script in no workspace, and `--no-workspaces --workspaces` ran it
 * in every one.
 *
 * @param {unknown} command  a child's argv array
 * @returns {boolean|undefined} `true`/`false` when the command line
 *   decides, `undefined` when it names nothing
 */
function commandEveryWorkspaceValue(command) {
  if (!Array.isArray(command)) return undefined;
  let value;
  for (const arg of command) {
    if (typeof arg !== 'string') continue;
    // `--` ends npm's flags; everything after it belongs to the script.
    if (arg === '--') break;
    if (arg === '--no-workspaces') {
      value = false;
      continue;
    }
    if (arg === '--workspaces') {
      value = true;
      continue;
    }
    if (arg.startsWith('--workspaces=')) {
      value = arg.slice('--workspaces='.length).trim() !== 'false';
      continue;
    }
  }
  return value;
}

/**
 * Does this child run in EVERY workspace?
 *
 * The singular selector wins when one is named (measured), so the plural
 * flag only widens the child when nothing else names a workspace.
 *
 * @param {object} child  a CHILDREN entry
 * @returns {boolean}
 */
export function childRunsInEveryWorkspace(child, parentEnv = {}, options = {}) {
  // A singular selector NARROWS the plural one -- and it narrows it
  // whatever the source. Measured on npm 11.20.0: with the plural set in
  // the argv, the environment or an `.npmrc`, and a singular selector in
  // ANY of the three, npm ran the script in the singular workspace only.
  // So the plural only widens a child when NOTHING names a workspace.
  //
  // An EMPTY singular selector is not the absence of a selection: npm
  // fails with "No workspaces found" (measured), so the child runs
  // nowhere -- not in every workspace either.
  if (childWorkspaceSelection(child, parentEnv, options).defined) return false;
  return childSelectsEveryWorkspace(child, parentEnv, options);
}

/**
 * Does this child run in EVERY workspace?
 *
 * The plural selector is read from the three sources npm reads it from,
 * in npm's order of precedence -- the command line, then the environment,
 * then the npmrc chain -- because npm takes "every workspace" from all
 * three. Measured on npm 11.20.0: `npm_config_workspaces=true npm run
 * show` ran the script in BOTH workspaces of a two-workspace project, and
 * so did an `.npmrc` holding `workspaces=true`.
 *
 * A source that NAMES the key decides it; a source that names nothing
 * leaves the decision to the next one.
 *
 * @param {object} child          a CHILDREN entry
 * @param {object} [parentEnv]    the app-level environment the child inherits
 * @param {object} [options]      `{ npmrcPaths }` -- the npmrc chain to read
 * @returns {boolean}
 */
export function childSelectsEveryWorkspace(child, parentEnv = {}, options = {}) {
  const fromArgv = commandEveryWorkspaceValue(child?.command);
  if (fromArgv !== undefined) return fromArgv;
  // The child's own effective environment, for the same reason the
  // singular selection reads it (Quinn review 21).
  const childEnv = buildChildEnv(child, parentEnv);
  const fromEnv = environmentEveryWorkspaceValue(childEnv);
  if (fromEnv !== undefined) return fromEnv;
  return npmrcSelectsEveryWorkspace(
    options.npmrcPaths ?? defaultNpmrcPaths(childEnv, {
      command: child?.command,
      cwd: npmChildCwd(parentEnv, options),
    }),
  );
}

/**
 * The `workspace` selector ONE npmrc file names, if any.
 *
 * npm reads `.npmrc` files with npm's own ini reader, and the rules that
 * matter for a top-level `workspace` key are measured against that
 * reader's source (npm's bundled `ini`):
 *
 *   - a line that is blank, or that starts with `#` or `;`, is a comment;
 *   - a `[section]` header starts a section, and the keys after it belong
 *     to that section -- so a `workspace` key under a section is NOT the
 *     top-level `workspace` config, and the scan stops there;
 *   - a key is the text before the first `=`, the value the text after it,
 *     with surrounding whitespace and one pair of quotes removed;
 *   - the same key twice keeps the LAST value.
 *
 * A file that cannot be read names nothing: npm would not read it either.
 *
 * @param {string} filePath  the path of one `.npmrc` file
 * @returns {string|null} the selector, or null when the file names none
 */
export function npmrcWorkspaceSelector(filePath) {
  const value = npmrcValues(filePath).workspace;
  // `null` means the file names no `workspace` at all; `''` means it names
  // one with an EMPTY value -- npm keeps that difference, and the chain
  // must not fall through to the next file when it does.
  return value === undefined ? null : value;
}

/**
 * The config values ONE `.npmrc` file names.
 *
 * npm reads `.npmrc` files with npm's own ini reader, and the rules that
 * matter for the top-level `workspace` and `workspaces` keys are measured
 * against that reader's source (npm's bundled `ini`):
 *
 *   - a line that is blank, or that starts with `#` or `;`, is a comment;
 *   - a `[section]` header starts a section, and the keys after it belong
 *     to that section -- so a `workspace` key under a section is NOT the
 *     top-level `workspace` config, and the scan stops there;
 *   - a key is the text before the first `=`, the value the text after it,
 *     with surrounding whitespace and one pair of quotes removed;
 *   - a key with NO `=` is the boolean TRUE (npm's ini reads the value as
 *     `match[3] ? unsafe(match[4]) : true`);
 *   - the same key twice keeps the LAST value.
 *
 * A file that cannot be read names nothing: npm would not read it either.
 *
 * `undefined` means the file names no such key. `''` means the file names
 * the key with an EMPTY value -- a value, and npm keeps that difference:
 * an empty `workspace=` makes npm fail with "No workspaces found"
 * (measured), while a file that names no `workspace` at all leaves the
 * decision to the next file in the chain.
 *
 * @param {string} filePath  the path of one `.npmrc` file
 * @returns {{workspace: string|undefined, workspaces: string|undefined}}
 */
function npmrcValues(filePath) {
  const entries = npmrcEntries(filePath);
  const values = {};
  for (const key of ['workspace', 'workspaces']) {
    if (entries.has(key)) values[key] = entries.get(key);
  }
  return values;
}

/**
 * Every top-level key ONE `.npmrc` file names.
 *
 * The same grammar `npmrcValues` describes, but every key is kept rather
 * than only the two the workspace selection needs -- npm's own BUILTIN
 * config file is read for a different key (`prefix`, measured), and a
 * reader that dropped unknown keys could not see it.
 *
 * @param {string} filePath  the path of one `.npmrc` file
 * @returns {Map<string, string>} the top-level keys, last value wins
 */
function npmrcEntries(filePath) {
  let content;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return new Map();
  }
  const entries = new Map();
  for (const line of content.split(/[\r\n]+/g)) {
    if (!line || /^\s*[;#]/.test(line) || /^\s*$/.test(line)) continue;
    // A section header ends the top level; the keys after it belong to
    // that section and are not the top-level config.
    if (/^\[[^\]]*\]\s*$/.test(line)) break;
    const match = line.match(/^([^=]+)(=(.*))?$/i);
    if (!match) continue;
    const key = match[1].trim();
    const raw = (match[3] ?? '').trim();
    const value = raw
      .replace(/^"(.*)"$/, '$1')
      .replace(/^'(.*)'$/, '$1')
      .trim();
    // The last occurrence wins, exactly as npm's ini reader keeps the
    // last value for a repeated key.
    entries.set(key, value);
  }
  return entries;
}

/**
 * The `workspace` selection the npmrc chain names.
 *
 * npm reads its config files in a fixed order -- the project's `.npmrc`
 * first, then the user's, then the global one -- and the NEAREST file
 * that names the key decides it, because the chain is one config key read
 * from several files. The order is passed in as data rather than read
 * from the machine, so the rule can be pinned by a test instead of by
 * whatever happens to sit in a home directory.
 *
 * `defined` is the part that matters most: a file that NAMES the key
 * decides, even when the value is EMPTY. npm keeps the last value, so an
 * empty `workspace=` in the nearest file is the answer -- npm fails with
 * "No workspaces found" rather than falling back to a later file
 * (measured).
 *
 * @param {string[]} paths  the npmrc files, nearest first
 * @returns {{defined: boolean, selector: string}}
 */
function npmrcWorkspaceState(paths) {
  for (const path of paths ?? []) {
    const value = npmrcValues(path).workspace;
    if (value === undefined) continue;
    return { defined: true, selector: value };
  }
  return { defined: false, selector: '' };
}

/**
 * The workspace selector the npmrc chain names.
 *
 * npm reads its config files in a fixed order -- the project's `.npmrc`
 * first, then the user's, then the global one -- and the NEAREST file
 * that names a `workspace` decides it, because the chain is one config
 * key read from several files. The order is passed in as data rather than
 * read from the machine, so the rule can be pinned by a test instead of
 * by whatever happens to sit in a home directory.
 *
 * @param {string[]} paths  the npmrc files, nearest first
 * @returns {string[]} the selector the chain names
 */
export function npmrcWorkspaces(paths) {
  const state = npmrcWorkspaceState(paths);
  return state.selector ? [state.selector] : [];
}

/**
 * Does the npmrc chain select EVERY workspace?
 *
 * npm's `workspaces` config is a Boolean, and an `.npmrc` can set it the
 * same way the flag does: `workspaces=true` runs the script in EVERY
 * workspace. Measured on npm 11.20.0: with a project `.npmrc` holding
 * `workspaces=true`, no flag and no environment variable, npm ran the
 * script in BOTH workspaces of a two-workspace project; the same held for
 * a user-level `.npmrc`.
 *
 * The chain is read the way npm reads one config key from several files:
 * the NEAREST file that NAMES the key decides, and a file that names no
 * `workspaces` at all leaves the decision to the next file. Measured:
 * a project `.npmrc` with `workspaces=false` beat a user `.npmrc` with
 * `workspaces=true`.
 *
 * @param {string[]} paths  the npmrc files, nearest first
 * @returns {boolean}
 */
export function npmrcSelectsEveryWorkspace(paths) {
  for (const path of paths ?? []) {
    const value = npmrcValues(path).workspaces;
    if (value === undefined) continue;
    return npmConfigBoolean(value);
  }
  return false;
}

/**
 * npm's BUILTIN config file -- the `npmrc` beside npm's package root.
 *
 * npm reads it LAST: it is the lowest-precedence file in npm's chain, and
 * it is the file a node installation uses to NAME ITS PREFIX. Measured on
 * npm 11.20.0: npm's builtin file holds `prefix = /opt/homebrew` and
 * `npm config get prefix` answers `/opt/homebrew` -- NOT the prefix
 * derived from the node executable's path, which is the versioned Cellar
 * directory the executable happens to live in. So the prefix npm uses is
 * READ from a file, not derived from a path.
 *
 * The file is found the way npm finds it: the `npm` executable's package
 * root. npm's executable is `<package root>/bin/npm-cli.js`, so the
 * builtin config file is `<package root>/npmrc`.
 *
 * @param {object} [options]  `{ path, builtinConfigPath }` -- the search
 *   path and an explicit builtin file, so the rule can be pinned by a test
 *   instead of by whatever is installed on the machine
 * @returns {string|null} the path, or null when it cannot be found
 */
export function npmBuiltinConfigPath(options = {}) {
  if (options.builtinConfigPath) return options.builtinConfigPath;
  const searchPath = options.path ?? process.env.PATH ?? '';
  for (const dir of searchPath.split(delimiter)) {
    if (!dir) continue;
    let real;
    try {
      real = realpathSync(join(dir, 'npm'));
    } catch {
      continue;
    }
    const root = resolve(dirname(real), '..');
    const candidate = join(root, 'npmrc');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * The USER `.npmrc` file -- `$HOME/.npmrc`.
 *
 * npm reads the user's config file after the project's and before the
 * global one, and a `prefix` in it MOVES the global file: npm's global
 * config file is `<prefix>/etc/npmrc`, so the prefix decides where that
 * file lives. Measured on npm 11.20.0: with `$HOME/.npmrc` naming
 * `prefix = /tmp/qpP`, `npm config get prefix` answered `/tmp/qpP` and
 * `npm config get globalconfig` answered `/tmp/qpP/etc/npmrc`.
 *
 * The tier is ordinary, not exotic: `npm config set prefix <dir>` writes
 * exactly this key into exactly this file.
 *
 * @param {object} [env]     the environment npm would see (the CHILD's
 *   effective environment, not the supervisor's)
 * @param {object} [options] `{ home }` -- an explicit home directory, so
 *   the rule can be pinned by a test instead of by whatever happens to sit
 *   in a home directory
 * @returns {string|null} the path, or null when there is no home
 */
function userNpmrcPath(env = process.env, options = {}) {
  const home = options.home ?? env?.HOME ?? env?.USERPROFILE ?? homedir();
  return home ? resolve(home, '.npmrc') : null;
}

/**
 * The PROJECT `.npmrc` file -- the app directory's own `.npmrc`.
 *
 * npm reads the project's config file FIRST, and for `prefix` it is a
 * tier npm actually uses: npm logs "config prefix cannot be changed from
 * project config" and then reads the global file under THAT prefix
 * anyway. Measured on npm 11.20.0: with the project's `.npmrc` naming
 * `prefix = /tmp/qpP`, the global file `/tmp/qpP/etc/npmrc` WAS read --
 * `workspaces=true` in it ran the script in BOTH workspaces of a
 * two-workspace project, while the same file was not read at all when
 * nothing named that prefix. The message is a log, not a rejection.
 *
 * @param {object} [options] `{ projectNpmrcPath }` -- an explicit project
 *   file, so the rule can be pinned by a test
 * @returns {string} the path
 */
function projectNpmrcPath(options = {}) {
  // npm reads the PROJECT config file from `<local prefix>/.npmrc`, and the
  // local prefix is moved by ONE tier only: the COMMAND LINE's `--prefix`.
  // npm's own loader: `const cliPrefix = this.#get('prefix', 'cli')` --
  // the CLI tier, and nothing else. The environment's `npm_config_prefix`
  // names the GLOBAL file's prefix and leaves the project file alone
  // (measured on npm 11.20.0: with `<dir>/.npmrc` holding `fund=false`,
  // `npm --prefix <dir> config get fund` answered `false` while
  // `npm_config_prefix=<dir> npm config get fund` answered `true`).
  //
  // So the project's file follows the command line's prefix, the same way
  // the global file follows it (Quinn review 24, finding 1). A chain that
  // keeps naming the repository's own project file reads a file npm does
  // not, and a child the project file runs in every workspace is read as
  // one that runs nowhere.
  const cliPrefix = options.cliPrefix ?? commandPrefix(options.command);
  if (cliPrefix) return resolve(options.cwd ?? process.cwd(), cliPrefix, '.npmrc');
  return options.projectNpmrcPath ?? resolve(REPO_ROOT, '.npmrc');
}

/**
 * The prefix npm would use for a child.
 *
 * npm's global config file lives at `<prefix>/etc/npmrc`, and npm reads
 * that file whether or not anything names a prefix -- so a derivation that
 * only adds the global file when the environment names a prefix reads a
 * SHORTER chain than npm does, and a child that the global file runs in
 * every workspace is read as one that runs nowhere (Quinn review 21).
 *
 * npm's prefix, in npm's own order of precedence -- measured on npm
 * 11.20.0, and read out of npm's own config loader:
 *
 *   1. the COMMAND LINE -- `--prefix <dir>` / `--prefix=<dir>`. npm
 *      ranks it ABOVE every file tier: measured, with the environment,
 *      the project's `.npmrc` and the user's `.npmrc` each naming a
 *      prefix of their own, the flag's prefix won every time. It is not
 *      a missing branch but a missing INPUT -- the derivation already
 *      reads the child's argv for the workspace selectors, and the flag
 *      moves npm's global file the same way a prefix in a file does
 *      (Quinn review 23, finding 2);
 *   2. the ENVIRONMENT -- `npm_config_prefix` / `NPM_CONFIG_PREFIX`;
 *   3. the PROJECT `.npmrc` -- npm reads it after the environment and
 *      BEFORE the user's (measured: with the environment naming one
 *      prefix and the project's `.npmrc` naming another, the
 *      environment's prefix won);
 *   4. the USER `.npmrc` -- `$HOME/.npmrc` (measured: `npm config get
 *      prefix` answered the prefix this file names, and `npm config get
 *      globalconfig` answered `<that prefix>/etc/npmrc`, so a prefix here
 *      MOVES the global file);
 *   5. npm's BUILTIN config file, which is where a node installation names
 *      its prefix (measured: `prefix = /opt/homebrew` on this host);
 *   6. otherwise the prefix the node installation lives in -- the
 *      executable's directory's parent, which is what npm falls back to
 *      when nothing names a prefix.
 *
 * The USER tier was the gap Quinn review 22 found: without it the
 * derivation names the builtin prefix's global file while npm reads the
 * one the user's `.npmrc` points at -- the same false-negative direction
 * as review 21, one tier deeper.
 *
 * @param {object} [env]     the environment npm would see (the CHILD's
 *   effective environment, not the supervisor's)
 * @param {object} [options] `{ home, projectNpmrcPath, builtinConfigPath,
 *   path, execPath, command, cliPrefix, cwd }` -- `command` is the child's
 *   argv, read for `--prefix`; `cliPrefix` pins that tier explicitly;
 *   `cwd` is the directory npm would run in, which a RELATIVE prefix is
 *   resolved against
 * @returns {string} the prefix
 */
export function npmGlobalPrefix(env = process.env, options = {}) {
  const cliPrefix = options.cliPrefix ?? commandPrefix(options.command);
  // A RELATIVE prefix is resolved against the directory npm would run in
  // -- the CHILD's, not the supervisor's (Quinn review 24, observation 2).
  if (cliPrefix) return resolve(options.cwd ?? process.cwd(), cliPrefix);
  const named = env?.npm_config_prefix ?? env?.NPM_CONFIG_PREFIX;
  if (named) return resolve(named);
  const projectPrefix = npmrcEntries(projectNpmrcPath(options)).get('prefix');
  if (projectPrefix) return resolve(projectPrefix);
  const userFile = userNpmrcPath(env, options);
  const userPrefix = userFile
    ? npmrcEntries(userFile).get('prefix')
    : undefined;
  if (userPrefix) return resolve(userPrefix);
  const builtin = options.builtinConfigPath ?? npmBuiltinConfigPath(options);
  const builtinPrefix = builtin
    ? npmrcEntries(builtin).get('prefix')
    : undefined;
  if (builtinPrefix) return resolve(builtinPrefix);
  return resolve(dirname(options.execPath ?? process.execPath), '..');
}

/**
 * The npmrc chain npm would read for a child of the platform.
 *
 *   1. the PROJECT `.npmrc` -- the app directory the children run in
 *      (`PLATFORM_APP_DIR`, `/app` in the image), which is where npm
 *      looks for the project's own config;
 *   2. the USER `.npmrc` -- `$HOME/.npmrc` (measured: with `HOME` pointed
 *      at a directory holding `.npmrc`, npm selected the workspace that
 *      file named);
 *   3. the GLOBAL `.npmrc` -- `<npm prefix>/etc/npmrc`.
 *
 * The global file is in the chain ALWAYS: npm reads it whether or not
 * anything names a prefix (measured: with `workspaces=true` in the global
 * file and nothing else set, npm ran the script in BOTH workspaces), so a
 * chain that omits it reads a file npm does not, and a child the global
 * file runs in every workspace is read as one that runs nowhere
 * (Quinn review 21).
 *
 * WHERE the global file lives follows the prefix, and the prefix is
 * resolved from the user's `.npmrc` as well as from the environment
 * (measured: `npm config get globalconfig` answered
 * `<user prefix>/etc/npmrc` when the user's `.npmrc` named a prefix), so
 * the global file in the chain is the one npm reads (Quinn review 22).
 *
 * The prefix is resolved from the CHILD's COMMAND LINE as well -- npm
 * ranks `--prefix` above every file tier (measured: the flag's prefix won
 * over the environment's, the project's and the user's), and a prefix
 * there MOVES the global file exactly as a prefix in a file does (Quinn
 * review 23, finding 2).
 *
 * The prefix is resolved from the CHILD's effective environment, not the
 * supervisor's: the chain is built from the environment the child is
 * spawned with, so the supervisor's own environment cannot decide it
 * (Quinn review 21).
 *
 * The PROJECT file follows the prefix the COMMAND LINE names, because npm
 * reads the project's config file from the LOCAL prefix and the local
 * prefix is moved by the command line's `--prefix` and by nothing else
 * (measured: `npm --prefix <dir> config get fund` answered the value in
 * `<dir>/.npmrc`; the environment's `npm_config_prefix` did not move it).
 * The prefix is resolved against the directory the CHILD runs in, so a
 * relative `--prefix` names the same files npm names (Quinn review 24).
 *
 * npm's own builtin npmrc is not in the chain: it is npm's shipped file,
 * not the project's, and it names no `workspace` (measured: the only key
 * in it is `prefix`). It IS read, for the prefix it names.
 *
 * @param {object} [env]     the environment npm would see (the CHILD's)
 * @param {object} [options] `{ home, projectNpmrcPath, builtinConfigPath,
 *   path, execPath, command, cliPrefix, cwd }`
 * @returns {string[]} the chain, nearest first
 */
export function defaultNpmrcPaths(env = process.env, options = {}) {
  const paths = [
    projectNpmrcPath(options),
    userNpmrcPath(env, options),
  ].filter(Boolean);
  paths.push(resolve(npmGlobalPrefix(env, options), 'etc', 'npmrc'));
  return paths;
}

/**
 * The children that run in a workspace.
 *
 * A child that runs in EVERY workspace (npm's plural `--workspaces`) runs
 * in this one too, so it is covered.
 *
 * @param {object[]} children   the manifest's children
 * @param {string} workspace    the workspace directory to look for
 * @param {object} [parentEnv]  the app-level environment the children inherit
 * @param {object} [options]    `{ npmrcPaths }` -- the npmrc chain to read
 * @returns {object[]} the children that run in that workspace
 */
export function childrenRunningInWorkspace(
  children,
  workspace,
  parentEnv = {},
  options = {},
) {
  return (children ?? []).filter(
    (child) =>
      childRunsInEveryWorkspace(child, parentEnv, options) ||
      childWorkspaceSelectors(child, parentEnv, options).some((selector) =>
        selectorNamesWorkspace(selector, workspace),
      ),
  );
}

/**
 * Build the environment for one child.
 *
 * Rules:
 *   1. The parent (app) environment is inherited, minus every `PLATFORM_*`
 *      variable and minus every variable a child's own mapping owns — those
 *      are the platform's indirection layer and the services' own contract,
 *      and neither may leak into a child that has no business seeing them.
 *   2. The child's `defaults` are applied.
 *   3. The child's `envMap` is applied for every source that is present.
 *
 * @param {object} child   a CHILDREN entry
 * @param {object} parentEnv  the app-level environment
 * @returns {object} the child's environment
 */
export function buildChildEnv(child, parentEnv) {
  const env = {};
  for (const [key, value] of Object.entries(parentEnv ?? {})) {
    if (key.startsWith('PLATFORM_')) continue;
    if (RESERVED_CHILD_VARIABLES.has(key)) continue;
    if (value === undefined) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(child.defaults ?? {})) {
    env[key] = value;
  }
  for (const [target, source] of Object.entries(child.envMap ?? {})) {
    const value = parentEnv?.[source];
    if (value === undefined || value === '') continue;
    env[target] = value;
  }
  return env;
}

/**
 * The app-level variables a child needs but that are missing. An empty
 * array means the child can start.
 *
 * @param {object} child        a CHILDREN entry
 * @param {object} parentEnv    the app-level environment
 * @returns {string[]} missing source names
 */
export function missingRequiredSources(child, parentEnv) {
  return (child.requiredSources ?? []).filter((source) => {
    const value = parentEnv?.[source];
    return value === undefined || value === '';
  });
}

/**
 * Does this value look like a Redis URL?
 *
 * The check is a protocol prefix, not `new URL()`: a Redis password may
 * carry characters that make `new URL()` throw, and a false negative here
 * would refuse to start a platform whose secret is perfectly valid.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function looksLikeRedisUrl(value) {
  return /^rediss?:\/\/\S+$/i.test(value);
}

/**
 * Does this value look like a Postgres DSN?
 *
 * Protocol prefix only, for the same reason as the Redis check.
 *
 * @param {string} value
 * @returns {boolean}
 */
function looksLikePostgresUrl(value) {
  return /^postgres(?:ql)?:\/\/\S+$/i.test(value);
}

/**
 * The app-level variables a child needs that are PRESENT but not usable.
 *
 * A required source that exists but carries a placeholder passes the
 * presence check and then breaks the child at boot with an opaque error:
 * the platform app was seeded out of band with `REPLACE_ME_SEE_QUINN_NOTES`,
 * so tasks-api received that as REDIS_URL, rejected it as an invalid URL
 * and crash-looped. The shape is checked here so the platform refuses to
 * start with one clear message instead.
 *
 * @param {object} child        a CHILDREN entry
 * @param {object} parentEnv    the app-level environment
 * @returns {string[]} source names whose value has the wrong shape
 */
export function invalidRequiredSources(child, parentEnv) {
  return (child.requiredSources ?? []).filter((source) => {
    const value = parentEnv?.[source];
    if (value === undefined || value === '') return false;
    if (source.endsWith('_REDIS_URL')) return !looksLikeRedisUrl(value);
    if (source.endsWith('_DATABASE_URL')) return !looksLikePostgresUrl(value);
    return false;
  });
}

/**
 * Exponential backoff for a crashed child, capped so a permanently broken
 * child does not spin. First restart is immediate (a crash on boot is
 * usually a transient dependency race); the delay grows from there.
 *
 * @param {number} restarts  how many times the child has already restarted
 * @param {number} [baseMs]  initial delay
 * @param {number} [maxMs]   delay ceiling
 * @returns {number} delay in milliseconds
 */
export function backoffDelay(restarts, baseMs = 1000, maxMs = 30000) {
  if (restarts <= 1) return 0;
  const exponent = Math.min(restarts - 2, 10);
  return Math.min(baseMs * 2 ** exponent, maxMs);
}
