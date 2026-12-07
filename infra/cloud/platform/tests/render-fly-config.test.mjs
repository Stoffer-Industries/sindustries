#!/usr/bin/env node
/**
 * render-fly-config.test.mjs — contract tests for the environment overlay
 * renderer and the production Fly artefacts (task fb1240c0, Slice B).
 *
 * Slice B adds a production platform config and a production health-probe
 * config WITHOUT duplicating the staging topology. The topology lives in
 * one shared file; each environment owns a small overlay carrying only
 * environment-owned values. That split is only safe if the renderer is
 * strict and the overlays are provably in step with the manifest, so the
 * tests here cover three directions:
 *
 *   1. THE OVERLAY CANNOT FORK THE TOPOLOGY. An overlay may set `app` and
 *      `[env]` values and nothing else. A second `[processes]` table or a
 *      changed `release_command` in an overlay must fail closed, because
 *      either would silently fork the platform away from the shared file.
 *   2. THE OVERLAYS MATCH THE MANIFEST. The app names and CORS origins in
 *      the overlays are derived from the environment manifest. If the
 *      manifest moves and an overlay does not, the rendered config would
 *      point production at a stale app — so the two are bound here.
 *   3. PRODUCTION IS SEPARATE. The rendered production config must carry
 *      production values, must not carry staging hostnames, and must keep
 *      the one-app / one-process-group shape that makes the consolidated
 *      platform a single crash domain.
 *
 * No secret value appears in this file: every fixture is obviously fake.
 *
 * Run:
 *   node --test infra/cloud/platform/tests/render-fly-config.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { PLATFORM_ENVIRONMENTS } from '../platform-environments.mjs';
import { mergeFlyConfig, parseOverlay, renderFlyConfig } from '../render-fly-config.mjs';

const PLATFORM_SHARED = 'infra/cloud/fly/platform.fly.toml';
const PLATFORM_PRODUCTION_OVERLAY = 'infra/cloud/fly/platform.production.overlay.toml';
const PLATFORM_STAGING_OVERLAY = 'infra/cloud/fly/platform.staging.overlay.toml';
const HEALTH_PROBE_SHARED = 'infra/cloud/observability/health-probe/fly.toml';
const HEALTH_PROBE_PRODUCTION_OVERLAY =
  'infra/cloud/observability/health-probe/fly.production.overlay.toml';

/**
 * Resolve a repository-relative path from this test file's location.
 *
 * @param {string} relativePath
 * @returns {URL}
 */
function repoUrl(relativePath) {
  return new URL(`../../../../${relativePath}`, import.meta.url);
}

/**
 * Read a repository-relative file from the repo root.
 *
 * @param {string} relativePath
 * @returns {string}
 */
function read(relativePath) {
  return readFileSync(repoUrl(relativePath), 'utf8');
}

/**
 * Extract the value of a single-quoted key from rendered TOML text.
 *
 * @param {string} text
 * @param {string} key
 * @returns {string|null}
 */
function valueOf(text, key) {
  const match = new RegExp(`^\\s*${key}\\s*=\\s*'([^']*)'`, 'm').exec(text);
  return match ? match[1] : null;
}

/**
 * Count the occurrences of a table header in rendered TOML text.
 *
 * Handles both `[table]` and `[[table]]` (an array of tables, which Fly
 * uses for repeated blocks such as `[[vm]]`).
 *
 * @param {string} text
 * @param {string} table
 * @returns {number}
 */
function countTables(text, table) {
  const matches = text.match(new RegExp(`^\\[\\[*${table}\\]*\\]$`, 'gm'));
  return matches ? matches.length : 0;
}

/**
 * Extract the `[env]` table's assigned values from rendered TOML text.
 *
 * Only the VALUES are returned: the shared file's comment block legitimately
 * mentions staging (it describes the shared topology and the staging
 * cutover), so a whole-file search for a staging hostname would match
 * prose rather than a configuration fact.
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
function envValues(text) {
  const values = {};
  let inEnv = false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (/^\[.*\]$/.test(line)) {
      inEnv = line === '[env]';
      continue;
    }
    if (!inEnv || !line || line.startsWith('#')) continue;
    const assignment = parseAssignmentForTest(line);
    if (assignment) values[assignment.key] = assignment.value;
  }
  return values;
}

/**
 * Parse a single-quoted TOML assignment.
 *
 * @param {string} line
 * @returns {{key: string, value: string}|null}
 */
function parseAssignmentForTest(line) {
  const match = /^([A-Za-z0-9_-]+)\s*=\s*'([^']*)'$/.exec(line);
  return match ? { key: match[1], value: match[2] } : null;
}

describe('overlay parsing fails closed', () => {
  it('rejects a top-level key other than app', () => {
    assert.throws(
      () => parseOverlay("app = 'x'\nprimary_region = 'syd'\n"),
      /may not set the top-level key/,
    );
  });

  it('rejects a table other than [env]', () => {
    assert.throws(
      () => parseOverlay("app = 'x'\n\n[processes]\n  platform = 'node x'\n"),
      /may not define the \[processes\] table/,
    );
  });

  it('rejects a bare numeric value in [env] (a count belongs only to [http_service])', () => {
    // PORT = 8080 now matches the typed-numeric assignment shape added for
    // the staging zero-floor overlay (task 39b79a40), so it is rejected
    // with a specific [env]-scoped message rather than the generic
    // "unsupported line" error.
    assert.throws(
      () => parseOverlay('[env]\n  PORT = 8080\n'),
      /\[env\] key `PORT` to a number — every \[env\] value is a quoted string/,
    );
  });

  it('rejects an unsupported line shape', () => {
    // A line that matches neither the quoted-string nor the bare-integer
    // assignment shape (and is not a table header) is still rejected as
    // unsupported.
    assert.throws(
      () => parseOverlay("[env]\n  PORT = 8080px\n"),
      /unsupported line/,
    );
  });

  it('accepts app and [env] values', () => {
    const overlay = parseOverlay(
      "app = 'sindustries-platform-production'\n\n[env]\n" +
        "  PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS = 'https://mission-control.sindustries.co.nz'\n",
    );
    assert.equal(overlay.app, 'sindustries-platform-production');
    assert.deepEqual(overlay.env, {
      PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS: 'https://mission-control.sindustries.co.nz',
    });
  });

  it('rejects an [env] key outside the allow-list', () => {
    // The allow-list is KEY-level: an overlay that could set NODE_ENV or
    // the router port could fork the app it is supposed to configure.
    assert.throws(
      () => parseOverlay("app = 'x'\n\n[env]\n  NODE_ENV = 'development'\n"),
      /may not set the \[env\] key/,
    );
    assert.throws(
      () => parseOverlay("app = 'x'\n\n[env]\n  PLATFORM_ROUTER_PORT = '9999'\n"),
      /may not set the \[env\] key/,
    );
  });
});

describe('the overlay is bound to the environment manifest', () => {
  it('refuses an environment-bound render whose overlay omits the app', () => {
    // Omitting the app is not safer than naming the wrong app: the merge
    // would preserve the SHARED config's staging app name, leaving a
    // production-rendered artefact that still targets staging.
    const directory = mkdtempSync(join(tmpdir(), 'render-fly-config-'));
    const overlayPath = join(directory, 'platform.missing-app.overlay.toml');
    writeFileSync(
      overlayPath,
      "[env]\n  PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS = 'https://mission-control.sindustries.co.nz'\n",
      'utf8',
    );
    try {
      assert.throws(
        () =>
          renderFlyConfig({
            sharedPath: repoUrl(PLATFORM_SHARED).pathname,
            overlayPath,
            environment: 'production',
          }).rendered,
        /does not carry an overlay app name/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses an overlay that names another environment app', () => {
    // The app name is what Fly deploys to. An overlay edited to name the
    // staging app renders successfully and then deploys production to
    // staging, so the renderer refuses it.
    const directory = mkdtempSync(join(tmpdir(), 'render-fly-config-'));
    const overlayPath = join(directory, 'platform.staging.overlay.toml');
    writeFileSync(overlayPath, "app = 'sindustries-platform-staging'\n", 'utf8');
    try {
      assert.throws(
        () =>
          renderFlyConfig({
            sharedPath: repoUrl(PLATFORM_SHARED).pathname,
            overlayPath,
            environment: 'production',
          }).rendered,
        /overlay names app "sindustries-platform-staging".*renders the production platform app/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a probe overlay that names the platform app', () => {
    // The binding is to the app the SHARED CONFIG renders, not to "any
    // app of this environment". The probe's shared config renders the
    // probe app, so a probe overlay naming the platform app is a
    // mismatch even though both apps belong to production — and the
    // rendered config would then say the probe deploys to the platform
    // app.
    const directory = mkdtempSync(join(tmpdir(), 'render-fly-config-'));
    const overlayPath = join(directory, 'probe.platform-app.overlay.toml');
    writeFileSync(overlayPath, "app = 'sindustries-platform-production'\n", 'utf8');
    try {
      assert.throws(
        () =>
          renderFlyConfig({
            sharedPath: repoUrl(HEALTH_PROBE_SHARED).pathname,
            overlayPath,
            environment: 'production',
          }).rendered,
        /overlay names app "sindustries-platform-production".*renders the production health-probe app/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a platform overlay that names the probe app', () => {
    const directory = mkdtempSync(join(tmpdir(), 'render-fly-config-'));
    const overlayPath = join(directory, 'platform.probe-app.overlay.toml');
    writeFileSync(overlayPath, "app = 'sindustries-health-probe-production'\n", 'utf8');
    try {
      assert.throws(
        () =>
          renderFlyConfig({
            sharedPath: repoUrl(PLATFORM_SHARED).pathname,
            overlayPath,
            environment: 'production',
          }).rendered,
        /overlay names app "sindustries-health-probe-production".*renders the production platform app/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses an overlay whose shared config is not a known artefact', () => {
    // The app is bound to the app the shared config renders. If the
    // shared config is not one of the environment's known artefacts,
    // that app cannot be determined — and an overlay that names an app
    // is refused rather than accepted unchecked.
    const directory = mkdtempSync(join(tmpdir(), 'render-fly-config-'));
    const sharedPath = join(directory, 'unknown.fly.toml');
    const overlayPath = join(directory, 'unknown.overlay.toml');
    writeFileSync(sharedPath, "app = 'sindustries-platform-staging'\n", 'utf8');
    writeFileSync(overlayPath, "app = 'sindustries-platform-production'\n", 'utf8');
    try {
      assert.throws(
        () =>
          renderFlyConfig({
            sharedPath,
            overlayPath,
            environment: 'production',
          }).rendered,
        /cannot tell which app the shared config .* renders/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses an overlay env key the shared config does not define', () => {
    const shared = [
      "app = 'sindustries-platform-staging'",
      '',
      '[env]',
      "  NODE_ENV = 'production'",
      '',
    ].join('\n');
    assert.throws(
      () =>
        mergeFlyConfig(shared, {
          app: null,
          env: {
            PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS: 'https://mission-control.sindustries.co.nz',
          },
        }),
      /the shared config does not define/,
    );
  });
});

describe('the merge preserves the shared file', () => {
  it('renders the shared file unchanged when no overlay is given', () => {
    const shared = read(PLATFORM_SHARED);
    assert.equal(mergeFlyConfig(shared, { app: null, env: {} }), shared);
  });

  it('changes only the lines the overlay owns', () => {
    const shared = read(PLATFORM_SHARED);
    const rendered = mergeFlyConfig(shared, {
      app: 'sindustries-platform-production',
      env: { PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS: 'https://mission-control.sindustries.co.nz' },
    });

    const sharedLines = shared.split('\n');
    const renderedLines = rendered.split('\n');
    assert.equal(sharedLines.length, renderedLines.length);

    const changed = sharedLines
      .map((line, index) => (line === renderedLines[index] ? null : index))
      .filter((index) => index !== null);
    // Exactly two lines change: the top-level `app` and the one [env] value.
    assert.equal(changed.length, 2);
    assert.match(renderedLines[changed[0]], /^app = 'sindustries-platform-production'$/);
    assert.match(
      renderedLines[changed[1]],
      /^\s*PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS = 'https:\/\/mission-control\.sindustries\.co\.nz'$/,
    );
  });

  it('keeps the shared file indentation on an overridden [env] value', () => {
    const shared = read(PLATFORM_SHARED);
    const rendered = mergeFlyConfig(shared, {
      app: null,
      env: { PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS: 'https://tasks.sindustries.co.nz' },
    });
    assert.match(
      rendered,
      /^  PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS = 'https:\/\/tasks\.sindustries\.co\.nz'$/m,
    );
  });

  it('keeps a commented-out shared value as a comment', () => {
    const shared = [
      "app = 'sindustries-platform-staging'",
      '',
      '[env]',
      "  # PORT = '8080'",
      "  PORT = '8080'",
      '',
    ].join('\n');
    const rendered = mergeFlyConfig(shared, { app: null, env: { PORT: '9090' } });
    assert.match(rendered, /# PORT = '8080'/);
    assert.match(rendered, /^\s*PORT = '9090'$/m);
  });
});

describe('the production platform overlay matches the manifest', () => {
  const overlay = parseOverlay(read(PLATFORM_PRODUCTION_OVERLAY));
  const production = PLATFORM_ENVIRONMENTS.production;

  it('names the manifest production platform app', () => {
    assert.equal(overlay.app, production.platformApp);
  });

  it('carries the manifest production CORS origins', () => {
    assert.equal(
      overlay.env.PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS,
      production.corsAllowedOrigins.tasksApi.join(','),
    );
    assert.equal(
      overlay.env.PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS,
      production.corsAllowedOrigins.budgetApi.join(','),
    );
    assert.equal(
      overlay.env.PLATFORM_CONTENT_SCHEDULER_API_CORS_ALLOWED_ORIGINS,
      production.corsAllowedOrigins.contentSchedulerApi.join(','),
    );
  });

  it('binds the router to the production environment', () => {
    assert.equal(overlay.env.PLATFORM_ENVIRONMENT_ID, production.id);
  });
});

describe('the platform router environment is bound to the requested render', () => {
  it('refuses a production render whose overlay selects staging', () => {
    const directory = mkdtempSync(join(tmpdir(), 'render-fly-config-'));
    const overlayPath = join(directory, 'platform.staging-environment.overlay.toml');
    writeFileSync(
      overlayPath,
      [
        "app = 'sindustries-platform-production'",
        '',
        '[env]',
        "  PLATFORM_ENVIRONMENT_ID = 'staging'",
        '',
      ].join('\n'),
      'utf8',
    );
    try {
      assert.throws(
        () =>
          renderFlyConfig({
            sharedPath: repoUrl(PLATFORM_SHARED).pathname,
            overlayPath,
            environment: 'production',
          }).rendered,
        /overlay selects PLATFORM_ENVIRONMENT_ID "staging".*render is for "production"/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a production render whose overlay omits the environment', () => {
    const directory = mkdtempSync(join(tmpdir(), 'render-fly-config-'));
    const overlayPath = join(directory, 'platform.missing-environment.overlay.toml');
    writeFileSync(
      overlayPath,
      "app = 'sindustries-platform-production'\n",
      'utf8',
    );
    try {
      assert.throws(
        () =>
          renderFlyConfig({
            sharedPath: repoUrl(PLATFORM_SHARED).pathname,
            overlayPath,
            environment: 'production',
          }).rendered,
        /does not carry PLATFORM_ENVIRONMENT_ID/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('the rendered production platform config', () => {
  const rendered = renderFlyConfig({
    sharedPath: repoUrl(PLATFORM_SHARED).pathname,
    overlayPath: repoUrl(PLATFORM_PRODUCTION_OVERLAY).pathname,
    environment: 'production',
  }).rendered;

  it('deploys to the consolidated production app', () => {
    assert.equal(valueOf(rendered, 'app'), 'sindustries-platform-production');
  });

  it('keeps the one-app / one-process-group / one-http-service shape', () => {
    assert.equal(countTables(rendered, 'processes'), 1);
    assert.equal(countTables(rendered, 'http_service'), 1);
    assert.equal(countTables(rendered, 'vm'), 1);
    assert.match(rendered, /platform = 'node infra\/cloud\/platform\/platform-supervisor\.mjs'/);
  });

  it('keeps the shared image and canary strategy, and carries NO release command', () => {
    const shared = read(PLATFORM_SHARED);
    // The platform migrations run from the deploy workflow, before
    // 'flyctl deploy', and NOT from a Fly release command (task 3c004590).
    // The renderer copies the shared [deploy] table verbatim, so the shared
    // file is the only place a release command could come from: if it
    // carries none, neither can the rendered config.
    assert.equal(valueOf(shared, 'release_command'), null);
    assert.equal(valueOf(rendered, 'release_command'), null);
    assert.match(rendered, /strategy = 'canary'/);
    assert.match(rendered, /dockerfile = '\.\.\/docker\/platform\.Dockerfile'/);
    assert.match(rendered, /context = '\.\.\/\.\.\/\.\.'/);
  });

  it('carries the production CORS origins and no staging hostname', () => {
    assert.equal(
      valueOf(rendered, 'PLATFORM_TASKS_API_CORS_ALLOWED_ORIGINS'),
      'https://tasks.sindustries.co.nz,https://mission-control.sindustries.co.nz',
    );
    assert.equal(
      valueOf(rendered, 'PLATFORM_BUDGET_API_CORS_ALLOWED_ORIGINS'),
      'https://mission-control.sindustries.co.nz',
    );

    // The shared file's comment block legitimately mentions staging (it
    // documents the shared topology and the staging cutover), so the
    // separation check runs against the CONFIGURATION VALUES.
    const values = Object.values(envValues(rendered));
    for (const value of values) {
      assert.doesNotMatch(value, /\.staging\./);
      assert.doesNotMatch(value, /sindustries-platform-staging/);
    }
    assert.equal(valueOf(rendered, 'app'), 'sindustries-platform-production');
  });

  it('binds the deployed router to production', () => {
    assert.equal(valueOf(rendered, 'PLATFORM_ENVIRONMENT_ID'), 'production');
  });

  it('stamps the provenance of the rendered file', () => {
    assert.match(rendered, /^# GENERATED FILE — do not edit by hand\./m);
    assert.match(rendered, /^#   environment:  production$/m);
    assert.match(rendered, /^#   overlay file: .*platform\.production\.overlay\.toml$/m);
  });
});

describe('the production health-probe overlay', () => {
  const overlay = parseOverlay(read(HEALTH_PROBE_PRODUCTION_OVERLAY));
  const production = PLATFORM_ENVIRONMENTS.production;

  it('names the manifest production health-probe app', () => {
    assert.equal(overlay.app, production.healthProbeApp);
  });

  it('tightens the Fly-app cadence to two minutes and the DB cadence to hourly', () => {
    assert.equal(overlay.env.FLY_APP_PROBE_INTERVAL_SECONDS, '120');
    assert.equal(overlay.env.DB_PROBE_INTERVAL_SECONDS, '3600');
  });

  it('is strictly tighter than the staging daily cadence', () => {
    const shared = read(HEALTH_PROBE_SHARED);
    const stagingFly = Number(valueOf(shared, 'FLY_APP_PROBE_INTERVAL_SECONDS'));
    const stagingDb = Number(valueOf(shared, 'DB_PROBE_INTERVAL_SECONDS'));
    assert.ok(
      Number(overlay.env.FLY_APP_PROBE_INTERVAL_SECONDS) < stagingFly,
      'production Fly-app cadence must be tighter than staging',
    );
    assert.ok(
      Number(overlay.env.DB_PROBE_INTERVAL_SECONDS) < stagingDb,
      'production DB cadence must be tighter than staging',
    );
  });

  it('renders without touching the shared probe topology', () => {
    const rendered = renderFlyConfig({
      sharedPath: repoUrl(HEALTH_PROBE_SHARED).pathname,
      overlayPath: repoUrl(HEALTH_PROBE_PRODUCTION_OVERLAY).pathname,
      environment: 'production',
    }).rendered;

    assert.equal(valueOf(rendered, 'app'), 'sindustries-health-probe-production');
    assert.equal(valueOf(rendered, 'FLY_APP_PROBE_INTERVAL_SECONDS'), '120');
    assert.equal(valueOf(rendered, 'DB_PROBE_INTERVAL_SECONDS'), '3600');
    assert.match(rendered, /PROBE_INTERVAL_SECONDS = '30'/);
    assert.equal(countTables(rendered, 'vm'), 1);
  });
});

describe('the narrow VM memory override', () => {
  // The shared config owns the VM SHAPE; an overlay may own the SIZE.
  // The shared file is the real shape: one [[vm]] block with both
  // spellings of the size and the CPU shape beside it.
  const SHARED_VM = [
    "app = 'shared-app'",
    '',
    '[[vm]]',
    "  memory = '2gb'",
    "  cpu_kind = 'shared'",
    '  cpus = 1',
    '  memory_mb = 2048',
    '',
    '[deploy]',
    "  strategy = 'canary'",
    '',
  ].join('\n');

  it('overrides the size and keeps the CPU shape and the rest of the config', () => {
    const overlay = parseOverlay("app = 'shared-app'\n\n[[vm]]\n  memory = '1gb'\n");
    const merged = mergeFlyConfig(SHARED_VM, overlay);

    assert.match(merged, /memory = '1gb'/);
    assert.match(merged, /memory_mb = 1024/);
    assert.doesNotMatch(merged, /2048/);
    assert.match(merged, /cpu_kind = 'shared'/);
    assert.match(merged, /cpus = 1/);
    assert.match(merged, /strategy = 'canary'/);
  });

  it('accepts the size in megabytes alone and derives the Fly size', () => {
    const overlay = parseOverlay("app = 'shared-app'\n\n[[vm]]\n  memory_mb = 512\n");
    assert.deepEqual(overlay.vm, { memory: '512mb', memoryMb: 512 });

    const merged = mergeFlyConfig(SHARED_VM, overlay);
    assert.match(merged, /memory = '512mb'/);
    assert.match(merged, /memory_mb = 512/);
  });

  it('accepts both spellings when they agree', () => {
    const overlay = parseOverlay(
      "app = 'shared-app'\n\n[[vm]]\n  memory = '1gb'\n  memory_mb = 1024\n",
    );
    assert.deepEqual(overlay.vm, { memory: '1gb', memoryMb: 1024 });
  });

  it('refuses a CPU override', () => {
    assert.throws(
      () =>
        parseOverlay(
          "app = 'shared-app'\n\n[[vm]]\n  memory = '1gb'\n  cpu_kind = 'dedicated'\n",
        ),
      /may not set the \[\[vm\]\] key `cpu_kind`/,
    );
  });

  it('refuses a cpu count override', () => {
    assert.throws(
      () => parseOverlay("app = 'shared-app'\n\n[[vm]]\n  memory = '1gb'\n  cpus = 2\n"),
      /may not set the \[\[vm\]\] key `cpus`/,
    );
  });

  it('refuses a second [[vm]] table', () => {
    assert.throws(
      () =>
        parseOverlay(
          "app = 'shared-app'\n\n[[vm]]\n  memory = '1gb'\n\n[[vm]]\n  memory = '512mb'\n",
        ),
      /more than one \[\[vm\]\] table/,
    );
  });

  it('refuses a size stated twice with different values', () => {
    assert.throws(
      () =>
        parseOverlay(
          "app = 'shared-app'\n\n[[vm]]\n  memory = '1gb'\n  memory_mb = 2048\n",
        ),
      /is inconsistent/,
    );
  });

  it('refuses a [[vm]] block that states no size', () => {
    assert.throws(
      () => parseOverlay("app = 'shared-app'\n\n[[vm]]\n"),
      /must set `memory` or `memory_mb`/,
    );
  });

  it('refuses a size that is not a positive whole number of megabytes', () => {
    assert.throws(
      () => parseOverlay("app = 'shared-app'\n\n[[vm]]\n  memory_mb = 0\n"),
      /not a Fly VM size/,
    );
  });

  it('refuses to override a shared config with no [[vm]] block', () => {
    const overlay = parseOverlay("app = 'shared-app'\n\n[[vm]]\n  memory = '1gb'\n");
    assert.throws(
      () => mergeFlyConfig("app = 'shared-app'\n\n[deploy]\n  strategy = 'canary'\n", overlay),
      /has no \[\[vm\]\] block/,
    );
  });

  it('refuses to override a shared config with two [[vm]] blocks', () => {
    const overlay = parseOverlay("app = 'shared-app'\n\n[[vm]]\n  memory = '1gb'\n");
    const shared = [
      "app = 'shared-app'",
      '',
      '[[vm]]',
      "  memory = '2gb'",
      '',
      '[[vm]]',
      "  memory = '1gb'",
      '',
    ].join('\n');
    assert.throws(() => mergeFlyConfig(shared, overlay), /declares 2 \[\[vm\]\] blocks/);
  });

  it('renders the real production platform at the trial size', () => {
    const overlayText = read(PLATFORM_PRODUCTION_OVERLAY);
    const rendered = renderFlyConfig({
      sharedPath: repoUrl(PLATFORM_SHARED).pathname,
      overlayPath: repoUrl(PLATFORM_PRODUCTION_OVERLAY).pathname,
      overlayText,
      environment: 'production',
    }).rendered;

    assert.match(rendered, /memory = '1gb'/);
    assert.match(rendered, /memory_mb = 1024/);
    assert.match(rendered, /cpu_kind = 'shared'/);
    // The rest of the production topology is untouched.
    assert.equal(valueOf(rendered, 'app'), 'sindustries-platform-production');
    assert.equal(countTables(rendered, 'processes'), 1);
    assert.equal(countTables(rendered, 'http_service'), 1);
    assert.match(rendered, /strategy = 'canary'/);
  });
});

// --------------------------------------------------------------------------
// Task 39b79a40 (staging on-demand): staging's [http_service] overlay sets
// ONLY the Machine floor (min_machines_running = 0), unlike production's
// overlay which sets no [http_service] key at all and inherits the
// shared file's floor of 1. These tests cover the same three directions
// as the production overlay tests above, for the new table.
// --------------------------------------------------------------------------

describe('the staging platform overlay matches the manifest', () => {
  const overlay = parseOverlay(read(PLATFORM_STAGING_OVERLAY));
  const staging = PLATFORM_ENVIRONMENTS.staging;

  it('names the manifest staging platform app', () => {
    assert.equal(overlay.app, staging.platformApp);
  });

  it('sets only the Machine floor in [http_service]', () => {
    assert.deepEqual(Object.keys(overlay.httpService), ['min_machines_running']);
    assert.equal(overlay.httpService.min_machines_running, 0);
  });

  it('binds PLATFORM_ENVIRONMENT_ID to staging and sets no other [env] override', () => {
    // Unlike production's overlay (which also carries three CORS
    // allow-lists), staging already matches the shared file's own
    // default CORS values, so PLATFORM_ENVIRONMENT_ID is the only [env]
    // key the staging overlay needs.
    assert.deepEqual(overlay.env, { PLATFORM_ENVIRONMENT_ID: 'staging' });
  });
});

describe('the rendered staging platform config', () => {
  const rendered = renderFlyConfig({
    sharedPath: repoUrl(PLATFORM_SHARED).pathname,
    overlayPath: repoUrl(PLATFORM_STAGING_OVERLAY).pathname,
    environment: 'staging',
  }).rendered;

  it('deploys to the consolidated staging app', () => {
    assert.equal(valueOf(rendered, 'app'), 'sindustries-platform-staging');
  });

  it('renders the Machine floor as a bare integer zero, not a quoted string', () => {
    assert.match(rendered, /^\s*min_machines_running = 0$/m);
    assert.doesNotMatch(rendered, /min_machines_running = '0'/);
  });

  it('keeps the one-app / one-process-group / one-http-service shape', () => {
    assert.equal(countTables(rendered, 'processes'), 1);
    assert.equal(countTables(rendered, 'http_service'), 1);
    assert.equal(countTables(rendered, 'vm'), 1);
  });

  it('stamps the provenance of the rendered file', () => {
    assert.match(rendered, /^# GENERATED FILE — do not edit by hand\./m);
    assert.match(rendered, /^#   environment:  staging$/m);
    assert.match(rendered, /^#   overlay file: .*platform\.staging\.overlay\.toml$/m);
  });
});

describe('the staging and production floors diverge from the same shared file', () => {
  it('staging renders 0 while production renders 1', () => {
    const stagingRendered = renderFlyConfig({
      sharedPath: repoUrl(PLATFORM_SHARED).pathname,
      overlayPath: repoUrl(PLATFORM_STAGING_OVERLAY).pathname,
      environment: 'staging',
    }).rendered;
    const productionRendered = renderFlyConfig({
      sharedPath: repoUrl(PLATFORM_SHARED).pathname,
      overlayPath: repoUrl(PLATFORM_PRODUCTION_OVERLAY).pathname,
      environment: 'production',
    }).rendered;
    assert.match(stagingRendered, /^\s*min_machines_running = 0$/m);
    assert.match(productionRendered, /^\s*min_machines_running = 1$/m);
  });

  it('the shared file itself still defaults to the production-safe floor of 1', () => {
    // The shared file is not staging-flavoured any more: both
    // environments now need an explicit render to diverge from it, and
    // the safe default for an accidentally-unrendered deploy is 1
    // (never leave an unattended app with no Machine floor).
    const shared = read(PLATFORM_SHARED);
    assert.match(shared, /^\s*min_machines_running = 1$/m);
  });
});

describe('the [http_service] overlay table fails closed', () => {
  it('rejects an unsupported [http_service] key', () => {
    assert.throws(
      () =>
        parseOverlay(
          "app = 'sindustries-platform-staging'\n\n[http_service]\n  auto_stop_machines = 'suspend'\n",
        ),
      /\[http_service\] key `auto_stop_machines`/,
    );
  });

  it('rejects a quoted string for min_machines_running — the floor is a count, not a string', () => {
    assert.throws(
      () => parseOverlay("app = 'x'\n\n[http_service]\n  min_machines_running = '0'\n"),
      /\[http_service\] key `min_machines_running` to a string/,
    );
  });

  it('rejects a negative Machine floor (not a valid bare-integer assignment)', () => {
    assert.throws(
      () => parseOverlay("app = 'x'\n\n[http_service]\n  min_machines_running = -1\n"),
      /unsupported line/,
    );
  });

  it('rejects a duplicate min_machines_running assignment', () => {
    assert.throws(
      () =>
        parseOverlay(
          "app = 'x'\n\n[http_service]\n  min_machines_running = 0\n  min_machines_running = 1\n",
        ),
      /more than once/,
    );
  });

  it('rejects a staging overlay that names the production app (wrong-app overlay)', () => {
    const directory = mkdtempSync(join(tmpdir(), 'render-fly-config-'));
    const overlayPath = join(directory, 'platform.wrong-app.overlay.toml');
    writeFileSync(
      overlayPath,
      "app = 'sindustries-platform-production'\n\n[http_service]\n  min_machines_running = 0\n",
      'utf8',
    );
    try {
      assert.throws(
        () =>
          renderFlyConfig({
            sharedPath: repoUrl(PLATFORM_SHARED).pathname,
            overlayPath,
            environment: 'staging',
          }).rendered,
        /names app "sindustries-platform-production".*renders the staging platform app "sindustries-platform-staging"/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects an [http_service] overlay key the shared config does not define (missing shared key)', () => {
    const directory = mkdtempSync(join(tmpdir(), 'render-fly-config-'));
    const sharedPath = join(directory, 'no-http-service.shared.fly.toml');
    writeFileSync(sharedPath, "app = 'x'\n\n[env]\n  FOO = 'bar'\n", 'utf8');
    const overlayPath = join(directory, 'platform.overlay.toml');
    writeFileSync(
      overlayPath,
      "app = 'x'\n\n[http_service]\n  min_machines_running = 0\n",
      'utf8',
    );
    try {
      assert.throws(
        () => renderFlyConfig({ sharedPath, overlayPath }).rendered,
        /\[http_service\] key `min_machines_running`, which the shared config does not define/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
