#!/usr/bin/env node
/**
 * platform-supervisor.test.mjs — unit tests for the consolidated platform
 * supervisor (task 219fb673).
 *
 * The supervisor is the piece of the consolidation that owns real failure
 * modes: a child that crashes on boot, a secret that was never registered,
 * a deploy that sends SIGTERM and expects a clean drain. All three are
 * exercised here against a fake child process — no real service is started
 * and no port is bound.
 *
 * Run:
 *   node --test infra/cloud/platform/tests/
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CHILDREN,
  CONTENT_SCHEDULER_CONFIG_MODULE,
  CONTENT_SCHEDULER_WORKSPACE,
  ROUTER,
  backoffDelay,
  buildChildEnv,
  childRunsInEveryWorkspace,
  childSelectsEveryWorkspace,
  childWorkspaceSelectors,
  childrenRunningInWorkspace,
  commandPrefix,
  npmChildCwd,
  commandSelectsEveryWorkspace,
  commandWorkspaces,
  defaultNpmrcPaths,
  environmentSelectsEveryWorkspace,
  environmentWorkspaces,
  invalidRequiredSources,
  missingRequiredSources,
  npmBuiltinConfigPath,
  npmGlobalPrefix,
  npmrcSelectsEveryWorkspace,
  npmrcWorkspaceSelector,
  npmrcWorkspaces,
  selectorNamesWorkspace,
  workspacePackageName,
} from '../platform-services.mjs';
import { assertSafeHostValue, renderRouterConfig } from '../platform-router-config.mjs';
import { Child, createSupervisor, renderRouterConfigForEnvironment } from '../platform-supervisor.mjs';

/**
 * A fake child process: an EventEmitter with the surface the supervisor
 * uses (pid, stdout, stderr, kill).
 */
class FakeChild extends EventEmitter {
  constructor(command, options = {}) {
    super();
    this.command = command;
    this.pid = 4242;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killedWith = [];
    this.exited = false;
    // A real process exits after SIGTERM; the fake can be told not to, so
    // the drain timeout is testable.
    this.exitOnKill = options.exitOnKill ?? true;
    this.exitDelayMs = options.exitDelayMs ?? 0;
    this.kill = (signal) => {
      this.killedWith.push(signal);
      if (this.exitOnKill && !this.exited) {
        this.exited = true;
        setTimeout(() => this.emit('exit', 0, signal), this.exitDelayMs);
      }
      return true;
    };
  }
}

/**
 * Build a spawn stub that records every launch.
 */
function fakeSpawner(options = {}) {
  const launched = [];
  const spawn = (file, args, spawnOptions) => {
    const command = [file, ...args];
    const child = new FakeChild(command, options);
    launched.push({ file, args, command, options: spawnOptions, child });
    return child;
  };
  return { spawn, launched };
}

/**
 * A parent environment with every required source populated.
 */
function fullParentEnv() {
  const env = {
    PATH: '/usr/bin',
    NODE_ENV: 'production',
    // App-level secrets.
    PLATFORM_TASKS_API_DATABASE_URL: 'postgres://host/db?schema=tasks_api',
    PLATFORM_BUDGET_API_DATABASE_URL: 'postgres://host/db?schema=budget_api',
    PLATFORM_BUDGET_API_CLERK_SECRET_KEY: 'stub-budget-api-clerk-secret-value',
    PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL: 'postgres://host/db?schema=content_scheduler',
    PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS: 'https://tasks.staging.sindustries.co.nz',
    PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS: 'https://mission-control.staging.sindustries.co.nz',
    PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS: 'https://mission-control.staging.sindustries.co.nz',
    PLATFORM_TASKS_API_REDIS_URL: 'redis://tasks:6379',
    PLATFORM_TASKS_API_CLERK_SECRET_KEY: 'sk_test_fixture',
    PLATFORM_TASKS_API_CLERK_ISSUER: 'https://clerk.example.test',
    PLATFORM_TASKS_API_CLERK_AUTHORIZED_USERS: '[{"clerkUserId":"user_test","actor":"Tom"}]',
    PLATFORM_TASKS_API_CLERK_AUTHORIZED_PARTIES: 'https://tasks.staging.sindustries.co.nz',
    PLATFORM_CONTENT_SCHEDULER_API_REDIS_URL: 'redis://scheduler:6379',
    PLATFORM_AUTO_POST_WORKER_REDIS_URL: 'redis://worker:6379',
    // Content Scheduler browser authentication (task 7f3ba2e1 slice 3).
    PLATFORM_CONTENT_SCHEDULER_API_CLERK_SECRET_KEY: 'sk_test_fixture',
    PLATFORM_CONTENT_SCHEDULER_API_CLERK_ISSUER: 'https://clerk.example.test',
    PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS: '[{"clerkUserId":"user_test","actor":"Tom"}]',
    PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES: 'https://mission-control.staging.sindustries.co.nz',
  };
  return env;
}

describe('invalidRequiredSources', () => {
  it('flags a required source that holds a placeholder', () => {
    const child = CHILDREN.find((c) => c.name === 'tasks-api');
    const env = fullParentEnv();
    env.PLATFORM_TASKS_API_REDIS_URL = 'REPLACE_ME_SEE_QUINN_NOTES';

    assert.deepEqual(invalidRequiredSources(child, env), [
      'PLATFORM_TASKS_API_REDIS_URL',
    ]);
  });

  it('flags a required database source that is not a Postgres DSN', () => {
    const child = CHILDREN.find((c) => c.name === 'tasks-api');
    const env = fullParentEnv();
    env.PLATFORM_TASKS_API_DATABASE_URL = 'REPLACE_ME_SEE_QUINN_NOTES';

    assert.deepEqual(invalidRequiredSources(child, env), [
      'PLATFORM_TASKS_API_DATABASE_URL',
    ]);
  });

  it('accepts a real Redis URL and a real Postgres DSN', () => {
    for (const child of CHILDREN) {
      assert.deepEqual(invalidRequiredSources(child, fullParentEnv()), []);
    }
  });

  it('leaves absent sources to missingRequiredSources', () => {
    const child = CHILDREN.find((c) => c.name === 'tasks-api');
    const env = fullParentEnv();
    delete env.PLATFORM_TASKS_API_REDIS_URL;

    assert.deepEqual(invalidRequiredSources(child, env), []);
    assert.deepEqual(missingRequiredSources(child, env), [
      'PLATFORM_TASKS_API_REDIS_URL',
    ]);
  });
});

describe('the nginx router', () => {
  it('is given an ABSOLUTE config path', () => {
    const configIndex = ROUTER.command.indexOf('-c');
    assert.ok(configIndex !== -1, 'the router must pass its config path');
    const configPath = ROUTER.command[configIndex + 1];

    assert.ok(
      configPath.startsWith('/'),
      `the nginx config path must be absolute (nginx resolves a relative -c path against /var/lib/nginx), got ${configPath}`,
    );
    assert.ok(configPath.endsWith('/nginx.conf'));
  });
});

describe('the nginx router config', () => {
  const config = readFileSync(new URL('../nginx.conf.template', import.meta.url), 'utf8');
  // Directives only: the comments in this file name the failing forms on
  // purpose, so a raw text scan would match its own explanation.
  const directives = config
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');

  it('logs on the inherited fd, not on a device node', () => {
    // The supervisor spawns every child with PIPED stdio. In that context
    // nginx cannot open /dev/stderr or /dev/stdout:
    //   nginx: [emerg] open() "/dev/stderr" failed (6: No such device or address)
    // and the router exits before it binds :8080.
    assert.ok(
      /^\s*error_log\s+stderr\s+\w+;/m.test(directives),
      'error_log must target the inherited stderr, not /dev/stderr',
    );
    assert.ok(
      /^\s*access_log\s+stdout;/m.test(directives),
      'access_log must target the inherited stdout, not /dev/stdout',
    );
    assert.ok(
      !/\/dev\/(stderr|stdout)/.test(directives),
      'the router config must not open /dev/stderr or /dev/stdout',
    );
  });

  it('sizes the server-names hash bucket for the longest server name', () => {
    // nginx's default server_names_hash_bucket_size is 64. With the
    // 47-character "content-scheduler-api.staging.sindustries.co.nz" name
    // the router refused to start:
    //   nginx: [emerg] could not build server_names_hash, you should
    //   increase server_names_hash_bucket_size: 64
    // The bucket must be a power of two and must hold the longest name
    // with room to spare (observed live: 64 fails, 128 works).
    const names = [...directives.matchAll(/^\s*server_name\s+([^;]+);/gm)].flatMap(
      (match) => match[1].split(/\s+/),
    );
    assert.ok(names.length > 0, 'the router config must declare server names');

    const longest = Math.max(...names.map((name) => name.length));
    const sizeMatch = directives.match(/^\s*server_names_hash_bucket_size\s+(\d+);/m);
    assert.ok(
      sizeMatch,
      'the router config must set server_names_hash_bucket_size',
    );

    const size = Number(sizeMatch[1]);
    assert.equal(size & (size - 1), 0, 'the bucket size must be a power of two');
    assert.ok(
      size >= longest * 2,
      `the bucket size must hold the longest server name (${longest} chars) with room to spare, got ${size}`,
    );
  });
});

describe('the environment-aware nginx router', () => {
  const template = readFileSync(new URL('../nginx.conf.template', import.meta.url), 'utf8');

  it('renders the staging stable hostnames for staging', () => {
    const rendered = renderRouterConfig('staging', template);
    assert.match(rendered, /server_name tasks-api\.staging\.sindustries\.co\.nz;/);
    assert.match(rendered, /server_name budget-api\.staging\.sindustries\.co\.nz;/);
    assert.match(rendered, /server_name content-scheduler-api\.staging\.sindustries\.co\.nz;/);
    assert.match(rendered, /server_name sindustries-platform-staging\.fly\.dev;/);
    assert.doesNotMatch(rendered, /server_name tasks-api\.sindustries\.co\.nz;/);
  });

  it('renders the production stable hostnames for production', () => {
    const rendered = renderRouterConfig('production', template);
    assert.match(rendered, /server_name tasks-api\.sindustries\.co\.nz;/);
    assert.match(rendered, /server_name budget-api\.sindustries\.co\.nz;/);
    assert.match(rendered, /server_name content-scheduler-api\.sindustries\.co\.nz;/);
    assert.match(rendered, /server_name sindustries-platform-production\.fly\.dev;/);
    assert.doesNotMatch(rendered, /\.staging\.sindustries\.co\.nz/);
  });

  it('leaves no unresolved placeholder behind', () => {
    const rendered = renderRouterConfig('production', template);
    assert.doesNotMatch(rendered, /__[A-Z0-9_]+__/);
  });
});

describe('the router the runtime renders', () => {
  const templatePath = new URL('../nginx.conf.template', import.meta.url);

  const renderFor = (env) => {
    const directory = mkdtempSync(join(tmpdir(), 'platform-router-'));
    const outputPath = join(directory, 'nginx.conf');
    const environmentId = renderRouterConfigForEnvironment(env, { templatePath, outputPath });
    return { environmentId, rendered: readFileSync(outputPath, 'utf8') };
  };

  it('renders the production hostnames when the Machine runs the production app', () => {
    const { environmentId, rendered } = renderFor({
      FLY_APP_NAME: 'sindustries-platform-production',
      PLATFORM_ENVIRONMENT_ID: 'production',
    });
    assert.equal(environmentId, 'production');
    assert.match(rendered, /server_name tasks-api\.sindustries\.co\.nz;/);
    assert.match(rendered, /server_name sindustries-platform-production\.fly\.dev;/);
    assert.doesNotMatch(rendered, /\.staging\.sindustries\.co\.nz/);
  });

  it('renders the staging hostnames when the Machine runs the staging app', () => {
    const { environmentId, rendered } = renderFor({
      FLY_APP_NAME: 'sindustries-platform-staging',
      PLATFORM_ENVIRONMENT_ID: 'staging',
    });
    assert.equal(environmentId, 'staging');
    assert.match(rendered, /server_name tasks-api\.staging\.sindustries\.co\.nz;/);
    assert.doesNotMatch(rendered, /server_name tasks-api\.sindustries\.co\.nz;/);
  });

  it('refuses to render when the app and the declared environment disagree', () => {
    assert.throws(
      () =>
        renderFor({
          FLY_APP_NAME: 'sindustries-platform-production',
          PLATFORM_ENVIRONMENT_ID: 'staging',
        }),
      /refusing to start/,
    );
  });

  it('refuses to render for an app that owns no platform environment', () => {
    assert.throws(
      () => renderFor({ FLY_APP_NAME: 'sindustries-platform-stagin' }),
      /not a known platform app/,
    );
  });

  it('leaves no partial config behind when the render is refused', () => {
    const directory = mkdtempSync(join(tmpdir(), 'platform-router-'));
    const outputPath = join(directory, 'nginx.conf');
    assert.throws(
      () =>
        renderRouterConfigForEnvironment(
          { FLY_APP_NAME: 'sindustries-platform-production', PLATFORM_ENVIRONMENT_ID: 'staging' },
          { templatePath, outputPath },
        ),
      /refusing to start/,
    );
    // The render is refused BEFORE the write, so nginx can never read a
    // half-written config.
    assert.equal(existsSync(outputPath), false);
  });
});

describe('the nginx router render boundary', () => {
  it('refuses a value that is not a plain hostname', () => {
    assert.throws(
      () => assertSafeHostValue('tasks-api.example.com"; server_name evil', 'the tasks API hostname'),
      /is not a plain hostname/,
    );
  });

  it('refuses a value carrying nginx punctuation or whitespace', () => {
    assert.throws(() => assertSafeHostValue('a b', 'the app name'), /is not a plain hostname/);
    assert.throws(() => assertSafeHostValue('app;rm -rf /', 'the app name'), /is not a plain hostname/);
  });
});

describe('commandWorkspaces', () => {
  it('reads the workspace when the flag and its value are separate elements', () => {
    assert.deepEqual(
      commandWorkspaces([
        'npm',
        'run',
        'start',
        '--workspace',
        'services/content-scheduler-api',
      ]),
      ['services/content-scheduler-api'],
    );
  });

  it('reads the workspace when the flag and its value share one element', () => {
    // npm accepts this spelling too. A detector that compares argv
    // elements for equality misses it, and a child written this way is
    // silently uncovered (PR #1241 slice 11, Quinn review 8).
    assert.deepEqual(
      commandWorkspaces([
        'npm',
        'run',
        'start',
        '--workspace=services/content-scheduler-api',
      ]),
      ['services/content-scheduler-api'],
    );
  });

  it('reads the short flag in both spellings', () => {
    assert.deepEqual(
      commandWorkspaces(['npm', 'run', 'start', '-w', 'services/tasks-api']),
      ['services/tasks-api'],
    );
    assert.deepEqual(
      commandWorkspaces(['npm', 'run', 'start', '-w=services/tasks-api']),
      ['services/tasks-api'],
    );
  });

  it('reads EVERY workspace, because npm --workspace is an array option', () => {
    // npm's `--workspace` is an array option: a command may name more than
    // one, and npm runs the script in BOTH. A reader that stops at the
    // first flag reads `other` and concludes the child does not run in the
    // workspace it names (PR #1241 slice 13, Quinn review 9).
    assert.deepEqual(
      commandWorkspaces([
        'npm',
        'run',
        'start',
        '--workspace=other',
        '--workspace=services/content-scheduler-api',
      ]),
      ['other', 'services/content-scheduler-api'],
    );
    assert.deepEqual(
      commandWorkspaces([
        'npm',
        'run',
        'start',
        '--workspace',
        'other',
        '-w',
        'services/content-scheduler-api',
      ]),
      ['other', 'services/content-scheduler-api'],
    );
  });

  it('returns an empty list when the command names no workspace', () => {
    assert.deepEqual(commandWorkspaces(['nginx', '-c', '/tmp/nginx.conf']), []);
    assert.deepEqual(commandWorkspaces(['npm', 'run', 'start']), []);
  });

  it('returns an empty list for a command that is not an argv array', () => {
    assert.deepEqual(commandWorkspaces(undefined), []);
    assert.deepEqual(commandWorkspaces('npm run start'), []);
  });

  it('stops at the -- separator, which ends npm flags', () => {
    // After `--` the argv belongs to the script, so npm never sees a
    // workspace there.
    assert.deepEqual(
      commandWorkspaces([
        'npm',
        'run',
        'start',
        '--',
        '--workspace',
        'services/content-scheduler-api',
      ]),
      [],
    );
  });

  it('reads a workspace for every child in the manifest', () => {
    for (const child of CHILDREN) {
      // A child may select its workspace by flag or by the environment --
      // npm reads both -- so the rule is "selects a workspace", not "names
      // one in argv".
      assert.ok(
        childWorkspaceSelectors(child).length > 0,
        `${child.name} must select a workspace`,
      );
    }
  });
});

/**
 * The coverage-critical derivation: which children run in a workspace.
 *
 * These cases are the SHIPPED pin Ash's pass-166 finding (4) asked for.
 * The derivation used to live inside the contract test, which meant a
 * future edit could narrow it and the whole shipped suite would stay
 * green -- the rule that decides WHO IS COVERED was pinned by nothing.
 * The rule now lives in the shipped module, and these cases pin it.
 */
describe('childrenRunningInWorkspace', () => {
  it('finds a child that names the workspace by its PACKAGE NAME', () => {
    // npm takes a SELECTOR, not a directory: the package name runs the
    // script in the same workspace the path spelling does. A reader that
    // only knows the path misses this child entirely (PR #1241 slice 17,
    // Ash pass 166 finding (a)).
    const child = {
      name: 'synthetic',
      command: [
        'npm',
        'run',
        'start',
        '--workspace',
        '@sindustries/content-scheduler-api',
      ],
    };

    assert.deepEqual(
      childrenRunningInWorkspace([child], CONTENT_SCHEDULER_WORKSPACE).map(
        (found) => found.name,
      ),
      ['synthetic'],
    );
  });

  it('resolves the package name npm publishes for the workspace', () => {
    // The name is READ from the workspace's own manifest, so it cannot
    // drift from the workspace it names. Asserting the name keeps that
    // read honest: a resolver that returned anything else would leave the
    // case above unproven.
    assert.equal(
      workspacePackageName(CONTENT_SCHEDULER_WORKSPACE),
      '@sindustries/content-scheduler-api',
    );
  });

  it('finds a child whose workspace is selected by the ENVIRONMENT', () => {
    // npm reads `npm_config_workspace`, and a child can carry it in its
    // own defaults -- which `buildChildEnv` applies unconditionally. An
    // argv-only derivation cannot see it (PR #1241 slice 17, Ash pass 166
    // finding (c)).
    const child = {
      name: 'synthetic',
      command: ['npm', 'run', 'start'],
      defaults: { npm_config_workspace: CONTENT_SCHEDULER_WORKSPACE },
    };

    assert.deepEqual(
      childrenRunningInWorkspace([child], CONTENT_SCHEDULER_WORKSPACE).map(
        (found) => found.name,
      ),
      ['synthetic'],
    );
  });

  it('lets the --workspace flag override the environment selector', () => {
    // Measured against npm: with both set, npm runs the script in the
    // FLAG's workspace only -- so the environment is not a second way in
    // when the flag already decided.
    const child = {
      name: 'synthetic',
      command: [
        'npm',
        'run',
        'start',
        '--workspace',
        'services/tasks-api',
      ],
      defaults: { npm_config_workspace: CONTENT_SCHEDULER_WORKSPACE },
    };

    assert.deepEqual(
      childrenRunningInWorkspace([child], CONTENT_SCHEDULER_WORKSPACE),
      [],
    );
  });

  it('does not find a child that runs in another workspace', () => {
    const child = {
      name: 'synthetic',
      command: ['npm', 'run', 'start', '--workspace', 'services/tasks-api'],
    };

    assert.deepEqual(
      childrenRunningInWorkspace([child], CONTENT_SCHEDULER_WORKSPACE),
      [],
    );
  });

  it('finds exactly the loader children in the real manifest', () => {
    // The positive control: the rule is not vacuously empty, and the
    // children it finds are the ones the manifest declares for this
    // loader -- both sides derived, neither hand-named.
    const found = childrenRunningInWorkspace(
      CHILDREN,
      CONTENT_SCHEDULER_WORKSPACE,
    );
    const declared = CHILDREN.filter(
      (child) => child.configLoader === CONTENT_SCHEDULER_CONFIG_MODULE,
    );

    assert.ok(found.length > 0);
    assert.deepEqual(
      found.map((child) => child.name).sort(),
      declared.map((child) => child.name).sort(),
    );
  });
});

/**
 * The two ways npm selects a workspace that the derivation did not read.
 *
 * npm takes the workspace a command runs in from four places: the
 * singular `--workspace` flag, the `npm_config_workspace` environment
 * variable, a `workspace=` key in an `.npmrc`, and the PLURAL
 * `--workspaces` flag. The first two were read (slices 11 and 17); the
 * other two were not (Quinn review 14, findings 3 and 4). Both miss in
 * the dangerous direction: a child that DOES run in the content-scheduler
 * workspace is read as one that does not, so it is not required to
 * declare the loader.
 *
 * Every expectation below was measured against npm 11.20.0 in a scratch
 * two-workspace project -- not remembered, and not read off npm's
 * documentation.
 */
describe('the plural --workspaces flag and the npmrc chain', () => {
  const npmrcDir = mkdtempSync(join(tmpdir(), 'npmrc-chain-'));

  function npmrcFile(name, content) {
    const path = join(npmrcDir, name);
    writeFileSync(path, content, 'utf8');
    return path;
  }

  it('covers a child that runs in EVERY workspace', () => {
    // Measured: `npm run show --workspaces` ran the script in BOTH
    // workspaces of a two-workspace project. A reader that knows only the
    // singular flag reads this child as one that runs in NO workspace.
    const child = {
      name: 'plural',
      command: ['npm', 'run', 'start', '--workspaces'],
    };

    assert.equal(childRunsInEveryWorkspace(child, {}, { npmrcPaths: [] }), true);
    assert.deepEqual(
      childrenRunningInWorkspace(
        [child],
        CONTENT_SCHEDULER_WORKSPACE,
        {},
        { npmrcPaths: [] },
      ).map((found) => found.name),
      ['plural'],
    );
  });

  it('lets a singular selector narrow the plural flag', () => {
    // Measured: with `--workspaces` AND `--workspace svc-a`, npm ran the
    // script in svc-a only. So the plural flag widens a child only when
    // nothing else names a workspace.
    const child = {
      name: 'both',
      command: [
        'npm',
        'run',
        'start',
        '--workspaces',
        '--workspace',
        'services/tasks-api',
      ],
    };

    assert.equal(childRunsInEveryWorkspace(child), false);
    assert.deepEqual(
      childrenRunningInWorkspace(
        [child],
        CONTENT_SCHEDULER_WORKSPACE,
        {},
        { npmrcPaths: [] },
      ),
      [],
    );
  });

  it('does not read the plural flag after the -- separator', () => {
    assert.equal(
      commandSelectsEveryWorkspace([
        'npm',
        'run',
        'start',
        '--',
        '--workspaces',
      ]),
      false,
    );
  });

  it('reads --no-workspaces as the flag being off', () => {
    assert.equal(
      commandSelectsEveryWorkspace(['npm', 'run', 'start', '--no-workspaces']),
      false,
    );
    assert.equal(
      commandSelectsEveryWorkspace([
        'npm',
        'run',
        'start',
        '--workspaces=false',
      ]),
      false,
    );
  });

  it('finds a child whose workspace is selected by an .npmrc', () => {
    // Measured: with a project `.npmrc` holding `workspace=svc-b` and no
    // flag and no environment variable, npm ran the script in svc-b.
    const path = npmrcFile(
      'project.npmrc',
      `workspace=${CONTENT_SCHEDULER_WORKSPACE}\n`,
    );
    const child = { name: 'npmrc', command: ['npm', 'run', 'start'] };

    assert.deepEqual(
      childrenRunningInWorkspace(
        [child],
        CONTENT_SCHEDULER_WORKSPACE,
        {},
        { npmrcPaths: [path] },
      ).map((found) => found.name),
      ['npmrc'],
    );
  });

  it('reads the npmrc value the way npm reads it', () => {
    // npm's ini reader trims the value and removes one pair of quotes.
    const path = npmrcFile(
      'spaced.npmrc',
      `workspace = "${CONTENT_SCHEDULER_WORKSPACE}" \n`,
    );
    assert.deepEqual(npmrcWorkspaces([path]), [CONTENT_SCHEDULER_WORKSPACE]);
  });

  it('ignores a comment and a workspace key under a section', () => {
    const commented = npmrcFile(
      'commented.npmrc',
      `# workspace=${CONTENT_SCHEDULER_WORKSPACE}\n; workspace=${CONTENT_SCHEDULER_WORKSPACE}\n`,
    );
    assert.deepEqual(npmrcWorkspaces([commented]), []);

    // A `[section]` header starts a section, and the keys under it are
    // that section's -- not the top-level `workspace` config.
    const sectioned = npmrcFile(
      'sectioned.npmrc',
      `[section]\nworkspace=${CONTENT_SCHEDULER_WORKSPACE}\n`,
    );
    assert.deepEqual(npmrcWorkspaces([sectioned]), []);
  });

  it('keeps the LAST value for a repeated key', () => {
    const path = npmrcFile(
      'repeated.npmrc',
      `workspace=services/tasks-api\nworkspace=${CONTENT_SCHEDULER_WORKSPACE}\n`,
    );
    assert.deepEqual(npmrcWorkspaces([path]), [CONTENT_SCHEDULER_WORKSPACE]);
  });

  it('lets the NEAREST npmrc file win', () => {
    // npm reads ONE config key from several files, nearest first.
    const project = npmrcFile(
      'nearest-project.npmrc',
      `workspace=${CONTENT_SCHEDULER_WORKSPACE}\n`,
    );
    const user = npmrcFile(
      'nearest-user.npmrc',
      'workspace=services/tasks-api\n',
    );

    assert.deepEqual(npmrcWorkspaces([project, user]), [
      CONTENT_SCHEDULER_WORKSPACE,
    ]);
    assert.deepEqual(npmrcWorkspaces([user, project]), ['services/tasks-api']);
  });

  it('lets the environment and the flag beat the npmrc', () => {
    // Measured precedence: flag > environment > npmrc.
    const npmrc = npmrcFile(
      'precedence.npmrc',
      `workspace=${CONTENT_SCHEDULER_WORKSPACE}\n`,
    );

    const viaEnv = {
      name: 'via-env',
      command: ['npm', 'run', 'start'],
      defaults: { npm_config_workspace: 'services/tasks-api' },
    };
    assert.deepEqual(
      childrenRunningInWorkspace(
        [viaEnv],
        CONTENT_SCHEDULER_WORKSPACE,
        {},
        { npmrcPaths: [npmrc] },
      ),
      [],
    );

    const viaFlag = {
      name: 'via-flag',
      command: [
        'npm',
        'run',
        'start',
        '--workspace',
        'services/tasks-api',
      ],
    };
    assert.deepEqual(
      childrenRunningInWorkspace(
        [viaFlag],
        CONTENT_SCHEDULER_WORKSPACE,
        {},
        { npmrcPaths: [npmrc] },
      ),
      [],
    );
  });

  it('names nothing for a file that cannot be read', () => {
    assert.equal(
      npmrcWorkspaceSelector(join(npmrcDir, 'does-not-exist.npmrc')),
      null,
    );
  });

  it('orders the default chain the way npm reads it', () => {
    // project, then user, then global -- the order npm reads them in.
    const paths = defaultNpmrcPaths();
    assert.equal(
      paths[0],
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        '../../../..',
        '.npmrc',
      ),
    );
    assert.equal(paths[1], join(homedir(), '.npmrc'));

    const previous = process.env.npm_config_prefix;
    process.env.npm_config_prefix = '/opt/npm-prefix';
    try {
      assert.equal(defaultNpmrcPaths()[2], '/opt/npm-prefix/etc/npmrc');
    } finally {
      if (previous === undefined) delete process.env.npm_config_prefix;
      else process.env.npm_config_prefix = previous;
    }
  });
});

/**
 * The plural selector in the OTHER two places npm reads it from.
 *
 * npm takes "every workspace" from three sources -- the command line, the
 * environment and the `.npmrc` chain -- and slice 23 read only the command
 * line (Quinn review 20). A child that runs in every workspace because
 * the ENVIRONMENT says so is read as a child that runs in no workspace, so
 * it is not required to declare the loader -- the same false negative,
 * reached through the other two sources.
 *
 * Every expectation below was measured against npm 11.20.0 in a scratch
 * two-workspace project -- not remembered, and not read off npm's
 * documentation.
 */
describe('the plural selector in the environment and the npmrc chain', () => {
  const npmrcDir = mkdtempSync(join(tmpdir(), 'npmrc-plural-'));

  function npmrcFile(name, content) {
    const path = join(npmrcDir, name);
    writeFileSync(path, content, 'utf8');
    return path;
  }

  it('covers a child the ENVIRONMENT runs in every workspace', () => {
    // Measured: `npm_config_workspaces=true npm run show` ran the script
    // in BOTH workspaces of a two-workspace project. `buildChildEnv`
    // copies the child's own defaults into its environment, so a
    // platform-level `npm_config_workspaces=true` reaches every child.
    const child = {
      name: 'env-plural',
      command: ['npm', 'run', 'start'],
      defaults: { npm_config_workspaces: 'true' },
    };

    assert.equal(
      childRunsInEveryWorkspace(child, {}, { npmrcPaths: [] }),
      true,
    );
    assert.deepEqual(
      childrenRunningInWorkspace(
        [child],
        CONTENT_SCHEDULER_WORKSPACE,
        {},
        { npmrcPaths: [] },
      ).map((found) => found.name),
      ['env-plural'],
    );
  });

  it('reads the uppercase spelling of the environment variable', () => {
    // Measured: `NPM_CONFIG_WORKSPACES=true` runs the script in every
    // workspace too -- npm lowercases the key.
    const child = {
      name: 'env-plural-upper',
      command: ['npm', 'run', 'start'],
      defaults: { NPM_CONFIG_WORKSPACES: 'true' },
    };

    assert.equal(
      childRunsInEveryWorkspace(child, {}, { npmrcPaths: [] }),
      true,
    );
  });

  it('covers a child the NPMRC runs in every workspace', () => {
    // Measured: with a project `.npmrc` holding `workspaces=true`, no
    // flag and no environment variable, npm ran the script in BOTH
    // workspaces of a two-workspace project.
    const path = npmrcFile('plural.npmrc', 'workspaces=true\n');
    const child = { name: 'npmrc-plural', command: ['npm', 'run', 'start'] };

    assert.equal(
      childRunsInEveryWorkspace(child, {}, { npmrcPaths: [path] }),
      true,
    );
    assert.deepEqual(
      childrenRunningInWorkspace(
        [child],
        CONTENT_SCHEDULER_WORKSPACE,
        {},
        { npmrcPaths: [path] },
      ).map((found) => found.name),
      ['npmrc-plural'],
    );
  });

  it('lets a singular selector narrow the plural environment', () => {
    // Measured: with `npm_config_workspaces=true` AND a singular
    // selector, npm ran the script in the singular workspace only.
    const child = {
      name: 'env-both',
      command: ['npm', 'run', 'start'],
      defaults: {
        npm_config_workspaces: 'true',
        npm_config_workspace: 'services/tasks-api',
      },
    };

    assert.equal(
      childRunsInEveryWorkspace(child, {}, { npmrcPaths: [] }),
      false,
    );
    assert.deepEqual(
      childrenRunningInWorkspace(
        [child],
        CONTENT_SCHEDULER_WORKSPACE,
        {},
        { npmrcPaths: [] },
      ),
      [],
    );
  });

  it('lets a singular selector narrow the plural npmrc', () => {
    // Measured: a project `.npmrc` with `workspaces=true` and a user
    // `.npmrc` with `workspace=svc-b` ran the script in svc-b only.
    const project = npmrcFile('narrow-project.npmrc', 'workspaces=true\n');
    const user = npmrcFile(
      'narrow-user.npmrc',
      'workspace=services/tasks-api\n',
    );
    const child = { name: 'npmrc-both', command: ['npm', 'run', 'start'] };

    assert.equal(
      childRunsInEveryWorkspace(child, {}, { npmrcPaths: [project, user] }),
      false,
    );
    assert.deepEqual(
      childrenRunningInWorkspace(
        [child],
        CONTENT_SCHEDULER_WORKSPACE,
        {},
        { npmrcPaths: [project, user] },
      ),
      [],
    );
  });

  it('reads the plural value the way npm reads it', () => {
    // Measured, per value: `false` and `0` select no workspace; every
    // other value -- including an empty one, `no` and `False` -- selects
    // every workspace.
    const selects = (value) =>
      npmrcSelectsEveryWorkspace([
        npmrcFile(`value-${value || 'empty'}.npmrc`, `workspaces=${value}\n`),
      ]);

    assert.equal(selects('true'), true);
    assert.equal(selects('false'), false);
    assert.equal(selects('0'), false);
    assert.equal(selects(''), true);
    assert.equal(selects('no'), true);
    assert.equal(selects('False'), true);
  });

  it('reads the environment value the way npm reads it', () => {
    // Measured: `false` and `0` select no workspace, and an EMPTY
    // variable is not set at all -- it falls through to the next layer.
    assert.equal(
      environmentSelectsEveryWorkspace({ npm_config_workspaces: 'true' }),
      true,
    );
    assert.equal(
      environmentSelectsEveryWorkspace({ npm_config_workspaces: 'false' }),
      false,
    );
    assert.equal(
      environmentSelectsEveryWorkspace({ npm_config_workspaces: '0' }),
      false,
    );
    assert.equal(
      environmentSelectsEveryWorkspace({ npm_config_workspaces: '' }),
      false,
    );
    assert.equal(environmentSelectsEveryWorkspace({}), false);
  });

  it('reads the command line value the way npm reads it', () => {
    // Measured: `--workspaces=false` selects no workspace, while
    // `--workspaces=0`, `--workspaces=` and `--workspaces=FALSE` all
    // select every workspace. The LAST spelling wins:
    // `--workspaces --no-workspaces` selects no workspace, and
    // `--no-workspaces --workspaces` selects every one.
    assert.equal(
      commandSelectsEveryWorkspace(['npm', 'run', 'start', '--workspaces=0']),
      true,
    );
    assert.equal(
      commandSelectsEveryWorkspace(['npm', 'run', 'start', '--workspaces=']),
      true,
    );
    assert.equal(
      commandSelectsEveryWorkspace(['npm', 'run', 'start', '--workspaces=FALSE']),
      true,
    );
    assert.equal(
      commandSelectsEveryWorkspace(['npm', 'run', 'start', '--workspaces=false']),
      false,
    );
    assert.equal(
      commandSelectsEveryWorkspace([
        'npm',
        'run',
        'start',
        '--workspaces',
        '--no-workspaces',
      ]),
      false,
    );
    assert.equal(
      commandSelectsEveryWorkspace([
        'npm',
        'run',
        'start',
        '--no-workspaces',
        '--workspaces',
      ]),
      true,
    );
  });

  it('does not fall through an empty workspace value', () => {
    // Measured: an `.npmrc` holding `workspace=` makes npm fail with "No
    // workspaces found" -- it does NOT fall back to the next file in the
    // chain. npm keeps the LAST value, and the nearest file that NAMES the
    // key decides it.
    const empty = npmrcFile('empty-selector.npmrc', 'workspace=\n');
    const later = npmrcFile(
      'later-selector.npmrc',
      `workspace=${CONTENT_SCHEDULER_WORKSPACE}\n`,
    );

    assert.equal(npmrcWorkspaceSelector(empty), '');
    assert.deepEqual(npmrcWorkspaces([empty]), []);
    assert.deepEqual(npmrcWorkspaces([empty, later]), []);
  });

  it('keeps the last value for a repeated plural key', () => {
    // npm's ini reader keeps the LAST value for a repeated key.
    const path = npmrcFile(
      'repeated-plural.npmrc',
      'workspaces=true\nworkspaces=false\n',
    );

    assert.equal(npmrcSelectsEveryWorkspace([path]), false);
  });
});

describe('workspace selectors', () => {
  it('reads the environment selector npm reads', () => {
    assert.deepEqual(
      environmentWorkspaces({ npm_config_workspace: 'services/tasks-api' }),
      ['services/tasks-api'],
    );
    assert.deepEqual(
      environmentWorkspaces({ NPM_CONFIG_WORKSPACE: 'services/tasks-api' }),
      ['services/tasks-api'],
    );
  });

  it('reads no selector from an environment that names none', () => {
    assert.deepEqual(environmentWorkspaces({}), []);
    assert.deepEqual(environmentWorkspaces({ npm_config_workspace: '  ' }), []);
    assert.deepEqual(environmentWorkspaces(undefined), []);
  });

  it('recognises the workspace by its path and by its package name', () => {
    assert.equal(
      selectorNamesWorkspace('services/content-scheduler-api', CONTENT_SCHEDULER_WORKSPACE),
      true,
    );
    assert.equal(
      selectorNamesWorkspace('@sindustries/content-scheduler-api', CONTENT_SCHEDULER_WORKSPACE),
      true,
    );
    assert.equal(
      selectorNamesWorkspace('services/tasks-api', CONTENT_SCHEDULER_WORKSPACE),
      false,
    );
  });
});

describe('buildChildEnv', () => {
  it('maps the app-level PLATFORM_* secret onto the child’s own variable name', () => {
    const tasksApi = CHILDREN.find((c) => c.name === 'tasks-api');
    const env = buildChildEnv(tasksApi, fullParentEnv());

    assert.equal(env.DATABASE_URL, 'postgres://host/db?schema=tasks_api');
    assert.equal(env.PORT, '4001');
    assert.equal(env.OTEL_SERVICE_NAME, 'tasks-api');
    assert.equal(env.ALLOW_PORT_DB_MISMATCH, '1');
    assert.equal(
      env.CORS_ALLOWED_ORIGINS,
      'https://tasks.staging.sindustries.co.nz',
    );
  });

  it('maps the scheduler Clerk contract onto the service’s own variable names', () => {
    const scheduler = CHILDREN.find((c) => c.name === 'content-scheduler-api');
    const env = buildChildEnv(scheduler, fullParentEnv());

    // The service reads exactly these names; the app-level PLATFORM_* names
    // exist only because Fly secrets are app-scoped (task 7f3ba2e1 slice 3).
    assert.equal(env.CLERK_SECRET_KEY, 'sk_test_fixture');
    assert.equal(env.CONTENT_SCHEDULER_API_CLERK_ISSUER, 'https://clerk.example.test');
    assert.equal(
      env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS,
      '[{"clerkUserId":"user_test","actor":"Tom"}]',
    );
    assert.equal(
      env.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES,
      'https://mission-control.staging.sindustries.co.nz',
    );
  });

  it('declares a role for both scheduler children — the worker is exempt, the API is strict', () => {
    const worker = CHILDREN.find((c) => c.name === 'auto-post-worker');
    const scheduler = CHILDREN.find((c) => c.name === 'content-scheduler-api');

    // The worker shares the workspace -- and therefore the config loader --
    // with the scheduler, but it never verifies a Clerk session token:
    // it consumes the queue and calls the API with the machine credential.
    // Without the role it inherited the API's browser-auth requirement and
    // crash-looped at startup with ConfigValidationError, which failed
    // staging window run 49740323678 at the auto-post worker step.
    assert.equal(
      buildChildEnv(worker, fullParentEnv()).CONTENT_SCHEDULER_PROCESS_ROLE,
      'worker',
    );

    // The API declares 'api' explicitly (Quinn review 5). It used to be
    // strict by ABSENCE -- it relied on the loader's default -- and
    // buildChildEnv copies the app-level environment into every child
    // before the child's own defaults, so an app-level
    // CONTENT_SCHEDULER_PROCESS_ROLE=worker would have reached this child
    // and exempted the API from the requirement it exists to enforce.
    assert.equal(scheduler.defaults.CONTENT_SCHEDULER_PROCESS_ROLE, 'api');
    assert.equal(
      buildChildEnv(scheduler, fullParentEnv()).CONTENT_SCHEDULER_PROCESS_ROLE,
      'api',
    );
  });

  it('never lets an app-level role reach a child', () => {
    const scheduler = CHILDREN.find((c) => c.name === 'content-scheduler-api');
    const worker = CHILDREN.find((c) => c.name === 'auto-post-worker');

    // The role is declared per child and is never inherited from the app
    // environment, so an app-level value can neither exempt the API nor
    // relax the worker.
    const parentEnv = { ...fullParentEnv(), CONTENT_SCHEDULER_PROCESS_ROLE: 'worker' };
    assert.equal(
      buildChildEnv(scheduler, parentEnv).CONTENT_SCHEDULER_PROCESS_ROLE,
      'api',
    );
    assert.equal(
      buildChildEnv(worker, parentEnv).CONTENT_SCHEDULER_PROCESS_ROLE,
      'worker',
    );
  });

  it('gives the worker none of the API browser-auth variables', () => {
    const worker = CHILDREN.find((c) => c.name === 'auto-post-worker');
    const scheduler = CHILDREN.find((c) => c.name === 'content-scheduler-api');

    // The worker authenticates with the machine credential. Handing it a
    // Clerk instance key would be privilege without function, so the
    // mapping must not carry one -- and the API's mapping must carry all
    // four, or the scheduler refuses to boot in production.
    const workerEnv = buildChildEnv(worker, fullParentEnv());
    for (const name of [
      'CLERK_JWT_KEY',
      'CLERK_SECRET_KEY',
      'CONTENT_SCHEDULER_API_CLERK_ISSUER',
      'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS',
      'CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
    ]) {
      assert.equal(workerEnv[name], undefined, `${name} must not reach the worker`);
    }

    const apiEnv = buildChildEnv(scheduler, fullParentEnv());
    assert.equal(apiEnv.CLERK_SECRET_KEY, 'sk_test_fixture');
    assert.equal(apiEnv.CONTENT_SCHEDULER_API_CLERK_ISSUER, 'https://clerk.example.test');
    assert.equal(
      apiEnv.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS,
      '[{"clerkUserId":"user_test","actor":"Tom"}]',
    );
    assert.equal(
      apiEnv.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES,
      'https://mission-control.staging.sindustries.co.nz',
    );
  });

  it('refuses to start the scheduler without its Clerk contract', () => {
    const scheduler = CHILDREN.find((c) => c.name === 'content-scheduler-api');
    const env = { ...fullParentEnv() };
    delete env.PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES;

    // The scheduler refuses to boot in production without an exact
    // authorized-party list, so the supervisor refuses to start it either
    // (services/content-scheduler-api/src/config/env.ts).
    assert.deepEqual(missingRequiredSources(scheduler, env), [
      'PLATFORM_CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES',
    ]);
  });

  it('gives each child its own database URL', () => {
    const byName = Object.fromEntries(
      CHILDREN.map((c) => [c.name, buildChildEnv(c, fullParentEnv())]),
    );

    assert.equal(byName['tasks-api'].DATABASE_URL, 'postgres://host/db?schema=tasks_api');
    assert.equal(byName['budget-api'].DATABASE_URL, 'postgres://host/db?schema=budget_api');
    assert.equal(
      byName['content-scheduler-api'].DATABASE_URL,
      'postgres://host/db?schema=content_scheduler',
    );
    // The worker shares the content_scheduler schema with the API.
    assert.equal(
      byName['auto-post-worker'].DATABASE_URL,
      'postgres://host/db?schema=content_scheduler',
    );
  });

  it('never leaks the PLATFORM_* indirection layer into a child', () => {
    for (const child of CHILDREN) {
      const env = buildChildEnv(child, fullParentEnv());
      const leaked = Object.keys(env).filter((key) => key.startsWith('PLATFORM_'));
      assert.deepEqual(leaked, [], `${child.name} leaked ${leaked.join(', ')}`);
    }
  });

  it('passes non-colliding app variables through unchanged', () => {
    const env = buildChildEnv(CHILDREN[0], { ...fullParentEnv(), TASKS_API_X_HANDLE: 'sindustries' });
    assert.equal(env.TASKS_API_X_HANDLE, 'sindustries');
  });

  it('leaves an optional source unset rather than setting an empty string', () => {
    const env = buildChildEnv(CHILDREN[0], fullParentEnv());
    // CONTENT_SCHEDULER_API_BASE_URL is optional for tasks-api.
    assert.equal('CONTENT_SCHEDULER_API_BASE_URL' in env, false);

    const withEmpty = buildChildEnv(CHILDREN[0], {
      ...fullParentEnv(),
      PLATFORM_CONTENT_SCHEDULER_API_BASE_URL: '',
    });
    assert.equal('CONTENT_SCHEDULER_API_BASE_URL' in withEmpty, false);
  });

  it('never inherits a bare app-level secret that a child mapping owns', () => {
    // The per-service apps each carry a plain REDIS_URL secret, so it is
    // easy to register one on the platform app. If it were inherited, a
    // missing PLATFORM_*_REDIS_URL would silently point the children at
    // the wrong instance.
    const env = {
      ...fullParentEnv(),
      REDIS_URL: 'redis://someone-elses-instance:6379',
      DATABASE_URL: 'postgres://someone-elses-instance/db',
    };
    const byName = Object.fromEntries(
      CHILDREN.map((c) => [c.name, buildChildEnv(c, env)]),
    );

    assert.equal(byName['tasks-api'].REDIS_URL, 'redis://tasks:6379');
    assert.equal(
      byName['auto-post-worker'].REDIS_URL,
      'redis://worker:6379',
    );
    // budget-api maps no Redis and no database secret of its own beyond
    // its mapping, so the bare app value must not leak into it.
    assert.equal('REDIS_URL' in byName['budget-api'], false);
  });
});

describe('missingRequiredSources', () => {
  it('reports nothing when every required source is present', () => {
    for (const child of CHILDREN) {
      assert.deepEqual(missingRequiredSources(child, fullParentEnv()), []);
    }
  });

  it('reports the missing source by name', () => {
    const env = fullParentEnv();
    delete env.PLATFORM_TASKS_API_DATABASE_URL;
    const missing = missingRequiredSources(CHILDREN[0], env);
    assert.deepEqual(missing, ['PLATFORM_TASKS_API_DATABASE_URL']);
  });

  it('reports a missing Redis source, so the platform fails at boot rather than at the first queue operation', () => {
    const env = fullParentEnv();
    delete env.PLATFORM_AUTO_POST_WORKER_REDIS_URL;
    const worker = CHILDREN.find((c) => c.name === 'auto-post-worker');
    assert.deepEqual(missingRequiredSources(worker, env), [
      'PLATFORM_AUTO_POST_WORKER_REDIS_URL',
    ]);
  });

  it('treats an empty value as missing', () => {
    const env = { ...fullParentEnv(), PLATFORM_BUDGET_API_DATABASE_URL: '' };
    assert.deepEqual(missingRequiredSources(CHILDREN[1], env), [
      'PLATFORM_BUDGET_API_DATABASE_URL',
    ]);
  });
});

describe('backoffDelay', () => {
  it('restarts immediately the first time', () => {
    assert.equal(backoffDelay(1), 0);
  });

  it('grows exponentially and is capped', () => {
    assert.equal(backoffDelay(2), 1000);
    assert.equal(backoffDelay(3), 2000);
    assert.equal(backoffDelay(4), 4000);
    assert.equal(backoffDelay(20), 30000);
  });
});

describe('createSupervisor', () => {
  it('starts a real child through Node spawn(file, args, options)', async () => {
    const deps = {
      env: process.env,
      cwd: process.cwd(),
      spawn,
      now: () => new Date().toISOString(),
      logger: () => {},
      setTimeout,
      clearTimeout,
      shuttingDown: true,
    };
    const child = new Child(
      {
        name: 'spawn-contract',
        command: [process.execPath, '-e', 'process.exit(0)'],
      },
      deps,
    );

    child.start();
    await child.exited();

    assert.equal(child.exitCode, 0);
    assert.equal(child.state, 'stopped');
  });

  it('refuses to start when a required secret is missing', () => {
    const env = fullParentEnv();
    delete env.PLATFORM_TASKS_API_DATABASE_URL;
    const { spawn, launched } = fakeSpawner();
    const supervisor = createSupervisor({ env, spawn, logger: () => {} });

    assert.equal(supervisor.start(), false);
    assert.equal(launched.length, 0, 'no child may start without its secrets');
  });

  it('refuses to start when a required secret holds a placeholder', () => {
    const env = fullParentEnv();
    env.PLATFORM_TASKS_API_REDIS_URL = 'REPLACE_ME_SEE_QUINN_NOTES';
    const { spawn, launched } = fakeSpawner();
    const supervisor = createSupervisor({ env, spawn, logger: () => {} });

    assert.equal(supervisor.start(), false);
    assert.equal(launched.length, 0, 'no child may start with a placeholder secret');
  });

  it('starts the router and all four children', () => {
    const { spawn, launched } = fakeSpawner();
    const supervisor = createSupervisor({
      env: fullParentEnv(),
      spawn,
      logger: () => {},
    });

    assert.equal(supervisor.start(), true);
    assert.equal(launched.length, 5, 'four children plus the router');

    for (const { file, args } of launched) {
      assert.equal(typeof file, 'string');
      assert.ok(Array.isArray(args));
    }

    const names = launched.map((l) => l.command.join(' '));
    assert.ok(names.some((n) => n.includes('services/tasks-api')));
    assert.ok(names.some((n) => n.includes('services/budget-api')));
    assert.ok(names.some((n) => n.includes('services/content-scheduler-api')));
    assert.ok(names.some((n) => n.includes('content-scheduler:worker')));
    assert.ok(names.some((n) => n.startsWith('nginx')));
  });

  it('reports the status payload shape', () => {
    const { spawn } = fakeSpawner();
    const supervisor = createSupervisor({
      env: fullParentEnv(),
      spawn,
      logger: () => {},
    });
    supervisor.start();

    const status = supervisor.status();
    assert.equal(status.app, 'sindustries-platform-staging');
    assert.equal(status.children.length, 4);
    assert.equal(status.ready, true);
    assert.equal(status.router.name, 'nginx');
    assert.equal(status.router.role, 'router');

    for (const child of status.children) {
      assert.ok(typeof child.state === 'string');
      assert.ok('pid' in child);
      assert.ok('restarts' in child);
      assert.ok('exitCode' in child);
      assert.ok('rssKb' in child);
      assert.ok('heartbeatAt' in child);
    }
  });

  it('restarts a crashed child and counts the restart', () => {
    const { spawn, launched } = fakeSpawner();
    const timers = [];
    const supervisor = createSupervisor({
      env: fullParentEnv(),
      spawn,
      logger: () => {},
      setTimeout: (fn, delay) => {
        timers.push({ fn, delay });
        return timers.length;
      },
      clearTimeout: () => {},
    });
    supervisor.start();

    const tasksApiIndex = launched.findIndex((l) =>
      l.command.join(' ').includes('services/tasks-api'),
    );
    const crashed = launched[tasksApiIndex];
    crashed.child.emit('exit', 1, null);

    const status = supervisor.status();
    const tasksApi = status.children.find((c) => c.name === 'tasks-api');
    assert.equal(tasksApi.state, 'restarting');
    assert.equal(tasksApi.restarts, 1);
    assert.equal(tasksApi.exitCode, 1);

    // The restart is scheduled with a backoff and has not fired yet.
    assert.equal(timers.length, 1);
    assert.equal(timers[0].delay, 0, 'the first restart is immediate');

    timers[0].fn();
    assert.equal(launched.length, 6, 'the child was relaunched');
  });

  it('does not restart a child after shutdown', () => {
    const { spawn, launched } = fakeSpawner();
    const timers = [];
    const supervisor = createSupervisor({
      env: fullParentEnv(),
      spawn,
      logger: () => {},
      setTimeout: (fn, delay) => {
        timers.push({ fn, delay });
        return timers.length;
      },
      clearTimeout: () => {},
    });
    supervisor.start();

    supervisor.deps.shuttingDown = true;
    const tasksApiIndex = launched.findIndex((l) =>
      l.command.join(' ').includes('services/tasks-api'),
    );
    launched[tasksApiIndex].child.emit('exit', 0, 'SIGTERM');

    assert.equal(timers.length, 0, 'no restart may be scheduled during shutdown');
    const status = supervisor.status();
    assert.equal(status.children.find((c) => c.name === 'tasks-api').state, 'stopped');
  });

  it('forwards the shutdown signal to every child', async () => {
    const { spawn, launched } = fakeSpawner();
    const supervisor = createSupervisor({
      env: fullParentEnv(),
      spawn,
      logger: () => {},
    });
    supervisor.start();

    await supervisor.stop('SIGTERM');

    for (const { child } of launched) {
      assert.deepEqual(child.killedWith, ['SIGTERM']);
    }
  });

  it('waits for the children to exit before the supervisor exits', async () => {
    const { spawn, launched } = fakeSpawner({ exitDelayMs: 30 });
    const supervisor = createSupervisor({
      env: fullParentEnv(),
      spawn,
      logger: () => {},
    });
    supervisor.start();

    const startedAt = Date.now();
    await supervisor.stop('SIGTERM');
    const elapsed = Date.now() - startedAt;

    assert.ok(
      elapsed >= 25,
      `stop() returned after ${elapsed}ms — it signalled the children but did not wait for them`,
    );
    for (const { child } of launched) {
      assert.equal(child.exited, true, 'every child had exited when stop() resolved');
    }
  });

  it('gives up on a child that ignores SIGTERM instead of hanging the deploy', async () => {
    const { spawn } = fakeSpawner({ exitOnKill: false });
    const supervisor = createSupervisor({
      env: fullParentEnv(),
      spawn,
      logger: () => {},
      // The drain timeout fires immediately.
      setTimeout: (fn) => {
        fn();
        return 0;
      },
      clearTimeout: () => {},
    });
    supervisor.start();

    await supervisor.stop('SIGTERM');
    assert.equal(supervisor.deps.shuttingDown, true);
  });

  it('answers 503 while a child is not running, so the Fly check gates on the children', async () => {
    const { spawn, launched } = fakeSpawner();
    const supervisor = createSupervisor({
      env: fullParentEnv(),
      spawn,
      logger: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    });
    supervisor.start();
    supervisor.listen(0);
    await new Promise((resolve) => supervisor.statusServer.once('listening', resolve));
    const { port } = supervisor.statusServer.address();

    const ready = await fetch(`http://127.0.0.1:${port}/status`);
    assert.equal(ready.status, 200);

    // A child crashes: the platform is no longer ready.
    const tasksApi = launched.find((l) =>
      l.command.join(' ').includes('services/tasks-api'),
    );
    tasksApi.child.emit('exit', 1, null);

    const notReady = await fetch(`http://127.0.0.1:${port}/status`);
    assert.equal(notReady.status, 503);
    const payload = await notReady.json();
    assert.equal(payload.ready, false);

    await supervisor.stop('SIGTERM');
  });

  it('records a child’s output timestamp as its heartbeat', () => {
    const { spawn, launched } = fakeSpawner();
    const supervisor = createSupervisor({
      env: fullParentEnv(),
      spawn,
      logger: () => {},
    });
    supervisor.start();

    const tasksApi = launched.find((l) => l.command.join(' ').includes('services/tasks-api'));
    tasksApi.child.stdout.write('listening on 4001\n');

    const status = supervisor.status();
    const child = status.children.find((c) => c.name === 'tasks-api');
    assert.ok(child.lastOutputAt, 'the child reports when it last spoke');
    assert.ok(child.heartbeatAt, 'the child reports its heartbeat');
    assert.equal(child.heartbeatAt, child.lastOutputAt);
  });
});

/**
 * The GLOBAL `.npmrc` file -- the one npm reads whether or not anything
 * names a prefix.
 *
 * Quinn review 21 found the gap: the chain carried the global file only
 * when the SUPERVISOR's environment happened to name a prefix. npm reads
 * that file either way -- measured on npm 11.20.0, with `workspaces=true`
 * in `<prefix>/etc/npmrc` and nothing else set, npm ran the script in
 * BOTH workspaces of a two-workspace project -- so a child the global
 * file runs in every workspace was read as one that runs NOWHERE, and it
 * was not required to declare the config loader. That is the false
 * negative direction, and it is platform-shaped: the chain is built from
 * the environment the CHILD is spawned with.
 */
describe('the global npmrc file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npmrc-global-'));

  function npmrcFile(name, content) {
    const path = join(dir, name);
    writeFileSync(path, content, 'utf8');
    return path;
  }

  function prefixWith(relative, content) {
    const prefix = join(dir, relative);
    mkdirSync(join(prefix, 'etc'), { recursive: true });
    writeFileSync(join(prefix, 'etc', 'npmrc'), content, 'utf8');
    return prefix;
  }

  it('is in the chain even when nothing names a prefix', () => {
    // npm reads the global file whether or not anything names a prefix
    // (measured). A chain that drops it reads a file npm does not.
    const builtin = npmrcFile('builtin.npmrc', 'prefix = /opt/npm-prefix\n');
    const paths = defaultNpmrcPaths(
      {},
      {
        home: join(dir, 'empty-home'),
        projectNpmrcPath: join(dir, 'no-project.npmrc'),
        builtinConfigPath: builtin,
      },
    );
    assert.equal(paths.length, 3);
    assert.equal(paths[2], '/opt/npm-prefix/etc/npmrc');
  });

  it('names the prefix the way npm names it', () => {
    // npm's builtin config file is where a node installation names its
    // prefix: measured, npm's builtin file holds `prefix = /opt/homebrew`
    // and `npm config get prefix` answers `/opt/homebrew` -- NOT the
    // versioned directory the node executable happens to live in.
    const builtin = npmrcFile('builtin-prefix.npmrc', 'prefix = /opt/homebrew\n');
    assert.equal(
      npmGlobalPrefix(
        {},
        {
          home: join(dir, 'empty-home'),
          projectNpmrcPath: join(dir, 'no-project.npmrc'),
          builtinConfigPath: builtin,
        },
      ),
      '/opt/homebrew',
    );
  });

  it('prefers the prefix the ENVIRONMENT names', () => {
    const builtin = npmrcFile('builtin-env.npmrc', 'prefix = /opt/homebrew\n');
    assert.equal(
      npmGlobalPrefix(
        { npm_config_prefix: '/opt/from-env' },
        {
          home: join(dir, 'empty-home'),
          projectNpmrcPath: join(dir, 'no-project.npmrc'),
          builtinConfigPath: builtin,
        },
      ),
      '/opt/from-env',
    );
    assert.equal(
      npmGlobalPrefix(
        { NPM_CONFIG_PREFIX: '/opt/from-upper' },
        {
          home: join(dir, 'empty-home'),
          projectNpmrcPath: join(dir, 'no-project.npmrc'),
          builtinConfigPath: builtin,
        },
      ),
      '/opt/from-upper',
    );
  });

  it('falls back to the prefix the node installation lives in', () => {
    // Nothing names a prefix and npm's builtin file is not there: npm
    // falls back to the executable's directory's parent.
    assert.equal(
      npmGlobalPrefix(
        {},
        {
          home: join(dir, 'empty-home'),
          projectNpmrcPath: join(dir, 'no-project.npmrc'),
          path: '',
          execPath: '/opt/node/bin/node',
        },
      ),
      '/opt/node',
    );
  });

  it("finds npm's builtin config file the way npm finds it", () => {
    // npm's executable is `<package root>/bin/npm-cli.js`, and the
    // builtin config file is `<package root>/npmrc`.
    const root = join(dir, 'lib', 'node_modules', 'npm');
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, 'bin', 'npm-cli.js'), '// fake\n', 'utf8');
    writeFileSync(join(root, 'npmrc'), 'prefix = /opt/fake-prefix\n', 'utf8');
    const binDir = join(dir, 'fake-bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(join(root, 'bin', 'npm-cli.js'), join(binDir, 'npm'));

    assert.equal(
      npmBuiltinConfigPath({ path: binDir }),
      join(root, 'npmrc'),
    );
    assert.equal(
      npmGlobalPrefix(
        {},
        {
          home: join(dir, 'empty-home'),
          projectNpmrcPath: join(dir, 'no-project.npmrc'),
          builtinConfigPath: join(root, 'npmrc'),
        },
      ),
      '/opt/fake-prefix',
    );
  });

  it('covers a child the GLOBAL file runs in every workspace', () => {
    // The counter-example, as a test: npm runs this child in EVERY
    // workspace, so the derivation must cover it in every workspace.
    const prefix = prefixWith('qprefix', 'workspaces=true\n');
    const home = join(dir, 'child-home');
    mkdirSync(home, { recursive: true });

    const child = {
      name: 'global-plural',
      command: ['npm', 'run', 'start'],
      defaults: { HOME: home, npm_config_prefix: prefix },
    };

    assert.equal(childRunsInEveryWorkspace(child, {}), true);
    assert.deepEqual(
      childrenRunningInWorkspace([child], CONTENT_SCHEDULER_WORKSPACE),
      [child],
    );
  });

  it("takes the prefix from the CHILD's environment, not the supervisor's", () => {
    const childPrefix = prefixWith('child-prefix', 'workspaces=true\n');
    const home = join(dir, 'child-home-2');
    mkdirSync(home, { recursive: true });

    const previous = process.env.npm_config_prefix;
    process.env.npm_config_prefix = join(dir, 'supervisor-prefix');
    try {
      const child = {
        name: 'child-env',
        command: ['npm', 'run', 'start'],
        defaults: { HOME: home, npm_config_prefix: childPrefix },
      };
      // The supervisor's environment names a DIFFERENT prefix. If the
      // chain were built from the supervisor's environment, the child's
      // global file would not be read and this child would be uncovered.
      assert.equal(childRunsInEveryWorkspace(child, {}), true);
    } finally {
      if (previous === undefined) delete process.env.npm_config_prefix;
      else process.env.npm_config_prefix = previous;
    }
  });
});

/**
 * The prefix the npmrc files name.
 *
 * npm's global config file is `<prefix>/etc/npmrc`, so the prefix decides
 * WHERE that file is -- and npm reads the prefix from the user's
 * `.npmrc` as well as from the environment. Quinn review 22 found the
 * gap: the derivation resolved the prefix from the environment and npm's
 * builtin file only, so on a machine whose user's `.npmrc` names a prefix
 * (`npm config set prefix <dir>` writes exactly that key) the derivation
 * named the builtin prefix's global file while npm read the one the
 * user's `.npmrc` points at -- the same false-negative direction as
 * review 21, one tier deeper.
 *
 * Measured on npm 11.20.0:
 *
 *   - no env, no user `.npmrc`  -> `/opt/homebrew` (npm's builtin file)
 *   - user `.npmrc` names one   -> that prefix, and `npm config get
 *                                  globalconfig` answered
 *                                  `<that prefix>/etc/npmrc`
 *   - env AND user `.npmrc`     -> the environment's
 *   - project `.npmrc` names one -> that prefix (npm logs "prefix cannot
 *                                  be changed from project config" and
 *                                  then uses it anyway), and the
 *                                  environment beats it
 */
describe('the prefix the npmrc files name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npmrc-prefix-'));
  const noProject = join(dir, 'no-project.npmrc');

  function npmrcFile(name, content) {
    const path = join(dir, name);
    writeFileSync(path, content, 'utf8');
    return path;
  }

  function homeWith(name, content) {
    const home = join(dir, name);
    mkdirSync(home, { recursive: true });
    if (content !== null) {
      writeFileSync(join(home, '.npmrc'), content, 'utf8');
    }
    return home;
  }

  it('reads the prefix the USER .npmrc names', () => {
    const home = homeWith('home-user', 'prefix = /opt/user-prefix\n');
    const builtin = npmrcFile('builtin-user.npmrc', 'prefix = /opt/builtin\n');
    assert.equal(
      npmGlobalPrefix(
        {},
        { home, projectNpmrcPath: noProject, builtinConfigPath: builtin },
      ),
      '/opt/user-prefix',
    );
  });

  it('MOVES the global file to the prefix the user .npmrc names', () => {
    // npm's global config file IS `<prefix>/etc/npmrc`, so a prefix in
    // the user's `.npmrc` moves it -- measured, `npm config get
    // globalconfig` answered `<user prefix>/etc/npmrc`.
    const home = homeWith('home-move', 'prefix = /opt/user-prefix\n');
    const builtin = npmrcFile('builtin-move.npmrc', 'prefix = /opt/builtin\n');
    const paths = defaultNpmrcPaths(
      { HOME: home },
      { home, projectNpmrcPath: noProject, builtinConfigPath: builtin },
    );
    assert.equal(paths[1], join(home, '.npmrc'));
    assert.equal(paths[2], '/opt/user-prefix/etc/npmrc');
  });

  it('prefers the ENVIRONMENT over the user .npmrc', () => {
    const home = homeWith('home-env', 'prefix = /opt/user-prefix\n');
    const builtin = npmrcFile('builtin-env.npmrc', 'prefix = /opt/builtin\n');
    assert.equal(
      npmGlobalPrefix(
        { npm_config_prefix: '/opt/from-env' },
        { home, projectNpmrcPath: noProject, builtinConfigPath: builtin },
      ),
      '/opt/from-env',
    );
  });

  it('prefers the PROJECT .npmrc over the user .npmrc', () => {
    // npm reads the project's config file before the user's, and for
    // `prefix` it uses it -- npm logs "config prefix cannot be changed
    // from project config" and then reads the global file under THAT
    // prefix anyway (measured: `workspaces=true` in that prefix's
    // `etc/npmrc` ran the script in BOTH workspaces).
    const project = npmrcFile('project-tier.npmrc', 'prefix = /opt/project-prefix\n');
    const home = homeWith('home-project', 'prefix = /opt/user-prefix\n');
    const builtin = npmrcFile('builtin-project.npmrc', 'prefix = /opt/builtin\n');
    assert.equal(
      npmGlobalPrefix(
        {},
        { home, projectNpmrcPath: project, builtinConfigPath: builtin },
      ),
      '/opt/project-prefix',
    );
  });

  it('prefers the ENVIRONMENT over the project .npmrc', () => {
    const project = npmrcFile('project-env.npmrc', 'prefix = /opt/project-prefix\n');
    const home = homeWith('home-project-env', 'prefix = /opt/user-prefix\n');
    const builtin = npmrcFile('builtin-project-env.npmrc', 'prefix = /opt/builtin\n');
    assert.equal(
      npmGlobalPrefix(
        { NPM_CONFIG_PREFIX: '/opt/from-env' },
        { home, projectNpmrcPath: project, builtinConfigPath: builtin },
      ),
      '/opt/from-env',
    );
  });

  it('covers a child the global file runs in every workspace when the USER .npmrc names the prefix', () => {
    // Quinn review 22's counter-example, as a test: the user's `.npmrc`
    // names a prefix, so npm's global file moves to that prefix. A chain
    // that keeps naming the builtin prefix's file reads a file npm does
    // not -- and the child npm runs in EVERY workspace is read as one
    // that runs nowhere.
    const prefix = join(dir, 'user-prefix');
    mkdirSync(join(prefix, 'etc'), { recursive: true });
    writeFileSync(join(prefix, 'etc', 'npmrc'), 'workspaces=true\n', 'utf8');
    const home = homeWith('home-counter', `prefix = ${prefix}\n`);

    const child = {
      name: 'user-prefix-plural',
      command: ['npm', 'run', 'start'],
      defaults: { HOME: home },
    };

    // The child's chain names the global file npm reads.
    const chain = defaultNpmrcPaths(
      { HOME: home },
      { home, projectNpmrcPath: noProject },
    );
    assert.equal(chain[2], join(prefix, 'etc', 'npmrc'));
    assert.equal(
      chain.includes(join(prefix, 'etc', 'npmrc')),
      true,
      'the chain names the global file npm reads',
    );

    // And the child npm runs in every workspace is covered in every
    // workspace.
    assert.equal(childRunsInEveryWorkspace(child, {}), true);
    assert.deepEqual(
      childrenRunningInWorkspace([child], CONTENT_SCHEDULER_WORKSPACE),
      [child],
    );
  });
});

describe('commandPrefix', () => {
  it('reads both spellings and stops at the -- that ends npm\'s flags', () => {
    assert.equal(
      commandPrefix(['npm', 'run', 'start', '--prefix', '/opt/cli']),
      '/opt/cli',
    );
    assert.equal(
      commandPrefix(['npm', 'run', 'start', '--prefix=/opt/cli']),
      '/opt/cli',
    );
    // Everything after `--` belongs to the script, not to npm.
    assert.equal(
      commandPrefix(['npm', 'run', 'start', '--', '--prefix', '/opt/cli']),
      null,
    );
    assert.equal(commandPrefix(['npm', 'run', 'start']), null);
    assert.equal(commandPrefix(undefined), null);
    assert.equal(commandPrefix('npm run start'), null);
  });
});

describe('the prefix the COMMAND LINE names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npmrc-cli-prefix-'));
  const noProject = join(dir, 'no-project.npmrc');

  function npmrcFile(name, content) {
    const path = join(dir, name);
    writeFileSync(path, content, 'utf8');
    return path;
  }

  function homeWith(name, content) {
    const home = join(dir, name);
    mkdirSync(home, { recursive: true });
    if (content !== null) {
      writeFileSync(join(home, '.npmrc'), content, 'utf8');
    }
    return home;
  }

  it('reads the prefix the command line names', () => {
    // npm ranks `--prefix` ABOVE every file tier. Measured on npm
    // 11.20.0: `npm --prefix <dir> config get prefix` answered `<dir>`
    // and `npm config get globalconfig` answered `<dir>/etc/npmrc`.
    assert.equal(
      npmGlobalPrefix(
        {},
        {
          projectNpmrcPath: noProject,
          command: ['npm', 'run', 'start', '--prefix', '/opt/cli-prefix'],
        },
      ),
      '/opt/cli-prefix',
    );
  });

  it('reads the --prefix=VALUE spelling', () => {
    assert.equal(
      npmGlobalPrefix(
        {},
        {
          projectNpmrcPath: noProject,
          command: ['npm', 'run', 'start', '--prefix=/opt/cli-equals'],
        },
      ),
      '/opt/cli-equals',
    );
  });

  it('MOVES the global file to the prefix the command line names', () => {
    // npm's global config file IS `<prefix>/etc/npmrc`, so a prefix on
    // the command line moves it exactly as a prefix in a file does.
    const home = homeWith('home-cli', 'prefix = /opt/user-prefix\n');
    const paths = defaultNpmrcPaths(
      { HOME: home },
      {
        home,
        projectNpmrcPath: noProject,
        command: ['npm', 'run', 'start', '--prefix', '/opt/cli-prefix'],
      },
    );
    assert.equal(paths[1], join(home, '.npmrc'));
    assert.equal(paths[2], '/opt/cli-prefix/etc/npmrc');
  });

  it('prefers the COMMAND LINE over the environment, the project .npmrc and the user .npmrc', () => {
    // Measured: with the environment, the project's `.npmrc` and the
    // user's `.npmrc` each naming a prefix of their own, the flag's
    // prefix won every time.
    const project = npmrcFile('project-cli.npmrc', 'prefix = /opt/project-prefix\n');
    const home = homeWith('home-cli-tier', 'prefix = /opt/user-prefix\n');
    const builtin = npmrcFile('builtin-cli.npmrc', 'prefix = /opt/builtin\n');
    assert.equal(
      npmGlobalPrefix(
        { npm_config_prefix: '/opt/from-env' },
        {
          home,
          projectNpmrcPath: project,
          builtinConfigPath: builtin,
          command: ['npm', 'run', 'start', '--prefix', '/opt/cli-prefix'],
        },
      ),
      '/opt/cli-prefix',
    );
  });

  it('ignores a --prefix after the -- that ends npm\'s flags', () => {
    const builtin = npmrcFile('builtin-cli-after.npmrc', 'prefix = /opt/builtin\n');
    assert.equal(
      npmGlobalPrefix(
        {},
        {
          projectNpmrcPath: noProject,
          builtinConfigPath: builtin,
          command: ['npm', 'run', 'start', '--', '--prefix', '/opt/script-arg'],
        },
      ),
      '/opt/builtin',
    );
  });

  it('covers a child the global file runs in every workspace when the COMMAND LINE names the prefix', () => {
    // Quinn review 23's counter-example, as a test: a child whose
    // command carries `--prefix <dir>` moves npm's global file to
    // `<dir>/etc/npmrc`, and a chain that keeps naming the builtin
    // prefix's file reads a file npm does not -- so the child npm runs
    // in EVERY workspace is read as one that runs nowhere.
    const prefix = join(dir, 'cli-prefix');
    mkdirSync(join(prefix, 'etc'), { recursive: true });
    writeFileSync(join(prefix, 'etc', 'npmrc'), 'workspaces=true\n', 'utf8');
    const home = homeWith('home-cli-counter', null);

    const child = {
      name: 'cli-prefix-plural',
      command: ['npm', 'run', 'start', '--prefix', prefix],
      defaults: { HOME: home },
    };

    // The child's chain names the global file npm reads.
    const chain = defaultNpmrcPaths(
      { HOME: home },
      { home, projectNpmrcPath: noProject, command: child.command },
    );
    assert.equal(chain[2], join(prefix, 'etc', 'npmrc'));
    assert.equal(
      chain.includes(join(prefix, 'etc', 'npmrc')),
      true,
      'the chain names the global file npm reads',
    );

    // And the child npm runs in every workspace is covered in every
    // workspace.
    assert.equal(childRunsInEveryWorkspace(child, {}), true);
    assert.deepEqual(
      childrenRunningInWorkspace([child], CONTENT_SCHEDULER_WORKSPACE),
      [child],
    );
  });
});

describe('the prefix the COMMAND LINE names moves the PROJECT file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npmrc-cli-project-'));

  function homeWith(name, content) {
    const home = join(dir, name);
    mkdirSync(home, { recursive: true });
    if (content !== null) {
      writeFileSync(join(home, '.npmrc'), content, 'utf8');
    }
    return home;
  }

  it('MOVES the project file to the prefix the command line names', () => {
    // npm reads the PROJECT config file from `<local prefix>/.npmrc`, and
    // the local prefix is the one the COMMAND LINE names -- npm's own
    // loader: `const cliPrefix = this.#get('prefix', 'cli')`. Measured on
    // npm 11.20.0: with `<dir>/.npmrc` holding `fund=false`,
    // `npm --prefix <dir> config get fund` answered `false` while the
    // control answered `true`.
    const home = homeWith('home-cli-project', null);
    const prefix = join(dir, 'cli-project');
    mkdirSync(prefix, { recursive: true });
    const paths = defaultNpmrcPaths(
      { HOME: home },
      { home, command: ['npm', 'run', 'start', '--prefix', prefix] },
    );
    assert.equal(paths[0], join(prefix, '.npmrc'));
  });

  it('moves the project file for the --prefix=VALUE spelling too', () => {
    const home = homeWith('home-cli-project-equals', null);
    const prefix = join(dir, 'cli-project-equals');
    mkdirSync(prefix, { recursive: true });
    const paths = defaultNpmrcPaths(
      { HOME: home },
      { home, command: ['npm', 'run', 'start', `--prefix=${prefix}`] },
    );
    assert.equal(paths[0], join(prefix, '.npmrc'));
  });

  it('does NOT move the project file for the ENVIRONMENT\'s prefix', () => {
    // npm's local prefix reads the CLI tier ONLY. The environment's
    // `npm_config_prefix` names the GLOBAL file's prefix and leaves the
    // project file alone -- measured: with `<dir>/.npmrc` holding
    // `fund=false`, `npm_config_prefix=<dir> npm config get fund`
    // answered `true`, the control's answer.
    const home = homeWith('home-cli-project-env', null);
    const prefix = join(dir, 'env-project');
    mkdirSync(prefix, { recursive: true });
    writeFileSync(join(prefix, '.npmrc'), 'fund=false\n', 'utf8');
    const paths = defaultNpmrcPaths(
      { HOME: home, npm_config_prefix: prefix },
      { home },
    );
    assert.equal(
      paths.includes(join(prefix, '.npmrc')),
      false,
      'the environment tier does not move the project file npm reads',
    );
  });

  it('resolves a RELATIVE prefix against the CHILD\'s directory', () => {
    // npm resolves a relative `--prefix` against the directory it runs in
    // -- measured: `npm --prefix sub config get prefix` answered
    // `<child cwd>/sub` -- and the children are spawned with
    // `cwd: env.PLATFORM_APP_DIR ?? process.cwd()`. Resolving against the
    // supervisor's own directory names files that do not exist.
    const home = homeWith('home-cli-relative', null);
    const appDir = join(dir, 'app-dir');
    mkdirSync(join(appDir, 'sub'), { recursive: true });
    const paths = defaultNpmrcPaths(
      { HOME: home },
      { home, command: ['npm', 'run', 'start', '--prefix', 'sub'], cwd: appDir },
    );
    assert.equal(paths[0], join(appDir, 'sub', '.npmrc'));
    assert.equal(paths[2], join(appDir, 'sub', 'etc', 'npmrc'));
  });

  it('takes the child\'s directory from the APP environment', () => {
    assert.equal(npmChildCwd({ PLATFORM_APP_DIR: '/opt/app-dir' }), '/opt/app-dir');
    assert.equal(npmChildCwd({}, { cwd: '/opt/pinned' }), '/opt/pinned');
    assert.equal(
      npmChildCwd({ PLATFORM_APP_DIR: '/opt/app-dir' }, { cwd: '/opt/pinned' }),
      '/opt/pinned',
    );
  });

  it('covers a child the PROJECT file runs in every workspace when the command line names the prefix', () => {
    // Quinn review 24's counter-example, as a test: a child whose command
    // carries `--prefix <app root>` makes npm read the PROJECT file at
    // `<app root>/.npmrc` -- and a chain that keeps naming the
    // repository's own project file reads a file npm does not, so the
    // child npm runs in EVERY workspace is read as one that runs nowhere.
    const home = homeWith('home-cli-project-counter', null);
    const appRoot = join(dir, 'app-root');
    mkdirSync(appRoot, { recursive: true });
    writeFileSync(join(appRoot, '.npmrc'), 'workspaces=true\n', 'utf8');

    const child = {
      name: 'cli-project-plural',
      command: ['npm', 'run', 'start', '--prefix', appRoot],
      defaults: { HOME: home },
    };

    // The child's chain names the project file npm reads.
    const chain = defaultNpmrcPaths(
      { HOME: home },
      { home, command: child.command },
    );
    assert.equal(
      chain.includes(join(appRoot, '.npmrc')),
      true,
      'the chain names the project file npm reads',
    );

    // And the child npm runs in every workspace is covered in every
    // workspace.
    assert.equal(childRunsInEveryWorkspace(child, {}), true);
    assert.deepEqual(
      childrenRunningInWorkspace([child], CONTENT_SCHEDULER_WORKSPACE),
      [child],
    );
  });
});
