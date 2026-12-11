#!/usr/bin/env node
/**
 * platform-provision-secrets.test.mjs — unit tests for the platform secret
 * provisioning (task 219fb673).
 *
 * The provisioning step is the one place where a wrong mapping silently
 * points a staging child at the wrong database or the wrong Redis
 * instance, so the mapping itself is tested here rather than only the
 * happy path of the CLI. No secret value appears in this file: every
 * fixture is obviously fake.
 *
 * Run:
 *   node --test infra/cloud/platform/tests/platform-provision-secrets.test.mjs
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CREDENTIAL_SOURCE_NAMES,
  DEFAULT_CONTENT_SCHEDULER_API_BASE_URL,
  SOURCE_NAMES,
  appExists,
  applySecrets,
  buildPlatformSecretPayload,
  buildServiceCredentials,
  createIo,
  deriveDatabaseUrl,
  findUnregisterableSecretValues,
  parseLabeledEntries,
  pickRedisUrl,
} from '../platform-provision-secrets.mjs';

const TASKS_DSN = 'postgresql://user:pa$$word@db.example.test/neondb?sslmode=require';
const BUDGET_DSN = 'postgresql://user:pa$$word@db.example.test/neondb?sslmode=require';
const REDIS_URL = 'rediss://default:token@redis.example.test:6379';

/**
 * A complete staging environment.
 *
 * @param {object} [overrides]
 * @returns {Record<string, string>}
 */
function stagingEnv(overrides = {}) {
  return {
    [SOURCE_NAMES.tasksDatabaseUrl]: TASKS_DSN,
    [SOURCE_NAMES.budgetDatabaseUrl]: BUDGET_DSN,
    [SOURCE_NAMES.redisUrl]: `content-scheduler=${REDIS_URL}`,
    [SOURCE_NAMES.akahuClientId]: 'app_token_fixture',
    [SOURCE_NAMES.akahuClientSecret]: 'secret_fixture',
    [SOURCE_NAMES.akahuRedirectUri]: 'nz.co.sindustries.budgetmobile://callback',
    [SOURCE_NAMES.tasksClerkSecretKey]: 'sk_test_fixture',
    [SOURCE_NAMES.tasksClerkIssuer]: 'https://clerk.example.test',
    [SOURCE_NAMES.tasksClerkAuthorizedUsers]: '[{"clerkUserId":"user_test","actor":"Tom"}]',
    [CREDENTIAL_SOURCE_NAMES.tasks.platformToken]: 'a'.repeat(32),
    [CREDENTIAL_SOURCE_NAMES.contentScheduler.platformToken]: 'b'.repeat(32),
    ...overrides,
  };
}

describe('parseLabeledEntries', () => {
  it('parses a label=value list', () => {
    assert.deepEqual(parseLabeledEntries('tasks-api=postgres://a,budget-api=postgres://b'), [
      { label: 'tasks-api', value: 'postgres://a' },
      { label: 'budget-api', value: 'postgres://b' },
    ]);
  });

  it('accepts a bare value with no label', () => {
    assert.deepEqual(parseLabeledEntries('postgres://a'), [{ label: '', value: 'postgres://a' }]);
  });

  it('returns nothing for an empty value', () => {
    assert.deepEqual(parseLabeledEntries(''), []);
    assert.deepEqual(parseLabeledEntries('   '), []);
  });

  it('keeps an = inside the value', () => {
    const entries = parseLabeledEntries('content-scheduler=rediss://default:tok=1@redis.test:6379');
    assert.equal(entries[0].value, 'rediss://default:tok=1@redis.test:6379');
  });
});

describe('pickRedisUrl', () => {
  it('returns the URL from a labelled secret', () => {
    assert.equal(pickRedisUrl(`content-scheduler=${REDIS_URL}`), REDIS_URL);
  });

  it('returns the URL when the secret is unlabelled', () => {
    assert.equal(pickRedisUrl(REDIS_URL), REDIS_URL);
  });

  it('accepts several labels that all carry the same URL', () => {
    assert.equal(pickRedisUrl(`a=${REDIS_URL},b=${REDIS_URL}`), REDIS_URL);
  });

  it('refuses to guess between distinct URLs', () => {
    assert.throws(
      () => pickRedisUrl(`a=${REDIS_URL},b=rediss://default:other@other.test:6379`),
      /distinct URLs/
    );
  });

  it('fails on an empty secret', () => {
    assert.throws(() => pickRedisUrl(''), /no Redis URL/);
  });

  it('fails when the labelled value is not a Redis URL', () => {
    assert.throws(
      () => pickRedisUrl('content-scheduler=REPLACE_ME_SEE_QUINN_NOTES'),
      /usable redis:\/\/ or rediss:\/\/ URL/,
    );
  });

  it('fails when identical labelled values are not Redis URLs', () => {
    assert.throws(
      () => pickRedisUrl('tasks-api=placeholder,content-scheduler=placeholder'),
      /usable redis:\/\/ or rediss:\/\/ URL/,
    );
  });
});

describe('deriveDatabaseUrl', () => {
  it('adds the schema parameter when the DSN has none', () => {
    assert.equal(
      deriveDatabaseUrl('postgresql://u:p@h.test/db', 'tasks_api'),
      'postgresql://u:p@h.test/db?schema=tasks_api'
    );
  });

  it('replaces an existing schema parameter', () => {
    assert.equal(
      deriveDatabaseUrl('postgresql://u:p@h.test/db?schema=public&sslmode=require', 'budget_api'),
      'postgresql://u:p@h.test/db?sslmode=require&schema=budget_api'
    );
  });

  it('keeps every other query parameter', () => {
    const derived = deriveDatabaseUrl('postgresql://u:p@h.test/db?sslmode=require&connect_timeout=5', 'content_scheduler');
    assert.match(derived, /sslmode=require/);
    assert.match(derived, /connect_timeout=5/);
    assert.match(derived, /schema=content_scheduler/);
  });

  it('does not re-encode the password', () => {
    const derived = deriveDatabaseUrl(TASKS_DSN, 'tasks_api');
    assert.match(derived, /pa\$\$word/);
    assert.ok(!derived.includes('%24'));
  });

  it('rejects a non-postgres URL', () => {
    assert.throws(() => deriveDatabaseUrl('mysql://u:p@h.test/db', 'tasks_api'), /not a postgres/);
  });

  it('rejects an empty DSN', () => {
    assert.throws(() => deriveDatabaseUrl('', 'tasks_api'), /empty database URL/);
  });
});

/**
 * A small contract with two operator actors, for the merge tests.
 *
 * The merge semantics are the thing this task exists to fix, so they
 * are tested against an explicit contract rather than against a fixture
 * that would have to be kept in sync with the production manifest. The
 * production manifest's own contract is checked separately, in
 * platform-environments.test.mjs.
 *
 * @param {object} [overrides]
 * @returns {object} the contract
 */
function mergeContract(overrides = {}) {
  return {
    targetSecret: 'TASKS_API_APPROVAL_SERVICE_CREDENTIALS',
    apiBaseUrlKey: 'tasksApi',
    platformTokenSource: 'TEST_PLATFORM_TOKEN',
    operatorCredentialsSource: 'TEST_OPERATOR_CREDENTIALS',
    platformActor: 'platform-validate',
    platformApprovalTypes: [],
    operatorActors: [
      { actor: 'Rowan', approvalTypes: [] },
      { actor: 'Ash', approvalTypes: ['qa_agent'] },
    ],
    ...overrides,
  };
}

/**
 * An operator credential array for a contract.
 *
 * The tokens are obviously fake and unique per actor, because the merge
 * refuses an array that shares one token between two actors.
 *
 * @param {object} contract
 * @param {{actor: string, approvalTypes: string[]}[]} [actors]  the entries to carry
 * @returns {string} the JSON array
 */
function operatorArray(contract, actors = null) {
  const entries = actors ?? contract.operatorActors;
  return JSON.stringify(
    entries.map((entry) => ({
      token: ('operator-' + entry.actor + '-token-0000000000').slice(0, 32),
      actor: entry.actor,
      approvalTypes: [...entry.approvalTypes],
    })),
  );
}

describe('buildServiceCredentials', () => {
  const PLATFORM_TOKEN = 'platform-token-value-00000000';

  it('merges the platform actor with the operator set instead of replacing it', () => {
    const contract = mergeContract();
    const merged = buildServiceCredentials({
      contract,
      platformToken: PLATFORM_TOKEN,
      operatorRaw: operatorArray(contract),
      serviceLabel: 'tasks',
    });
    const entries = JSON.parse(merged.value);
    assert.deepEqual(
      entries.map((entry) => entry.actor),
      ['platform-validate', 'Rowan', 'Ash'],
    );
    assert.equal(entries[0].token, PLATFORM_TOKEN);
    assert.deepEqual(entries[1].approvalTypes, []);
    assert.deepEqual(entries[2].approvalTypes, ['qa_agent']);
  });

  it('is idempotent: the same inputs produce byte-identical output', () => {
    const contract = mergeContract();
    const options = {
      contract,
      platformToken: PLATFORM_TOKEN,
      operatorRaw: operatorArray(contract),
      serviceLabel: 'tasks',
    };
    assert.equal(
      buildServiceCredentials(options).value,
      buildServiceCredentials(options).value,
    );
  });

  it('refuses an operator array that is missing an expected actor', () => {
    const contract = mergeContract();
    assert.throws(
      () =>
        buildServiceCredentials({
          contract,
          platformToken: PLATFORM_TOKEN,
          operatorRaw: operatorArray(contract, [contract.operatorActors[0]]),
          serviceLabel: 'tasks',
        }),
      /missing the expected actor/,
    );
  });

  it('refuses an operator array carrying an actor the manifest does not declare', () => {
    const contract = mergeContract();
    assert.throws(
      () =>
        buildServiceCredentials({
          contract,
          platformToken: PLATFORM_TOKEN,
          operatorRaw: operatorArray(contract, [
            { actor: 'Smudge', approvalTypes: [] },
            ...contract.operatorActors,
          ]),
          serviceLabel: 'tasks',
        }),
      /the manifest does not declare/,
    );
  });

  it('refuses an operator array that widens an approval grant', () => {
    const contract = mergeContract();
    assert.throws(
      () =>
        buildServiceCredentials({
          contract,
          platformToken: PLATFORM_TOKEN,
          operatorRaw: operatorArray(contract, [
            { actor: 'Rowan', approvalTypes: [] },
            { actor: 'Ash', approvalTypes: ['qa_agent', 'accepted'] },
          ]),
          serviceLabel: 'tasks',
        }),
      /never unions grants/,
    );
  });

  it('refuses an operator array that is empty', () => {
    const contract = mergeContract();
    assert.throws(
      () =>
        buildServiceCredentials({
          contract,
          platformToken: PLATFORM_TOKEN,
          operatorRaw: '[]',
          serviceLabel: 'tasks',
        }),
      /empty array/,
    );
  });

  it('refuses an operator array that is not JSON', () => {
    const contract = mergeContract();
    assert.throws(
      () =>
        buildServiceCredentials({
          contract,
          platformToken: PLATFORM_TOKEN,
          operatorRaw: 'not json at all',
          serviceLabel: 'tasks',
        }),
      /not valid JSON/,
    );
  });

  it('refuses an operator entry with no usable token', () => {
    const contract = mergeContract();
    assert.throws(
      () =>
        buildServiceCredentials({
          contract,
          platformToken: PLATFORM_TOKEN,
          operatorRaw: JSON.stringify([
            { token: 'short', actor: 'Rowan', approvalTypes: [] },
            { actor: 'Ash', approvalTypes: ['qa_agent'], token: 'operator-Ash-token-0000000000' },
          ]),
          serviceLabel: 'tasks',
        }),
      /no usable token/,
    );
  });

  it('refuses one token shared between two actors', () => {
    const contract = mergeContract();
    const shared = 'shared-token-value-0000000000';
    assert.throws(
      () =>
        buildServiceCredentials({
          contract,
          platformToken: PLATFORM_TOKEN,
          operatorRaw: JSON.stringify([
            { token: shared, actor: 'Rowan', approvalTypes: [] },
            { token: shared, actor: 'Ash', approvalTypes: ['qa_agent'] },
          ]),
          serviceLabel: 'tasks',
        }),
      /shares one token between actors/,
    );
  });

  it('rejects an empty platform token', () => {
    const contract = mergeContract();
    assert.throws(
      () =>
        buildServiceCredentials({
          contract,
          platformToken: '',
          operatorRaw: operatorArray(contract),
          serviceLabel: 'tasks',
        }),
      /is missing or shorter than/,
    );
  });
});

describe('buildPlatformSecretPayload', () => {
  it('maps the staging environment onto the canonical platform value names', () => {
    const { secrets, missing } = buildPlatformSecretPayload(stagingEnv());
    assert.deepEqual(missing, []);
    assert.deepEqual(
      secrets.map((secret) => secret.name).sort(),
      [
        'CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS',
        'PLATFORM_AUTO_POST_WORKER_CONTENT_SCHEDULER_REDIS_URL',
        'PLATFORM_AUTO_POST_WORKER_REDIS_URL',
        'PLATFORM_BUDGET_API_AKAHU_CLIENT_ID',
        'PLATFORM_BUDGET_API_AKAHU_CLIENT_SECRET',
        'PLATFORM_BUDGET_API_AKAHU_REDIRECT_URI',
        'PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS',
        'PLATFORM_BUDGET_API_DATABASE_URL',
        'PLATFORM_CONTENT_SCHEDULER_API_BASE_URL',
        'PLATFORM_CONTENT_SCHEDULER_API_CONTENT_SCHEDULER_REDIS_URL',
        'PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS',
        'PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL',
        'PLATFORM_CONTENT_SCHEDULER_API_REDIS_URL',
        'PLATFORM_TASKS_API_CLERK_AUTHORIZED_PARTIES',
        'PLATFORM_TASKS_API_CLERK_AUTHORIZED_USERS',
        'PLATFORM_TASKS_API_CLERK_ISSUER',
        'PLATFORM_TASKS_API_CLERK_SECRET_KEY',
        'PLATFORM_TASKS_API_CONTENT_SCHEDULER_REDIS_URL',
        'PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS',
        'PLATFORM_TASKS_API_DATABASE_URL',
        'PLATFORM_TASKS_API_REDIS_URL',
        'TASKS_API_APPROVAL_SERVICE_CREDENTIALS',
      ]
    );
  });

  it('allows the optional Akahu integration to remain unconfigured', () => {
    const env = stagingEnv();
    delete env[SOURCE_NAMES.akahuClientId];
    delete env[SOURCE_NAMES.akahuClientSecret];
    delete env[SOURCE_NAMES.akahuRedirectUri];

    const { secrets, missing } = buildPlatformSecretPayload(env);
    assert.deepEqual(missing, []);
    assert.equal(
      secrets.some((secret) => secret.name.startsWith('PLATFORM_BUDGET_API_AKAHU_')),
      false,
    );
  });

  it('provisions a scoped personal-app token without OAuth secrets', () => {
    const env = stagingEnv();
    delete env[SOURCE_NAMES.akahuClientSecret];
    delete env[SOURCE_NAMES.akahuRedirectUri];
    env[SOURCE_NAMES.akahuPersonalUserAccessToken] = 'personal_user_token_fixture';
    env[SOURCE_NAMES.akahuPersonalUserEmail] = 'tom@example.com';

    const { secrets, missing } = buildPlatformSecretPayload(env);
    const names = secrets.map((secret) => secret.name);
    assert.deepEqual(missing, []);
    assert.ok(names.includes('PLATFORM_BUDGET_API_AKAHU_CLIENT_ID'));
    assert.ok(names.includes('PLATFORM_BUDGET_API_AKAHU_PERSONAL_USER_ACCESS_TOKEN'));
    assert.ok(names.includes('PLATFORM_BUDGET_API_AKAHU_PERSONAL_USER_EMAIL'));
    assert.ok(!names.includes('PLATFORM_BUDGET_API_AKAHU_CLIENT_SECRET'));
    assert.ok(!names.includes('PLATFORM_BUDGET_API_AKAHU_REDIRECT_URI'));
  });

  it('rejects partial Akahu configuration', () => {
    const env = stagingEnv();
    delete env[SOURCE_NAMES.akahuClientSecret];
    delete env[SOURCE_NAMES.akahuRedirectUri];

    const { missing } = buildPlatformSecretPayload(env);
    assert.deepEqual(missing, [
      SOURCE_NAMES.akahuClientSecret,
      SOURCE_NAMES.akahuRedirectUri,
    ]);
  });

  it('sets the schema on each database URL', () => {
    const { secrets } = buildPlatformSecretPayload(stagingEnv());
    const byName = Object.fromEntries(secrets.map((secret) => [secret.name, secret.value]));
    assert.match(byName.PLATFORM_TASKS_API_DATABASE_URL, /schema=tasks_api/);
    assert.match(byName.PLATFORM_BUDGET_API_DATABASE_URL, /schema=budget_api/);
    assert.match(byName.PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL, /schema=content_scheduler/);
  });

  it('derives the content-scheduler database from the tasks database when no dedicated DSN exists', () => {
    const { secrets, notes } = buildPlatformSecretPayload(stagingEnv());
    const byName = Object.fromEntries(secrets.map((secret) => [secret.name, secret.value]));
    const tasks = byName.PLATFORM_TASKS_API_DATABASE_URL;
    const scheduler = byName.PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL;
    assert.equal(
      scheduler.replace('schema=content_scheduler', ''),
      tasks.replace('schema=tasks_api', '')
    );
    assert.ok(notes.some((note) => note.includes('content_scheduler')));
  });

  it('uses a dedicated content-scheduler DSN when one is registered', () => {
    const { secrets, notes } = buildPlatformSecretPayload(
      stagingEnv({ [SOURCE_NAMES.contentSchedulerDatabaseUrl]: 'postgresql://u:p@other.test/db' })
    );
    const byName = Object.fromEntries(secrets.map((secret) => [secret.name, secret.value]));
    assert.match(byName.PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL, /other\.test/);
    assert.match(byName.PLATFORM_CONTENT_SCHEDULER_API_DATABASE_URL, /schema=content_scheduler/);
    assert.equal(notes.length, 0);
  });

  it('never falls back to the read-only drill source DSNs', () => {
    // The drill's *_SOURCE_DSN secrets are read-only by contract: the
    // platform runs `prisma migrate deploy` and the services write, so a
    // read-only role must fail closed rather than be discovered on the
    // first live deploy.
    const env = stagingEnv();
    delete env[SOURCE_NAMES.tasksDatabaseUrl];
    delete env[SOURCE_NAMES.budgetDatabaseUrl];
    env.TASKS_API_SOURCE_DSN = 'postgresql://u:readonly@source.test/db';
    env.BUDGET_API_SOURCE_DSN = 'postgresql://u:readonly@source.test/db';
    const { secrets, missing } = buildPlatformSecretPayload(env);
    assert.ok(missing.includes(SOURCE_NAMES.tasksDatabaseUrl));
    assert.ok(missing.includes(SOURCE_NAMES.budgetDatabaseUrl));
    const byName = Object.fromEntries(secrets.map((secret) => [secret.name, secret.value]));
    assert.equal(byName.PLATFORM_TASKS_API_DATABASE_URL, undefined);
    assert.equal(byName.PLATFORM_BUDGET_API_DATABASE_URL, undefined);
  });

  it('maps only write-capable staging DSNs as the database sources', () => {
    // The source names are the contract with the staging GitHub
    // environment: they must never be the drill's read-only source DSNs.
    assert.equal(SOURCE_NAMES.tasksDatabaseUrl, 'STAGING_TASKS_API_DATABASE_URL');
    assert.equal(SOURCE_NAMES.budgetDatabaseUrl, 'STAGING_BUDGET_API_DATABASE_URL');
    assert.equal(
      SOURCE_NAMES.contentSchedulerDatabaseUrl,
      'STAGING_CONTENT_SCHEDULER_API_DATABASE_URL'
    );
    assert.ok(!Object.values(SOURCE_NAMES).some((name) => name.endsWith('_SOURCE_DSN')));
  });

  it('gives every Redis name the single live Redis value', () => {
    const { secrets } = buildPlatformSecretPayload(stagingEnv());
    const redis = secrets.filter((secret) => secret.name.includes('REDIS_URL'));
    assert.equal(redis.length, 6);
    for (const secret of redis) assert.equal(secret.value, REDIS_URL);
  });

  it('wraps the approval tokens in the JSON shape the services parse', () => {
    const { secrets } = buildPlatformSecretPayload(stagingEnv());
    const byName = Object.fromEntries(secrets.map((secret) => [secret.name, secret.value]));
    const tasks = JSON.parse(byName.TASKS_API_APPROVAL_SERVICE_CREDENTIALS);
    const scheduler = JSON.parse(byName.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS);
    assert.equal(tasks[0].token, 'a'.repeat(32));
    assert.deepEqual(tasks[0].approvalTypes, []);
    assert.equal(scheduler[0].token, 'b'.repeat(32));
    assert.deepEqual(scheduler[0].approvalTypes, ['any']);
  });

  it('reports every missing source secret by name', () => {
    const { missing } = buildPlatformSecretPayload({});
    assert.ok(missing.includes(SOURCE_NAMES.tasksDatabaseUrl));
    assert.ok(missing.includes(SOURCE_NAMES.budgetDatabaseUrl));
    assert.ok(missing.includes(SOURCE_NAMES.redisUrl));
    assert.ok(missing.includes(CREDENTIAL_SOURCE_NAMES.tasks.platformToken));
    assert.ok(missing.includes(CREDENTIAL_SOURCE_NAMES.contentScheduler.platformToken));
  });

  it('never puts a source value into the note text', () => {
    const { notes } = buildPlatformSecretPayload(stagingEnv());
    for (const note of notes) {
      assert.ok(!note.includes('pa$$word'));
      assert.ok(!note.includes(REDIS_URL));
    }
  });

  it('registers the public content-scheduler base URL as a plain value', () => {
    const { secrets } = buildPlatformSecretPayload(stagingEnv());
    const byName = Object.fromEntries(secrets.map((secret) => [secret.name, secret.value]));
    assert.equal(byName.PLATFORM_CONTENT_SCHEDULER_API_BASE_URL, DEFAULT_CONTENT_SCHEDULER_API_BASE_URL);
  });
});

describe('appExists', () => {
  /**
   * A fake IO whose `flyctl apps list --json` returns `stdout`.
   *
   * @param {string} stdout
   * @returns {object}
   */
  function ioReturning(stdout) {
    return {
      env: {},
      spawn: () => ({ status: 0, stdout, stderr: '' }),
      log: () => {},
      errorLog: () => {},
    };
  }

  it('matches the app name exactly', () => {
    const io = ioReturning(JSON.stringify([{ Name: 'sindustries-platform-staging' }]));
    assert.equal(appExists('sindustries-platform-staging', io), true);
  });

  it('tolerates a lowercase name key', () => {
    // Some sandboxed CLIs emit `name` instead of `Name`. The bootstrap
    // script already tolerates it; the two checks must agree, or the
    // provisioner would create an app the bootstrap script believes
    // already exists.
    const io = ioReturning(JSON.stringify([{ name: 'sindustries-platform-staging' }]));
    assert.equal(appExists('sindustries-platform-staging', io), true);
  });

  it('does not match a same-prefix app', () => {
    const io = ioReturning(JSON.stringify([{ Name: 'sindustries-platform-staging-extra' }]));
    assert.equal(appExists('sindustries-platform-staging', io), false);
  });

  it('treats an unreadable app list as absent', () => {
    const io = {
      env: {},
      spawn: () => ({ status: 1, stdout: '', stderr: 'boom' }),
      log: () => {},
      errorLog: () => {},
    };
    assert.equal(appExists('sindustries-platform-staging', io), false);
  });
});


describe('findUnregisterableSecretValues', () => {
  it('returns nothing when every value is set', () => {
    assert.deepEqual(
      findUnregisterableSecretValues([
        { name: 'A_SECRET', value: 'a-value' },
        { name: 'B_SECRET', value: 'b-value' },
      ]),
      []
    );
  });

  it('flags a secret whose value is an empty string', () => {
    assert.deepEqual(findUnregisterableSecretValues([{ name: 'BLANK_SECRET', value: '' }]), ['BLANK_SECRET']);
  });

  it('flags a secret whose value is only whitespace', () => {
    assert.deepEqual(findUnregisterableSecretValues([{ name: 'PAD_SECRET', value: '   ' }]), ['PAD_SECRET']);
  });

  it('flags a secret whose value contains a newline', () => {
    // A newline does NOT split the flyctl argv in this spawn path (Node hands
    // each array element to the child as one argv entry, never re-splitting
    // on whitespace); this is orthogonal hardening, not a fix for the
    // 2026-11-26 incident, whose real mechanism is the exact "-" value below.
    assert.deepEqual(
      findUnregisterableSecretValues([
        { name: 'MULTILINE_SECRET', value: '[{"clerkUserId":"u","actor":"Quinn"}]\n' },
      ]),
      ['MULTILINE_SECRET']
    );
  });

  it('flags a secret whose value contains a carriage return', () => {
    assert.deepEqual(
      findUnregisterableSecretValues([{ name: 'CR_SECRET', value: 'a\rb' }]),
      ['CR_SECRET']
    );
  });

  it('flags a secret whose value is exactly a single dash (flyctl stdin sentinel)', () => {
    // This is the actual mechanism behind the 2026-11-26 production failure
    // (CI run 45803067694, job 139853820127): flyctl's secrets-set command
    // reads a value of exactly "-" as "take this value from stdin" and aborts
    // the whole payload when stdin is not a pipe, as it is not in CI.
    assert.deepEqual(findUnregisterableSecretValues([{ name: 'DASH_SECRET', value: '-' }]), [
      'DASH_SECRET',
    ]);
  });

  it('does not flag a value that merely contains a dash', () => {
    assert.deepEqual(
      findUnregisterableSecretValues([{ name: 'HYPHEN_SECRET', value: 'abc-def' }]),
      []
    );
  });

  it('flags a secret whose value is missing entirely', () => {
    assert.deepEqual(findUnregisterableSecretValues([{ name: 'GONE_SECRET' }]), ['GONE_SECRET']);
  });

  it('keeps the names only, never the values', () => {
    const names = findUnregisterableSecretValues([
      { name: 'BLANK_SECRET', value: '' },
      { name: 'KEPT_SECRET', value: 'kept' },
    ]);
    assert.deepEqual(names, ['BLANK_SECRET']);
    assert.ok(!names.join(' ').includes('kept'));
  });
});

describe('applySecrets', () => {
  /**
   * A stub io that records the flyctl calls it is handed.
   *
   * @param {{registered?: string[], setStatus?: number}} [options]
   * @returns {{io: object, calls: {args: string[]}[], errors: string[]}}
   */
  function stubIo(options = {}) {
    const { registered = [], setStatus = 0 } = options;
    const calls = [];
    const errors = [];
    const io = createIo({
      spawn: (cmd, args) => {
        calls.push({ cmd, args });
        if (args[0] === 'secrets' && args[1] === 'list') {
          return {
            status: 0,
            stdout: JSON.stringify(registered.map((Name) => ({ Name }))),
            stderr: '',
          };
        }
        if (args[0] === 'secrets' && args[1] === 'set') {
          return { status: setStatus, stdout: '', stderr: setStatus === 0 ? '' : 'boom' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
      log: () => {},
      errorLog: (message) => errors.push(message),
    });
    return { io, calls, errors };
  }

  it('refuses to call flyctl when a secret value is empty', () => {
    const { io, calls, errors } = stubIo({ registered: ['SET_SECRET'] });
    const status = applySecrets(
      'app-test',
      [
        { name: 'SET_SECRET', value: 'a-value' },
        { name: 'BLANK_SECRET', value: '' },
      ],
      io
    );
    assert.equal(status, 1);
    assert.equal(calls.length, 0, 'flyctl must not be called with an empty value in the payload');
    assert.match(errors.join('\n'), /BLANK_SECRET/);
    assert.ok(!errors.join('\n').includes('a-value'), 'the error must not leak a secret value');
  });

  it('refuses to call flyctl when a secret value contains a newline or carriage return', () => {
    const { io, calls, errors } = stubIo({ registered: ['SET_SECRET'] });
    const status = applySecrets(
      'app-test',
      [
        { name: 'SET_SECRET', value: 'a-value' },
        { name: 'MULTILINE_SECRET', value: 'line1\nline2' },
      ],
      io
    );
    assert.equal(status, 1);
    assert.equal(calls.length, 0, 'flyctl must not be called with a newline-bearing value in the payload');
    assert.match(errors.join('\n'), /MULTILINE_SECRET/);
  });

  it('refuses to call flyctl when a secret value is exactly "-" (flyctl stdin sentinel)', () => {
    // This reproduces the 2026-11-26 production failure mechanism: flyctl
    // reads a bare "-" as "read this value from stdin" and aborts the whole
    // payload. The guard must catch it before flyctl is ever invoked.
    const { io, calls, errors } = stubIo({ registered: ['SET_SECRET'] });
    const status = applySecrets(
      'app-test',
      [
        { name: 'SET_SECRET', value: 'a-value' },
        { name: 'DASH_SECRET', value: '-' },
      ],
      io
    );
    assert.equal(status, 1);
    assert.equal(calls.length, 0, 'flyctl must not be called with a "-" value in the payload');
    assert.match(errors.join('\n'), /DASH_SECRET/);
  });

  it('registers the payload and reads it back when every value is set', () => {
    const { io, calls } = stubIo({ registered: ['SET_SECRET', 'OTHER_SECRET'] });
    const status = applySecrets(
      'app-test',
      [
        { name: 'SET_SECRET', value: 'a-value' },
        { name: 'OTHER_SECRET', value: 'b-value' },
      ],
      io
    );
    assert.equal(status, 0);
    const setCall = calls.find((call) => call.args[1] === 'set');
    assert.ok(setCall, 'flyctl secrets set must be called');
    assert.ok(setCall.args.includes('SET_SECRET=a-value'));
    assert.ok(setCall.args.includes('OTHER_SECRET=b-value'));
  });
});
